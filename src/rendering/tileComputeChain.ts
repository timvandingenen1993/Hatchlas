/**
 * What the export's WebGPU tile chains share (mountainTileGpu.ts,
 * waterTileGpu.ts): pipelines on the tile sampler's device, one arena of
 * float fields, and a single asynchronous readback with error handling.
 */
import type { ExportTileGpuSampler } from "./exportTileGpuSampler";

export const GPU_STORAGE = 0x80;
export const GPU_UNIFORM = 0x40;
export const GPU_COPY_SRC = 0x04;
export const GPU_COPY_DST = 0x08;
export const GPU_INDIRECT = 0x100;
const MAP_READ = 0x01;
const COMPUTE = 0x4;
/** Uniform slots of the per-dispatch parameters start on this alignment. */
export const OP_STRIDE = 256;

/** The GPU refused or failed a chain, as opposed to this worker running out of memory. */
export class TileComputeError extends Error {}

/** Fields start on the 256-byte offset alignment, in 32-bit values. */
export function alignedCells(cells: number): number {
  return Math.ceil(cells / 64) * 64;
}

/** Names the members of a uniform block, for the shader and the upload alike. */
export function uniformStruct(integers: readonly string[], floats: readonly string[]): string {
  return [...integers.map(name => `  ${name}: i32,`), ...floats.map(name => `  ${name}: f32,`)].join("\n");
}

/** Shader value noise lookups must match cartographicStrokeRenderer.ts's hash01. */
export const HASH01_WGSL = /* wgsl */ `
fn hash01(value: u32, salt: i32) -> f32 {
  var h = (value ^ 0x9e3779b9u) * u32(salt) + 0x7f4a7c15u;
  h = (h ^ (h >> 16u)) * 0x45d9f3bu;
  h = (h ^ (h >> 13u)) * 0x45d9f3bu;
  h = h ^ (h >> 16u);
  return f32(h >> 8u) * (1.0 / 16777216.0);
}`;

export interface TileChainTimings {
  encodeMs: number;
  waitMs: number;
  copyMs: number;
  readbackBytes: number;
}

export abstract class TileComputeChain<Entry extends string> {
  protected readonly device: GPUDevice;
  protected readonly layout: GPUBindGroupLayout;
  protected readonly pipelines: Record<Entry, GPUComputePipeline>;
  protected readonly sampler: ExportTileGpuSampler;
  private readonly buffers = new Map<string, GPUBuffer>();
  /** Milliseconds per phase, summed over tiles. */
  readonly timings: TileChainTimings = { encodeMs: 0, waitMs: 0, copyMs: 0, readbackBytes: 0 };

  protected constructor(
    sampler: ExportTileGpuSampler,
    { layout, pipelines }: { layout: GPUBindGroupLayout; pipelines: Record<Entry, GPUComputePipeline> },
  ) {
    this.sampler = sampler;
    this.device = sampler.device;
    this.layout = layout;
    this.pipelines = pipelines;
  }

  /**
   * Compiles a chain. Its bindings: the arena (0), two read-only buffers (1, 2),
   * a result buffer (3), parameters (4), per-dispatch parameters (5) and,
   * on request, atomics (6).
   */
  protected static async compile<Entry extends string>(
    sampler: ExportTileGpuSampler, code: string, entryPoints: readonly Entry[], atomics = false,
  ): Promise<{ layout: GPUBindGroupLayout; pipelines: Record<Entry, GPUComputePipeline> }> {
    const { device } = sampler;
    const buffer = (binding: number, layout: GPUBufferBindingLayout) => ({ binding, visibility: COMPUTE, buffer: layout });
    const layout = device.createBindGroupLayout({
      entries: [
        buffer(0, { type: "storage" }),
        buffer(1, { type: "read-only-storage" }),
        buffer(2, { type: "read-only-storage" }),
        buffer(3, { type: "storage" }),
        buffer(4, { type: "uniform" }),
        buffer(5, { type: "uniform", hasDynamicOffset: true }),
        ...(atomics ? [buffer(6, { type: "storage" })] : []),
      ],
    });
    const module = device.createShaderModule({ code });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const compiled = await Promise.all(entryPoints.map(async entryPoint => [
      entryPoint,
      await device.createComputePipelineAsync({ layout: pipelineLayout, compute: { module, entryPoint } }),
    ] as const));
    return { layout, pipelines: Object.fromEntries(compiled) as Record<Entry, GPUComputePipeline> };
  }

  protected bindGroup(buffers: readonly GPUBuffer[]): GPUBindGroup {
    return this.device.createBindGroup({
      layout: this.layout,
      entries: buffers.map((buffer, binding) => ({
        binding,
        resource: binding === 5 ? { buffer, size: 32 } : { buffer },
      })),
    });
  }

  /** A buffer kept between tiles and grown as needed. */
  protected keep(name: string, bytes: number, usage: number): GPUBuffer {
    this.checkSize(bytes);
    const kept = this.buffers.get(name);
    if (kept && kept.size >= bytes) return kept;
    kept?.destroy();
    const created = this.device.createBuffer({ size: bytes, usage });
    this.buffers.set(name, created);
    return created;
  }

  /** The sampler's shared working memory (exportTileGpuSampler.ts). */
  protected arena(bytes: number): GPUBuffer {
    this.checkSize(bytes);
    return this.sampler.arena(bytes);
  }

  private checkSize(bytes: number): void {
    const { limits } = this.device;
    if (bytes > Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize)) {
      throw new TileComputeError("Tile exceeds the GPU buffer limit");
    }
  }

  /** Packs integer members, then float members, as `uniformStruct` declares them. */
  protected static packUniforms(
    vectors: readonly (readonly number[])[], integers: readonly number[], floats: readonly number[],
  ): ArrayBuffer {
    const words = vectors.length * 4 + integers.length + floats.length;
    const data = new ArrayBuffer(Math.ceil(words / 4) * 16);
    const asFloat = new Float32Array(data);
    vectors.forEach((vector, index) => asFloat.set(vector.slice(0, 3), index * 4));
    new Int32Array(data).set(integers, vectors.length * 4);
    asFloat.set(floats, vectors.length * 4 + integers.length);
    return data;
  }

  /**
   * Encodes one tile with `encode`, which copies its result into the given
   * readback buffer, and hands the mapped bytes to `read`. `encode` must not
   * await: its error scopes would catch the sampler's work on the same device.
   */
  protected async run<T>(
    readbackBytes: number,
    encode: (tools: {
      encoder: GPUCommandEncoder;
      readback: GPUBuffer;
      upload(data: ArrayBuffer | Float32Array<ArrayBuffer> | Uint32Array<ArrayBuffer>, usage: number): GPUBuffer;
      owned: GPUBuffer[];
    }) => void,
    read: (bytes: ArrayBuffer) => T,
  ): Promise<T> {
    const { device, timings } = this;
    const encodeStarted = performance.now();
    const owned: GPUBuffer[] = [];
    let mapped: Promise<void> | undefined;
    let readback: GPUBuffer | undefined;
    let encodingError: unknown;
    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");
    try {
      readback = this.keep("readback", readbackBytes, MAP_READ | GPU_COPY_DST);
      const encoder = device.createCommandEncoder();
      encode({
        encoder,
        readback,
        owned,
        upload: (data, usage) => {
          const buffer = device.createBuffer({ size: Math.max(16, data.byteLength), usage: usage | GPU_COPY_DST });
          owned.push(buffer);
          device.queue.writeBuffer(buffer, 0, data);
          return buffer;
        },
      });
      device.queue.submit([encoder.finish()]);
      mapped = readback.mapAsync(0x0001, 0, readbackBytes);
    } catch (error) {
      encodingError = error;
    }
    timings.encodeMs += performance.now() - encodeStarted;
    const scopes = [device.popErrorScope(), device.popErrorScope()];
    const waitStarted = performance.now();
    const [failures, mapError] = await Promise.all([
      Promise.all(scopes),
      mapped?.then(() => undefined, (error: unknown) => error),
    ]);
    timings.waitMs += performance.now() - waitStarted;
    for (const buffer of owned) buffer.destroy();
    const failure = failures.find(error => error !== null);
    if (failure) throw new TileComputeError(`GPU tile chain: ${failure.message}`);
    if (encodingError) throw encodingError;
    if (mapError) throw new TileComputeError(`GPU tile chain readback: ${String(mapError)}`);
    const copyStarted = performance.now();
    try {
      return read(readback!.getMappedRange(0, readbackBytes));
    } finally {
      readback!.unmap();
      timings.copyMs += performance.now() - copyStarted;
      timings.readbackBytes += readbackBytes;
    }
  }

  /** Frees the chain's buffers; the device and the arena belong to the sampler. */
  dispose(): void {
    for (const buffer of this.buffers.values()) buffer.destroy();
    this.buffers.clear();
  }
}
