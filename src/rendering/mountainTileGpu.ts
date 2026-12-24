/**
 * The mountain layer of a camera export tile on the GPU, as one WebGPU chain.
 *
 * The export worker's tile sampler already holds every global raster on the
 * GPU (exportTileGpuSampler.ts). This chain samples the mountain fields there
 * and keeps going: local terrain, face and support fields, edge distance,
 * pigment shadow, lighting, snow and its redistribution, then the material
 * shading. Only the shaded surface is read back, once per tile, for the stroke
 * painter on the tile helper.
 *
 * It reproduces shadeMountainMaterial (mountainIllustrationRenderer.ts) for
 * the straight-down view camera exports use, which stays the reference and the
 * fallback. Moving single passes instead did not pay: the lighting pass alone
 * reads 22 fields, and uploading them cost as much as its CPU loop.
 */
import { simplexPermutation } from "../core/noise";
import type { ExportTileGpuSampler } from "./exportTileGpuSampler";
import type { ExportFieldSampleRequest } from "./mountainExportRenderer";
import { resolveMountainMaterialStops, type MountainIllustrationOptions } from "./mountainIllustrationRenderer";
import { normalizeMountainSnowfallSettings } from "./mountainProjection";
import {
  alignedCells,
  GPU_COPY_SRC,
  GPU_STORAGE,
  GPU_UNIFORM,
  HASH01_WGSL,
  OP_STRIDE,
  TileComputeChain,
  uniformStruct,
} from "./tileComputeChain";

/** Mountain-region fields sampled from the global rasters. */
export type MountainTileRegionField =
  | "precipitation" | "temperature" | "solar" | "slope" | "biome" | "river" | "flow"
  | "roughness" | "windShelter" | "windLoading" | "slopeBreak"
  | "coverage" | "linework" | "patternSnow" | "patternWash" | "ink" | "ridgeInk" | "surface";
/** Terrain surface components, sampled over the whole tile rectangle. */
export type MountainTileSurfaceField = "ocean" | "sourceNorm" | "erosion" | "globalElevation" | "visualWater";

export interface MountainTileGpuInput {
  region: { x: number; y: number; width: number; height: number };
  tile: { x: number; y: number; width: number; height: number };
  regionFields: Record<MountainTileRegionField, ExportFieldSampleRequest>;
  surfaceFields: Record<Exclude<MountainTileSurfaceField, "visualWater">, ExportFieldSampleRequest>
    & { visualWater?: ExportFieldSampleRequest };
  outputWidth: number;
  outputHeight: number;
  minElevationM: number;
  maxElevationM: number;
  dxMeters: number;
  dyMeters: number;
  options: MountainIllustrationOptions;
}

/** The shaded surface, in the shape a tile helper receives it. */
export interface MountainTileGpuSurface {
  width: number;
  height: number;
  rgba: Uint8ClampedArray<ArrayBuffer>;
  /** Bits 0..7 linework clip, 8 visible surface, 9 source linework, 10 water. */
  flags: Uint32Array<ArrayBuffer>;
  /** Snow, then ink interior, as 16-bit fractions per pixel. */
  snowAndInterior: Uint16Array<ArrayBuffer>;
  naturalElevation: Float32Array<ArrayBuffer>;
}

export const MOUNTAIN_SURFACE_VISIBLE = 1 << 8;
export const MOUNTAIN_SURFACE_LINEWORK = 1 << 9;
export const MOUNTAIN_SURFACE_WATER = 1 << 10;

const REGION_FIELDS: readonly MountainTileRegionField[] = [
  "precipitation", "temperature", "solar", "slope", "biome", "river", "flow",
  "roughness", "windShelter", "windLoading", "slopeBreak",
  "coverage", "linework", "patternSnow", "patternWash", "ink", "ridgeInk", "surface",
];
const DERIVED_FIELDS = [
  "elevation", "normalized", "tpi", "sunFacing", "water",
  "blurA", "blurB", "face", "lighting", "relief", "footprint", "lineFootprint", "snowRidge", "snowline",
  "edge", "scratch", "tone", "snowMass", "capacity", "transfer",
] as const;
const SURFACE_FIELDS: readonly MountainTileSurfaceField[] =
  ["ocean", "sourceNorm", "erosion", "globalElevation", "visualWater"];
type Slot = MountainTileRegionField | (typeof DERIVED_FIELDS)[number];
const SLOTS: readonly Slot[] = [...REGION_FIELDS, ...DERIVED_FIELDS];
const slotOf = (slot: Slot): number => SLOTS.indexOf(slot);

const BLUR_CHUNK = 64;
/** Axis lookup sets: broad -/+, face -/+ and the two face-mesh lines, then the mesh weights. */
const AXIS_SETS = 6;
const AXIS_VALUES = AXIS_SETS * 3 + 1;

const VECTORS = ["rock0", "rock1", "rock2", "snow0", "snow1", "snow2", "green"] as const;
const INTEGERS = [
  "width", "height", "cells", "tileBase", "tileCells", "tileWidth", "tileHeight", "tileOffsetX", "tileOffsetY",
  "hasVisual", "worldX", "worldY", "stride", "seedSalt", "lightingMode", "hasGreen", "yTables",
] as const;
const FLOATS = [
  "minElevation", "elevationRange", "dx", "dy", "azimuthSin", "azimuthCos", "sunX", "sunY", "sunZ",
  "scale", "broadDenominatorX", "broadDenominatorY", "faceDenominatorX", "faceDenominatorY",
  "snowAmount", "snowDrift", "snowPersistence", "reliefScale", "washStrength", "washNoiseStrength", "washScale",
  "hillshade", "snowToneMidpoint", "edgeStart", "shadowX", "shadowY",
] as const;

const SHADER = /* wgsl */ `
struct Params {
${VECTORS.map((name) => `  ${name}: vec4f,`).join("\n")}
${uniformStruct(INTEGERS, FLOATS)}
};
// One blur pass: slots, half-width, axis (0 = along rows) and what the source is divided by.
struct Op { source: i32, target_: i32, radius: i32, axis: i32, divisor: f32 };
@group(0) @binding(0) var<storage, read_write> arena: array<f32>;
@group(0) @binding(1) var<storage, read> tables: array<f32>;
@group(0) @binding(2) var<storage, read> perm: array<u32>;
@group(0) @binding(3) var<storage, read_write> result: array<u32>;
@group(0) @binding(4) var<uniform> P: Params;
@group(0) @binding(5) var<uniform> op: Op;

${SLOTS.map((slot, index) => `const ${slot}_ = ${index};`).join("\n")}

fn clamp01(value: f32) -> f32 { return clamp(value, 0.0, 1.0); }
fn jsRound(value: f32) -> f32 { return floor(value + 0.5); }
fn at(slot: i32, x: i32, y: i32) -> f32 { return arena[slot * P.cells + y * P.width + x]; }
fn cell(slot: i32, index: i32) -> f32 { return arena[slot * P.cells + index]; }
fn put(slot: i32, index: i32, value: f32) { arena[slot * P.cells + index] = value; }
fn inside(id: vec3u) -> bool { return i32(id.x) < P.width && i32(id.y) < P.height; }

// mountainSnowStep.
fn snowStep(edge0: f32, edge1: f32, value: f32) -> f32 {
  let t = clamp01((value - edge0) / (edge1 - edge0));
  return t * t * (3.0 - 2.0 * t);
}

// sampleScalarField.
fn bilinear(slot: i32, x: f32, y: f32) -> f32 {
  let cx = clamp(x, 0.0, f32(P.width - 1));
  let cy = clamp(y, 0.0, f32(P.height - 1));
  let x0 = i32(floor(cx));
  let y0 = i32(floor(cy));
  let x1 = min(P.width - 1, x0 + 1);
  let y1 = min(P.height - 1, y0 + 1);
  let tx = cx - f32(x0);
  let ty = cy - f32(y0);
  let top = at(slot, x0, y0) * (1.0 - tx) + at(slot, x1, y0) * tx;
  let bottom = at(slot, x0, y1) * (1.0 - tx) + at(slot, x1, y1) * tx;
  return top * (1.0 - ty) + bottom * ty;
}

// createIllustrationAxisLookup tables, built in double precision on the CPU.
struct Axis { lower: i32, upper: i32, weight: f32 };
fn axisX(table: i32, x: i32) -> Axis {
  let base = (table * 3) * P.width + x;
  return Axis(i32(tables[base]), i32(tables[base + P.width]), tables[base + 2 * P.width]);
}
fn axisY(table: i32, y: i32) -> Axis {
  let base = P.yTables + (table * 3) * P.height + y;
  return Axis(i32(tables[base]), i32(tables[base + P.height]), tables[base + 2 * P.height]);
}
fn alongX(slot: i32, table: i32, x: i32, y: i32) -> f32 {
  let a = axisX(table, x);
  return at(slot, a.lower, y) * (1.0 - a.weight) + at(slot, a.upper, y) * a.weight;
}
fn alongY(slot: i32, table: i32, x: i32, y: i32) -> f32 {
  let a = axisY(table, y);
  return at(slot, x, a.lower) * (1.0 - a.weight) + at(slot, x, a.upper) * a.weight;
}
fn meshSample(slot: i32, a: Axis, b: Axis) -> f32 {
  let top = at(slot, a.lower, b.lower) * (1.0 - a.weight) + at(slot, a.upper, b.lower) * a.weight;
  let bottom = at(slot, a.lower, b.upper) * (1.0 - a.weight) + at(slot, a.upper, b.upper) * a.weight;
  return top * (1.0 - b.weight) + bottom * b.weight;
}

// composeTileSurface, at tile coordinates.
fn surfaceSample(field: i32, x: i32, y: i32) -> f32 {
  return arena[P.tileBase + field * P.tileCells + y * P.tileWidth + x];
}
fn terrainElevation(tileX: i32, tileY: i32) -> f32 {
  let x = clamp(tileX, 0, P.tileWidth - 1);
  let y = clamp(tileY, 0, P.tileHeight - 1);
  if (surfaceSample(0, x, y) >= 0.5) { return surfaceSample(3, x, y); }
  let base = P.minElevation + clamp01(surfaceSample(1, x, y)) * P.elevationRange;
  return max(P.minElevation, base - surfaceSample(2, x, y));
}

/** Terrain, water, the raw snowline and the byte rounding of the pattern rasters. */
@compute @workgroup_size(16, 16)
fn compose(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let x = i32(id.x);
  let y = i32(id.y);
  let i = y * P.width + x;
  let tx = x + P.tileOffsetX;
  let ty = y + P.tileOffsetY;
  let centre = terrainElevation(tx, ty);
  let nw = terrainElevation(tx - 1, ty - 1);
  let n = terrainElevation(tx, ty - 1);
  let ne = terrainElevation(tx + 1, ty - 1);
  let w = terrainElevation(tx - 1, ty);
  let e = terrainElevation(tx + 1, ty);
  let sw = terrainElevation(tx - 1, ty + 1);
  let s = terrainElevation(tx, ty + 1);
  let se = terrainElevation(tx + 1, ty + 1);
  let dzdx = ((ne - nw) + 2.0 * (e - w) + (se - sw)) / (8.0 * P.dx);
  let dzdy = ((sw - nw) + 2.0 * (s - n) + (se - ne)) / (8.0 * P.dy);
  let gradient = length(vec2f(dzdx, dzdy));
  // cos(aspect - sun azimuth), with aspect = atan2(dzdx, -dzdy).
  var facing = -P.azimuthCos;
  if (gradient > 0.0) { facing = (-dzdy * P.azimuthCos + dzdx * P.azimuthSin) / gradient; }
  put(elevation_, i, centre);
  let normalized = clamp01((centre - P.minElevation) / P.elevationRange);
  put(normalized_, i, normalized);
  put(tpi_, i, ((centre - nw) + (centre - n) + (centre - ne) + (centre - w)
    + (centre - e) + (centre - sw) + (centre - s) + (centre - se)) / 8.0);
  put(sunFacing_, i, max(0.0, facing));
  let biome = cell(biome_, i);
  let water = surfaceSample(0, tx, ty) >= 0.5 || cell(river_, i) > 0.0
    || (P.hasVisual == 1 && surfaceSample(4, tx, ty) >= 0.5) || biome == 6.0 || biome == 8.0;
  put(water_, i, select(0.0, 1.0, water));
  put(snowline_, i, select(
    snowStep(5.0, -8.0, cell(temperature_, i)) * 0.86 + snowStep(0.46, 0.86, normalized) * 0.14, 0.0, water));
  let coverage = jsRound(cell(coverage_, i));
  put(coverage_, i, coverage);
  put(linework_, i, jsRound(cell(linework_, i)));
  put(ink_, i, jsRound(cell(ink_, i)));
  put(ridgeInk_, i, jsRound(cell(ridgeInk_, i)));
  put(edge_, i, select(P.edgeStart, 0.0, coverage == 0.0));
  put(snowMass_, i, 0.0);
  put(capacity_, i, 0.0);
  put(tone_, i, 0.0);
}

// smoothMountainField, one axis. Each invocation slides its window over one
// short run of a line, relative to the run's first value.
fn blurRead(line: i32, position: i32, last: i32) -> f32 {
  let p = clamp(position, 0, last);
  return cell(op.source, select(p * P.width + line, line * P.width + p, op.axis == 0));
}
@compute @workgroup_size(16, 4)
fn blur(@builtin(global_invocation_id) id: vec3u) {
  let size = select(P.height, P.width, op.axis == 0);
  let line = i32(id.x);
  let start = i32(id.y) * ${BLUR_CHUNK};
  if (line >= select(P.width, P.height, op.axis == 0) || start >= size) { return; }
  let reference = blurRead(line, start, size - 1);
  var sum = 0.0;
  for (var k = -op.radius; k <= op.radius; k++) { sum += blurRead(line, start + k, size - 1) - reference; }
  let count = f32(2 * op.radius + 1);
  for (var p = start; p < min(size, start + ${BLUR_CHUNK}); p++) {
    put(op.target_, select(p * P.width + line, line * P.width + p, op.axis == 0),
      (reference + sum / count) / op.divisor);
    sum += blurRead(line, p + op.radius + 1, size - 1) - blurRead(line, p - op.radius, size - 1);
  }
}

// buildMountainFaces: blurA holds its broad field, blurB its regional field.
@compute @workgroup_size(16, 16)
fn faces(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let x = i32(id.x);
  let y = i32(id.y);
  let i = y * P.width + x;
  let u = tables[${AXIS_SETS * 3} * P.width + x];
  let v = tables[P.yTables + ${AXIS_SETS * 3} * P.height + y];
  let x0 = axisX(4, x);
  let x1 = axisX(5, x);
  let y0 = axisY(4, y);
  let y1 = axisY(5, y);
  let a = meshSample(surface_, x0, y0);
  let b = meshSample(surface_, x1, y0);
  let c = meshSample(surface_, x0, y1);
  let d = meshSample(surface_, x1, y1);
  var mesh: f32;
  if (a + d >= b + c) {
    if (u > v) { mesh = a * (1.0 - u) + b * (u - v) + d * v; }
    else { mesh = a * (1.0 - v) + c * (v - u) + d * u; }
  } else if (u + v < 1.0) { mesh = a * (1.0 - u - v) + b * u + c * v; }
  else { mesh = b * (1.0 - v) + c * (1.0 - u) + d * (u + v - 1.0); }
  let broad = cell(blurA_, i);
  let broadFace = broad * 0.68 + cell(blurB_, i) * 0.32;
  put(face_, i, broadFace + (cell(surface_, i) - broad) * 0.72 + (mesh - broadFace) * 0.20);
}

// The chamfer distance to uncovered cells. Its shortest path is a run along
// one axis plus a run along one diagonal, so sweeping rows, columns and both
// diagonals gives the CPU's two-pass result.
fn sweep(first: vec2i, step: vec2i, cost: f32) {
  var p = first;
  var carry = 1e9;
  while (p.x >= 0 && p.y >= 0 && p.x < P.width && p.y < P.height) {
    let i = p.y * P.width + p.x;
    carry = min(cell(edge_, i), carry + cost);
    put(edge_, i, carry);
    p += step;
  }
  carry = 1e9;
  p -= step;
  while (p.x >= 0 && p.y >= 0 && p.x < P.width && p.y < P.height) {
    let i = p.y * P.width + p.x;
    carry = min(cell(edge_, i), carry + cost);
    put(edge_, i, carry);
    p -= step;
  }
}
@compute @workgroup_size(64)
fn edgeRows(@builtin(global_invocation_id) id: vec3u) {
  if (i32(id.x) < P.height) { sweep(vec2i(0, i32(id.x)), vec2i(1, 0), 1.0); }
}
@compute @workgroup_size(64)
fn edgeColumns(@builtin(global_invocation_id) id: vec3u) {
  if (i32(id.x) < P.width) { sweep(vec2i(i32(id.x), 0), vec2i(0, 1), 1.0); }
}
@compute @workgroup_size(64)
fn edgeFalling(@builtin(global_invocation_id) id: vec3u) {
  let line = i32(id.x) - (P.height - 1);
  if (line < P.width) { sweep(vec2i(max(0, line), max(0, -line)), vec2i(1, 1), 1.4142135623730951); }
}
@compute @workgroup_size(64)
fn edgeRising(@builtin(global_invocation_id) id: vec3u) {
  let line = i32(id.x);
  if (line < P.width + P.height - 1) {
    sweep(vec2i(min(P.width - 1, line), max(0, line - (P.width - 1))), vec2i(-1, 1), 1.4142135623730951);
  }
}

// "lighting and initial snow". blurA holds the rib field, blurB the creases.
@compute @workgroup_size(16, 16)
fn light(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let x = i32(id.x);
  let y = i32(id.y);
  let i = y * P.width + x;
  if (cell(footprint_, i) == 0.0) { return; }
  let sun = vec3f(P.sunX, P.sunY, P.sunZ);
  let broad = -4.5 * vec2f(
    (alongX(lighting_, 1, x, y) - alongX(lighting_, 0, x, y)) / P.broadDenominatorX,
    (alongY(lighting_, 1, x, y) - alongY(lighting_, 0, x, y)) / P.broadDenominatorY);
  let broadLight = clamp01(dot(vec3f(broad, 1.0), sun) / sqrt(dot(broad, broad) + 1.0));
  let face = -5.5 * vec2f(
    (alongX(face_, 3, x, y) - alongX(face_, 2, x, y)) / P.faceDenominatorX,
    (alongY(face_, 3, x, y) - alongY(face_, 2, x, y)) / P.faceDenominatorY);
  let faceLight = clamp01(dot(vec3f(face, 1.0), sun) / sqrt(dot(face, face) + 1.0));
  let lit = clamp01(broadLight * 0.25 + faceLight * 0.75);
  let wash = cell(patternWash_, i);
  let surface = cell(surface_, i);
  let snowG = vec2f(
    alongX(surface_, 3, x, y) - alongX(surface_, 2, x, y),
    alongY(surface_, 3, x, y) - alongY(surface_, 2, x, y));
  let gradient = length(snowG);
  var tangent = vec2f(1.0, 0.0);
  if (gradient > 1e-5) { tangent = vec2f(-snowG.y, snowG.x) / gradient; }
  let reach = tangent * 12.0 * P.scale;
  let shoulder = ((bilinear(surface_, f32(x) + reach.x, f32(y) + reach.y) - surface)
    + (bilinear(surface_, f32(x) - reach.x, f32(y) - reach.y) - surface)) / 2.0;
  let gully = clamp01((shoulder + 8.0) / 70.0);
  let shelter = cell(windShelter_, i);
  let roughness = cell(roughness_, i);
  let slope = cell(slope_, i);
  let retention = 0.9 + clamp01((cell(precipitation_, i) - 450.0) / 1800.0) * 0.12;
  let baseSnow = cell(snowline_, i) * P.snowAmount * retention;
  let windLoad = clamp01(cell(windLoading_, i) + (P.snowDrift - 1.0) * 0.18 * shelter);
  let windRetention = clamp01(0.36 + windLoad * 0.56 + shelter * 0.1 * P.snowPersistence);
  let roughRetention = 1.0 + roughness * (0.08 + shelter * 0.04);
  let slopeRetention = 1.0 - snowStep(30.0, 64.0, slope) * 0.38;
  let direct = clamp01(0.35 + cell(sunFacing_, i) * sin(radians(slope)) * 0.65);
  let exposure = clamp01(direct * 0.65 + clamp01(cell(solar_, i)) * 0.35);
  let solarRetention = 1.0 - exposure * 0.16;
  let gullyRetention = 1.0 + gully * 0.18 + cell(slopeBreak_, i) * 0.08;
  let anchor = clamp01(cell(patternSnow_, i) * 0.18 + cell(snowRidge_, i) * 0.12);
  let drift = clamp01(0.94 + wash * 0.06);
  put(snowMass_, i, clamp01(baseSnow * windRetention * roughRetention * solarRetention * gullyRetention * drift
    + anchor * P.snowAmount * 0.12));
  put(capacity_, i, clamp01(min(1.0 - snowStep(38.0, 64.0, slope) * 0.88, slopeRetention)
    + roughness * 0.14 + shelter * 0.06));
  let plane = clamp01(0.23 + 0.7 * pow(lit, 1.18) + (faceLight - broadLight) * 0.18);
  let relief = tanh(clamp((surface - cell(relief_, i)) / P.reliefScale, -20.0, 20.0));
  let reliefTone = relief * (0.08 + clamp01((slope - 4.0) / 36.0) * 0.12);
  let ridgeTone = (cell(blurA_, i) - 0.22) * 0.2;
  let creaseTone = (cell(blurB_, i) - 0.12) * -0.12;
  put(tone_, i, clamp01(plane + reliefTone + ridgeTone + creaseTone + wash * P.washStrength * 0.2));
}

// Snow redistribution, one receiver step as two dispatches: every donor first
// decides from the same state, then each cell collects from its neighbours.
const D8 = array<vec2i, 8>(vec2i(0, -1), vec2i(1, -1), vec2i(1, 0), vec2i(1, 1),
  vec2i(0, 1), vec2i(-1, 1), vec2i(-1, 0), vec2i(-1, -1));
@compute @workgroup_size(16, 16)
fn donate(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let i = i32(id.y) * P.width + i32(id.x);
  let mass = cell(snowMass_, i);
  let excess = mass - cell(capacity_, i);
  var moved = 0.0;
  let direction = i32(cell(flow_, i));
  if (excess > 0.01 && direction >= 0 && direction < 8) {
    let next = vec2i(id.xy) + D8[direction];
    if (next.x >= 0 && next.y >= 0 && next.x < P.width && next.y < P.height) {
      let receiver = next.y * P.width + next.x;
      let cold = cell(snowline_, receiver);
      if (cell(footprint_, receiver) >= 0.02 && cell(water_, receiver) == 0.0
        && cell(elevation_, receiver) < cell(elevation_, i) && cold >= 0.12) {
        moved = min(excess * 0.72 * clamp01(0.25 + cold * 0.75), mass * 0.72);
      }
    }
  }
  put(transfer_, i, max(0.0, moved));
}
@compute @workgroup_size(16, 16)
fn collect(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let p = vec2i(id.xy);
  let i = p.y * P.width + p.x;
  var mass = cell(snowMass_, i) - cell(transfer_, i);
  for (var direction = 0; direction < 8; direction++) {
    let from_ = p - D8[direction];
    if (from_.x < 0 || from_.y < 0 || from_.x >= P.width || from_.y >= P.height) { continue; }
    let donor = from_.y * P.width + from_.x;
    let moved = cell(transfer_, donor);
    if (moved > 0.0 && i32(cell(flow_, donor)) == direction) { mass += moved; }
  }
  put(snowMass_, i, mass);
}

// Noise, as in the shared WebGL shaders (vegetationFieldGl.ts).
${HASH01_WGSL}
const GRAD3 = array<vec2f, 12>(
  vec2f(1.0, 1.0), vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(-1.0, -1.0),
  vec2f(1.0, 0.0), vec2f(-1.0, 0.0), vec2f(1.0, 0.0), vec2f(-1.0, 0.0),
  vec2f(0.0, 1.0), vec2f(0.0, -1.0), vec2f(0.0, 1.0), vec2f(0.0, -1.0));
fn permAt(row: i32, index: i32) -> i32 { return i32(perm[row * 256 + (index & 255)]); }
fn simplexCorner(row: i32, index: i32, p: vec2f) -> f32 {
  var t = 0.5 - p.x * p.x - p.y * p.y;
  if (t < 0.0) { return 0.0; }
  t *= t;
  return t * t * dot(GRAD3[permAt(row, index) % 12], p);
}
fn noise2D(row: i32, p: vec2f) -> f32 {
  let F2 = 0.36602540378443865;
  let G2 = 0.21132486540518713;
  let s = (p.x + p.y) * F2;
  let fi = floor(p.x + s);
  let fj = floor(p.y + s);
  let t = (fi + fj) * G2;
  let p0 = vec2f(p.x - (fi - t), p.y - (fj - t));
  let i1 = select(0, 1, p0.x > p0.y);
  let j1 = 1 - i1;
  let p1 = vec2f(p0.x - f32(i1) + G2, p0.y - f32(j1) + G2);
  let p2 = vec2f(p0.x - 1.0 + 2.0 * G2, p0.y - 1.0 + 2.0 * G2);
  let ii = i32(fi) & 255;
  let jj = i32(fj) & 255;
  return 70.0 * (simplexCorner(row, ii + permAt(row, jj), p0)
    + simplexCorner(row, ii + i1 + permAt(row, jj + j1), p1)
    + simplexCorner(row, ii + 1 + permAt(row, jj + 1), p2));
}
fn fbm(row: i32, start: vec2f, octaves: i32, lacunarity: f32, gain: f32) -> f32 {
  var total = 0.0;
  var amplitude = gain;
  var p = start;
  for (var octave = 0; octave < octaves; octave++) {
    total += amplitude * noise2D(row, p);
    p = vec2f((p.x * 0.8 - p.y * 0.6) * lacunarity, (p.x * 0.6 + p.y * 0.8) * lacunarity);
    amplitude *= gain;
  }
  return total;
}
fn domainWarp(row: i32, p: vec2f, strength: f32) -> vec2f {
  return vec2f(p.x + noise2D(row, p) * strength, p.y + noise2D(row, vec2f(p.x + 5.2, p.y + 1.3)) * strength);
}

fn filterGradient(value: f32, grain: f32) -> f32 {
  return clamp01(value + grain * 0.22 * (4.0 * value * (1.0 - value)));
}
fn filterSignedGradient(value: f32, grain: f32) -> f32 {
  return clamp(value + grain * 0.22 * (1.0 - value * value), -1.0, 1.0);
}
fn luminance(color: vec3f) -> f32 { return color.r * 0.299 + color.g * 0.587 + color.b * 0.114; }
fn baseGreenAmount(slope: f32, height: f32, tpi: f32) -> f32 {
  let flatness = 1.0 - snowStep(6.0, 16.0, slope);
  let ridge = clamp(tpi / 60.0, -1.0, 1.0);
  return (flatness * 0.6 + max(0.0, -ridge) * 0.15) * (1.0 - snowStep(0.55, 0.85, height));
}
// tintMountainLand.
fn tintLand(base: vec3f, slope: f32, height: f32, tpi: f32, insolation: f32, noise: f32) -> vec3f {
  let steep = snowStep(28.0, 45.0, slope);
  let highness = snowStep(0.5, 1.0, height);
  let ridge = clamp(tpi / 60.0, -1.0, 1.0);
  var color = base;
  let greenGain = clamp(luminance(base) / max(1.0, luminance(P.green.rgb)), 0.5, 1.6);
  let greenAmount = clamp01(baseGreenAmount(slope, height, tpi) * (1.0 + noise * 0.35));
  color += (P.green.rgb * greenGain - color) * greenAmount;
  let coolAmount = min(1.0, steep * 0.35 + highness * 0.22);
  color += (luminance(color) * vec3f(0.94, 1.0, 1.1) - color) * coolAmount;
  let warmth = (insolation - 0.5) * 2.0;
  let value = 1.0 + ridge * 0.08 + noise * 0.08;
  color *= value * vec3f(1.0 + warmth * 0.08 + noise * 0.03, 1.0 + warmth * 0.03, 1.0 - warmth * 0.08 - noise * 0.03);
  return clamp(color, vec3f(0.0), vec3f(255.0));
}
fn stylize(value: f32) -> f32 {
  if (P.lightingMode == 2) { return select(0.24, 0.84, value >= 0.5); }
  if (P.lightingMode == 3) { return select(select(0.0, 0.5, value >= 0.30), 1.0, value >= 0.62); }
  return value;
}

// renderMountainPatternShadow for one cell.
fn pigmentShadow(x: i32, y: i32, i: i32) -> f32 {
  if (cell(linework_, i) == 0.0) { return 0.0; }
  let taps = array<vec3f, 5>(vec3f(0.0, 0.0, 0.4), vec3f(-1.0, 0.0, 0.15), vec3f(1.0, 0.0, 0.15),
    vec3f(0.0, -1.0, 0.15), vec3f(0.0, 1.0, 0.15));
  let source = vec2f(f32(x) - P.shadowX, f32(y) - P.shadowY);
  var shadow = 0.0;
  for (var tap = 0; tap < 5; tap++) {
    let p = source + taps[tap].xy * P.scale;
    if (p.x < 0.0 || p.y < 0.0 || p.x > f32(P.width - 1) || p.y > f32(P.height - 1)) { continue; }
    shadow += bilinear(ink_, p.x, p.y) / 255.0 * taps[tap].z;
  }
  let wash = cell(patternWash_, i);
  let upstream = bilinear(patternWash_, source.x, source.y);
  return clamp01((shadow * 0.25 + max(0.0, upstream - wash) * 0.12) * (0.9 + wash * 0.15));
}

/** The straight-down projection and "material shading", into the readback layout. */
@compute @workgroup_size(16, 16)
fn material(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let x = i32(id.x);
  let y = i32(id.y);
  let i = y * P.width + x;
  let isWater = cell(water_, i) != 0.0;
  var flags = select(0u, ${MOUNTAIN_SURFACE_LINEWORK}u, cell(linework_, i) != 0.0)
    | select(0u, ${MOUNTAIN_SURFACE_WATER}u, isWater);
  let coverage = cell(footprint_, i);
  let lineCoverage = cell(lineFootprint_, i);
  if (isWater || (coverage < 0.02 && lineCoverage < 0.02)) {
    result[i] = 0u;
    result[P.cells + i] = flags;
    result[2 * P.cells + i] = 0u;
    return;
  }
  flags |= ${MOUNTAIN_SURFACE_VISIBLE}u | u32(jsRound(clamp01(lineCoverage) * 255.0));
  result[P.cells + i] = flags;
  let alphaByte = select(0.0, jsRound(pow(clamp01(coverage), 1.42) * 255.0), coverage >= 0.02);
  if (coverage < 0.02) {
    result[i] = 0u;
    result[2 * P.cells + i] = 0u;
    return;
  }
  let snowEdge = clamp01((cell(snowMass_, i) - 0.1) / 0.24);
  let snowBase = snowEdge * snowEdge * (3.0 - 2.0 * snowEdge);
  if (alphaByte == 0.0) {
    result[i] = 0u;
    result[2 * P.cells + i] = pack2x16unorm(vec2f(snowBase, 0.0));
    return;
  }
  let slope = cell(slope_, i);
  let height = cell(normalized_, i);
  let tpi = select(0.0, cell(tpi_, i), P.hasGreen == 1);
  let world = vec2i(x + P.worldX, y + P.worldY);
  let scaled = vec2f(world) / P.scale;
  let coarse = clamp01(0.5 + fbm(0, scaled / 2.6, 3, 1.9, 0.56) * 0.5);
  let fine = hash01(u32(world.y) * u32(P.stride) + u32(world.x), P.seedSalt);
  let grain = (coarse * 0.48 + fine * 0.52) * 2.0 - 1.0;
  let washNoise = clamp01(0.5 + fbm(1, domainWarp(1, scaled / P.washScale, 0.38), 3, 1.9, 0.55) * 0.5) * 2.0 - 1.0;
  let noise = filterSignedGradient(washNoise, grain);
  let tone = filterGradient(clamp01(cell(tone_, i) + noise * P.washNoiseStrength * 0.26), grain * 0.4);
  let contrast = 1.0 - P.hillshade * (1.0 - stylize(clamp01(0.5 + (tone - 0.5) * 1.32)));
  let patchCoarse = domainWarp(2, scaled / 24.0, 0.6);
  let patchFine = domainWarp(2, scaled / (24.0 * 0.42), 0.35);
  let patchNoise = clamp01(0.5 + (fbm(2, patchCoarse, 3, 1.95, 0.56) * 0.68 + fbm(2, patchFine, 2, 1.9, 0.5) * 0.32) * 0.5);
  let roughEdge = ((patchNoise - 0.5) * 0.38 + grain * 0.08) * 2.0 * snowBase * (1.0 - snowBase);
  let snow = clamp01((snowBase + roughEdge - 0.28) / 0.3);
  let darkHalf = contrast < 0.5;
  let t = select((contrast - 0.5) * 2.0, contrast * 2.0, darkHalf);
  var snowTone: f32;
  if (darkHalf) { snowTone = 0.02 + pow(max(0.0, contrast), 1.35) * 0.9; }
  else { snowTone = P.snowToneMidpoint + pow((contrast - 0.5) * 2.0, 0.82) * (1.0 - P.snowToneMidpoint); }
  let snowDark = snowTone < 0.5;
  let snowT = select((snowTone - 0.5) * 2.0, snowTone * 2.0, snowDark);
  let surfaceShadow = P.hillshade * clamp01(pigmentShadow(x, y, i) * 0.25 * 3.2);
  var rock = select(P.rock1.rgb * (1.0 - t) + P.rock2.rgb * t, P.rock0.rgb * (1.0 - t) + P.rock1.rgb * t, darkHalf);
  if (P.hasGreen == 1 && snow < 1.0) { rock = tintLand(rock, slope, height, tpi, cell(solar_, i), noise); }
  let ice = select(P.snow1.rgb * (1.0 - snowT) + P.snow2.rgb * snowT,
    P.snow0.rgb * (1.0 - snowT) + P.snow1.rgb * snowT, snowDark);
  let color = clamp(round((rock * (1.0 - snow) + ice * snow) * (1.0 - surfaceShadow * 0.42)), vec3f(0.0), vec3f(255.0));
  let edge = cell(edge_, i);
  let groundBreakup = clamp01((slope - 3.0) / 26.0 + (height - 0.26) * 0.24);
  let edgeAlpha = clamp01(edge / (6.0 * P.scale) + (patchNoise - 0.5) * (0.12 + groundBreakup * 0.08));
  let biome = i32(cell(biome_, i));
  var grass = 0.0;
  if (P.hasGreen == 1 && ((biome >= 1 && biome <= 5) || biome == 20)) {
    grass = snowStep(0.35, 0.65, baseGreenAmount(slope, height, tpi) / 0.6) * (1.0 - snow);
  }
  let alpha = clamp(jsRound(filterGradient(alphaByte / 255.0 * edgeAlpha, grain) * (1.0 - grass) * 255.0), 0.0, 255.0);
  result[i] = u32(color.r) | (u32(color.g) << 8u) | (u32(color.b) << 16u) | (u32(alpha) << 24u);
  result[2 * P.cells + i] = pack2x16unorm(vec2f(snowBase, clamp01(edge / (28.0 * P.scale))));
}
`;

const ENTRY_POINTS = [
  "compose", "blur", "faces", "edgeRows", "edgeColumns", "edgeFalling", "edgeRising", "light", "donate", "collect", "material",
] as const;
type EntryPoint = (typeof ENTRY_POINTS)[number];

interface BlurOp {
  source: Slot;
  target: Slot;
  radius: number;
  /** Byte rasters are blurred as fractions. */
  divisor?: number;
}

/** createIllustrationAxisLookup, appended to `into` as lower, upper and weight rows. */
function writeAxisSet(into: Float32Array, set: number, length: number, coordinateAt: (index: number) => number): void {
  const base = set * 3 * length;
  for (let index = 0; index < length; index++) {
    const coordinate = Math.max(0, Math.min(length - 1, coordinateAt(index)));
    const lower = Math.floor(coordinate);
    into[base + index] = lower;
    into[base + length + index] = Math.min(length - 1, lower + 1);
    into[base + length * 2 + index] = coordinate - lower;
  }
}

function axisTables(length: number, offset: number, scale: number): Float32Array {
  const tables = new Float32Array(length * AXIS_VALUES);
  [-14, 14, -4, 4].forEach((radius, set) => writeAxisSet(tables, set, length, index => index + radius * scale));
  const spacing = 10 * scale;
  const line = (index: number) => Math.floor((index + offset) / spacing) * spacing;
  writeAxisSet(tables, 4, length, index => line(index) - offset);
  writeAxisSet(tables, 5, length, index => line(index) + spacing - offset);
  for (let index = 0; index < length; index++) {
    tables[AXIS_SETS * 3 * length + index] = (index + offset - line(index)) / spacing;
  }
  return tables;
}

export class MountainTileGpu extends TileComputeChain<EntryPoint> {
  static async create(sampler: ExportTileGpuSampler): Promise<MountainTileGpu> {
    return new MountainTileGpu(sampler, await TileComputeChain.compile(sampler, SHADER, ENTRY_POINTS));
  }

  /** Shades one tile's mountain surface. Throws when the GPU cannot; the caller then uses the CPU path. */
  async shade(input: MountainTileGpuInput): Promise<MountainTileGpuSurface> {
    const { region, tile, options } = input;
    const { width, height } = region;
    const cells = alignedCells(width * height);
    const tileCells = alignedCells(tile.width * tile.height);
    const tileBase = SLOTS.length * cells;
    const arenaBytes = (tileBase + SURFACE_FIELDS.length * tileCells) * 4;
    return this.run(cells * 16, ({ encoder, readback, upload, owned }) => {
      const arena = this.arena(arenaBytes);
      const result = this.keep("result", cells * 12, GPU_STORAGE | GPU_COPY_SRC);

      const xTables = axisTables(width, region.x, Math.max(0.25, options.scale));
      const yTables = axisTables(height, region.y, Math.max(0.25, options.scale));
      const tables = new Float32Array(xTables.length + yTables.length);
      tables.set(xTables);
      tables.set(yTables, xTables.length);
      const permutations = new Uint32Array(256 * 3);
      [3221, 1403, 1801].forEach((salt, row) => permutations.set(simplexPermutation(options.seed + salt), row * 256));

      const { ops, steps } = this.plan(options);
      const opData = new ArrayBuffer(Math.max(1, ops.length * 2) * OP_STRIDE);
      ops.forEach(({ source, target, radius, divisor }, index) => {
        [0, 1].forEach((axis) => {
          const base = (index * 2 + axis) * OP_STRIDE;
          new Int32Array(opData, base, 4).set([
            axis === 0 ? slotOf(source) : slotOf("scratch"),
            axis === 0 ? slotOf("scratch") : slotOf(target),
            // smoothMountainField's window.
            Math.max(1, Math.ceil(radius)),
            axis,
          ]);
          new Float32Array(opData, base + 16, 1)[0] = axis === 0 ? divisor ?? 1 : 1;
        });
      });
      const bindGroup = this.bindGroup([
        arena, upload(tables, GPU_STORAGE), upload(permutations, GPU_STORAGE), result,
        upload(this.params(input, cells, tileBase, tileCells, xTables.length), GPU_UNIFORM),
        upload(opData, GPU_UNIFORM),
      ]);

      const requests: ExportFieldSampleRequest[] = [];
      const offsets: number[] = [];
      for (const field of REGION_FIELDS) {
        requests.push(input.regionFields[field]);
        offsets.push(slotOf(field) * cells * 4);
      }
      SURFACE_FIELDS.forEach((field, index) => {
        const request = input.surfaceFields[field];
        if (!request) return;
        requests.push(request);
        offsets.push((tileBase + index * tileCells) * 4);
      });

      const pass = encoder.beginComputePass();
      owned.push(...this.sampler.encodeSamples(pass, requests, input.outputWidth, input.outputHeight, arena, offsets));
      const grid = [Math.ceil(width / 16), Math.ceil(height / 16)] as const;
      for (const step of steps) {
        if (typeof step === "number") {
          pass.setPipeline(this.pipelines.blur);
          pass.setBindGroup(0, bindGroup, [step * 2 * OP_STRIDE]);
          pass.dispatchWorkgroups(Math.ceil(height / 16), Math.ceil(width / BLUR_CHUNK / 4));
          pass.setBindGroup(0, bindGroup, [(step * 2 + 1) * OP_STRIDE]);
          pass.dispatchWorkgroups(Math.ceil(width / 16), Math.ceil(height / BLUR_CHUNK / 4));
          continue;
        }
        pass.setPipeline(this.pipelines[step]);
        pass.setBindGroup(0, bindGroup, [0]);
        if (step === "edgeRows") pass.dispatchWorkgroups(Math.ceil(height / 64));
        else if (step === "edgeColumns") pass.dispatchWorkgroups(Math.ceil(width / 64));
        else if (step === "edgeFalling" || step === "edgeRising") {
          pass.dispatchWorkgroups(Math.ceil((width + height - 1) / 64));
        } else pass.dispatchWorkgroups(grid[0], grid[1]);
      }
      pass.end();
      encoder.copyBufferToBuffer(result, 0, readback, 0, cells * 12);
      encoder.copyBufferToBuffer(arena, slotOf("surface") * cells * 4, readback, cells * 12, cells * 4);
    }, (range) => {
      const total = width * height;
      const slice = (index: number) => range.slice(index * cells * 4, (index * cells + total) * 4);
      return {
        width,
        height,
        rgba: new Uint8ClampedArray(slice(0)),
        flags: new Uint32Array(slice(1)),
        snowAndInterior: new Uint16Array(slice(2)),
        naturalElevation: new Float32Array(slice(3)),
      };
    });
  }

  /** The blurs and the dispatch order; a number runs that blur. */
  private plan(options: MountainIllustrationOptions): { ops: BlurOp[]; steps: Array<EntryPoint | number> } {
    const scale = Math.max(0.25, options.scale);
    const ops: BlurOp[] = [];
    const blur = (source: Slot, target: Slot, radius: number, divisor?: number): number =>
      ops.push({ source, target, radius, divisor }) - 1;
    const steps: Array<EntryPoint | number> = [
      "compose",
      // buildMountainFaces' own fields, released once the faces are built.
      blur("surface", "blurA", 5 * scale),
      blur("surface", "blurB", 14 * scale),
      "faces",
      blur("face", "lighting", 3.5 * scale),
      blur("surface", "relief", 13 * scale),
      blur("ridgeInk", "blurA", 3 * scale, 255),
      blur("ink", "blurB", 4.5 * scale, 255),
      blur("coverage", "footprint", scale, 255),
      blur("linework", "lineFootprint", scale, 255),
      blur("ridgeInk", "snowRidge", 5.5 * scale, 255),
      blur("snowline", "snowline", Math.max(1.25, 2.5 * scale)),
      "edgeRows", "edgeColumns", "edgeFalling", "edgeRising",
      "light",
    ];
    for (let step = 0; step < this.snowfall(options).redistributionSteps; step++) steps.push("donate", "collect");
    steps.push("material");
    return { ops, steps };
  }

  private snowfall(options: MountainIllustrationOptions) {
    return normalizeMountainSnowfallSettings(
      options.snowfallAmount,
      options.snowfallDrift,
      options.snowfallPersistence,
      options.snowRedistributionSteps,
    );
  }

  private params(
    input: MountainTileGpuInput, cells: number, tileBase: number, tileCells: number, yTables: number,
  ): ArrayBuffer {
    const { region, tile, options, dxMeters, dyMeters } = input;
    const scale = Math.max(0.25, options.scale);
    const snowfall = this.snowfall(options);
    const { rockStops, snowStops, snowToneAtMidpoint } = resolveMountainMaterialStops(options);
    const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
    const azimuth = options.sunAzimuthDeg * Math.PI / 180;
    const altitude = options.sunAltitudeDeg * Math.PI / 180;
    const range = input.maxElevationM - input.minElevationM;
    const vectors: Record<(typeof VECTORS)[number], readonly number[]> = {
      rock0: rockStops[0], rock1: rockStops[1], rock2: rockStops[2],
      snow0: snowStops[0], snow1: snowStops[1], snow2: snowStops[2],
      green: options.landGreenColor ?? [0, 0, 0],
    };
    const integers: Record<(typeof INTEGERS)[number], number> = {
      width: region.width, height: region.height, cells, tileBase, tileCells,
      tileWidth: tile.width, tileHeight: tile.height,
      tileOffsetX: region.x - tile.x, tileOffsetY: region.y - tile.y,
      hasVisual: input.surfaceFields.visualWater ? 1 : 0,
      worldX: options.offsetX, worldY: options.offsetY,
      stride: options.stride | 0,
      seedSalt: (options.seed + 3379) | 0,
      lightingMode: options.lightingMode === "two-tone" ? 2 : options.lightingMode === "three-tone" ? 3 : 1,
      hasGreen: options.landGreenColor ? 1 : 0,
      yTables,
    };
    const floats: Record<(typeof FLOATS)[number], number> = {
      minElevation: input.minElevationM,
      elevationRange: Math.max(1, range),
      dx: dxMeters, dy: dyMeters,
      azimuthSin: Math.sin(azimuth), azimuthCos: Math.cos(azimuth),
      sunX: Math.sin(azimuth) * Math.cos(altitude),
      sunY: -Math.cos(azimuth) * Math.cos(altitude),
      sunZ: Math.sin(altitude),
      scale,
      broadDenominatorX: 28 * scale * dxMeters, broadDenominatorY: 28 * scale * dyMeters,
      faceDenominatorX: 8 * scale * dxMeters, faceDenominatorY: 8 * scale * dyMeters,
      snowAmount: snowfall.amount, snowDrift: snowfall.drift, snowPersistence: snowfall.persistence,
      reliefScale: Math.max(60, Math.min(360, range * 0.045)),
      washStrength: options.washStrength ?? 0.24,
      washNoiseStrength: options.washNoiseStrength ?? 0.45,
      washScale: 140 / Math.max(0.25, options.washNoiseScale ?? 1),
      hillshade: clamp01(options.hillshadeStrength ?? 1),
      snowToneMidpoint: snowToneAtMidpoint,
      edgeStart: 32 * scale,
      shadowX: -Math.sin(azimuth) * 2.2 * options.scale, shadowY: Math.cos(azimuth) * 2.2 * options.scale,
    };
    return TileComputeChain.packUniforms(
      VECTORS.map(name => vectors[name]), INTEGERS.map(name => integers[name]), FLOATS.map(name => floats[name]),
    );
  }
}
