/**
 * PNG encoding on its own worker: compression takes seconds at 8K, which the
 * worker that renders the scanlines can spend preparing the next tiles.
 */
import { encodeRgbaPngRows, type RgbaPngEncodingHooks } from "./pngEncoding";
import type { PngEncodingRequest, PngEncodingResponse } from "./pngEncoding.worker";

/** Bands waiting for the encoder at once; more would only hold memory. */
const MAX_PENDING_BANDS = 8;

/** The encoder worker once it runs, or null where workers are unavailable. */
function startPngWorker(): Promise<Worker | null> {
  if (typeof Worker === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const worker = new Worker(new URL("./pngEncoding.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = () => resolve(worker);
      worker.onerror = (event) => {
        event.preventDefault();
        worker.terminate();
        resolve(null);
      };
    } catch {
      resolve(null);
    }
  });
}

/** encodeRgbaPngRows on a worker, or here when none starts. The bands are handed over: do not reuse them. */
export async function encodeRgbaPngRowsInWorker(
  width: number,
  height: number,
  rows: AsyncIterable<Uint8Array>,
  hooks?: RgbaPngEncodingHooks,
): Promise<Blob> {
  const worker = await startPngWorker();
  if (!worker) return encodeRgbaPngRows(width, height, rows, hooks);
  let pending = 0;
  let consumed: (() => void) | undefined;
  const failure = { error: undefined as Error | undefined };
  const send = (request: PngEncodingRequest, transfer: Transferable[] = []) => worker.postMessage(request, transfer);
  try {
    const result = new Promise<Blob>((resolve, reject) => {
      const fail = (message: string) => {
        failure.error = new Error(message || "PNG encoding failed");
        reject(failure.error);
        consumed?.();
      };
      worker.onmessage = ({ data }: MessageEvent<PngEncodingResponse>) => {
        if (data.type === "consumed") {
          pending--;
          consumed?.();
        } else if (data.type === "result") resolve(data.blob);
        else if (data.type === "error") fail(data.message);
      };
      worker.onerror = (event) => {
        event.preventDefault();
        fail(event.message);
      };
    });
    // A failure surfaces at the next band or at the end, not as an unhandled rejection.
    result.catch(() => undefined);
    send({ type: "start", width, height });
    for await (const band of rows) {
      const stop = hooks?.beginBand?.();
      try {
        while (pending >= MAX_PENDING_BANDS && !failure.error) {
          await new Promise<void>((resolve) => { consumed = resolve; });
        }
        if (failure.error) throw failure.error;
        pending++;
        // A band may be a view of a larger buffer, which has to stay here.
        const own = (band.byteLength === band.buffer.byteLength ? band : band.slice()) as Uint8Array<ArrayBuffer>;
        send({ type: "band", band: own }, [own.buffer]);
      } finally {
        stop?.();
      }
    }
    const stop = hooks?.beginFinalize?.();
    send({ type: "end" });
    try {
      return await result;
    } finally {
      stop?.();
    }
  } finally {
    worker.terminate();
  }
}
