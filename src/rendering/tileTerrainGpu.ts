/**
 * The terrain of a camera export tile on the GPU, packed for its helper.
 *
 * With the mountain and the water built by their chains (mountainTileGpu.ts,
 * waterTileGpu.ts) a helper reads little of a tile's terrain: the elevation it
 * shades, the biome, where water keeps marks off, the sunlight, the distance
 * to wetland water and the river silt. Sampling them as separate fields read
 * 17 floats per pixel of the widest halo back and joined them on the export
 * worker. This step joins them on the GPU, over the compositor's frame only,
 * as composeTileSurface and createLandMask do.
 */
import type { ExportTileGpuSampler } from "./exportTileGpuSampler";
import type { ExportFieldSampleRequest } from "./mountainExportRenderer";
import {
  alignedCells,
  GPU_COPY_SRC,
  GPU_STORAGE,
  GPU_UNIFORM,
  TileComputeChain,
  uniformStruct,
} from "./tileComputeChain";

/** Fields the shader joins. */
const JOINED = ["ocean", "sourceNorm", "erosion", "globalElevation", "pool", "visualWater", "river", "biome", "solar"] as const;
/** Fields the helper takes as they are sampled. */
const COPIED = ["waterDistance", "siltDepth", "siltCreaseDepth", "coastSand"] as const;
const SLOTS = [...JOINED, ...COPIED] as const;
type JoinedField = (typeof JOINED)[number];
type CopiedField = (typeof COPIED)[number];

export interface TileTerrainGpuInput {
  frame: { x: number; y: number; width: number; height: number };
  /** The frame's samples; pools, visual water and the copied fields only on maps that have them. */
  fields: Record<Exclude<JoinedField, "pool" | "visualWater">, ExportFieldSampleRequest>
    & Partial<Record<"pool" | "visualWater" | CopiedField, ExportFieldSampleRequest>>;
  outputWidth: number;
  outputHeight: number;
  minElevationM: number;
  maxElevationM: number;
}

export interface TileTerrainGpuSurface extends Partial<Record<CopiedField, Float32Array<ArrayBuffer>>> {
  width: number;
  height: number;
  elevation: Float32Array<ArrayBuffer>;
  /** Biome in bits 0..7, the flags below, and the sunlight as a 16-bit fraction in bits 16..31. */
  cover: Uint32Array<ArrayBuffer>;
}

export const TILE_TERRAIN_OCEAN = 1 << 8;
export const TILE_TERRAIN_RIVER = 1 << 9;
/** Pools or other visual water cover more than a tenth of the pixel. */
export const TILE_TERRAIN_WATER = 1 << 10;

const INTEGERS = ["width", "height", "cells"] as const;
const FLOATS = ["minElevation", "elevationRange"] as const;
const WORKGROUP = 16;

const SHADER = /* wgsl */ `
struct Params {
${uniformStruct(INTEGERS, FLOATS)}
};
@group(0) @binding(0) var<storage, read_write> arena: array<f32>;
@group(0) @binding(1) var<storage, read> unusedA: array<u32>;
@group(0) @binding(2) var<storage, read> unusedB: array<u32>;
@group(0) @binding(3) var<storage, read_write> result: array<u32>;
@group(0) @binding(4) var<uniform> P: Params;

${SLOTS.map((slot, index) => `const ${slot}_ = ${index};`).join("\n")}

fn cell(slot: i32, index: i32) -> f32 { return arena[slot * P.cells + index]; }

@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn join(@builtin(global_invocation_id) id: vec3u) {
  if (i32(id.x) >= P.width || i32(id.y) >= P.height) { return; }
  let index = i32(id.y) * P.width + i32(id.x);
  let ocean = cell(ocean_, index) >= 0.5;
  let base = P.minElevation + clamp(cell(sourceNorm_, index), 0.0, 1.0) * P.elevationRange;
  let elevation = select(max(P.minElevation, base - cell(erosion_, index)), cell(globalElevation_, index), ocean);
  let water = max(cell(pool_, index), cell(visualWater_, index)) > 0.1;
  let solar = u32(clamp(floor(cell(solar_, index) * 65535.0 + 0.5), 0.0, 65535.0));
  result[index] = bitcast<u32>(elevation);
  result[P.cells + index] = (u32(cell(biome_, index) + 0.5) & 255u)
    | select(0u, ${TILE_TERRAIN_OCEAN}u, ocean)
    | select(0u, ${TILE_TERRAIN_RIVER}u, cell(river_, index) >= 0.5 && cell(river_, index) < 1.5)
    | select(0u, ${TILE_TERRAIN_WATER}u, water)
    | (solar << 16u);
}
`;

export class TileTerrainGpu extends TileComputeChain<"join"> {
  static async create(sampler: ExportTileGpuSampler): Promise<TileTerrainGpu> {
    return new TileTerrainGpu(sampler, await TileComputeChain.compile(sampler, SHADER, ["join"]));
  }

  /** Joins one tile's terrain. Throws when the GPU cannot. */
  async render(input: TileTerrainGpuInput): Promise<TileTerrainGpuSurface> {
    const { frame: { width, height }, fields } = input;
    const total = width * height;
    const cells = alignedCells(total);
    const copied = COPIED.filter(field => fields[field]);
    return this.run((2 + copied.length) * cells * 4, ({ encoder, readback, upload, owned }) => {
      const arena = this.arena(SLOTS.length * cells * 4);
      const result = this.keep("result", cells * 8, GPU_STORAGE | GPU_COPY_SRC);
      const offsetOf = (field: (typeof SLOTS)[number]): number => SLOTS.indexOf(field) * cells * 4;
      for (const field of ["pool", "visualWater"] as const) {
        if (!fields[field]) encoder.clearBuffer(arena, offsetOf(field), cells * 4);
      }
      const sampled = SLOTS.filter(field => fields[field]);
      const bindGroup = this.bindGroup([
        arena,
        upload(new Uint32Array(4), GPU_STORAGE),
        upload(new Uint32Array(4), GPU_STORAGE),
        result,
        upload(TileComputeChain.packUniforms([], [width, height, cells], [
          input.minElevationM, Math.max(1, input.maxElevationM - input.minElevationM),
        ]), GPU_UNIFORM),
        upload(new Uint32Array(8), GPU_UNIFORM),
      ]);
      const pass = encoder.beginComputePass();
      owned.push(...this.sampler.encodeSamples(
        pass, sampled.map(field => fields[field]!), input.outputWidth, input.outputHeight, arena, sampled.map(offsetOf),
      ));
      pass.setPipeline(this.pipelines.join);
      pass.setBindGroup(0, bindGroup, [0]);
      pass.dispatchWorkgroups(Math.ceil(width / WORKGROUP), Math.ceil(height / WORKGROUP));
      pass.end();
      encoder.copyBufferToBuffer(result, 0, readback, 0, cells * 8);
      copied.forEach((field, index) => {
        encoder.copyBufferToBuffer(arena, offsetOf(field), readback, (2 + index) * cells * 4, cells * 4);
      });
    }, (bytes) => {
      const floats = (index: number) => new Float32Array(bytes.slice(index * cells * 4, (index * cells + total) * 4));
      const surface: TileTerrainGpuSurface = {
        width,
        height,
        elevation: floats(0),
        cover: new Uint32Array(bytes.slice(cells * 4, (cells + total) * 4)),
      };
      copied.forEach((field, index) => { surface[field] = floats(2 + index); });
      return surface;
    });
  }
}
