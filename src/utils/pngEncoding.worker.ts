/** Encodes one PNG from the scanline bands it is sent, next to the worker that renders them. */
import { encodeRgbaPngRows } from "./pngEncoding";

export type PngEncodingRequest =
  | { type: "start"; width: number; height: number }
  | { type: "band"; band: Uint8Array<ArrayBuffer> }
  | { type: "end" };

export type PngEncodingResponse =
  | { type: "ready" }
  /** A band is compressed: the sender may hand over another. */
  | { type: "consumed" }
  | { type: "result"; blob: Blob }
  | { type: "error"; message: string };

const respond = (response: PngEncodingResponse): void => self.postMessage(response);

const queue: Uint8Array[] = [];
let ended = false;
let wake: (() => void) | undefined;

async function* bands(): AsyncGenerator<Uint8Array> {
  for (;;) {
    const band = queue.shift();
    if (band) {
      yield band;
      respond({ type: "consumed" });
    } else if (ended) {
      return;
    } else {
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  }
}

self.onmessage = ({ data }: MessageEvent<PngEncodingRequest>) => {
  if (data.type === "start") {
    encodeRgbaPngRows(data.width, data.height, bands()).then(
      (blob) => respond({ type: "result", blob }),
      (error: unknown) => respond({ type: "error", message: error instanceof Error ? error.message : String(error) }),
    );
    return;
  }
  if (data.type === "band") queue.push(data.band);
  else ended = true;
  wake?.();
};

respond({ type: "ready" });
