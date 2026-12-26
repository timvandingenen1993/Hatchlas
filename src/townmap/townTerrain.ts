/**
 * Fine terrain for a town map: a few kilometres cut from the region DEM and
 * refined to a couple of metres per cell.
 *
 * The region DEM only knows the broad shape (one sample every ~66 m), so the
 * smaller hills, gullies and shoreline are generated: repeated 2x upsampling
 * with noise and stream-power erosion (implicit scheme of Braun & Willett
 * 2013), always corrected back to the region's broad shape. Rivers that enter
 * from outside the map keep the catchment they have on the region map.
 */
import type { RiverCourse } from "../terrain/mountainBaseDEM";
import type { MapPoint, RoadKind } from "../structures/types";
import { SimplexNoise } from "../core/noise";
import { buildDistanceField } from "../rendering/cartographicStrokeRenderer";

export interface RegionGrid {
  /** Metres; ignored where `ocean` is 1. */
  elevation: Float32Array;
  ocean: Uint8Array;
  width: number;
  height: number;
  cellM: number;
}

/** A region road leaving the town towards its next stop. */
export interface RoadLeg {
  name: string;
  kind: RoadKind;
  to: MapPoint;
}

export interface TownTerrainRequest {
  region: RegionGrid;
  centre: MapPoint;
  /** Width and height of the map. */
  km: number;
  /** Output samples per side; a power of two of at least 256. */
  size: number;
  legs: RoadLeg[];
  /** A town with the sea this close is a port, and is moved to `gapM` from the shore. */
  harbour: { reachM: number; gapM: number };
}

export interface TownTerrain {
  /** Metres; NaN is sea. */
  elevation: Float32Array;
  size: number;
  /** Region lake water depth in metres (0 outside lakes), when a lake lies on the map. */
  lakeDepthM?: Float32Array;
  /** Every river and stream, as the line it is drawn along. */
  rivers: RiverCourse[];
  /** Coarse road courses from the town to the map edge, in map coordinates. */
  roads: { name: string; kind: RoadKind; points: MapPoint[] }[];
}

type Point = [number, number];

/** A place along a river: metres from the map corner, and half the river's width. */
type Station = [x: number, y: number, half: number];

interface River {
  points: Station[];
  areaKm2: number;
}

const DX = [1, 1, 0, -1, -1, -1, 0, 1];
const DY = [0, 1, 1, 1, 0, -1, -1, -1];
const STEP = DX.map((dx, i) => Math.hypot(dx, DY[i]));

/** Catchment from which a region river is drawn into the town map. */
const RIVER_CATCHMENT_KM2 = 6;
/** Cells finer than this only get the ground of the coarser ones, enlarged smoothly. */
const FINEST_EROSION_M = 2;
/** Reach of the soil creep that rounds slopes between gullies. */
const CREEP_M = 4;
const CREEP = 0.15;
/** Land rising to these heights in metres is among the mountains, whose flanks are broad and calm rather than cut by small gullies. */
const HIGH_LAND_M = [450, 700] as const;
/** Below this support the terrain is generated instead of taken from the region. */
const BROAD_SHAPE_M = 200;
const START_SIZE = 128;
/** Smaller streams start here. */
const STREAM_CATCHMENT_KM2 = 1.5;
/** A town belongs at a river with at least this catchment. */
const TOWN_RIVER_KM2 = 25;

/** Half the width of a river, wider than life so it reads on the map; a spring starts narrow. */
function halfWidthM(areaKm2: number, fromSpringM = Infinity): number {
  const full = Math.min(45, 4.5 + 2.2 * Math.pow(areaKm2, 0.42));
  return 2 + (full - 2) * Math.min(1, fromSpringM / 320);
}

function hash(x: number, y: number, k: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(k, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 2147483648 - 1;
}

/** Value noise in -1..1. */
function noise(x: number, y: number, k: number): number {
  const i = Math.floor(x);
  const j = Math.floor(y);
  let u = x - i;
  let v = y - j;
  u = u * u * (3 - 2 * u);
  v = v * v * (3 - 2 * v);
  const a = hash(i, j, k);
  const b = hash(i + 1, j, k);
  const c = hash(i, j + 1, k);
  const d = hash(i + 1, j + 1, k);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

const reliefNoise = new Map<number, SimplexNoise>();

/** Noise for the ground, in -1..1. Unlike `noise` it has no lattice lines, which would show as straight edges in the light. */
function relief(x: number, y: number, k: number): number {
  let field = reliefNoise.get(k);
  if (!field) reliefNoise.set(k, field = new SimplexNoise(k * 7919 + 17));
  return field.noise2D(x * 0.72, y * 0.72);
}

/** Cell queue ordered by height in 1 cm buckets: linear time for millions of cells. */
class HeightQueue {
  private readonly head: Int32Array;
  private readonly next: Int32Array;
  private cursor = 0;
  private count = 0;
  private readonly floor: number;
  constructor(cells: number, floor: number, ceiling: number) {
    this.floor = floor;
    this.head = new Int32Array(Math.ceil((ceiling - floor) * 100) + 2).fill(-1);
    this.next = new Int32Array(cells);
  }
  push(cell: number, height: number): void {
    const bucket = Math.max(0, Math.min(this.head.length - 1, Math.floor((height - this.floor) * 100)));
    this.next[cell] = this.head[bucket];
    this.head[bucket] = cell;
    if (bucket < this.cursor) this.cursor = bucket;
    this.count++;
  }
  pop(): number {
    if (this.count === 0) return -1;
    while (this.head[this.cursor] < 0) this.cursor++;
    const cell = this.head[this.cursor];
    this.head[this.cursor] = this.next[cell];
    this.count--;
    return cell;
  }
}

function range(values: Float32Array): [number, number] {
  let low = Infinity;
  let high = -Infinity;
  for (const value of values) {
    if (value < low) low = value;
    if (value > high) high = value;
  }
  return [low, high];
}

/** Accumulates `area` along receivers; a cell that receives itself is an outlet. */
function accumulate(receiver: Int32Array, area: Float32Array): Int32Array {
  const cells = receiver.length;
  const degree = new Uint8Array(cells);
  for (let c = 0; c < cells; c++) if (receiver[c] !== c) degree[receiver[c]]++;
  const order = new Int32Array(cells);
  let write = 0;
  for (let c = 0; c < cells; c++) if (degree[c] === 0) order[write++] = c;
  for (let read = 0; read < write; read++) {
    const c = order[read];
    const r = receiver[c];
    if (r === c) continue;
    area[r] += area[c];
    if (--degree[r] === 0) order[write++] = r;
  }
  return order;
}

/** Height differences within this distance make a place mountain ground, if it lies high enough. */
const MOUNTAIN_REACH_M = 400;
const MOUNTAIN_RELIEF_M = 150;
const MOUNTAIN_HEIGHT_M = 250;

/** Whether a stream may spring here: only on mountain ground. */
function isMountain(heightAt: (dxM: number, dyM: number) => number): boolean {
  const here = heightAt(0, 0);
  if (here < MOUNTAIN_HEIGHT_M) return false;
  let low = here;
  let high = here;
  for (let a = 0; a < 16; a++) {
    const reach = MOUNTAIN_REACH_M * (a % 2 ? 1 : 0.55);
    const height = heightAt(reach * Math.cos(a * Math.PI / 8), reach * Math.sin(a * Math.PI / 8));
    low = Math.min(low, height);
    high = Math.max(high, height);
  }
  return high - low >= MOUNTAIN_RELIEF_M;
}

/**
 * Follows a stream up its valley from where it is first large enough to draw,
 * to mountain ground or to where it enters the map. Returns the cells from
 * there down to `source`, or null when it would spring in open lowland.
 */
function headwater(
  source: number, width: number, receiver: Int32Array, area: Float32Array,
  entersMap: (cell: number) => boolean, mountain: (cell: number) => boolean,
): number[] | null {
  const up = [source];
  for (let c = source; ;) {
    if (entersMap(c) || mountain(c)) return up.reverse();
    let from = -1;
    for (let d = 0; d < 8; d++) {
      const q = c + DX[d] + DY[d] * width;
      if (q >= 0 && q < receiver.length && q !== c && receiver[q] === c && (from < 0 || area[q] > area[from])) from = q;
    }
    if (from < 0) return null;
    up.push(from);
    c = from;
  }
}

/** Drainage of the whole region: receiver per cell, catchment in km2, and river-fed lakes. */
export interface RegionDrainage {
  receiver: Int32Array;
  areaKm2: Float32Array;
  /** Lake water surface elevation in metres (0 outside lakes). */
  lakeSurfaceM: Float32Array;
  /** 1 where the cell belongs to a river-fed lake. */
  lakeMask: Uint8Array;
}

export function regionDrainage(region: RegionGrid): RegionDrainage {
  const { width, height, ocean, cellM } = region;
  const cells = width * height;
  const rawElev = new Float32Array(cells);
  const filled = new Float32Array(cells);
  for (let c = 0; c < cells; c++) {
    const z = ocean[c] ? 0 : Math.max(0.1, region.elevation[c]);
    rawElev[c] = z;
    filled[c] = z;
  }
  const queue = new HeightQueue(cells, 0, range(filled)[1] + 50);
  const seen = new Uint8Array(cells);
  for (let y = 0, c = 0; y < height; y++) {
    for (let x = 0; x < width; x++, c++) {
      if (!ocean[c] && x > 0 && y > 0 && x < width - 1 && y < height - 1) continue;
      seen[c] = 1;
      queue.push(c, filled[c]);
    }
  }
  for (let c = queue.pop(); c >= 0; c = queue.pop()) {
    const x = c % width;
    const y = (c - x) / width;
    for (let d = 0; d < 8; d++) {
      const nx = x + DX[d];
      const ny = y + DY[d];
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const n = ny * width + nx;
      if (seen[n]) continue;
      seen[n] = 1;
      filled[n] = Math.max(filled[n], filled[c] + 0.002);
      queue.push(n, filled[n]);
    }
  }
  const receiver = new Int32Array(cells);
  const areaKm2 = new Float32Array(cells).fill((cellM * cellM) / 1e6);
  for (let y = 0, c = 0; y < height; y++) {
    for (let x = 0; x < width; x++, c++) {
      receiver[c] = c;
      if (ocean[c] || x === 0 || y === 0 || x === width - 1 || y === height - 1) continue;
      let best = 0;
      for (let d = 0; d < 8; d++) {
        const n = c + DX[d] + DY[d] * width;
        const slope = (filled[c] - filled[n]) / STEP[d];
        if (slope > best) {
          best = slope;
          receiver[c] = n;
        }
      }
    }
  }
  accumulate(receiver, areaKm2);

  // Detect river-fed lakes (closed depressions large, deep and well-fed enough to hold water).
  const lakeSurfaceM = new Float32Array(cells);
  const lakeMask = new Uint8Array(cells);
  const cellAreaKm2 = (cellM * cellM) / 1e6;
  const minLakeCells = Math.max(6, Math.ceil(0.02 / Math.max(1e-9, cellAreaKm2)));
  const visited = new Uint8Array(cells);
  const stack: number[] = [];
  for (let start = 0; start < cells; start++) {
    if (visited[start] || ocean[start] || filled[start] - rawElev[start] <= 0.25) continue;
    visited[start] = 1;
    stack.push(start);
    const members: number[] = [];
    let maxDepth = 0;
    let maxArea = 0;
    let spillLevel = Infinity;
    while (stack.length > 0) {
      const c = stack.pop()!;
      members.push(c);
      const depth = filled[c] - rawElev[c];
      if (depth > maxDepth) maxDepth = depth;
      if (areaKm2[c] > maxArea) maxArea = areaKm2[c];
      if (filled[c] < spillLevel) spillLevel = filled[c];
      const x = c % width;
      const y = (c - x) / width;
      for (let d = 0; d < 8; d++) {
        const nx = x + DX[d];
        const ny = y + DY[d];
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const n = ny * width + nx;
        if (visited[n] || ocean[n] || filled[n] - rawElev[n] <= 0.25) continue;
        visited[n] = 1;
        stack.push(n);
      }
    }
    if (members.length < minLakeCells || maxDepth < 2.0 || maxArea < RIVER_CATCHMENT_KM2) continue;
    for (const c of members) {
      lakeMask[c] = 1;
      lakeSurfaceM[c] = spillLevel;
    }
  }
  return { receiver, areaKm2, lakeSurfaceM, lakeMask };
}

/** How strongly water keeps to the steepest way down; 1 spreads it, high values gather it in lines. */
const FLOW_FOCUS = 1.6;
const EROSION = 0.22;

/**
 * One implicit stream-power step; `base` cells and the frame are base level.
 * Water spreads over every lower neighbour. Sent to the steepest one alone it
 * can only run in eight directions, which combs hillsides with straight grooves.
 */
function erode(z: Float32Array, base: Uint8Array, n: number, cell: number, strength: number): void {
  const cells = n * n;
  const from = z.slice();
  const area = new Float32Array(cells).fill(cell * cell);
  const degree = new Uint8Array(cells);
  const outlet = (c: number) => {
    const x = c % n;
    return base[c] === 1 || x === 0 || x === n - 1 || c < n || c >= cells - n;
  };
  for (let c = 0; c < cells; c++) {
    if (outlet(c)) continue;
    for (let d = 0; d < 8; d++) {
      const q = c + DX[d] + DY[d] * n;
      if (from[q] < from[c]) degree[q]++;
    }
  }
  const order = new Int32Array(cells);
  let write = 0;
  for (let c = 0; c < cells; c++) if (degree[c] === 0) order[write++] = c;
  const share = new Float64Array(8);
  const shares = (c: number): number => {
    let total = 0;
    for (let d = 0; d < 8; d++) {
      const drop = (from[c] - from[c + DX[d] + DY[d] * n]) / STEP[d];
      // Diagonal neighbours touch along a shorter edge.
      share[d] = drop > 0 ? Math.pow(drop, FLOW_FOCUS) / STEP[d] : 0;
      total += share[d];
    }
    return total;
  };
  for (let read = 0; read < write; read++) {
    const c = order[read];
    if (outlet(c)) continue;
    const total = shares(c);
    for (let d = 0; d < 8; d++) {
      if (from[c + DX[d] + DY[d] * n] >= from[c]) continue;
      const q = c + DX[d] + DY[d] * n;
      if (total > 0) area[q] += (area[c] * share[d]) / total;
      if (--degree[q] === 0) order[write++] = q;
    }
  }
  for (let k = write - 1; k >= 0; k--) {
    const c = order[k];
    if (outlet(c)) continue;
    const total = shares(c);
    if (total <= 0) continue;
    const pull = strength * Math.pow(area[c], 0.45);
    let sum = z[c];
    let weight = 1;
    for (let d = 0; d < 8; d++) {
      if (share[d] === 0) continue;
      const f = (pull * share[d]) / (total * STEP[d] * cell);
      sum += f * z[c + DX[d] + DY[d] * n];
      weight += f;
    }
    z[c] = sum / weight;
  }
}

function boxBlur(source: Float32Array, n: number, radius: number): Float32Array {
  const middle = new Float32Array(n * n);
  const result = new Float32Array(n * n);
  const span = 2 * radius + 1;
  const pass = (from: Float32Array, to: Float32Array, along: number, across: number) => {
    for (let line = 0; line < n; line++) {
      const start = line * across;
      const at = (k: number) => from[start + (k < 0 ? 0 : k >= n ? n - 1 : k) * along];
      let sum = 0;
      for (let k = -radius; k <= radius; k++) sum += at(k);
      for (let k = 0; k < n; k++) {
        to[start + k * along] = sum / span;
        sum += at(k + radius + 1) - at(k - radius);
      }
    }
  };
  pass(source, middle, 1, n);
  pass(middle, result, n, 1);
  return result;
}

function upsample(z: Float32Array, n: number): Float32Array {
  const m = n * 2;
  const result = new Float32Array(m * m);
  for (let y = 0; y < m; y++) {
    const fy = Math.max(0, Math.min(n - 1.0001, (y + 0.5) / 2 - 0.5));
    const j = Math.floor(fy);
    const v = fy - j;
    for (let x = 0; x < m; x++) {
      const fx = Math.max(0, Math.min(n - 1.0001, (x + 0.5) / 2 - 0.5));
      const i = Math.floor(fx);
      const u = fx - i;
      const c = j * n + i;
      result[y * m + x] =
        (z[c] * (1 - u) + z[c + 1] * u) * (1 - v) + (z[c + n] * (1 - u) + z[c + n + 1] * u) * v;
    }
  }
  return result;
}

const spline = (t: number): number[] => [
  (1 - t) ** 3 / 6,
  (3 * t ** 3 - 6 * t * t + 4) / 6,
  (-3 * t ** 3 + 3 * t * t + 3 * t + 1) / 6,
  t ** 3 / 6,
];

/** Cubic B-spline sample of a cell-centred region field: smooth, no overshoot. */
function sampleSpline(at: (x: number, y: number) => number, x: number, y: number): number {
  const i = Math.floor(x - 0.5);
  const j = Math.floor(y - 0.5);
  const wx = spline(x - 0.5 - i);
  const wy = spline(y - 0.5 - j);
  let sum = 0;
  for (let q = 0; q < 4; q++) for (let p = 0; p < 4; p++) sum += wx[p] * wy[q] * at(i - 1 + p, j - 1 + q);
  return sum;
}

function sampleLinear(at: (x: number, y: number) => number, x: number, y: number): number {
  const i = Math.floor(x - 0.5);
  const j = Math.floor(y - 0.5);
  const u = x - 0.5 - i;
  const v = y - 0.5 - j;
  return (at(i, j) * (1 - u) + at(i + 1, j) * u) * (1 - v) + (at(i, j + 1) * (1 - u) + at(i + 1, j + 1) * u) * v;
}

/**
 * Drains every pit by cutting its rim down to the pit floor. Only for finding
 * where water runs: on the map itself the cuts would look like brooks.
 */
function breachPits(z: Float32Array, outlet: Uint8Array, n: number): void {
  const cells = n * n;
  const [low, high] = range(z);
  const queue = new HeightQueue(cells, low - 5, high + 1);
  const parent = new Int32Array(cells).fill(-1);
  const seen = new Uint8Array(cells);
  for (let y = 0, c = 0; y < n; y++) {
    for (let x = 0; x < n; x++, c++) {
      if (!outlet[c] && x > 0 && y > 0 && x < n - 1 && y < n - 1) continue;
      seen[c] = 1;
      queue.push(c, z[c]);
    }
  }
  for (let c = queue.pop(); c >= 0; c = queue.pop()) {
    const x = c % n;
    const y = (c - x) / n;
    for (let d = 0; d < 8; d++) {
      const nx = x + DX[d];
      const ny = y + DY[d];
      if (nx < 0 || ny < 0 || nx >= n || ny >= n) continue;
      const q = ny * n + nx;
      if (seen[q]) continue;
      seen[q] = 1;
      parent[q] = c;
      let level = z[q];
      for (let p = c; p >= 0 && !outlet[p] && z[p] >= level; p = parent[p]) {
        level -= 0.0005;
        z[p] = level;
      }
      queue.push(q, z[q]);
    }
  }
}

/** The sea as it is drawn: the region's coarse shore, softened and given bays and points of its own. */
function shoreline(land: Float32Array, n: number, cell: number): Uint8Array {
  const sea = new Uint8Array(n * n);
  const shore = boxBlur(land, n, Math.max(1, Math.round(12 / cell)));
  for (let y = 0, c = 0; y < n; y++) {
    for (let x = 0; x < n; x++, c++) {
      const mx = x * cell;
      const my = y * cell;
      if (shore[c] < 0.02) { sea[c] = 1; continue; }
      if (shore[c] > 0.98) continue;
      // The land share falls from 1 to 0 over roughly 130 m.
      const wobble = 34 * noise(mx / 270, my / 270, 61) + 24 * noise(mx / 124, my / 124, 62)
        + 14 * noise(mx / 56, my / 56, 63) + 7 * noise(mx / 25, my / 25, 64) + 3 * noise(mx / 11, my / 11, 65);
      if (shore[c] + wobble / 150 < 0.47) sea[c] = 1;
    }
  }
  dropSpecks(sea, n, cell);
  return sea;
}

/**
 * Share of its height the ground has at each distance from the sea: none on
 * the beach, all of it a slope further inland. Hills rise from the drawn
 * shore this way instead of standing as a wall behind a level strip.
 */
function coastRise(sea: Uint8Array, n: number, cell: number): Float32Array | null {
  if (!sea.includes(1)) return null;
  const rise = buildDistanceField(Uint8Array.from(sea, (v) => (v ? 0 : 1)), n, n);
  for (let y = 0, c = 0; y < n; y++) {
    for (let x = 0; x < n; x++, c++) {
      if (sea[c]) { rise[c] = 0; continue; }
      const mx = x * cell;
      const my = y * cell;
      const beach = 11 + 8 * relief(mx / 170, my / 170, 301);
      const slope = 42 + 20 * relief(mx / 230, my / 230, 302);
      rise[c] = 1 - Math.exp(-Math.max(0, rise[c] * cell - beach) / slope);
    }
  }
  // Points where two shores are equally near leave creases in a distance.
  const reach = Math.max(1, Math.round(9 / cell));
  const smooth = boxBlur(boxBlur(rise, n, reach), n, reach);
  for (let c = 0; c < smooth.length; c++) smooth[c] = sea[c] ? 0 : smooth[c];
  return smooth;
}

/** Height of the ground a little inland, in metres, between which a beach gives way to a cliff. */
const BEACH_BACK_M = 5;
const CLIFF_BACK_M = 13;
/** How deep the sea has cut into the foot of a hill, and how far inland that still shifts the ground. */
const CLIFF_CUT_M = 26;
const CLIFF_REACH_M = 70;
/** Width of the cliff's face. */
const CLIFF_FACE_M = 15;

/**
 * Cuts the sea into the hills that stand at the shore: the ground moves
 * seaward, so a slope that would run out in the water breaks off above it.
 * Low shores keep their beach. `quiet` (0..1) leaves the landing of the settlement alone.
 */
function cutSeaCliffs(
  z: Float32Array, sea: Uint8Array, n: number, cell: number, quiet: (mx: number, my: number) => number,
): void {
  if (!sea.includes(1)) return;
  const distance = buildDistanceField(Uint8Array.from(sea, (v) => (v ? 0 : 1)), n, n);
  // Smoothed, the distance points straight inland also in narrow bays.
  const reach = Math.max(1, Math.round(7 / cell));
  const toSea = boxBlur(boxBlur(distance, n, reach), n, reach);
  const from = z.slice();
  const at = (x: number, y: number): number => {
    const fx = Math.max(0, Math.min(n - 1.001, x));
    const fy = Math.max(0, Math.min(n - 1.001, y));
    const i = Math.floor(fx);
    const j = Math.floor(fy);
    const [u, v] = [fx - i, fy - j];
    const c = j * n + i;
    return (from[c] * (1 - u) + from[c + 1] * u) * (1 - v) + (from[c + n] * (1 - u) + from[c + n + 1] * u) * v;
  };
  const far = CLIFF_REACH_M / cell;
  let share: Float32Array = new Float32Array(n * n);
  let cutX: Float32Array = new Float32Array(n * n);
  let cutY: Float32Array = new Float32Array(n * n);
  for (let y = 1; y < n - 1; y++) {
    for (let x = 1; x < n - 1; x++) {
      const c = y * n + x;
      if (sea[c] || distance[c] > far) continue;
      const mx = x * cell;
      const my = y * cell;
      const gx = toSea[c + 1] - toSea[c - 1];
      const gy = toSea[c + n] - toSea[c - n];
      const g = Math.max(0.5, Math.hypot(gx, gy));
      const metres = distance[c] * cell;
      const probe = Math.max(0, 38 - metres) / cell;
      const back = at(x + (gx / g) * probe, y + (gy / g) * probe) + 4 * relief(mx / 190, my / 190, 304);
      const t = Math.max(0, Math.min(1, (back - BEACH_BACK_M) / (CLIFF_BACK_M - BEACH_BACK_M)));
      share[c] = t * t * (3 - 2 * t) * (1 - quiet(mx, my));
      const cut = CLIFF_CUT_M * (1 + 0.35 * relief(mx / 80, my / 80, 305)) * share[c] * (1 - metres / CLIFF_REACH_M) ** 1.5 / cell;
      cutX[c] = (gx / g) * cut;
      cutY[c] = (gy / g) * cut;
    }
  }
  // At corners and gullies all three change at once; evened out along the shore, over land alone.
  const land = Float32Array.from(sea, (v) => (v ? 0 : 1));
  const wide = Math.max(1, Math.round(10 / cell));
  const even = (field: Float32Array) => boxBlur(boxBlur(field, n, wide), n, wide);
  const dry = even(land);
  [share, cutX, cutY] = [even(share), even(cutX), even(cutY)];
  for (let c = 0; c < z.length; c++) {
    if (sea[c] || share[c] <= 0.001) continue;
    const x = c % n;
    const y = (c - x) / n;
    const part = 1 / Math.max(0.15, dry[c]);
    const cliff = Math.min(1, share[c] * part);
    const metres = distance[c] * cell;
    const moved = at(x + cutX[c] * part, y + cutY[c] * part);
    const foot = 3 + 2 * relief((x * cell) / 50, (y * cell) / 50, 303);
    const face = 1 - Math.exp(-((Math.max(0, metres - foot) / (CLIFF_FACE_M * 0.6)) ** 2));
    z[c] = Math.max(0.4, from[c] + (0.6 + (moved - 0.6) * face - from[c]) * cliff);
  }
}

/** Turns sea pockets without a way out, and specks of land, into their surroundings. */
function dropSpecks(sea: Uint8Array, n: number, cell: number): void {
  const label = new Uint8Array(n * n);
  const stack = new Int32Array(n * n);
  for (let start = 0; start < n * n; start++) {
    if (label[start]) continue;
    const kind = sea[start];
    let top = 0;
    let count = 0;
    let open = false;
    stack[top++] = start;
    label[start] = 1;
    // Cells already popped stay in the front part of the stack array.
    const members: number[] = [];
    while (top > 0) {
      const c = stack[--top];
      count++;
      if (members.length < 60000) members.push(c);
      const x = c % n;
      const y = (c - x) / n;
      if (x === 0 || y === 0 || x === n - 1 || y === n - 1) open = true;
      for (let d = 0; d < 8; d += 2) {
        const nx = x + DX[d];
        const ny = y + DY[d];
        if (nx < 0 || ny < 0 || nx >= n || ny >= n) continue;
        const q = ny * n + nx;
        if (label[q] || sea[q] !== kind) continue;
        label[q] = 1;
        stack[top++] = q;
      }
    }
    const areaM2 = count * cell * cell;
    if (!open && members.length === count && areaM2 < (kind ? 60000 : 900)) for (const c of members) sea[c] = kind ? 0 : 1;
  }
}

/** Binary heap of (key, value) pairs for the coarse road search. */
class MinHeap {
  private keys: number[] = [];
  private values: number[] = [];
  get size(): number { return this.keys.length; }
  push(key: number, value: number): void {
    let i = this.keys.length;
    this.keys.push(key);
    this.values.push(value);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= key) break;
      this.keys[i] = this.keys[p];
      this.values[i] = this.values[p];
      i = p;
    }
    this.keys[i] = key;
    this.values[i] = value;
  }
  pop(): number {
    const top = this.values[0];
    const key = this.keys.pop()!;
    const value = this.values.pop()!;
    const n = this.keys.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        let child = 2 * i + 1;
        if (child >= n) break;
        if (child + 1 < n && this.keys[child + 1] < this.keys[child]) child++;
        if (this.keys[child] >= key) break;
        this.keys[i] = this.keys[child];
        this.values[i] = this.values[child];
        i = child;
      }
      this.keys[i] = key;
      this.values[i] = value;
    }
    return top;
  }
}

/** Easiest coarse way over the region between two cells, or null. */
function regionPath(
  region: RegionGrid,
  areaKm2: Float32Array,
  lakeMask: Uint8Array,
  from: Point,
  to: Point,
): Point[] | null {
  const { width, height, ocean, elevation, cellM } = region;
  const margin = Math.round(12000 / cellM);
  const x0 = Math.max(0, Math.min(from[0], to[0]) - margin);
  const y0 = Math.max(0, Math.min(from[1], to[1]) - margin);
  const w = Math.min(width, Math.max(from[0], to[0]) + margin) - x0;
  const h = Math.min(height, Math.max(from[1], to[1]) + margin) - y0;
  const cost = new Float32Array(w * h).fill(Infinity);
  const parent = new Int32Array(w * h).fill(-1);
  const start = (from[1] - y0) * w + from[0] - x0;
  const goal = (to[1] - y0) * w + to[0] - x0;
  const heap = new MinHeap();
  cost[start] = 0;
  heap.push(0, start);
  const done = new Uint8Array(w * h);
  while (heap.size > 0) {
    const c = heap.pop();
    if (done[c]) continue;
    done[c] = 1;
    if (c === goal) break;
    const x = c % w;
    const y = (c - x) / w;
    const a = (y + y0) * width + x + x0;
    for (let d = 0; d < 8; d++) {
      const nx = x + DX[d];
      const ny = y + DY[d];
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const q = ny * w + nx;
      if (done[q]) continue;
      const b = (ny + y0) * width + nx + x0;
      const grade = Math.abs(elevation[a] - elevation[b]) / (STEP[d] * cellM);
      const water = ocean[b] || lakeMask[b] ? 60 : areaKm2[b] > 40 ? 8 : 0;
      const next = cost[c] + STEP[d] * (1 + (grade / 0.07) ** 2 + water);
      if (next < cost[q]) {
        cost[q] = next;
        parent[q] = c;
        heap.push(next, q);
      }
    }
  }
  if (!done[goal]) return null;
  const path: Point[] = [];
  for (let c = goal; c >= 0; c = parent[c]) path.push([(c % w) + x0, Math.floor(c / w) + y0]);
  return path.reverse();
}

export interface SiteRegionInput {
  elevation: ArrayLike<number>;
  ocean: ArrayLike<number>;
  width: number;
  height: number;
  cellM: number;
}

export type SiteSnapWater = "ocean" | "lake" | "river" | "none";

export interface SiteSnapResult {
  point: MapPoint;
  waterKind: SiteSnapWater;
  shifted: boolean;
}

/**
 * A mark on the region map is a kilometre wide, so a settlement's dot may sit
 * in water, inland of its harbour/lakeshore, or halfway up a cliff beside a
 * valley floor. Snap to the closest viable dry, gentle site while preserving
 * coastal, lakeside, or riverside intent.
 */
export function snapSettlementSiteDetailed(
  region: SiteRegionInput,
  drainage: { areaKm2: ArrayLike<number>; lakeMask?: ArrayLike<number> },
  centre: MapPoint,
  reachM: number,
  gapM: number,
): SiteSnapResult {
  const { width, height, ocean, elevation, cellM } = region;
  const { areaKm2, lakeMask } = drainage;
  const hasLakeAt = (idx: number): boolean => Boolean(lakeMask && lakeMask[idx] > 0);
  const cx = Math.max(0, Math.min(width - 1, Math.floor(centre.u * width)));
  const cy = Math.max(0, Math.min(height - 1, Math.floor(centre.v * height)));
  const searchReachM = Math.max(reachM, 950);
  const searchR = Math.ceil(searchReachM / cellM);
  const waterR = Math.ceil(Math.max(reachM, 850) / cellM);
  const footR = Math.max(1, Math.min(4, Math.round(135 / cellM)));
  const pad = footR + 2;

  const x0 = Math.max(0, cx - searchR - pad);
  const y0 = Math.max(0, cy - searchR - pad);
  const x1 = Math.min(width - 1, cx + searchR + pad);
  const y1 = Math.min(height - 1, cy + searchR + pad);
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;

  const isDry = (gx: number, gy: number): boolean => {
    const idx = gy * width + gx;
    return !ocean[idx] && !hasLakeAt(idx);
  };

  // Detect intended water feature near the original marker: sea > lake > major river.
  let waterKind: SiteSnapWater = "none";
  let bestOcean = Infinity;
  let bestLake = Infinity;
  let bestMajorRiver = Infinity;
  for (let gy = Math.max(2, cy - waterR); gy <= Math.min(height - 3, cy + waterR); gy++) {
    for (let gx = Math.max(2, cx - waterR); gx <= Math.min(width - 3, cx + waterR); gx++) {
      const d = Math.hypot(gx - cx, gy - cy);
      if (d > waterR) continue;
      const idx = gy * width + gx;
      if (ocean[idx] && d < bestOcean && d * cellM <= reachM) {
        let sea = 0;
        for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) if (ocean[(gy + j) * width + gx + i]) sea++;
        if (sea >= 10) bestOcean = d;
      } else if (hasLakeAt(idx) && d < bestLake) {
        let lake = 0;
        for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) if (hasLakeAt((gy + j) * width + gx + i)) lake++;
        if (lake >= 3) bestLake = d;
      } else if (!ocean[idx] && !hasLakeAt(idx) && d * cellM <= reachM * 0.8) {
        if (areaKm2[idx] >= TOWN_RIVER_KM2 && d < bestMajorRiver) bestMajorRiver = d;
      }
    }
  }
  const riverThreshold = TOWN_RIVER_KM2;
  if (bestOcean < Infinity && bestOcean <= bestLake * 1.15) waterKind = "ocean";
  else if (bestLake < Infinity) waterKind = "lake";
  else if (bestMajorRiver < Infinity) waterKind = "river";

  // Precompute local slope over the search window (using dry neighbours when beside water).
  const slope = new Float32Array(bw * bh);
  for (let ly = 0; ly < bh; ly++) {
    const gy = y0 + ly;
    for (let lx = 0; lx < bw; lx++) {
      const gx = x0 + lx;
      if (!isDry(gx, gy)) continue;
      const zc = elevation[gy * width + gx];
      const lx0 = gx > 0 && isDry(gx - 1, gy);
      const rx0 = gx < width - 1 && isDry(gx + 1, gy);
      const uy0 = gy > 0 && isDry(gx, gy - 1);
      const dy0 = gy < height - 1 && isDry(gx, gy + 1);
      const dzx = lx0 && rx0
        ? (elevation[gy * width + gx + 1] - elevation[gy * width + gx - 1]) / (2 * cellM)
        : rx0 ? (elevation[gy * width + gx + 1] - zc) / cellM
        : lx0 ? (zc - elevation[gy * width + gx - 1]) / cellM : 0;
      const dzy = uy0 && dy0
        ? (elevation[(gy + 1) * width + gx] - elevation[(gy - 1) * width + gx]) / (2 * cellM)
        : dy0 ? (elevation[(gy + 1) * width + gx] - zc) / cellM
        : uy0 ? (zc - elevation[(gy - 1) * width + gx]) / cellM : 0;
      slope[ly * bw + lx] = Math.hypot(dzx, dzy);
    }
  }

  // Distance in metres from each cell in the window to the intended water feature.
  const waterDistM = new Float32Array(bw * bh).fill(Infinity);
  if (waterKind !== "none") {
    const heap = new MinHeap();
    for (let ly = 0; ly < bh; ly++) {
      const gy = y0 + ly;
      for (let lx = 0; lx < bw; lx++) {
        const gx = x0 + lx;
        const idx = gy * width + gx;
        const isTarget = waterKind === "ocean"
          ? Boolean(ocean[idx])
          : waterKind === "lake"
            ? hasLakeAt(idx)
            : (!ocean[idx] && !hasLakeAt(idx) && areaKm2[idx] >= riverThreshold);
        if (!isTarget) continue;
        const loc = ly * bw + lx;
        waterDistM[loc] = 0;
        heap.push(0, loc);
      }
    }
    const done = new Uint8Array(bw * bh);
    while (heap.size > 0) {
      const loc = heap.pop();
      if (done[loc]) continue;
      done[loc] = 1;
      const lx = loc % bw;
      const ly = (loc - lx) / bw;
      for (let d = 0; d < 8; d++) {
        const nlx = lx + DX[d];
        const nly = ly + DY[d];
        if (nlx < 0 || nly < 0 || nlx >= bw || nly >= bh) continue;
        const nloc = nly * bw + nlx;
        if (done[nloc]) continue;
        const next = waterDistM[loc] + STEP[d] * cellM;
        if (next < waterDistM[nloc]) {
          waterDistM[nloc] = next;
          heap.push(next, nloc);
        }
      }
    }
  }

  const idealGapM = Math.max(cellM * 0.85, gapM);
  const footOffsets: [number, number][] = [];
  for (let dy = -footR; dy <= footR; dy++) {
    for (let dx = -footR; dx <= footR; dx++) {
      if (dx * dx + dy * dy <= footR * footR + 0.5) footOffsets.push([dx, dy]);
    }
  }
  const minDryCells = Math.max(1, Math.ceil(footOffsets.length * 0.35));

  const evaluate = (gx: number, gy: number): number => {
    if (!isDry(gx, gy)) return Infinity;
    const lx = gx - x0;
    const ly = gy - y0;
    const centerSlope = slope[ly * bw + lx];
    let dryCount = 0;
    let gentleCount = 0;
    let buildableCount = 0;
    let slopeSum = 0;
    for (const [dx, dy] of footOffsets) {
      const nx = gx + dx;
      const ny = gy + dy;
      if (nx < x0 || ny < y0 || nx > x1 || ny > y1 || !isDry(nx, ny)) continue;
      dryCount++;
      const s = slope[(ny - y0) * bw + (nx - x0)];
      slopeSum += s;
      if (s <= 0.16) gentleCount++;
      if (s <= 0.24) buildableCount++;
    }
    if (dryCount < minDryCells) return Infinity;
    const meanSlope = slopeSum / dryCount;
    const gentleShare = gentleCount / dryCount;
    const buildableShare = buildableCount / dryCount;
    const slopeCost =
      (meanSlope / 0.11) ** 2 * 3.2
      + (centerSlope / 0.14) ** 2 * 2.2
      + (1 - buildableShare) * 14
      + (1 - gentleShare) * 4.5;

    const dOrigM = Math.hypot((gx + 0.5) / width - centre.u, (gy + 0.5) / height - centre.v) * width * cellM;
    const distCost = dOrigM / 450 + (dOrigM / searchReachM) ** 2 * 1.5;

    let waterCost = 0;
    if (waterKind !== "none") {
      const dw = waterDistM[ly * bw + lx];
      if (!Number.isFinite(dw)) {
        waterCost = 20;
      } else if (dw < idealGapM * 0.35) {
        waterCost = (idealGapM * 0.35 - dw) / 40 + 0.3;
      } else if (dw <= idealGapM * 1.85) {
        waterCost = Math.abs(dw - idealGapM) / 280;
      } else {
        waterCost = 0.35 + ((dw - idealGapM * 1.85) / 210) * 2.4;
      }
    }
    return slopeCost + distCost + waterCost;
  };

  let bestCost = evaluate(cx, cy);
  let bestX = cx;
  let bestY = cy;
  for (let gy = Math.max(0, cy - searchR); gy <= Math.min(height - 1, cy + searchR); gy++) {
    for (let gx = Math.max(0, cx - searchR); gx <= Math.min(width - 1, cx + searchR); gx++) {
      if (Math.hypot(gx - cx, gy - cy) > searchR) continue;
      const cost = evaluate(gx, gy);
      if (cost < bestCost) {
        bestCost = cost;
        bestX = gx;
        bestY = gy;
      }
    }
  }
  if (!Number.isFinite(bestCost) || (bestX === cx && bestY === cy)) {
    return { point: centre, waterKind, shifted: false };
  }
  return { point: { u: (bestX + 0.5) / width, v: (bestY + 0.5) / height }, waterKind, shifted: true };
}

export function snapSettlementSite(
  region: SiteRegionInput,
  drainage: { areaKm2: ArrayLike<number>; lakeMask?: ArrayLike<number> },
  centre: MapPoint,
  reachM: number,
  gapM: number,
): MapPoint {
  return snapSettlementSiteDetailed(region, drainage, centre, reachM, gapM).point;
}

/**
 * Snaps a region-map settlement point directly against an analysed DEM
 * (zero full-grid allocations, suitable for live hover and drag preview).
 */
export function snapPointOnRegionDem(
  dem: {
    width: number;
    height: number;
    dxMeters: number;
    domainWidthKm: number;
    elevation: ArrayLike<number>;
    isOcean: ArrayLike<number>;
    lakeDepthM?: ArrayLike<number>;
    rainfallWeightedAreaKm2?: ArrayLike<number>;
    drainageAreaKm2: ArrayLike<number>;
  },
  point: MapPoint,
  reachM: number,
  gapM: number,
): SiteSnapResult {
  if (dem.domainWidthKm < 6 || dem.dxMeters <= 0) {
    return { point, waterKind: "none", shifted: false };
  }
  return snapSettlementSiteDetailed(
    {
      elevation: dem.elevation,
      ocean: dem.isOcean,
      width: dem.width,
      height: dem.height,
      cellM: dem.dxMeters,
    },
    {
      areaKm2: dem.rainfallWeightedAreaKm2 ?? dem.drainageAreaKm2,
      lakeMask: dem.lakeDepthM,
    },
    point,
    reachM,
    gapM,
  );
}

export function refineTownTerrain(
  request: TownTerrainRequest,
  onProgress?: (share: number) => void,
): TownTerrain {
  const { region, km, size } = request;
  const { reachM, gapM } = request.harbour;
  const drainage = regionDrainage(region);
  const centre = snapSettlementSite(region, drainage, request.centre, reachM, gapM);
  const { width, height, cellM } = region;
  const span = (km * 1000) / cellM;
  const x0 = centre.u * width - span / 2;
  const y0 = centre.v * height - span / 2;
  const clampX = (x: number) => (x < 0 ? 0 : x >= width ? width - 1 : x);
  const clampY = (y: number) => (y < 0 ? 0 : y >= height ? height - 1 : y);
  const heightAt = (x: number, y: number) => {
    const c = clampY(y) * width + clampX(x);
    return region.ocean[c] ? 0 : Math.max(0, region.elevation[c]);
  };
  const landAt = (x: number, y: number) => (region.ocean[clampY(y) * width + clampX(x)] ? 0 : 1);
  const lakeAt = (x: number, y: number) => (drainage.lakeMask[clampY(y) * width + clampX(x)] ? 1 : 0);

  // Dilate region lake surface elevation slightly beyond lake edges so shoreline cells know the water level.
  let hasRegionLake = false;
  const lakeWindowX0 = Math.max(0, Math.floor(x0) - 6);
  const lakeWindowY0 = Math.max(0, Math.floor(y0) - 6);
  const lakeWindowX1 = Math.min(width - 1, Math.ceil(x0 + span) + 6);
  const lakeWindowY1 = Math.min(height - 1, Math.ceil(y0 + span) + 6);
  const lw = lakeWindowX1 - lakeWindowX0 + 1;
  const lh = lakeWindowY1 - lakeWindowY0 + 1;
  let localLakeLevel = new Float32Array(lw * lh);
  for (let ly = 0; ly < lh; ly++) {
    for (let lx = 0; lx < lw; lx++) {
      const z = drainage.lakeSurfaceM[(lakeWindowY0 + ly) * width + lakeWindowX0 + lx];
      if (z > 0) {
        localLakeLevel[ly * lw + lx] = z;
        hasRegionLake = true;
      }
    }
  }
  if (hasRegionLake) {
    for (let pass = 0; pass < 4; pass++) {
      const next = localLakeLevel.slice();
      for (let ly = 0; ly < lh; ly++) {
        for (let lx = 0; lx < lw; lx++) {
          const i = ly * lw + lx;
          if (localLakeLevel[i] > 0) continue;
          let sum = 0;
          let count = 0;
          for (let d = 0; d < 8; d++) {
            const nx = lx + DX[d];
            const ny = ly + DY[d];
            if (nx < 0 || ny < 0 || nx >= lw || ny >= lh) continue;
            const v = localLakeLevel[ny * lw + nx];
            if (v > 0) { sum += v; count++; }
          }
          if (count > 0) next[i] = sum / count;
        }
      }
      localLakeLevel = next;
    }
  }
  const lakeLevelAt = (x: number, y: number) => {
    if (!hasRegionLake) return 0;
    const lx = Math.max(0, Math.min(lw - 1, Math.floor(x) - lakeWindowX0));
    const ly = Math.max(0, Math.min(lh - 1, Math.floor(y) - lakeWindowY0));
    return localLakeLevel[ly * lw + lx];
  };

  onProgress?.(0.12);

  // Region rivers crossing the map, as courses in metres from its corner.
  const rivers: River[] = [];
  const insideMap = (c: number) => {
    const x = (c % width) + 0.5 - x0;
    const y = Math.floor(c / width) + 0.5 - y0;
    return x > 0 && y > 0 && x < span && y < span;
  };
  const isRiver = (c: number) => !region.ocean[c] && drainage.areaKm2[c] >= RIVER_CATCHMENT_KM2;
  const fed = new Set<number>();
  const sources = new Set<number>();
  for (let y = Math.max(1, Math.floor(y0) - 2); y < Math.min(height - 1, y0 + span + 2); y++) {
    for (let x = Math.max(1, Math.floor(x0) - 2); x < Math.min(width - 1, x0 + span + 2); x++) {
      const c = y * width + x;
      if (!isRiver(c)) continue;
      sources.add(c);
      fed.add(drainage.receiver[c]);
    }
  }
  const mountainCell = (c: number) => isMountain((dx, dy) =>
    heightAt((c % width) + Math.round(dx / cellM), Math.floor(c / width) + Math.round(dy / cellM)));
  const drawn = new Set<number>();
  for (const first of [...sources].sort((a, b) => drainage.areaKm2[b] - drainage.areaKm2[a])) {
    // Start where nothing upstream counts as a river, or at the map edge.
    if (fed.has(first) && insideMap(first)) continue;
    // A river comes in over the edge or down from the mountains, never out of a meadow.
    const head = insideMap(first)
      ? headwater(first, width, drainage.receiver, drainage.areaKm2, (c) => !insideMap(c), mountainCell) : [first];
    if (!head) continue;
    const source = head[0];
    const points: Station[] = [];
    let areaKm2 = 0;
    const place = (c: number): Station => {
      const spring = insideMap(source) ? points.length * cellM : Infinity;
      return [
        ((c % width) + 0.5 - x0) * cellM, (Math.floor(c / width) + 0.5 - y0) * cellM,
        halfWidthM(drainage.areaKm2[c], spring),
      ];
    };
    let entry = -1;
    let before = -1;
    for (let c = source; ;) {
      const inside = insideMap(c);
      if (inside && entry < 0) {
        entry = c;
        // The bed runs in from beyond the edge.
        if (before >= 0) points.push(place(before));
      }
      if (entry >= 0) {
        points.push(place(c));
        if (!inside || region.ocean[c] || drawn.has(c)) break;
        areaKm2 = drainage.areaKm2[c];
        drawn.add(c);
      } else if (points.length === 0 && !sources.has(c) && !head.includes(c)) break;
      const next = drainage.receiver[c];
      if (next === c) break;
      before = c;
      c = next;
    }
    if (entry < 0 || points.length < 3) continue;
    // The sea and the receiving river have no width of this river's own.
    points[points.length - 1][2] = points[points.length - 2][2];
    rivers.push({ points, areaKm2 });
  }

  const target = (n: number) => {
    const ground = new Float32Array(n * n);
    const land = new Float32Array(n * n);
    const lake = hasRegionLake ? new Float32Array(n * n) : null;
    const lakeLevel = hasRegionLake ? new Float32Array(n * n) : null;
    const step = span / n;
    const cell = (km * 1000) / n;
    for (let j = 0, c = 0; j < n; j++) {
      for (let i = 0; i < n; i++, c++) {
        const x = x0 + (i + 0.5) * step;
        const y = y0 + (j + 0.5) * step;
        land[c] = 0.8 * sampleSpline(landAt, x, y) + 0.2 * sampleLinear(landAt, x, y);
        ground[c] = sampleSpline(heightAt, x, y);
        const lakeShare = lake ? 0.8 * sampleSpline(lakeAt, x, y) + 0.2 * sampleLinear(lakeAt, x, y) : 0;
        if (lake && lakeLevel) {
          lake[c] = lakeShare;
          lakeLevel[c] = lakeLevelAt(x, y);
        }
        // Low hills the region grid is too coarse to hold.
        const mx = i * cell;
        const my = j * cell;
        const awayFromLake = lake ? Math.max(0, Math.min(1, 1 - lakeShare * 2.5)) : 1;
        const inland = Math.max(0, Math.min(1, (land[c] - 0.6) * 3)) * Math.min(1, ground[c] / 12) * awayFromLake;
        // Rounded crests with steeper flanks; gentler where the town stands.
        const crest = 1 - Math.abs(relief(mx / 520 + 0.3 * relief(mx / 200, my / 200, 203), my / 520, 201));
        const knoll = Math.max(0, relief(mx / 270, my / 270, 202));
        const away = Math.hypot(mx - km * 500, my - km * 500) / (km * 190);
        const hills = 0.3 + 0.7 * Math.max(0, Math.min(1, away - 0.6));
        ground[c] += inland * hills * (26 * crest * crest - 9 + 17 * knoll);
      }
    }
    return { ground, land, lake, lakeLevel };
  };

  let n = START_SIZE;
  let z: Float32Array = target(n).ground;
  const top = z.reduce((high, metres) => Math.max(high, metres), 0);
  const calm = Math.max(0, Math.min(1, (top - HIGH_LAND_M[0]) / (HIGH_LAND_M[1] - HIGH_LAND_M[0])));
  for (;;) {
    const cell = (km * 1000) / n;
    const { ground, land, lake, lakeLevel } = target(n);
    const sea = shoreline(land, n, cell);
    const rise = coastRise(sea, n, cell);
    const settle = (field: Float32Array) => {
      for (let c = 0; c < field.length; c++) field[c] = sea[c] ? 0 : Math.max(0.4, field[c]);
    };
    if (rise) for (let c = 0; c < ground.length; c++) ground[c] = 0.5 + (ground[c] - 0.5) * rise[c];
    settle(ground);
    // Finer than this, water no longer shapes the ground: more passes would only roughen clean slopes.
    if (cell >= FINEST_EROSION_M || n === START_SIZE) {
      const base = lake ? sea.map((v, c) => (v || lake[c] > 0.5 ? 1 : 0)) : sea;
      const broad = Math.max(1, Math.round(BROAD_SHAPE_M / cell));
      // New relief follows how steep the real ground is, so flats stay flat.
      const slope = new Float32Array(n * n);
      for (let y = 1; y < n - 1; y++) {
        for (let x = 1; x < n - 1; x++) {
          const c = y * n + x;
          slope[c] = Math.hypot(ground[c + 1] - ground[c - 1], ground[c + n] - ground[c - n]) / (2 * cell);
        }
      }
      const steepness = boxBlur(slope, n, broad);
      const roughness = (cell > 15 ? 0.2 : cell > 7 ? 0.13 : 0.05) * (1 - 0.5 * calm);
      for (let y = 0, c = 0; y < n; y++) {
        for (let x = 0; x < n; x++, c++) {
          if (lake && lake[c] > 0.35) continue;
          const mx = x * cell;
          const my = y * cell;
          const wave = cell * 6;
          z[c] += (rise ? rise[c] : 1) * Math.min(1, steepness[c] / 0.3) * wave * roughness
            * (relief(mx / wave, my / wave, n) + 0.5 * relief((mx / wave) * 2.1, (my / wave) * 2.1, n + 1))
            + 0.25 * relief(mx / 60, my / 60, 5) * Math.min(1, steepness[c] / 0.03);
        }
      }
      settle(z);
      // Creep rounds the slopes between the gullies over this many metres at every scale.
      const creep = Math.max(1, Math.round((CREEP_M * (1 + 1.5 * calm)) / cell));
      const wide = (field: Float32Array) => boxBlur(boxBlur(field, n, broad), n, broad);
      // The sea has no height to restore: a narrow point keeps its own.
      const landShare = rise && wide(rise);
      for (let pass = 0; pass < 7; pass++) {
        erode(z, base, n, cell, EROSION * (1 - 0.6 * calm) * Math.sqrt(cell / 35));
        const soft = boxBlur(boxBlur(z, n, creep), n, creep);
        for (let c = 0; c < z.length; c++) z[c] += (soft[c] - z[c]) * CREEP * (1 + calm);
        const offset = new Float32Array(n * n);
        for (let c = 0; c < z.length; c++) offset[c] = (ground[c] - z[c]) * (rise ? rise[c] : 1);
        const correction = wide(offset);
        for (let c = 0; c < z.length; c++) z[c] += landShare && rise ? (correction[c] / Math.max(0.02, landShare[c])) * rise[c] : correction[c];
        settle(z);
      }
      // The narrowest gullies step from cell to cell; even them out before they are enlarged.
      if (cell / 2 < FINEST_EROSION_M) z = boxBlur(boxBlur(z, n, 1), n, 1);
    }
    settle(z);
    onProgress?.(0.12 + 0.75 * Math.min(1, (n * n) / (size * size)));
    if (n >= size) {
      cutSeaCliffs(z, sea, n, cell, (mx, my) => Math.max(0, Math.min(1, 1.8 - Math.hypot(mx - km * 500, my - km * 500) / (km * 95))));
      return finishTerrain({ z, sea, lake, lakeLevel, n, cell, rivers, roads: findRoads() });
    }
    z = upsample(z, n);
    n *= 2;
  }

  function findRoads(): TownTerrain["roads"] {
    const from: Point = [clampX(Math.floor(centre.u * width)), clampY(Math.floor(centre.v * height))];
    const roads: TownTerrain["roads"] = [];
    const exits: Point[] = [];
    const rank: Record<RoadKind, number> = { highway: 0, road: 1, track: 2 };
    for (const leg of [...request.legs].sort((a, b) => rank[a.kind] - rank[b.kind])) {
      const to: Point = [clampX(Math.floor(leg.to.u * width)), clampY(Math.floor(leg.to.v * height))];
      const path = regionPath(region, drainage.areaKm2, drainage.lakeMask, from, to);
      if (!path) continue;
      const points: MapPoint[] = [];
      for (const [x, y] of path) {
        const u = (x + 0.5 - x0) / span;
        const v = (y + 0.5 - y0) / span;
        points.push({ u: Math.max(0.002, Math.min(0.998, u)), v: Math.max(0.002, Math.min(0.998, v)) });
        if (u < 0 || v < 0 || u > 1 || v > 1) break;
      }
      const exit = points[points.length - 1];
      // Two roads leaving side by side are one road here.
      const turn = (u: number, v: number) => {
        const angle = Math.abs(Math.atan2(v - 0.5, u - 0.5) - Math.atan2(exit.v - 0.5, exit.u - 0.5));
        return Math.min(angle, 2 * Math.PI - angle);
      };
      if (exits.some(([u, v]) => Math.hypot(u - exit.u, v - exit.v) < 0.12 || turn(u, v) < 0.5)) continue;
      exits.push([exit.u, exit.v]);
      roads.push({ name: leg.name, kind: leg.kind, points });
    }
    return roads;
  }
}

/** Lakes, river beds and pit drainage on the finished grid. */
function finishTerrain(input: {
  z: Float32Array;
  sea: Uint8Array;
  lake: Float32Array | null;
  lakeLevel: Float32Array | null;
  n: number;
  cell: number;
  rivers: River[];
  roads: TownTerrain["roads"];
}): TownTerrain {
  const { z, sea, lake, lakeLevel, n, cell } = input;

  // Preserve region lakes at fine resolution with natural shorelines and bathymetry.
  const lakeMask = new Uint8Array(n * n);
  let lakeDepthM: Float32Array | undefined;
  let hasLake = false;
  if (lake && lakeLevel) {
    const lakeShore = boxBlur(lake, n, Math.max(1, Math.round(12 / cell)));
    for (let y = 0, c = 0; y < n; y++) {
      for (let x = 0; x < n; x++, c++) {
        if (sea[c] || lakeLevel[c] <= 0) continue;
        const s = lakeShore[c];
        if (s > 0.98) { lakeMask[c] = 1; continue; }
        if (s < 0.02) continue;
        const mx = x * cell;
        const my = y * cell;
        const wobble = 28 * noise(mx / 240, my / 240, 161) + 20 * noise(mx / 110, my / 110, 162)
          + 12 * noise(mx / 52, my / 52, 163) + 6 * noise(mx / 24, my / 24, 164) + 2.5 * noise(mx / 10, my / 10, 165);
        if (s + wobble / 150 > 0.5) lakeMask[c] = 1;
      }
    }
    dropSpecks(lakeMask, n, cell);
    for (let c = 0; c < lakeMask.length; c++) {
      if (lakeMask[c]) { hasLake = true; break; }
    }
    if (hasLake) {
      lakeDepthM = new Float32Array(n * n);
      const smoothLake = boxBlur(Float32Array.from(lakeMask), n, Math.max(2, Math.round(22 / cell)));
      for (let c = 0; c < lakeMask.length; c++) {
        if (sea[c]) continue;
        const level = lakeLevel[c];
        if (lakeMask[c] && level > 0) {
          // Keep the lake surface nearly flat in the elevation grid so the tilted camera
          // shows a level mirror, while `lakeDepthM` carries shallow-to-deep watercolor depth.
          const realDepth = Math.max(0, level - z[c]);
          z[c] = Math.max(0.2, level - LAKE_SURFACE_M);
          lakeDepthM[c] = Math.max(0.5, realDepth, 0.6 + 24 * smoothLake[c] * smoothLake[c]);
        } else if (level > 0 && smoothLake[c] > 0.04) {
          // Keep the immediate lakeshore above the water surface so banks meet the lake cleanly.
          const floor = level + 0.35 + (1 - smoothLake[c]) * 0.4;
          if (z[c] < floor) z[c] = floor;
        }
      }
    }
  }

  const openWater = hasLake ? Uint8Array.from(sea, (v, idx) => (v || lakeMask[idx] ? 1 : 0)) : sea;
  const channel = new Uint8Array(n * n);
  const side = n * cell;
  const courses: River[] = [];
  // Largest first, in the order they were traced: a side river ends on the line of the one it joins.
  for (const river of input.rivers) {
    // A stub at the edge of the map is no river yet.
    const [first, last] = [river.points[0], river.points[river.points.length - 1]];
    if (river.areaKm2 < 25 && (Math.hypot(last[0] - first[0], last[1] - first[1]) < Math.min(350, side * 0.22) || risesInTown(first, side))) continue;
    const joined = joinRiver(river.points, courses, 200);
    const points = traceCourse(joined ?? runToSea(river.points, sea, n, cell), 38, 190);
    carveRiver(z, sea, channel, n, cell, points, 130, z, hasLake ? lakeMask : undefined, hasLake ? lakeLevel : undefined);
    courses.push({ ...river, points });
  }
  // Hollows stay as they are: beside given rivers and region lakes the map makes no lakes of its own.
  const drained = z.slice();
  breachPits(drained, openWater, n);
  for (const stream of localStreams(drained, openWater, channel, n, cell).sort((a, b) => b.areaKm2 - a.areaKm2)) {
    if (risesInTown(stream.points[0], side)) continue;
    const points = traceCourse(joinRiver(stream.points, courses, 70) ?? stream.points, 7, 95);
    carveRiver(z, sea, channel, n, cell, points, 60, drained, hasLake ? lakeMask : undefined, hasLake ? lakeLevel : undefined);
    courses.push({ ...stream, points });
  }
  if (lakeDepthM) levelMouths(z, lakeDepthM, lakeMask, channel, n, cell);
  for (let c = 0; c < z.length; c++) if (sea[c]) z[c] = NaN; else if (z[c] < 0.05) z[c] = 0.05;
  const rivers = courses.map(({ points, areaKm2 }): RiverCourse => ({
    areaKm2,
    points: thin(points, 12).map(([x, y, radiusM]) => ({ u: x / side, v: y / side, radiusM })),
  }));
  return { elevation: z, size: n, ...(lakeDepthM ? { lakeDepthM } : {}), rivers, roads: input.roads };
}

/** A spring between the houses would only be a stump of blue; a stream may pass, not begin there. */
const risesInTown = ([x, y]: Station, side: number) => Math.hypot(x - side / 2, y - side / 2) < side * 0.17;

/** Course points no closer than `gapM`, both ends kept. */
function thin(points: Station[], gapM: number): Station[] {
  const kept = [points[0]];
  for (const point of points.slice(1, -1)) {
    const [x, y] = kept[kept.length - 1];
    if (Math.hypot(point[0] - x, point[1] - y) >= gapM) kept.push(point);
  }
  return [...kept, points[points.length - 1]];
}

/** Ends a course on the middle line of the river it runs into; null when none is near its end. */
function joinRiver(points: Station[], rivers: readonly River[], reachM: number): Station[] | null {
  const [x, y] = points[points.length - 1];
  let best = reachM;
  let joint: Station | null = null;
  for (const river of rivers) {
    for (const [px, py] of river.points) {
      const d = Math.hypot(px - x, py - y);
      if (d < best) { best = d; joint = [px, py, points[points.length - 1][2]]; }
    }
  }
  return joint && [...points.slice(0, -1), joint];
}

/**
 * The region's coarse sea reaches into inlets the finished shore has closed.
 * A river that ends in one of those runs on to the nearest open water.
 */
function runToSea(points: Station[], sea: Uint8Array, n: number, cell: number): Station[] {
  const [x, y, half] = points[points.length - 1];
  const cx = Math.floor(x / cell);
  const cy = Math.floor(y / cell);
  if (cx < 0 || cy < 0 || cx >= n || cy >= n || sea[cy * n + cx]) return points;
  const reach = Math.round(900 / cell);
  let best = Infinity;
  let mouth: Point | null = null;
  for (let j = Math.max(0, cy - reach); j <= Math.min(n - 1, cy + reach); j += 3) {
    for (let i = Math.max(0, cx - reach); i <= Math.min(n - 1, cx + reach); i += 3) {
      const d = Math.hypot(i - cx, j - cy);
      if (d < best && sea[j * n + i]) { best = d; mouth = [(i + 0.5) * cell, (j + 0.5) * cell]; }
    }
  }
  if (!mouth) return points;
  const stops = Math.max(1, Math.round((best * cell) / 70));
  // A little past the shore, so the bed opens into the water.
  const [mx, my] = mouth;
  return [...points, ...Array.from({ length: stops }, (_, k): Station => {
    const t = (k + 1) / stops * (1 + 25 / Math.max(25, best * cell));
    return [x + (mx - x) * t, y + (my - y) * t, half];
  })];
}

/** Courses of the streams that rise on the map, from their source to the sea, a river or the edge. */
function localStreams(
  z: Float32Array, sea: Uint8Array, channel: Uint8Array, n: number, cell: number,
): River[] {
  const cells = n * n;
  const receiver = new Int32Array(cells);
  const area = new Float32Array(cells).fill((cell * cell) / 1e6);
  for (let y = 0, c = 0; y < n; y++) {
    for (let x = 0; x < n; x++, c++) {
      receiver[c] = c;
      if (sea[c] || x === 0 || y === 0 || x === n - 1 || y === n - 1) continue;
      let best = 0;
      for (let d = 0; d < 8; d++) {
        const q = c + DX[d] + DY[d] * n;
        const slope = (z[c] - z[q]) / STEP[d];
        if (slope > best) { best = slope; receiver[c] = q; }
      }
    }
  }
  accumulate(receiver, area);
  const mountain = (c: number) => isMountain((dx, dy) => {
    const x = Math.max(0, Math.min(n - 1, (c % n) + Math.round(dx / cell)));
    const y = Math.max(0, Math.min(n - 1, Math.floor(c / n) + Math.round(dy / cell)));
    return Math.max(0, z[y * n + x]);
  });
  const border = (c: number) => c % n < 2 || c % n > n - 3 || c < 2 * n || c >= cells - 2 * n;
  const fed = new Uint8Array(cells);
  for (let c = 0; c < cells; c++) if (area[c] >= STREAM_CATCHMENT_KM2 && receiver[c] !== c) fed[receiver[c]] = 1;
  const visited = new Uint8Array(cells);
  const streams: River[] = [];
  const spacing = Math.max(1, Math.round(26 / cell));
  for (let first = 0; first < cells; first++) {
    if (fed[first] || sea[first] || channel[first] || area[first] < STREAM_CATCHMENT_KM2) continue;
    const source = headwater(first, n, receiver, area, border, mountain)?.[0];
    if (source === undefined) continue;
    const points: Station[] = [];
    let areaKm2 = 0;
    // A few steps into the receiving water, so the beds join.
    let joining = -1;
    for (let c = source, step = 0; ; step++) {
      if (joining < 0) areaKm2 = area[c];
      const next = receiver[c];
      const end = next === c || sea[c] === 1 || joining === 0;
      if (step % spacing === 0 || end) {
        points.push([((c % n) + 0.5) * cell, (Math.floor(c / n) + 0.5) * cell, halfWidthM(areaKm2, step * cell)]);
      }
      if (end) break;
      if (joining > 0) joining--;
      else if (visited[c] || channel[c]) joining = Math.round(8 / cell);
      visited[c] = 1;
      c = next;
    }
    if (points.length > 5) streams.push({ points, areaKm2 });
  }
  return streams;
}

function catmullRom(points: Station[], steps: number): Station[] {
  const result: Station[] = [];
  const at = (i: number) => points[Math.max(0, Math.min(points.length - 1, i))];
  for (let i = 0; i < points.length - 1; i++) {
    const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const mix = (q: 0 | 1 | 2) => 0.5 * (2 * b[q] + (c[q] - a[q]) * t + (2 * a[q] - 5 * b[q] + 4 * c[q] - d[q]) * t * t
        + (3 * b[q] - a[q] - 3 * c[q] + d[q]) * t * t * t);
      result.push([mix(0), mix(1), b[2] + (c[2] - b[2]) * t]);
    }
  }
  result.push(points[points.length - 1]);
  return result;
}

/** Ground height along a course, evened out and made to fall all the way. */
function riverProfile(ground: number[]): number[] {
  const known = ground.map((value, i) => {
    if (Number.isFinite(value)) return value;
    return ground.slice(i).find(Number.isFinite) ?? ground.slice(0, i).reverse().find(Number.isFinite) ?? 0;
  });
  const window = 60;
  const even = known.map((_, i) => {
    let sum = 0;
    let count = 0;
    for (let k = Math.max(0, i - window); k <= Math.min(known.length - 1, i + window); k++) {
      sum += known[k];
      count++;
    }
    return sum / count;
  });
  for (let i = 1; i < even.length; i++) even[i] = Math.min(even[i], even[i - 1] - 0.003);
  return even;
}

/** A course without its grid steps: one smooth line, with gentle bends of its own on top. */
function traceCourse(points: Station[], bendsM: number, waveM: number): Station[] {
  let course = points;
  for (let pass = 0; pass < 8; pass++) {
    course = course.map((p, i) => i === 0 || i === course.length - 1 ? p : [0, 1, 2].map(
      (q) => (course[i - 1][q] + 2 * p[q] + course[i + 1][q]) / 4,
    ) as Station);
  }
  const line = catmullRom(course.filter((_, i) => i % 2 === 0 || i === course.length - 1), 16);
  return line.map(([x, y, half], i) => {
    // Both ends stay where they meet the edge, the sea or another river.
    const fade = Math.min(1, i / 30, (line.length - 1 - i) / 30);
    return [
      x + fade * bendsM * noise(x / waveM, y / waveM, 91),
      y + fade * bendsM * noise(x / waveM, y / waveM, 92),
      half,
    ];
  });
}

/** Evens out the height and depth of the water where rivers and lakes meet, so no edge is left between them. */
function levelMouths(z: Float32Array, lakeDepthM: Float32Array, lake: Uint8Array, channel: Uint8Array, n: number, cell: number): void {
  const reach = Math.max(2, Math.round(20 / cell));
  const water = Float32Array.from(lake, (inLake, c) => (inLake || channel[c] ? 1 : 0));
  const share = boxBlur(water, n, reach);
  const level = boxBlur(z.map((height, c) => height * water[c]), n, reach);
  const lakeNear = boxBlur(Float32Array.from(lake), n, reach);
  for (let c = 0; c < z.length; c++) {
    if (!water[c]) continue;
    const inLake = lakeNear[c] / share[c];
    const mouth = Math.min(1, 6 * Math.min(inLake, 1 - inLake));
    if (mouth <= 0.001) continue;
    z[c] += (level[c] / share[c] - z[c]) * mouth;
    // Never 0: that would no longer be lake.
    if (lake[c]) lakeDepthM[c] *= 1 - mouth * (1 - Math.max(0.02, Math.min(1, 2 * inLake - 1)));
  }
}

/** A lake lies this far below its own water level in the terrain, as river beds do. */
const LAKE_SURFACE_M = 0.35;
/** Over this distance a river's bed runs level with the lake it leaves or enters. */
const LAKE_MOUTH_M = 110;

/** Cuts a bed that only falls along the course, with banks sloping up from it over `bankM`. */
function carveRiver(
  z: Float32Array, sea: Uint8Array, channel: Uint8Array, n: number, cell: number,
  course: Station[], bankM: number, ground = z,
  lakeMask?: Uint8Array, lakeLevel?: Float32Array | null,
): void {
  const reach = course.reduce((widest, [, , half]) => Math.max(widest, half), 0) + bankM;
  const cellAt = ([x, y]: Station) => {
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    return cx < 0 || cy < 0 || cx >= n || cy >= n ? -1 : cy * n + cx;
  };
  const beds = riverProfile(course.map((point) => {
    const c = cellAt(point);
    if (c < 0) return NaN;
    if (sea[c]) return 0;
    if (lakeMask?.[c] && lakeLevel && lakeLevel[c] > 0) return lakeLevel[c];
    return ground[c];
  }));
  // How far the river is on its own, 0 where it opens into a lake: its bed eases
  // up to the lake there, or a step in the water would show as a line.
  const own = new Float32Array(course.length).fill(1);
  if (lakeMask) {
    const awayFrom = (order: number[]) => {
      let away = Infinity;
      order.forEach((step, i) => {
        const c = cellAt(course[step]);
        const before = course[order[Math.max(0, i - 1)]];
        away = c >= 0 && lakeMask[c] ? 0 : away + Math.hypot(course[step][0] - before[0], course[step][1] - before[1]);
        const t = Math.min(1, away / LAKE_MOUTH_M);
        own[step] = Math.min(own[step], t * t * (3 - 2 * t));
      });
    };
    const order = course.map((_, step) => step);
    awayFrom(order);
    awayFrom(order.reverse());
  }
  // Nearest course point per cell first, so later stretches cannot undo earlier ones.
  const distance = new Map<number, number>();
  const nearest = new Map<number, number>();
  const r = Math.ceil(reach / cell);
  for (let step = 0; step < course.length; step++) {
    const [x, y] = course[step];
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    for (let j = Math.max(0, cy - r); j <= Math.min(n - 1, cy + r); j++) {
      for (let i = Math.max(0, cx - r); i <= Math.min(n - 1, cx + r); i++) {
        const c = j * n + i;
        const d = Math.hypot((i + 0.5) * cell - x, (j + 0.5) * cell - y);
        if (sea[c] || lakeMask?.[c] || d > reach || d >= (distance.get(c) ?? Infinity)) continue;
        distance.set(c, d);
        nearest.set(c, step);
      }
    }
  }
  for (const [c, d] of distance) {
    const at = nearest.get(c)!;
    const wide = course[at][2];
    const deep = Math.min(1.4, wide * 0.15);
    const bed = Math.max(0.1, beds[at] - (LAKE_SURFACE_M + (deep - LAKE_SURFACE_M) * own[at]));
    const outside = Math.max(0, d - wide);
    // Steeper towards the end of its reach, so a valley side meets the hill without a step.
    const bank = outside === 0 ? bed + 0.25 * own[at] * (d / wide) ** 2
      : bed + 0.5 + outside * 0.05 + outside * outside * 0.0035 + Math.max(0, outside - bankM * 0.45) ** 2 * 0.03;
    const eased = Math.max(0, 1 - Math.abs(z[c] - bank) / 5);
    // The top of a bank rounds over into the ground beside it.
    if (z[c] > bank || (outside >= 14 && eased > 0)) z[c] = Math.min(z[c], bank) - (outside > 0 ? eased * eased * 1.25 * Math.min(1, outside / 30) : 0);
    // Low ground beside the river gets a bank, except in a bed cut before this one.
    else if (outside < 14 && !channel[c]) z[c] = bank + (z[c] - bank) * (outside / 14) ** 2;
    if (outside === 0) channel[c] = 1;
  }
}
