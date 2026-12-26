/**
 * The water overlay of an export tile on the GPU, as one WebGPU chain on the
 * tile sampler's device (exportTileGpuSampler.ts).
 *
 * It reproduces renderWaterOverlay (waterRenderer.ts), the reference and the
 * fallback, for what the vegetation layer's compositor reads: water, pools,
 * tone, outline, inland contours and ocean turbulence. The distance
 * transforms, the shoreline curve and the connected bodies are exact, not
 * approximations. Deep-ocean waves are placed one after another, so they stay
 * on the CPU (paintDeepOceanWaves); they get the distance field and the
 * open-sea clip they follow.
 */
import type { ExportFieldSampleRequest } from "./mountainExportRenderer";
import type { ExportTileGpuSampler } from "./exportTileGpuSampler";
import {
  alignedCells,
  GPU_COPY_DST,
  GPU_COPY_SRC,
  GPU_INDIRECT,
  GPU_STORAGE,
  GPU_UNIFORM,
  HASH01_WGSL,
  OP_STRIDE,
  TileComputeChain,
  TileComputeError,
  uniformStruct,
} from "./tileComputeChain";
import { hash01 } from "./cartographicStrokeRenderer";
import { COAST_LACE, resolveWaterTileSettings, type RiverSpline, type WaterRendererOptions } from "./waterRenderer";

export type WaterTileField = "ocean" | "river" | "area" | "biome" | "pool" | "lake" | "open" | "coast";
export type WaterTileRect = { x: number; y: number; width: number; height: number };

export interface WaterTileGpuInput {
  /** The frame the water is built on, in output pixels. */
  frame: WaterTileRect;
  /** The part of it the compositor reads. */
  crop: WaterTileRect;
  /** Sampled over `frame`; a missing field reads as zero. */
  fields: Record<Exclude<WaterTileField, "pool" | "lake">, ExportFieldSampleRequest>
    & { pool?: ExportFieldSampleRequest; lake?: ExportFieldSampleRequest };
  /** In frame pixels. */
  riverSplines: readonly RiverSpline[];
  outputWidth: number;
  outputHeight: number;
  dxMeters: number;
  dyMeters: number;
  options: WaterRendererOptions;
  /** The tile keeps no ocean, so its waves are not needed. */
  skipWaves: boolean;
}

export interface WaterTileGpuSurface {
  /** Size of the cropped surface. */
  width: number;
  height: number;
  /** Water, pool priority, tone and outline per pixel. */
  body: Uint8Array<ArrayBuffer>;
  /** Turbulence, inland contour alpha, its tone and zero per pixel. */
  marks: Uint8Array<ArrayBuffer>;
  /** Over the whole frame: the coast distance waves follow, as -1 - distance outside their clip. */
  waveDistance?: Float32Array<ArrayBuffer>;
}

const INPUTS: readonly WaterTileField[] = ["ocean", "river", "area", "biome", "pool", "lake", "open", "coast"];
const SLOTS = [
  ...INPUTS,
  "flags", "fill", "tone", "oceanCov", "water", "shore",
  "tmpA", "tmpB", "tmpC",
  "toPool", "toLand", "toOcean", "poolFit", "ridge", "coastD", "eff", "flow",
] as const;
type Slot = (typeof SLOTS)[number];
/** Shoreline points live in slots that are filled only after the shoreline is done. */
const POINT_SLOTS: Record<string, Slot> = {
  idH: "toLand", idV: "toOcean", px: "poolFit", py: "ridge", qx: "tmpA", qy: "tmpB",
  next: "flow", prev: "coastD", move: "eff",
};
const slotOf = (slot: Slot): number => SLOTS.indexOf(slot);

const BLUR_CHUNK = 64;
const RIPPLE_SUPPORTS = [1, 2, 4, 8, 16];
const INTEGERS = [
  "width", "height", "cells", "cropX", "cropY", "cropWidth", "cropHeight", "cropCells",
  "offsetX", "offsetY", "segments", "segmentBase", "minOceanCells",
  "bankStride", "contourOffsetX", "contourOffsetY", "contourStride", "seed", "contourSeed",
  "ring", "contours", "turbulence", "waves", "ridgeRadius", "coastRippleCount", "coastalFoam",
] as const;
const FLOATS = [
  "threshold", "bridgeGap", "band", "inlandScale", "foamScale", "lakeFullDepth", "flowClearance",
  "ringHalf", "ringOpacity", "ringNoise", "washPixels",
  "bathyTerraces", "bathyContours", "oceanGrain",
  "cScale", "halfWidth", "thinInk", "targetDepth", "mouthClearance", "poolSegment", "riverSegment",
  "densityShift", "poolFirst", "poolSpacing", "tooth", "fullPoolDepth", "minPoolFirst", "minPoolSpacing",
  "twinBank", "minCentre", "contourOpacity",
  "alongPeriod", "acrossPeriod", "turbulenceStrength",
  "angleBase", "angleX", "angleY", "angleXY", "openStart", "openEnd",
] as const;

const SHADER = /* wgsl */ `
struct Params {
${uniformStruct(INTEGERS, FLOATS)}
};
struct Op { source: i32, target_: i32, radius: i32, axis: i32, mode: i32 };
@group(0) @binding(0) var<storage, read_write> arena: array<f32>;
// Bank noise columns and rows, then river segments of eight values.
@group(0) @binding(1) var<storage, read> tables: array<f32>;
@group(0) @binding(2) var<storage, read> unused: array<u32>;
@group(0) @binding(3) var<storage, read_write> result: array<u32>;
@group(0) @binding(4) var<uniform> P: Params;
@group(0) @binding(5) var<uniform> op: Op;
// Two values per cell, then the shoreline point count and its dispatch size.
@group(0) @binding(6) var<storage, read_write> atoms: array<atomic<u32>>;

${SLOTS.map((slot, index) => `const ${slot}_ = ${index};`).join("\n")}
${Object.entries(POINT_SLOTS).map(([name, slot]) => `const ${name}_ = ${slot}_;`).join("\n")}
const NONE = 0xffffffffu;
const UNREACHED = 1e6;
// Bits of the flags slot.
const OCEAN = 1u;
const RIVER = 2u;
const FALLBACK = 4u;
const DETAIL = 8u;
const POOL = 16u;
const BANK = 32u;
const CLEAN = 64u;

fn clamp01(value: f32) -> f32 { return clamp(value, 0.0, 1.0); }
fn jsRound(value: f32) -> f32 { return floor(value + 0.5); }
fn cell(slot: i32, index: i32) -> f32 { return arena[slot * P.cells + index]; }
fn put(slot: i32, index: i32, value: f32) { arena[slot * P.cells + index] = value; }
fn at(slot: i32, x: i32, y: i32) -> f32 { return cell(slot, y * P.width + x); }
fn atClamped(slot: i32, x: i32, y: i32) -> f32 {
  return at(slot, clamp(x, 0, P.width - 1), clamp(y, 0, P.height - 1));
}
fn flagsAt(index: i32) -> u32 { return u32(cell(flags_, index)); }
fn has(index: i32, bit: u32) -> bool { return (flagsAt(index) & bit) != 0u; }
fn inside(id: vec3u) -> bool { return i32(id.x) < P.width && i32(id.y) < P.height; }
fn smoothStep(edge0: f32, edge1: f32, value: f32) -> f32 {
  let t = clamp01((value - edge0) / max(1e-6, edge1 - edge0));
  return t * t * (3.0 - 2.0 * t);
}
${HASH01_WGSL}
// sampleWetlandValueNoise.
fn valueCorner(x: i32, y: i32, seed: i32, salt: i32) -> f32 {
  return hash01(bitcast<u32>((x * 374761393) ^ (y * 668265263) ^ seed), salt);
}
fn valueNoise(x: f32, y: f32, seed: i32, salt: i32) -> f32 {
  let x0 = floor(x);
  let y0 = floor(y);
  let t = vec2f(x - x0, y - y0);
  let s = t * t * (3.0 - 2.0 * t);
  let ix = i32(x0);
  let iy = i32(y0);
  let north = valueCorner(ix, iy, seed, salt) * (1.0 - s.x) + valueCorner(ix + 1, iy, seed, salt) * s.x;
  let south = valueCorner(ix, iy + 1, seed, salt) * (1.0 - s.x) + valueCorner(ix + 1, iy + 1, seed, salt) * s.x;
  return north * (1.0 - s.y) + south * s.y;
}

/** Source masks. */
@compute @workgroup_size(16, 16)
fn masks(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let i = i32(id.y) * P.width + i32(id.x);
  var flags = select(0u, POOL, cell(pool_, i) >= 0.5);
  if (cell(ocean_, i) >= 0.5) { flags |= OCEAN; }
  else {
    let channel = cell(river_, i) == 1.0;
    let routed = channel && cell(area_, i) >= P.threshold;
    let ecological = cell(biome_, i) == 6.0;
    if (routed || ecological) { flags |= RIVER; }
    if (!routed && ecological && !channel) { flags |= FALLBACK; }
  }
  put(flags_, i, f32(flags));
}

// Connected bodies by union-find: mode 0 is the ocean (eight neighbours,
// counting cells), mode 1 the pools (four neighbours, their deepest point).
fn member(index: i32) -> bool {
  let flags = flagsAt(index);
  if (op.mode == 0) { return (flags & OCEAN) != 0u; }
  return (flags & (POOL | BANK)) == (POOL | BANK);
}
fn root(start: u32) -> u32 {
  var previous = start;
  var current = atomicLoad(&atoms[start]);
  if (current == start) { return start; }
  loop {
    let next = atomicLoad(&atoms[current]);
    if (next == current) { return current; }
    atomicMin(&atoms[previous], next);
    previous = current;
    current = next;
  }
}
fn unite(first: i32, second: i32) {
  var a = root(u32(first));
  var b = root(u32(second));
  loop {
    if (a == b) { return; }
    if (a < b) { let swap = a; a = b; b = swap; }
    let old = atomicMin(&atoms[a], b);
    if (old == a) { return; }
    a = root(old);
    b = root(b);
  }
}
@compute @workgroup_size(16, 16)
fn bodyStart(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let i = i32(id.y) * P.width + i32(id.x);
  atomicStore(&atoms[i], select(NONE, u32(i), member(i)));
  atomicStore(&atoms[P.cells + i], 0u);
}
@compute @workgroup_size(16, 16)
fn bodyUnite(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let x = i32(id.x);
  let y = i32(id.y);
  let i = y * P.width + x;
  if (!member(i)) { return; }
  if (x > 0 && member(i - 1)) { unite(i, i - 1); }
  if (y > 0) {
    let up = i - P.width;
    if (member(up)) { unite(i, up); }
    if (op.mode == 0) {
      if (x > 0 && member(up - 1)) { unite(i, up - 1); }
      if (x + 1 < P.width && member(up + 1)) { unite(i, up + 1); }
    }
  }
}
@compute @workgroup_size(16, 16)
fn bodyMeasure(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let i = i32(id.y) * P.width + i32(id.x);
  if (!member(i)) { return; }
  let body = P.cells + i32(root(u32(i)));
  if (op.mode == 0) { atomicAdd(&atoms[body], 1u); }
  else { atomicMax(&atoms[body], bitcast<u32>(max(0.0, -cell(shore_, i)))); }
}
@compute @workgroup_size(16, 16)
fn bodyApply(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let i = i32(id.y) * P.width + i32(id.x);
  let belongs = member(i);
  var measured = 0u;
  if (belongs) { measured = atomicLoad(&atoms[P.cells + i32(root(u32(i)))]); }
  if (op.mode == 0) {
    if (belongs && i32(measured) >= P.minOceanCells) { put(flags_, i, f32(flagsAt(i) | DETAIL)); }
  } else {
    put(poolFit_, i, select(0.0, min(1.0, bitcast<f32>(measured) / P.fullPoolDepth), belongs));
  }
}
/** Sets the first atomic of every cell. */
@compute @workgroup_size(16, 16)
fn wipe(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let i = i32(id.y) * P.width + i32(id.x);
  atomicStore(&atoms[i], select(0u, NONE, op.mode == 1));
}

// paintCoverageSegment: four taps. Returns coverage 0..1 and the mean position.
struct Segment { a: vec2f, b: vec2f, radius: vec2f, tone: vec2f };
fn segmentAt(index: i32) -> Segment {
  let o = P.segmentBase + index * 8;
  return Segment(vec2f(tables[o], tables[o + 1]), vec2f(tables[o + 4], tables[o + 5]),
    vec2f(tables[o + 2], tables[o + 6]), vec2f(tables[o + 3], tables[o + 7]));
}
fn segmentCoverage(s: Segment, x: i32, y: i32) -> vec2f {
  let d = s.b - s.a;
  let lengthSquared = dot(d, d);
  var total = vec2f(0.0);
  for (var tap = 0; tap < 4; tap++) {
    // Relative to the segment start: these stay small, so they stay exact.
    let p = (vec2f(f32(x), f32(y)) - s.a) + vec2f(select(-0.25, 0.25, (tap & 1) == 1), select(-0.25, 0.25, tap > 1));
    var t = 0.0;
    if (lengthSquared > 1e-6) { t = clamp01(dot(p, d) / lengthSquared); }
    let radius = s.radius.x + (s.radius.y - s.radius.x) * t;
    total += vec2f(clamp01(radius - length(p - d * t) + 0.5), t);
  }
  return total * 0.25;
}
@compute @workgroup_size(64)
fn riverFill(@builtin(global_invocation_id) id: vec3u) {
  let index = i32(id.x);
  if (index >= P.segments) { return; }
  let s = segmentAt(index);
  let reach = max(s.radius.x, s.radius.y) + 1.0;
  let low = max(vec2i(0), vec2i(floor(min(s.a, s.b) - reach)));
  let high = min(vec2i(P.width - 1, P.height - 1), vec2i(ceil(max(s.a, s.b) + reach)));
  for (var y = low.y; y <= high.y; y++) {
    for (var x = low.x; x <= high.x; x++) {
      let value = u32(jsRound(segmentCoverage(s, x, y).x * 255.0));
      // The strongest coverage wins, then the earliest segment.
      if (value > 0u) { atomicMax(&atoms[y * P.width + x], (value << 24u) | (0xffffffu - u32(index))); }
    }
  }
}
@compute @workgroup_size(16, 16)
fn riverResolve(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let x = i32(id.x);
  let y = i32(id.y);
  let i = y * P.width + x;
  let key = atomicLoad(&atoms[i]);
  let value = key >> 24u;
  put(fill_, i, f32(value));
  var tone = 0.0;
  if (value > 0u) {
    let s = segmentAt(i32(0xffffffu - (key & 0xffffffu)));
    tone = jsRound(s.tone.x + (s.tone.y - s.tone.x) * segmentCoverage(s, x, y).y);
  }
  put(tone_, i, tone);
  var flags = flagsAt(i);
  if ((flags & RIVER) != 0u && value == 0u) { flags |= FALLBACK; }
  put(flags_, i, f32(flags));
}
/** buildSoftMaskCoverage under the fallback cells. */
@compute @workgroup_size(16, 16)
fn riverSoften(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let x = i32(id.x);
  let y = i32(id.y);
  let i = y * P.width + x;
  if (!has(i, FALLBACK) || cell(fill_, i) >= 32.0) { return; }
  var sum = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let n = clamp(y + dy, 0, P.height - 1) * P.width + clamp(x + dx, 0, P.width - 1);
      if (has(n, FALLBACK)) { sum += f32((2 - abs(dx)) * (2 - abs(dy))); }
    }
  }
  put(fill_, i, jsRound(sum / 16.0 * 255.0));
  put(tone_, i, 125.0);
}
/** closeRiverFillNotches: a 3x3 closing on river cells. */
@compute @workgroup_size(16, 16)
fn riverDilate(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  var value = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) { value = max(value, atClamped(fill_, i32(id.x) + dx, i32(id.y) + dy)); }
  }
  put(tmpA_, i32(id.y) * P.width + i32(id.x), value);
}
@compute @workgroup_size(16, 16)
fn riverClose(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let i = i32(id.y) * P.width + i32(id.x);
  var fill = cell(fill_, i);
  var tone = cell(tone_, i);
  if (has(i, RIVER)) {
    var value = 255.0;
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) { value = min(value, atClamped(tmpA_, i32(id.x) + dx, i32(id.y) + dy)); }
    }
    if (value > fill) {
      fill = value;
      if (tone == 0.0) { tone = 125.0; }
    }
  }
  put(fill_, i, fill);
  put(tone_, i, select(125.0, tone, fill > 0.0));
}

// buildDistanceField: the exact Euclidean distance to the nearest cell the
// mode selects. Columns first, then the lower envelope of each row (Meijster),
// all in integers.
const FAR = 30000;
fn isTarget(index: i32) -> bool {
  switch op.mode {
    case 0: { return has(index, POOL); }
    case 1: { return cell(fill_, index) > 28.0; }
    case 2: { return !has(index, BANK); }
    default: { return cell(oceanCov_, index) >= 128.0; }
  }
}
@compute @workgroup_size(64)
fn distanceColumns(@builtin(global_invocation_id) id: vec3u) {
  let x = i32(id.x);
  if (x >= P.width) { return; }
  var away = FAR;
  for (var y = 0; y < P.height; y++) {
    let i = y * P.width + x;
    away = select(min(FAR, away + 1), 0, isTarget(i));
    put(tmpA_, i, f32(away));
  }
  away = FAR;
  for (var y = P.height - 1; y >= 0; y--) {
    let i = y * P.width + x;
    away = min(min(FAR, away + 1), i32(cell(tmpA_, i)));
    put(tmpA_, i, f32(away));
  }
}
@compute @workgroup_size(64)
fn distanceRows(@builtin(global_invocation_id) id: vec3u) {
  let y = i32(id.x);
  if (y >= P.height) { return; }
  let row = y * P.width;
  // The envelope's stack: parabola centres in tmpB, where each starts in tmpC.
  var top = 0;
  var centre = 0;
  var start = 0;
  var centreHeight = i32(cell(tmpA_, row));
  centreHeight *= centreHeight;
  put(tmpB_, row, 0.0);
  put(tmpC_, row, 0.0);
  for (var u = 1; u < P.width; u++) {
    var g = i32(cell(tmpA_, row + u));
    g *= g;
    loop {
      if (top < 0) { break; }
      let own = (start - centre) * (start - centre) + centreHeight;
      let other = (start - u) * (start - u) + g;
      if (own <= other) { break; }
      top--;
      if (top >= 0) {
        centre = i32(cell(tmpB_, row + top));
        start = i32(cell(tmpC_, row + top));
        centreHeight = i32(cell(tmpA_, row + centre));
        centreHeight *= centreHeight;
      }
    }
    var begin = 0;
    if (top >= 0) { begin = 1 + (u * u - centre * centre + g - centreHeight) / (2 * (u - centre)); }
    if (begin < P.width) {
      top++;
      centre = u;
      start = begin;
      centreHeight = g;
      put(tmpB_, row + top, f32(u));
      put(tmpC_, row + top, f32(begin));
    }
  }
  for (var u = P.width - 1; u >= 0; u--) {
    let squared = (u - centre) * (u - centre) + centreHeight;
    put(op.target_, row + u, select(sqrt(f32(squared)), UNREACHED, squared >= 100000000));
    if (u == start && top > 0) {
      top--;
      centre = i32(cell(tmpB_, row + top));
      start = i32(cell(tmpC_, row + top));
      centreHeight = i32(cell(tmpA_, row + centre));
      centreHeight *= centreHeight;
    }
  }
}

/** The union of ocean, rivers, pools and the slivers between pools and rivers (distance to rivers in toLand). */
@compute @workgroup_size(16, 16)
fn combine(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let i = i32(id.y) * P.width + i32(id.x);
  let ocean = clamp01(cell(ocean_, i));
  let fill = cell(fill_, i);
  let bridge = ocean < 0.5 && fill <= 28.0 && !has(i, POOL)
    && cell(toPool_, i) + cell(toLand_, i) <= P.bridgeGap;
  put(ocean_, i, ocean);
  put(tmpA_, i, max(max(ocean, fill / 255.0), max(cell(pool_, i), select(0.0, 1.0, bridge))));
}
/** One 1-2-1 pass, for coverages and the coast distance alike. */
@compute @workgroup_size(16, 16)
fn gauss(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let x = i32(id.x);
  let y = i32(id.y);
  var sum = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      sum += atClamped(op.source, x + dx, y + dy) * f32((2 - abs(dx)) * (2 - abs(dy)));
    }
  }
  put(op.target_, y * P.width + x, sum / 16.0);
}
/** The final fill before its shoreline is traced: combined coverage in source, ocean coverage in target_. */
@compute @workgroup_size(16, 16)
fn merge(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let i = i32(id.y) * P.width + i32(id.x);
  let ocean = jsRound(clamp01(cell(op.target_, i)) * 255.0);
  let water = max(max(jsRound(clamp01(cell(op.source, i)) * 255.0), ocean), cell(fill_, i));
  put(oceanCov_, i, ocean);
  put(water_, i, water);
}

// traceShorelines: one point per grid edge the 50% level crosses, linked with
// water on the left.
fn wet(index: i32) -> bool { return cell(water_, index) >= 128.0; }
fn addPoint(slot: i32, i: i32, position: vec2f) {
  let point = i32(atomicAdd(&atoms[2 * P.cells], 1u));
  if (point >= P.cells) { return; }
  put(slot, i, f32(point));
  put(px_, point, position.x);
  put(py_, point, position.y);
  put(next_, point, -1.0);
  put(prev_, point, -1.0);
}
@compute @workgroup_size(16, 16)
fn shorePoints(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let x = i32(id.x);
  let y = i32(id.y);
  let i = y * P.width + x;
  let level = cell(water_, i);
  if (x + 1 < P.width && wet(i) != wet(i + 1)) {
    addPoint(idH_, i, vec2f(f32(x) + (127.5 - level) / (cell(water_, i + 1) - level), f32(y)));
  }
  if (y + 1 < P.height && wet(i) != wet(i + P.width)) {
    addPoint(idV_, i, vec2f(f32(x), f32(y) + (127.5 - level) / (cell(water_, i + P.width) - level)));
  }
}
@compute @workgroup_size(1)
fn shoreCount() {
  let count = min(atomicLoad(&atoms[2 * P.cells]), u32(P.cells));
  atomicStore(&atoms[2 * P.cells + 1], (count + 63u) / 64u);
  atomicStore(&atoms[2 * P.cells + 2], 1u);
  atomicStore(&atoms[2 * P.cells + 3], 1u);
}
fn pointCount() -> i32 { return min(i32(atomicLoad(&atoms[2 * P.cells])), P.cells); }
fn link(from_: f32, to: f32) {
  put(next_, i32(from_), to);
  put(prev_, i32(to), from_);
}
@compute @workgroup_size(16, 16)
fn shoreLinks(@builtin(global_invocation_id) id: vec3u) {
  let x = i32(id.x);
  let y = i32(id.y);
  if (x + 1 >= P.width || y + 1 >= P.height || i32(atomicLoad(&atoms[2 * P.cells])) > P.cells) { return; }
  let a = y * P.width + x;
  let d = a + P.width;
  let ia = wet(a);
  let ib = wet(a + 1);
  let ic = wet(d + 1);
  let id_ = wet(d);
  if (ia == ib && ib == ic && ic == id_) { return; }
  // Clockwise: top, right, bottom, left; it enters water when the corner it leads to is water.
  var crossing: array<f32, 4>;
  var enters: array<bool, 4>;
  var count = 0;
  if (ia != ib) { crossing[count] = cell(idH_, a); enters[count] = ib; count++; }
  if (ib != ic) { crossing[count] = cell(idV_, a + 1); enters[count] = ic; count++; }
  if (ic != id_) { crossing[count] = cell(idH_, d); enters[count] = id_; count++; }
  if (id_ != ia) { crossing[count] = cell(idV_, a); enters[count] = ia; count++; }
  if (count == 2) {
    let enter = select(1, 0, enters[0]);
    link(crossing[enter], crossing[1 - enter]);
    return;
  }
  let connected = cell(water_, a) + cell(water_, a + 1) + cell(water_, d) + cell(water_, d + 1) >= 510.0;
  for (var k = 0; k < 4; k++) {
    if (enters[k]) { link(crossing[k], crossing[select((k + 1) & 3, (k + 3) & 3, connected)]); }
  }
}
/** smoothShorelines leaves curves of fewer than eight points and open ends alone. */
@compute @workgroup_size(64)
fn shoreMovable(@builtin(global_invocation_id) id: vec3u) {
  let point = i32(id.x);
  if (point >= pointCount()) { return; }
  var count = 1;
  var closed = false;
  var p = i32(cell(next_, point));
  while (count < 8 && p >= 0) {
    if (p == point) { closed = true; break; }
    count++;
    p = i32(cell(next_, p));
  }
  if (!closed) {
    p = i32(cell(prev_, point));
    while (count < 8 && p >= 0) { count++; p = i32(cell(prev_, p)); }
  }
  put(move_, point, select(0.0, 1.0, count >= 8 && cell(next_, point) >= 0.0 && cell(prev_, point) >= 0.0));
}
@compute @workgroup_size(64)
fn shoreRelax(@builtin(global_invocation_id) id: vec3u) {
  let point = i32(id.x);
  if (point >= pointCount()) { return; }
  // Even steps read p and write q, odd steps the other way round.
  let fromX = select(px_, qx_, op.mode == 1);
  let fromY = select(py_, qy_, op.mode == 1);
  var position = vec2f(cell(fromX, point), cell(fromY, point));
  if (cell(move_, point) == 1.0) {
    let before = i32(cell(prev_, point));
    let after = i32(cell(next_, point));
    position = (vec2f(cell(fromX, before), cell(fromY, before)) + vec2f(cell(fromX, after), cell(fromY, after))) * 0.25
      + position * 0.5;
  }
  put(select(qx_, px_, op.mode == 1), point, position.x);
  put(select(qy_, py_, op.mode == 1), point, position.y);
}
// shorelineBandDistance. The curve is in p or q, by op.mode as above.
fn shorePoint(point: i32) -> vec2f {
  return vec2f(cell(select(px_, qx_, op.mode == 1), point), cell(select(py_, qy_, op.mode == 1), point));
}
fn segmentNormal(from_: i32, to: i32) -> vec2f {
  if (from_ < 0 || to < 0) { return vec2f(0.0); }
  let d = shorePoint(to) - shorePoint(from_);
  let size = length(d);
  return select(vec2f(0.0), vec2f(d.y, -d.x) / size, size > 1e-6);
}
fn vertexNormal(point: i32) -> vec2f {
  let n = segmentNormal(i32(cell(prev_, point)), point) + segmentNormal(point, i32(cell(next_, point)));
  let size = length(n);
  return select(vec2f(0.0), n / size, size > 1e-6);
}
@compute @workgroup_size(64)
fn shoreBand(@builtin(global_invocation_id) id: vec3u) {
  let point = i32(id.x);
  if (point >= pointCount()) { return; }
  let after = i32(cell(next_, point));
  if (after < 0) { return; }
  let a = shorePoint(point);
  let b = shorePoint(after);
  let ab = b - a;
  let lengthSquared = dot(ab, ab);
  let normal = segmentNormal(point, after);
  let startNormal = vertexNormal(point);
  let endNormal = vertexNormal(after);
  let low = max(vec2i(0), vec2i(floor(min(a, b) - P.band)));
  let high = min(vec2i(P.width - 1, P.height - 1), vec2i(ceil(max(a, b) + P.band)));
  for (var y = low.y; y <= high.y; y++) {
    for (var x = low.x; x <= high.x; x++) {
      let p = vec2f(f32(x), f32(y)) - a;
      var t = 0.0;
      if (lengthSquared > 1e-12) { t = clamp01(dot(p, ab) / lengthSquared); }
      let q = p - ab * t;
      let away = length(q);
      if (away >= P.band) { continue; }
      var n = normal;
      if (t <= 0.0) { n = startNormal; } else if (t >= 1.0) { n = endNormal; }
      // Distances order like their bits; the lowest bit carries the water side.
      let key = (bitcast<u32>(away) << 1u) | select(0u, 1u, dot(q, n) > 0.0);
      atomicMin(&atoms[y * P.width + x], key);
    }
  }
}
@compute @workgroup_size(16, 16)
fn shoreApply(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let i = i32(id.y) * P.width + i32(id.x);
  let key = atomicLoad(&atoms[i]);
  var water = cell(water_, i);
  var bank = water >= 128.0;
  var shore = UNREACHED;
  if (key != NONE) {
    shore = bitcast<f32>(key >> 1u);
    if ((key & 1u) != 0u) { shore = -shore; }
    water = jsRound(clamp01(0.5 - shore) * 255.0);
    bank = shore < 0.0;
  }
  put(shore_, i, shore);
  put(water_, i, water);
  put(flags_, i, f32(flagsAt(i) | select(0u, BANK, bank) | select(0u, CLEAN, water > 28.0)));
}
/** Beyond the band, water keeps the plain distance to land. Far land only has to stay land. */
@compute @workgroup_size(16, 16)
fn shoreExtend(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let i = i32(id.y) * P.width + i32(id.x);
  if (cell(shore_, i) == UNREACHED && has(i, BANK)) { put(shore_, i, 0.5 - cell(toLand_, i)); }
}

/** The deepest river pixel nearby: a square maximum, along rows into tmpA, then columns. */
fn riverDepth(index: i32) -> f32 {
  if (!has(index, BANK) || has(index, POOL) || cell(oceanCov_, index) >= 128.0) { return 0.0; }
  return max(0.0, -cell(shore_, index));
}
@compute @workgroup_size(16, 16)
fn ridgeRows(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let x = i32(id.x);
  let row = i32(id.y) * P.width;
  var deepest = 0.0;
  for (var s = max(0, x - P.ridgeRadius); s <= min(P.width - 1, x + P.ridgeRadius); s++) {
    deepest = max(deepest, riverDepth(row + s));
  }
  put(tmpA_, row + x, deepest);
}
@compute @workgroup_size(16, 16)
fn ridgeColumns(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let x = i32(id.x);
  let y = i32(id.y);
  var deepest = 0.0;
  if (riverDepth(y * P.width + x) > 0.0) {
    for (var s = max(0, y - P.ridgeRadius); s <= min(P.height - 1, y + P.ridgeRadius); s++) {
      deepest = max(deepest, at(tmpA_, x, s));
    }
  }
  put(ridge_, y * P.width + x, deepest);
}

// smoothFieldSeparable over the final fill, one axis: each invocation slides
// its window along a short run, relative to the run's first value.
fn linePosition(line: i32, position: i32, last: i32) -> i32 {
  let p = clamp(position, 0, last);
  return select(p * P.width + line, line * P.width + p, op.axis == 0);
}
@compute @workgroup_size(16, 4)
fn waterBlur(@builtin(global_invocation_id) id: vec3u) {
  let size = select(P.height, P.width, op.axis == 0);
  let line = i32(id.x);
  let start = i32(id.y) * ${BLUR_CHUNK};
  if (line >= select(P.width, P.height, op.axis == 0) || start >= size) { return; }
  let reference = cell(op.source, linePosition(line, start, size - 1));
  var sum = 0.0;
  var count = 0;
  for (var k = -op.radius; k <= op.radius; k++) {
    let i = linePosition(line, start + k, size - 1);
    if (has(i, CLEAN)) { sum += cell(op.source, i) - reference; count++; }
  }
  for (var p = start; p < min(size, start + ${BLUR_CHUNK}); p++) {
    let i = linePosition(line, p, size - 1);
    var value = cell(op.source, i);
    if (count > 0) { value = reference + sum / f32(count); }
    put(op.target_, i, value);
    let leaving = linePosition(line, p - op.radius, size - 1);
    if (has(leaving, CLEAN)) { sum -= cell(op.source, leaving) - reference; count--; }
    let entering = linePosition(line, p + op.radius + 1, size - 1);
    if (has(entering, CLEAN)) { sum += cell(op.source, entering) - reference; count++; }
  }
}

/** buildUnifiedInlandWaterContours, per pixel: alpha and tone packed into one value. */
fn depthAt(x: f32, y: f32) -> f32 { return -atClamped(shore_, i32(jsRound(x)), i32(jsRound(y))); }
@compute @workgroup_size(16, 16)
fn inlandContours(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  put(flow_, i32(id.y) * P.width + i32(id.x), contourInk(i32(id.x), i32(id.y)));
}
fn contourInk(x: i32, y: i32) -> f32 {
  let i = y * P.width + x;
  if (P.contours == 0 || !has(i, BANK) || cell(oceanCov_, i) >= 128.0 || cell(toOcean_, i) <= P.mouthClearance) { return 0.0; }
  let isPool = has(i, POOL);
  let depth = -cell(shore_, i);
  let globalX = f32(x + P.contourOffsetX);
  let globalY = f32(y + P.contourOffsetY);
  let segmentLength = select(P.riverSegment, P.poolSegment, isPool);
  let fx = f32(x);
  let fy = f32(y);
  let g = vec2f(depthAt(fx + 1.0, fy) - depthAt(fx - 1.0, fy), depthAt(fx, fy + 1.0) - depthAt(fx, fy - 1.0));
  let gradient = length(g);
  let channel = select(cell(ridge_, i), 0.0, isPool);
  let centreLine = !isPool && channel < P.twinBank;
  if (gradient < 1.2 && !centreLine) { return 0.0; }
  var band = 0.0;
  var bandCentre = P.targetDepth;
  var narrowFade = 1.0;
  let fit = select(1.0, max(0.05, cell(poolFit_, i)), isPool);
  if (centreLine) {
    if (channel < P.minCentre) { return 0.0; }
    bandCentre = channel;
    narrowFade = smoothStep(P.minCentre, P.minCentre + P.cScale, channel);
  } else if (isPool) {
    let firstDepth = max(P.minPoolFirst, P.poolFirst * fit);
    let ringSpacing = max(P.minPoolSpacing, P.poolSpacing * fit);
    let wobbleSpacing = 8.0 * P.cScale * segmentLength * fit;
    let wobble = (valueNoise(globalX / wobbleSpacing, globalY / wobbleSpacing, P.contourSeed + 517, 517) - 0.5) * 2.0
      * min(ringSpacing * 0.35, 2.4 * P.cScale * fit);
    band = max(0.0, jsRound((depth - wobble - firstDepth) / ringSpacing));
    if (band > 3.0) { return 0.0; }
    bandCentre = firstDepth + band * ringSpacing + wobble;
  } else {
    let firstDepth = max(P.targetDepth, P.halfWidth * 1.4 + 2.6 * P.cScale);
    let ringSpacing = max(3.8 * P.cScale, P.halfWidth * 2.2 + 3.4 * P.cScale);
    let wobbleSpacing = 12.0 * P.cScale * segmentLength;
    let wobble = (valueNoise(globalX / wobbleSpacing, globalY / wobbleSpacing, P.contourSeed + 517, 517) - 0.5) * 2.0
      * min(ringSpacing * 0.28, 1.6 * P.cScale);
    band = max(0.0, jsRound((depth - wobble - firstDepth) / ringSpacing));
    if (band > 2.0) { return 0.0; }
    bandCentre = firstDepth + band * ringSpacing + wobble;
    if (band == 0.0) {
      let inward = depthAt(fx + g.x / gradient * P.targetDepth, fy + g.y / gradient * P.targetDepth);
      if (inward < P.targetDepth * 1.15) { return 0.0; }
    } else if (gradient < 1.32) {
      return 0.0;
    }
  }
  let away = abs(depth - bandCentre);
  if (away > P.halfWidth + 0.5) { return 0.0; }
  let arcSpacing = select(13.5, 17.0 * fit, isPool) * P.cScale * segmentLength * (1.0 - 0.14 * band);
  let breakNoise =
    valueNoise(globalX / arcSpacing + band * 7.3, globalY / arcSpacing - band * 3.1, P.contourSeed + 463, 463) * 0.68 +
    valueNoise(globalX / (arcSpacing * 0.42) - band * 4.7, globalY / (arcSpacing * 0.42) + band * 6.1, P.contourSeed + 521, 521) * 0.32;
  let breaks = array<f32, 4>(0.58, 0.66, 0.73, 0.79);
  let effectiveShift = clamp(P.densityShift * 0.52, -0.14, 0.11);
  let threshold = min(0.86, max(0.46, breaks[i32(band)] - effectiveShift));
  let grain = bitcast<u32>((y + P.contourOffsetY) * P.contourStride + x + P.contourOffsetX);
  var strokeHalf = 0.0;
  var strength = 0.0;
  if (breakNoise >= threshold) {
    strength = smoothStep(threshold, threshold + 0.13, breakNoise);
    strokeHalf = P.halfWidth * 0.78 * (0.44 + 0.56 * strength);
  } else if (breakNoise >= threshold - 0.075 && away <= P.halfWidth * 0.7) {
    let dotStep = max(2.0, 2.8 * P.cScale);
    let dcx = i32(floor(globalX / dotStep));
    let dcy = i32(floor(globalY / dotStep));
    let dotKey = bitcast<u32>(((dcx * 73856093) ^ (dcy * 19349663)) + i32(band) * 97);
    if (hash01(dotKey, 481) > 0.76) {
      let dfx = (globalX / dotStep - f32(dcx) - 0.5) * dotStep;
      let dfy = (globalY / dotStep - f32(dcy) - 0.5) * dotStep;
      let dotR = max(0.45, P.halfWidth * 0.62);
      if (length(vec2f(dfx, dfy)) <= dotR) {
        strength = 0.72;
        strokeHalf = dotR;
      }
    }
  }
  if (strokeHalf <= 0.0 || away > strokeHalf + 0.5) { return 0.0; }
  let cleanTooth = 1.0 - min(0.14, P.tooth) + min(0.14, P.tooth) * hash01(grain, 469);
  let fade = P.thinInk * 0.88 * pow(0.80, band) * (0.58 + 0.42 * strength) * narrowFade;
  var alpha = jsRound(clamp01(strokeHalf + 0.5 - away) * cleanTooth * fade * 255.0);
  if (P.contourOpacity < 1.0) { alpha = jsRound(alpha * P.contourOpacity); }
  return select(0.0, alpha + 256.0 * jsRound(52.0 + hash01(grain, 477) * 44.0), alpha > 0.0);
}

/** The outline ring (paintBankRing). */
fn outline(x: i32, y: i32, i: i32) -> f32 {
  let away = abs(cell(shore_, i));
  if (P.ring == 0 || away > P.ringHalf + 0.5) { return 0.0; }
  var adjacent = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) { adjacent = max(adjacent, atClamped(water_, x + dx, y + dy)); }
  }
  let grain = i32(tables[P.width + y]) * P.bankStride + i32(tables[x]) + P.seed;
  let ink = 0.86 + (hash01(bitcast<u32>(grain), 193) - 0.5) * P.ringNoise;
  return jsRound(clamp01(clamp01(P.ringHalf - away + 0.5) * (0.55 + 0.45 * (adjacent / 255.0)) * P.ringOpacity * ink) * 255.0);
}

// The shoreline tangent the turbulence follows, with the reference's wider
// supports and open-sea swell where the distance is flat. Whole pixels only,
// so sampleScalarField is a clamped fetch.
fn slopeAcross(x: i32, y: i32, support: i32) -> vec2f {
  return vec2f(atClamped(eff_, x + support, y) - atClamped(eff_, x - support, y),
    atClamped(eff_, x, y + support) - atClamped(eff_, x, y - support));
}
fn openWaterTangent(x: i32, y: i32) -> vec2f {
  let supports = array<i32, ${RIPPLE_SUPPORTS.length}>(${RIPPLE_SUPPORTS.join(", ")});
  for (var k = 0; k < ${RIPPLE_SUPPORTS.length}; k++) {
    let d = slopeAcross(x, y, supports[k]) / f32(2 * supports[k]);
    let size = length(d);
    if (size >= 1e-4) { return vec2f(-d.y, d.x) / size; }
  }
  let angle = P.angleBase + sin(f32(x) * 0.008 + P.angleX) * 0.34
    + cos(f32(y) * 0.006 + P.angleY) * 0.28 + sin(f32(x + y) * 0.003 + P.angleXY) * 0.14;
  let open = vec2f(-sin(angle), cos(angle));
  let d = slopeAcross(x, y, 2) * 0.25 + slopeAcross(x, y, 1) * 0.5;
  let size = length(d);
  if (size < 1e-4) { return open; }
  let coast = vec2f(-d.y, d.x) / size;
  let blend = smoothStep(P.openStart, P.openEnd, at(eff_, x, y));
  let mixed = coast * (1.0 - blend) + open * select(1.0, -1.0, dot(coast, open) < 0.0) * blend;
  let mixedSize = length(mixed);
  return select(coast, mixed / mixedSize, mixedSize > 1e-4);
}
/** buildOceanTurbulenceAlpha for one open-sea cell (domain-warped world-space noise). */
fn turbulenceInk(x: i32, y: i32) -> f32 {
  let period = max(1.0, (P.alongPeriod + P.acrossPeriod) * 0.65);
  let gx = f32(x + P.offsetX) / period;
  let gy = f32(y + P.offsetY) / period;
  let wx = (valueNoise(gx * 0.55, gy * 0.55, P.seed + 2351, 593) - 0.5) * 1.1;
  let wy = (valueNoise(gx * 0.55 + 4.7, gy * 0.55 + 2.3, P.seed + 2371, 599) - 0.5) * 1.1;
  let broad = (valueNoise(gx + wx, gy + wy, P.seed + 2381, 601) - 0.5) * 2.0;
  let fine = (valueNoise(gx * 2.6 + wx * 1.3, gy * 2.6 + wy * 1.3, P.seed + 2671, 613) - 0.5) * 2.0;
  let darken = (0.03 + 0.045 * (broad * 0.72 + fine * 0.28 + 1.0) * 0.5) * P.turbulenceStrength;
  return jsRound(clamp01(darken) * 255.0);
}

fn sminFoam(a: f32, b: f32, k: f32) -> f32 {
  let h = max(k - abs(a - b), 0.0) / k;
  return min(a, b) - h * h * k * 0.25;
}
fn foamHash2(ix: i32, iy: i32, seed: i32) -> f32 {
  var h = (bitcast<u32>(ix) * 374761393u) ^ (bitcast<u32>(iy) * 668265263u) ^ (bitcast<u32>(seed) * 1442695041u);
  h = (h ^ (h >> 13u)) * 1274126177u;
  return f32(h ^ (h >> 16u)) / 4294967296.0;
}
fn foamFbm2(x: f32, y: f32, seed: i32, octaves: i32) -> f32 {
  var val = 0.0;
  var amp = 0.5;
  var freq = 1.0;
  var norm = 0.0;
  for (var o = 0; o < octaves; o++) {
    let px = x * freq;
    let py = y * freq;
    let fx0 = floor(px);
    let fy0 = floor(py);
    let ix = i32(fx0);
    let iy = i32(fy0);
    let fx = px - fx0;
    let fy = py - fy0;
    let ux = fx * fx * (3.0 - 2.0 * fx);
    let uy = fy * fy * (3.0 - 2.0 * fy);
    let s = seed + o * 101;
    let a = foamHash2(ix, iy, s);
    let b = foamHash2(ix + 1, iy, s);
    let c = foamHash2(ix, iy + 1, s);
    let d = foamHash2(ix + 1, iy + 1, s);
    val += amp * ((a + (b - a) * ux) * (1.0 - uy) + (c + (d - c) * ux) * uy);
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return val / norm;
}
fn roundedVoronoiEdge(x: f32, y: f32, seed: i32, roundness: f32) -> f32 {
  let fx0 = floor(x);
  let fy0 = floor(y);
  let ix = i32(fx0);
  let iy = i32(fy0);
  let fx = x - fx0;
  let fy = y - fy0;
  var minD2 = 99.0;
  var mrX = 0.0;
  var mrY = 0.0;
  var bestOx = 0;
  var bestOy = 0;
  for (var oy = -1; oy <= 1; oy++) {
    for (var ox = -1; ox <= 1; ox++) {
      let cx = ix + ox;
      let cy = iy + oy;
      let rx = f32(ox) + (0.14 + 0.72 * foamHash2(cx, cy, seed)) - fx;
      let ry = f32(oy) + (0.14 + 0.72 * foamHash2(cx, cy, seed + 53)) - fy;
      let d2 = rx * rx + ry * ry;
      if (d2 < minD2) {
        minD2 = d2;
        mrX = rx;
        mrY = ry;
        bestOx = ox;
        bestOy = oy;
      }
    }
  }
  var md = 8.0;
  for (var oy = -1; oy <= 1; oy++) {
    for (var ox = -1; ox <= 1; ox++) {
      if (ox == bestOx && oy == bestOy) { continue; }
      let cx = ix + ox;
      let cy = iy + oy;
      let rx = f32(ox) + (0.14 + 0.72 * foamHash2(cx, cy, seed)) - fx;
      let ry = f32(oy) + (0.14 + 0.72 * foamHash2(cx, cy, seed + 53)) - fy;
      let dx = rx - mrX;
      let dy = ry - mrY;
      let len = sqrt(dx * dx + dy * dy);
      if (len > 1e-4) {
        let edgeDist = (0.5 * (mrX + rx) * dx + 0.5 * (mrY + ry) * dy) / len;
        md = sminFoam(md, edgeDist, roundness);
      }
    }
  }
  return md;
}
fn coastalSpongyFoam(x: i32, y: i32, d: f32, ms: f32) -> f32 {
  let maxReachPx = 28.0 * ms;
  if (!(d >= 0.0 && d < maxReachPx)) { return 0.0; }
  let gx = (atClamped(coast_, x + 1, y) - atClamped(coast_, x - 1, y)) * 0.5;
  let gy = (atClamped(coast_, x, y + 1) - atClamped(coast_, x, y - 1)) * 0.5;
  let gLen = max(1e-5, sqrt(gx * gx + gy * gy));
  let windward = clamp01(0.5 + 0.5 * ((gx / gLen) * -0.82 + (gy / gLen) * 0.57));

  let invScale = 1.0 / ms;
  let sWx = f32(x + P.offsetX) * invScale;
  let sWy = f32(y + P.offsetY) * invScale;
  let breakupMacro = foamFbm2(sWx / 36.0, sWy / 36.0, P.seed + 911, 3);
  let breakupDetail = foamFbm2(sWx / 13.0, sWy / 13.0, P.seed + 977, 2);
  let exposure = smoothStep(0.24, 0.72, breakupMacro * 0.58 + breakupDetail * 0.22 + windward * 0.42);
  if (exposure <= 0.04) { return 0.0; }

  let bandVar = foamFbm2(sWx / 38.0, sWy / 38.0, P.seed + 223, 2);
  let waveUndulate = sin(sWx * 0.056 + sWy * 0.044 + bandVar * 4.2) * 0.5 + 0.5;
  let innerBandW = (1.5 + (bandVar * 0.65 + waveUndulate * 0.35) * 8.2) * (0.25 + 0.85 * exposure) * ms;
  let outerOpenW = innerBandW + (5.2 + bandVar * 5.8) * (0.35 + 0.75 * exposure) * ms;
  if (d >= outerOpenW + 2.0 * ms) { return 0.0; }

  let warpX = (foamFbm2(sWx / 16.0, sWy / 16.0, P.seed + 307, 2) - 0.5) * 4.1;
  let warpY = (foamFbm2(sWx / 16.0, sWy / 16.0, P.seed + 353, 2) - 0.5) * 4.1;
  let px = sWx + warpX;
  let py = sWy + warpY;

  let scallop = (foamFbm2(sWx / 5.5, sWy / 5.5, P.seed + 619, 2) - 0.5) * 0.95 * ms;
  let shoreLip = (1.0 - smoothStep(0.7 * ms + scallop, 1.2 * ms + scallop, d))
    * smoothStep(0.08, 0.42, exposure);

  let cellInner = 4.8;
  let edgeInner = roundedVoronoiEdge(px / cellInner, py / cellInner, P.seed + 503, 0.30);
  let totalNorm = clamp01(d / max(1e-4, outerOpenW));
  let innerFade = (1.0 - smoothStep(innerBandW * 0.72, innerBandW * 1.12, d)) * smoothStep(0.20, 0.60, exposure);
  let innerWebW = (0.25 * pow(1.0 - clamp01(d / max(1e-4, innerBandW * 1.15)), 1.75)) * (0.35 + 0.65 * exposure);
  var fullHoles = 0.0;
  if (innerWebW > 0.008 && innerFade > 0.02) {
    fullHoles = (1.0 - smoothStep(max(0.0, innerWebW - 0.017), innerWebW + 0.017, edgeInner)) * smoothStep(0.02, 0.25, innerFade);
  }

  let cellOuter = 6.6;
  let edgeOuter = roundedVoronoiEdge((px + 3.4) / cellOuter, (py - 2.4) / cellOuter, P.seed + 719, 0.36);
  let outerStart = innerBandW * (0.40 + 0.25 * exposure);
  let outerDistFrac = clamp01((d - outerStart) / max(1e-4, outerOpenW - outerStart));
  let outerEnv = smoothStep(outerStart, innerBandW * 0.92 + 0.7 * ms, d)
    * (1.0 - smoothStep(0.55, 1.0, outerDistFrac))
    * smoothStep(0.10, 0.48, exposure);
  let ringBreak = foamFbm2(px / 6.6, py / 6.6, P.seed + 829, 2);
  let openArcMask = smoothStep(0.26 + outerDistFrac * 0.30, 0.40 + outerDistFrac * 0.30, ringBreak);
  let narrowW = (0.072 * pow(1.0 - outerDistFrac, 1.45) + 0.014) * (1.0 - 0.35 * totalNorm);
  var openCircles = 0.0;
  if (outerEnv > 0.02 && openArcMask > 0.02) {
    openCircles = (1.0 - smoothStep(max(0.0, narrowW - 0.013), narrowW + 0.013, edgeOuter)) * openArcMask * smoothStep(0.02, 0.22, outerEnv);
  }

  let coastFoam = max(shoreLip * 0.92, max(fullHoles * 0.90, openCircles * 0.85));
  if (coastFoam <= 0.015) { return 0.0; }
  return jsRound(clamp01(coastFoam) * ${COAST_LACE} * 255.0);
}

/** Tones, outline and the readback layout. */
@compute @workgroup_size(16, 16)
fn finish(@builtin(global_invocation_id) id: vec3u) {
  if (!inside(id)) { return; }
  let x = i32(id.x);
  let y = i32(id.y);
  let i = y * P.width + x;
  var water = cell(water_, i);
  let oceanCov = cell(oceanCov_, i);
  let flags = flagsAt(i);
  // The river's own core keeps ocean marks off the channel at its mouth.
  let blend = oceanCov / 255.0;
  var channel = 0.0;
  if (cell(river_, i) == 1.0 && blend < 1.0 && cell(toPool_, i) > P.flowClearance) {
    channel = jsRound(max(cell(fill_, i), water) * (1.0 - smoothStep(0.08, 0.82, blend)));
  }
  let detail = (flags & (DETAIL | CLEAN)) == (DETAIL | CLEAN);
  let openSea = detail && channel <= 28.0 && cell(open_, i) >= 0.5;
  if (P.waves == 1) {
    let away = cell(eff_, i);
    result[2 * P.cropCells + i] = bitcast<u32>(select(-1.0 - away, away, openSea));
  }
  let cx = x - P.cropX;
  let cy = y - P.cropY;
  if (cx < 0 || cy < 0 || cx >= P.cropWidth || cy >= P.cropHeight) { return; }
  var tone = cell(tone_, i);
  if (water > 0.0 && oceanCov < 128.0) {
    // Mike Schley watercolor wash: richer blue pooling along banks brightening
    // into a luminous ice-blue sheen down the river center, with NW bank shade.
    let dLand = cell(toLand_, i);
    let bankBloom = smoothStep(0.4, 5.2 * P.inlandScale, dLand);
    let dxL = atClamped(toLand_, x + 1, y) - atClamped(toLand_, x - 1, y);
    let dyL = atClamped(toLand_, x, y + 1) - atClamped(toLand_, x, y - 1);
    let nwShade = clamp01((dxL + dyL) * 0.35) * (1.0 - smoothStep(0.4, 4.2 * P.inlandScale, dLand));
    let grainN = valueNoise(f32(x + P.offsetX) / (18.0 * P.inlandScale), f32(y + P.offsetY) / (18.0 * P.inlandScale), P.seed + 4391, 769);
    tone = 168.0 + bankBloom * 80.0 - nwShade * 28.0 + (grainN - 0.5) * 14.0;
    let lake = cell(lake_, i);
    if (lake > 0.0) {
      let basinFade = smoothStep(3.0 * P.inlandScale, 16.0 * P.inlandScale, dLand);
      let lakeT = clamp01(lake / P.lakeFullDepth) * basinFade;
      let deepLakeTone = 148.0 + 98.0 * (0.5 * (1.0 + cos(lakeT * 3.141592653589793)));
      tone = min(tone, deepLakeTone);
    }
    tone = jsRound(clamp(tone, 0.0, 255.0));
  }
  let ring = outline(x, y, i);
  var flowVal = cell(flow_, i);
  if (detail) {
    // Next to the traced shoreline the fill already follows the curve.
    if (abs(cell(shore_, i)) >= 1.5) { water = max(water, jsRound(cell(ocean_, i) * 255.0)); }
    let dist = cell(coastD_, i);
    let globalX = f32(x + P.offsetX);
    let globalY = f32(y + P.offsetY);
    let invScale = 1.0 / max(1.0, P.washPixels * 2.35);
    let sx = globalX * invScale;
    let sy = globalY * invScale;
    let wx = (valueNoise(sx, sy, P.seed + 4111, 701) - 0.5) * 1.55;
    let wy = (valueNoise(sx + 5.3, sy + 1.7, P.seed + 4127, 709) - 0.5) * 1.55;
    let broad = valueNoise(sx * 1.15 + wx, sy * 1.15 + wy, P.seed + 4133, 719);
    let fine = valueNoise(sx * 3.1 + wx * 1.4, sy * 3.1 + wy * 1.4, P.seed + 4153, 727);
    let micro = valueNoise(sx * 7.4 + wx * 2.0, sy * 7.4 + wy * 2.0, P.seed + 4177, 743);
    let ms = max(0.25, P.inlandScale);
    let paperTooth = valueNoise(globalX / (7.5 * ms), globalY / (7.5 * ms), P.seed + 4199, 747);
    let plume = smoothStep(0.22, 0.80, broad);
    let localWash = max(1.0, P.washPixels * (0.35 + 2.35 * plume));
    let shelfD = dist / localWash;
    let step1 = smoothStep(0.21, 0.27, shelfD);
    let step2 = smoothStep(0.51, 0.57, shelfD);
    let step3 = smoothStep(0.83, 0.89, shelfD);
    let terraced = 0.96 - step1 * 0.31 - step2 * 0.31 - step3 * 0.31;
    let continuous = 0.5 * (1.0 + cos(clamp01(shelfD) * 3.141592653589793));
    let watercolorGrain = ((fine * 0.48 + micro * 0.30 + paperTooth * 0.22) - 0.5) * (0.06 + 0.24 * P.oceanGrain);
    let coastShallow = clamp01(terraced * P.bathyTerraces + continuous * (1.0 - P.bathyTerraces) + watercolorGrain);
    tone = jsRound(coastShallow * 255.0);

    // Crisp Mike Schley bathymetric contours + tight broken parallel coastal ripples.
    if (P.contours == 1 && channel <= 28.0) {
      let lineHalf = max(0.45, 0.36 * ms);
      let bWobble = (fine - 0.5) * 2.2 * ms;
      let bBreak = smoothStep(0.18, 0.42, valueNoise(globalX / (42.0 * ms), globalY / (42.0 * ms), P.seed + 4211, 751));
      var coastInk = 0.0;
      if (P.bathyContours > 0.005) {
        let bScale = P.bathyContours / 0.46;
        let bVals = array<f32, 3>(0.24, 0.54, 0.86);
        let bOpac = array<f32, 3>(0.46, 0.35, 0.24);
        for (var b = 0; b < 3; b++) {
          let pxAway = abs((shelfD - bVals[b]) * localWash + bWobble);
          if (pxAway < lineHalf + 0.7) {
            let stroke = (1.0 - smoothStep(lineHalf * 0.45, lineHalf + 0.65, pxAway)) * bOpac[b] * bScale * (0.45 + 0.55 * bBreak);
            coastInk = max(coastInk, stroke);
          }
        }
      }
      let rippleBands = min(6, P.coastRippleCount);
      if (rippleBands > 0 && dist >= 2.2 * ms && dist <= 56.0 * ms) {
        let rWobble = (valueNoise(globalX / (14.0 * ms), globalY / (14.0 * ms), P.seed + 4231, 757) - 0.5) * 1.5 * ms;
        let dw = dist + rWobble;
        let rPos = array<f32, 6>(4.8, 11.0, 18.8, 28.0, 38.5, 50.0);
        let rOpac = array<f32, 6>(0.60, 0.44, 0.30, 0.19, 0.13, 0.09);
        let rTh = array<f32, 6>(0.22, 0.35, 0.47, 0.57, 0.64, 0.70);
        for (var r = 0; r < rippleBands; r++) {
          let rDist = abs(dw - rPos[r] * ms);
          if (rDist < lineHalf + 0.6) {
            let sp = max(10.0, 24.0 - f32(r) * 2.5) * ms;
            let brk = valueNoise(globalX / sp + f32(r) * 5.7, globalY / sp - f32(r) * 3.1, P.seed + 4253, 761);
            let rFade = smoothStep(rTh[r], rTh[r] + 0.18, brk);
            let stroke = (1.0 - smoothStep(lineHalf * 0.4, lineHalf + 0.55, rDist)) * rOpac[r] * rFade;
            coastInk = max(coastInk, stroke);
          }
        }
      }
      let inkByte = jsRound(clamp01(coastInk * P.ringOpacity) * 255.0);
      let existingAlpha = flowVal - floor(flowVal / 256.0) * 256.0;
      if (inkByte > existingAlpha) {
        flowVal = inkByte + 256.0 * 75.0;
      }
    }
  }
  var turbulence = 0.0;
  if (P.turbulence == 1 && openSea) { turbulence = turbulenceInk(x, y); }
  var coastalFoam = 0.0;
  if (P.coastalFoam == 1 && detail && channel <= 28.0) {
    coastalFoam = coastalSpongyFoam(x, y, cell(coast_, i), max(0.25, P.foamScale));
  }
  let o = cy * P.cropWidth + cx;
  result[o] = u32(water) | (u32(jsRound(clamp01(cell(pool_, i)) * 255.0)) << 8u) | (u32(tone) << 16u) | (u32(ring) << 24u);
  result[P.cropCells + o] = u32(turbulence) | (u32(flowVal) << 8u) | (u32(coastalFoam) << 24u);
}
`;

const ENTRY_POINTS = [
  "masks", "bodyStart", "bodyUnite", "bodyMeasure", "bodyApply", "wipe",
  "riverFill", "riverResolve", "riverSoften", "riverDilate", "riverClose",
  "distanceColumns", "distanceRows", "combine", "gauss", "merge",
  "shorePoints", "shoreCount", "shoreLinks", "shoreMovable", "shoreRelax", "shoreBand", "shoreApply", "shoreExtend",
  "ridgeRows", "ridgeColumns", "waterBlur", "inlandContours", "finish",
] as const;
type EntryPoint = (typeof ENTRY_POINTS)[number];

interface Step {
  entry: EntryPoint;
  source?: Slot;
  target?: Slot;
  radius?: number;
  axis?: number;
  mode?: number;
}

/** Values per river segment. */
const SEGMENT_VALUES = 8;

export class WaterTileGpu extends TileComputeChain<EntryPoint> {
  static async create(sampler: ExportTileGpuSampler): Promise<WaterTileGpu> {
    return new WaterTileGpu(sampler, await TileComputeChain.compile(sampler, SHADER, ENTRY_POINTS, true));
  }

  /** Builds one tile's water. Throws when the GPU cannot; the caller then uses the CPU path. */
  async render(input: WaterTileGpuInput): Promise<WaterTileGpuSurface> {
    const { frame, crop } = input;
    const { width, height } = frame;
    const total = width * height;
    const cells = alignedCells(total);
    const cropCells = crop.width * crop.height;
    const segments = packSegments(input.riverSplines, resolveWaterTileSettings(input.options, width).seed);
    const waveCells = input.skipWaves ? 0 : total;
    const resultBytes = (cropCells * 2 + waveCells) * 4;
    const readbackBytes = Math.ceil((resultBytes + 4) / 16) * 16;
    const counterOffset = cells * 8;
    const arenaBytes = SLOTS.length * cells * 4;
    return this.run(readbackBytes, ({ encoder, readback, upload, owned }) => {
      const arena = this.arena(arenaBytes);
      const atoms = this.keep("atoms", counterOffset + 16, GPU_STORAGE | GPU_COPY_SRC | GPU_COPY_DST);
      const result = this.keep("result", resultBytes, GPU_STORAGE | GPU_COPY_SRC);
      const indirect = this.keep("indirect", 16, GPU_INDIRECT | GPU_COPY_DST);
      const { params, tables, steps } = this.plan(input, cells, segments);
      const opData = new ArrayBuffer(steps.length * OP_STRIDE);
      steps.forEach((step, index) => {
        new Int32Array(opData, index * OP_STRIDE, 5).set([
          step.source ? slotOf(step.source) : 0, step.target ? slotOf(step.target) : 0,
          step.radius ?? 0, step.axis ?? 0, step.mode ?? 0,
        ]);
      });
      const bindGroup = this.bindGroup([
        arena, upload(tables, GPU_STORAGE), upload(new Uint32Array(4), GPU_STORAGE), result,
        upload(params, GPU_UNIFORM), upload(opData, GPU_UNIFORM), atoms,
      ]);
      // Pools and lakes a map does not have read as zero.
      for (const field of INPUTS) {
        if (!input.fields[field]) encoder.clearBuffer(arena, slotOf(field) * cells * 4, cells * 4);
      }
      encoder.clearBuffer(atoms, counterOffset, 16);
      const sampled = INPUTS.filter(field => input.fields[field]);
      let pass = encoder.beginComputePass();
      owned.push(...this.sampler.encodeSamples(
        pass, sampled.map(field => input.fields[field]!), input.outputWidth, input.outputHeight,
        arena, sampled.map(field => slotOf(field) * cells * 4),
      ));
      const columns = Math.ceil(width / 64);
      const rows = Math.ceil(height / 64);
      steps.forEach((step, index) => {
        const { entry } = step;
        pass.setPipeline(this.pipelines[entry]);
        pass.setBindGroup(0, bindGroup, [index * OP_STRIDE]);
        if (entry === "riverFill") pass.dispatchWorkgroups(Math.ceil(segments.length / SEGMENT_VALUES / 64));
        else if (entry === "distanceColumns") pass.dispatchWorkgroups(columns);
        else if (entry === "distanceRows") pass.dispatchWorkgroups(rows);
        else if (entry === "waterBlur") {
          const [lines, length] = step.axis === 0 ? [height, width] : [width, height];
          pass.dispatchWorkgroups(Math.ceil(lines / 16), Math.ceil(length / BLUR_CHUNK / 4));
        } else if (entry === "shoreCount") {
          // The shoreline passes are sized by the points just counted.
          pass.dispatchWorkgroups(1);
          pass.end();
          encoder.copyBufferToBuffer(atoms, counterOffset + 4, indirect, 0, 12);
          pass = encoder.beginComputePass();
        } else if (entry === "shoreMovable" || entry === "shoreRelax" || entry === "shoreBand") {
          pass.dispatchWorkgroupsIndirect(indirect, 0);
        } else pass.dispatchWorkgroups(Math.ceil(width / 16), Math.ceil(height / 16));
      });
      pass.end();
      encoder.copyBufferToBuffer(result, 0, readback, 0, resultBytes);
      encoder.copyBufferToBuffer(atoms, counterOffset, readback, resultBytes, 4);
    }, (bytes) => {
      if (new Uint32Array(bytes, resultBytes, 1)[0] > cells) {
        throw new TileComputeError("Tile has more shoreline points than the GPU chain holds");
      }
      return {
        width: crop.width,
        height: crop.height,
        body: new Uint8Array(bytes.slice(0, cropCells * 4)),
        marks: new Uint8Array(bytes.slice(cropCells * 4, cropCells * 8)),
        waveDistance: waveCells > 0 ? new Float32Array(bytes.slice(cropCells * 8, resultBytes)) : undefined,
      };
    });
  }

  private plan(input: WaterTileGpuInput, cells: number, segments: Float32Array) {
    const { frame, crop, options } = input;
    const { width, height } = frame;
    const settings = resolveWaterTileSettings(options, width);
    const scale = settings.markScale;

    const tables = new Float32Array(width + height + segments.length);
    for (let x = 0; x < width; x++) tables[x] = Math.floor((x + settings.offsetX) / scale);
    for (let y = 0; y < height; y++) tables[width + y] = Math.floor((y + settings.offsetY) / scale);
    tables.set(segments, width + height);

    const contour = settings.contour;
    const turn = (angle: number) => angle % (Math.PI * 2);
    const integers: Record<(typeof INTEGERS)[number], number> = {
      width, height, cells,
      cropX: crop.x - frame.x, cropY: crop.y - frame.y,
      cropWidth: crop.width, cropHeight: crop.height, cropCells: crop.width * crop.height,
      offsetX: settings.offsetX, offsetY: settings.offsetY,
      segments: segments.length / SEGMENT_VALUES, segmentBase: width + height,
      // filterSmallOceanComponents with its minimum of 16 cells.
      minOceanCells: Math.min(16, Math.max(1, Math.floor(width * height * 0.05))),
      bankStride: settings.stride,
      contourOffsetX: contour.offsetX, contourOffsetY: contour.offsetY, contourStride: contour.stride,
      seed: settings.seed, contourSeed: contour.seed,
      ring: settings.outlineThickness > 0 && settings.outlineOpacity > 0 ? 1 : 0,
      contours: contour.enabled ? 1 : 0,
      turbulence: settings.turbulence.strength > 0 ? 1 : 0,
      waves: input.skipWaves ? 0 : 1,
      ridgeRadius: contour.ridgeRadius,
      coastRippleCount: settings.oceanRippleCount,
      coastalFoam:
        options.showWaterDetails !== false &&
        options.showOceanDetails !== false &&
        options.deepOceanSwells !== false
          ? 1
          : 0,
    };
    const { turbulence } = settings;
    const floats: Record<(typeof FLOATS)[number], number> = {
      threshold: settings.riverThresholdKm2,
      bridgeGap: settings.poolRiverBridgeGap,
      band: settings.shoreBand,
      inlandScale: settings.inlandToneScale,
      foamScale: settings.inlandToneScale * settings.coastalFoamScale,
      lakeFullDepth: settings.lakeFullDepthM,
      flowClearance: settings.poolFlowClearance,
      ringHalf: settings.outlineThickness * 0.5,
      ringOpacity: settings.outlineOpacity,
      ringNoise: 0.06 / (1 + settings.outlineSmoothing),
      washPixels: settings.coastWashPixels(input.dxMeters, input.dyMeters),
      bathyTerraces: settings.coastBathymetryTerraces,
      bathyContours: settings.coastBathymetryContourOpacity,
      oceanGrain: settings.oceanWatercolorGrain,
      cScale: contour.scale,
      halfWidth: contour.halfWidth,
      thinInk: contour.thinLineInk,
      targetDepth: contour.targetDepth,
      mouthClearance: contour.mouthClearance,
      poolSegment: contour.poolSegmentLength,
      riverSegment: contour.riverSegmentLength,
      densityShift: contour.densityShift,
      poolFirst: contour.poolFirstDepth,
      poolSpacing: contour.poolRingSpacing,
      tooth: contour.toothVariation,
      fullPoolDepth: contour.fullPoolDepth,
      minPoolFirst: contour.minPoolFirstDepth,
      minPoolSpacing: contour.minPoolRingSpacing,
      twinBank: contour.twinBankHalfWidth,
      minCentre: contour.minCentreHalfWidth,
      contourOpacity: contour.opacity,
      alongPeriod: turbulence.alongPeriod,
      acrossPeriod: turbulence.acrossPeriod,
      turbulenceStrength: turbulence.strength,
      // Offsets inside whole turns, so the shader's angles stay precise.
      angleBase: turn(settings.seed * 0.037),
      angleX: turn((settings.offsetX + settings.seed * 13) * 0.008),
      angleY: turn((settings.offsetY - settings.seed * 7) * 0.006),
      angleXY: turn((settings.offsetX + settings.offsetY) * 0.003),
      openStart: turbulence.transitionStart,
      openEnd: turbulence.transitionEnd,
    };

    const steps: Step[] = [];
    const add = (entry: EntryPoint, step: Omit<Step, "entry"> = {}) => { steps.push({ entry, ...step }); };
    const distance = (mode: number, target: Slot) => {
      add("distanceColumns", { mode });
      add("distanceRows", { mode, target });
    };
    const bodies = (mode: number) => {
      for (const entry of ["bodyStart", "bodyUnite", "bodyMeasure", "bodyApply"] as const) add(entry, { mode });
    };
    /** `count` 1-2-1 passes alternating between two slots; returns the last one written. */
    const gauss = (source: Slot, a: Slot, b: Slot, count: number): Slot => {
      let from = source;
      for (let index = 0; index < count; index++) {
        const target = index % 2 === 0 ? a : b;
        add("gauss", { source: from, target });
        from = target;
      }
      return from;
    };
    add("masks");
    bodies(0);
    add("wipe");
    if (segments.length > 0) add("riverFill");
    add("riverResolve");
    add("riverSoften");
    add("riverDilate");
    add("riverClose");
    distance(0, "toPool");
    distance(1, "toLand");
    add("combine");
    const combined = gauss("tmpA", "tmpB", "tmpA", settings.coveragePasses);
    add("merge", {
      source: combined,
      target: gauss("ocean", "tmpC", "toLand", settings.coveragePasses),
    });
    add("shorePoints");
    add("shoreCount");
    add("shoreLinks");
    add("shoreMovable");
    const relaxed = settings.shoreSmoothingPasses;
    for (let index = 0; index < relaxed; index++) add("shoreRelax", { mode: index % 2 });
    add("wipe", { mode: 1 });
    add("shoreBand", { mode: relaxed % 2 });
    add("shoreApply");
    distance(2, "toLand");
    add("shoreExtend");
    distance(3, "toOcean");
    if (contour.enabled) {
      if (input.fields.pool) bodies(1);
      add("ridgeRows");
      add("ridgeColumns");
    }
    const smoothed = gauss("coast", "tmpA", "coastD", settings.coastSmoothingPasses);
    // smoothFieldSeparable: two passes for the wash, one more for the marks.
    const radius = Math.max(1, Math.min(
      Math.floor(settings.coastSmoothingPasses * scale), Math.floor(Math.min(width, height) / 4),
    ));
    const blur = (source: Slot, target: Slot) => {
      add("waterBlur", { source, target: "tmpB", radius, axis: 0 });
      add("waterBlur", { source: "tmpB", target, radius, axis: 1 });
    };
    blur(smoothed, "tmpC");
    blur("tmpC", "coastD");
    blur("coastD", "eff");
    add("inlandContours");
    add("finish");
    return {
      params: TileComputeChain.packUniforms([], INTEGERS.map(name => integers[name]), FLOATS.map(name => floats[name])),
      tables,
      steps,
    };
  }
}

/** Every spline segment with the tones renderWaterOverlay gives its ends. */
function packSegments(splines: readonly RiverSpline[], seed: number): Float32Array<ArrayBuffer> {
  let count = 0;
  for (const { samples } of splines) count += Math.max(0, samples.length - 1);
  const packed = new Float32Array(count * SEGMENT_VALUES);
  let offset = 0;
  for (const { samples } of splines) {
    for (let index = 0; index + 1 < samples.length; index++) {
      for (const point of [samples[index], samples[index + 1]]) {
        packed[offset++] = point.x;
        packed[offset++] = point.y;
        packed[offset++] = point.radius;
        packed[offset++] = Math.min(245, Math.round(
          105 + point.order * 14 + Math.min(9, point.radius) * 8 + (hash01(point.sourceIndex + seed, 181) - 0.5) * 18,
        ));
      }
    }
  }
  return packed;
}
