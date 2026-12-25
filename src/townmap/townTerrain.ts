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

/** Drainage of the whole region: receiver per cell and catchment in km2. */
function regionDrainage(region: RegionGrid): { receiver: Int32Array; areaKm2: Float32Array } {
  const { width, height, ocean, cellM } = region;
  const cells = width * height;
  const filled = new Float32Array(cells);
  for (let c = 0; c < cells; c++) filled[c] = ocean[c] ? 0 : Math.max(0.1, region.elevation[c]);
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
  return { receiver, areaKm2 };
}

/** One implicit stream-power step; `base` cells and the frame are base level. */
function erode(z: Float32Array, base: Uint8Array, n: number, cell: number, strength: number): void {
  const cells = n * n;
  const receiver = new Int32Array(cells);
  const length = new Float32Array(cells);
  const area = new Float32Array(cells).fill(cell * cell);
  for (let y = 0, c = 0; y < n; y++) {
    for (let x = 0; x < n; x++, c++) {
      receiver[c] = c;
      if (base[c] || x === 0 || y === 0 || x === n - 1 || y === n - 1) continue;
      let best = 0;
      for (let d = 0; d < 8; d++) {
        const q = c + DX[d] + DY[d] * n;
        const slope = (z[c] - z[q]) / STEP[d];
        if (slope > best) {
          best = slope;
          receiver[c] = q;
          length[c] = STEP[d] * cell;
        }
      }
    }
  }
  const order = accumulate(receiver, area);
  for (let q = cells - 1; q >= 0; q--) {
    const c = order[q];
    const r = receiver[c];
    if (r === c) continue;
    const f = (strength * Math.pow(area[c], 0.45)) / length[c];
    z[c] = (z[c] + f * z[r]) / (1 + f);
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
function regionPath(region: RegionGrid, areaKm2: Float32Array, from: Point, to: Point): Point[] | null {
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
      const water = ocean[b] ? 60 : areaKm2[b] > 40 ? 8 : 0;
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

/**
 * A mark on the region map is a kilometre wide, so a port's mark may lie well
 * inland. Its town map is centred where the harbour town would be.
 */
function settleAtShore(region: RegionGrid, centre: MapPoint, reachM: number, gapM: number): MapPoint | null {
  const { width, height, ocean, cellM } = region;
  const cx = Math.floor(centre.u * width);
  const cy = Math.floor(centre.v * height);
  const r = Math.ceil(reachM / cellM);
  let best = Infinity;
  let shore: Point = [cx, cy];
  for (let y = Math.max(2, cy - r); y <= Math.min(height - 3, cy + r); y++) {
    for (let x = Math.max(2, cx - r); x <= Math.min(width - 3, cx + r); x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d >= best || d > r) continue;
      // Open water, not a single flooded cell.
      let sea = 0;
      for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) sea += ocean[(y + j) * width + x + i];
      if (sea >= 12) { best = d; shore = [x, y]; }
    }
  }
  if (best === Infinity) return null;
  if (best * cellM <= gapM) return centre;
  const share = 1 - gapM / (best * cellM);
  return { u: (cx + 0.5 + (shore[0] - cx) * share) / width, v: (cy + 0.5 + (shore[1] - cy) * share) / height };
}

/** The same for a town without a harbour: its bridge or mill stands at the nearest real river. */
function settleAtRiver(region: RegionGrid, areaKm2: Float32Array, centre: MapPoint, reachM: number, gapM: number): MapPoint {
  const { width, height, ocean, cellM } = region;
  const cx = Math.floor(centre.u * width);
  const cy = Math.floor(centre.v * height);
  const r = Math.ceil(reachM / cellM);
  let best = Infinity;
  let bank: Point = [cx, cy];
  for (let y = Math.max(0, cy - r); y <= Math.min(height - 1, cy + r); y++) {
    for (let x = Math.max(0, cx - r); x <= Math.min(width - 1, cx + r); x++) {
      const c = y * width + x;
      const d = Math.hypot(x - cx, y - cy);
      if (d >= best || d > r || ocean[c] || areaKm2[c] < TOWN_RIVER_KM2) continue;
      best = d;
      bank = [x, y];
    }
  }
  if (best === Infinity || best * cellM <= gapM) return centre;
  const share = 1 - gapM / (best * cellM);
  return { u: (cx + 0.5 + (bank[0] - cx) * share) / width, v: (cy + 0.5 + (bank[1] - cy) * share) / height };
}

export function refineTownTerrain(
  request: TownTerrainRequest,
  onProgress?: (share: number) => void,
): TownTerrain {
  const { region, km, size } = request;
  const { reachM, gapM } = request.harbour;
  const drainage = regionDrainage(region);
  const centre = settleAtShore(region, request.centre, reachM, gapM)
    ?? settleAtRiver(region, drainage.areaKm2, request.centre, reachM * 0.8, gapM);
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
    const step = span / n;
    const cell = (km * 1000) / n;
    for (let j = 0, c = 0; j < n; j++) {
      for (let i = 0; i < n; i++, c++) {
        const x = x0 + (i + 0.5) * step;
        const y = y0 + (j + 0.5) * step;
        land[c] = 0.8 * sampleSpline(landAt, x, y) + 0.2 * sampleLinear(landAt, x, y);
        ground[c] = sampleSpline(heightAt, x, y);
        // Low hills the region grid is too coarse to hold.
        const mx = i * cell;
        const my = j * cell;
        const inland = Math.max(0, Math.min(1, (land[c] - 0.6) * 3)) * Math.min(1, ground[c] / 12);
        // Rounded crests with steeper flanks; gentler where the town stands.
        const crest = 1 - Math.abs(noise(mx / 520 + 0.3 * noise(mx / 200, my / 200, 203), my / 520, 201));
        const knoll = Math.max(0, noise(mx / 270, my / 270, 202));
        const away = Math.hypot(mx - km * 500, my - km * 500) / (km * 190);
        const hills = 0.3 + 0.7 * Math.max(0, Math.min(1, away - 0.6));
        ground[c] += inland * hills * (26 * crest * crest - 9 + 17 * knoll);
      }
    }
    return { ground, land };
  };

  let n = START_SIZE;
  let z: Float32Array = target(n).ground;
  for (;;) {
    const cell = (km * 1000) / n;
    const { ground, land } = target(n);
    const base = Uint8Array.from(land, (share) => (share < 0.5 ? 1 : 0));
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
    const roughness = cell > 15 ? 0.2 : cell > 7 ? 0.13 : 0.07;
    for (let y = 0, c = 0; y < n; y++) {
      for (let x = 0; x < n; x++, c++) {
        const mx = x * cell;
        const my = y * cell;
        const wave = cell * 6;
        z[c] += Math.min(1, steepness[c] / 0.3) * wave * roughness
          * (noise(mx / wave, my / wave, n) + 0.5 * noise((mx / wave) * 2.1, (my / wave) * 2.1, n + 1))
          + 0.25 * noise(mx / 60, my / 60, 5) * Math.min(1, steepness[c] / 0.03);
      }
    }
    const passes = n >= 2048 ? 5 : 7;
    for (let pass = 0; pass < passes; pass++) {
      erode(z, base, n, cell, 0.1 * Math.sqrt(cell / 35));
      if (pass % 3 === 2) {
        const soft = boxBlur(z, n, 1);
        for (let c = 0; c < z.length; c++) z[c] += (soft[c] - z[c]) * 0.22;
      }
      const offset = new Float32Array(n * n);
      for (let c = 0; c < z.length; c++) offset[c] = ground[c] - z[c];
      const correction = boxBlur(boxBlur(offset, n, broad), n, broad);
      for (let c = 0; c < z.length; c++) z[c] += correction[c];
    }
    // On steep faces the eight flow directions show as combed stripes: ease those, not the gentle ground.
    for (let pass = 0; pass < 2; pass++) {
      const eased = boxBlur(z, n, 2);
      for (let c = 0; c < z.length; c++) {
        z[c] += (eased[c] - z[c]) * Math.max(0, Math.min(0.8, (steepness[c] - 0.22) * 2.6));
      }
    }
    for (let c = 0; c < z.length; c++) z[c] = base[c] ? Math.min(z[c], 0) : Math.max(z[c], 0.4);
    onProgress?.(0.12 + 0.75 * Math.min(1, (n * n) / (size * size)));
    if (n >= size) {
      return finishTerrain({ z, land, n, cell, rivers, roads: findRoads() });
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
      const path = regionPath(region, drainage.areaKm2, from, to);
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

/** Shoreline, river beds and pit drainage on the finished grid. */
function finishTerrain(input: {
  z: Float32Array;
  land: Float32Array;
  n: number;
  cell: number;
  rivers: River[];
  roads: TownTerrain["roads"];
}): TownTerrain {
  const { z, land, n, cell } = input;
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
  for (let c = 0; c < z.length; c++) z[c] = sea[c] ? 0 : Math.max(0.4, z[c]);
  const soft = boxBlur(z, n, 1);
  for (let c = 0; c < z.length; c++) if (!sea[c]) z[c] += (Math.max(0.4, soft[c]) - z[c]) * 0.45;
  const channel = new Uint8Array(n * n);
  const side = n * cell;
  const courses: River[] = [];
  // Largest first, in the order they were traced: a side river ends on the line of the one it joins.
  for (const river of input.rivers) {
    // A stub at the edge of the map is no river yet.
    const [first, last] = [river.points[0], river.points[river.points.length - 1]];
    if (river.areaKm2 < 25 && (Math.hypot(last[0] - first[0], last[1] - first[1]) < 350 || risesInTown(first, side))) continue;
    const joined = joinRiver(river.points, courses, 200);
    const points = traceCourse(joined ?? runToSea(river.points, sea, n, cell), 38, 190);
    carveRiver(z, sea, channel, n, cell, points, 130);
    courses.push({ ...river, points });
  }
  // Hollows stay as they are: beside given rivers the map makes no lakes of its own.
  const drained = z.slice();
  breachPits(drained, sea, n);
  for (const stream of localStreams(drained, sea, channel, n, cell).sort((a, b) => b.areaKm2 - a.areaKm2)) {
    if (risesInTown(stream.points[0], side)) continue;
    const points = traceCourse(joinRiver(stream.points, courses, 70) ?? stream.points, 7, 95);
    carveRiver(z, sea, channel, n, cell, points, 60, drained);
    courses.push({ ...stream, points });
  }
  for (let c = 0; c < z.length; c++) if (sea[c]) z[c] = NaN; else if (z[c] < 0.05) z[c] = 0.05;
  const rivers = courses.map(({ points, areaKm2 }): RiverCourse => ({
    areaKm2,
    points: thin(points, 12).map(([x, y, radiusM]) => ({ u: x / side, v: y / side, radiusM })),
  }));
  return { elevation: z, size: n, rivers, roads: input.roads };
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

/** Cuts a bed that only falls along the course, with banks sloping up from it over `bankM`. */
function carveRiver(
  z: Float32Array, sea: Uint8Array, channel: Uint8Array, n: number, cell: number,
  course: Station[], bankM: number, ground = z,
): void {
  const reach = course.reduce((widest, [, , half]) => Math.max(widest, half), 0) + bankM;
  const cellAt = ([x, y]: Station) => {
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    return cx < 0 || cy < 0 || cx >= n || cy >= n ? -1 : cy * n + cx;
  };
  const beds = riverProfile(course.map((point) => {
    const c = cellAt(point);
    return c < 0 ? NaN : sea[c] ? 0 : ground[c];
  }));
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
        if (sea[c] || d > reach || d >= (distance.get(c) ?? Infinity)) continue;
        distance.set(c, d);
        nearest.set(c, step);
      }
    }
  }
  for (const [c, d] of distance) {
    const at = nearest.get(c)!;
    const wide = course[at][2];
    const bed = Math.max(0.1, beds[at] - Math.min(1.4, wide * 0.15));
    const outside = Math.max(0, d - wide);
    // Steeper towards the end of its reach, so a valley side meets the hill without a step.
    const bank = outside === 0 ? bed + 0.25 * (d / wide) ** 2
      : bed + 0.5 + outside * 0.05 + outside * outside * 0.0035 + Math.max(0, outside - bankM * 0.45) ** 2 * 0.03;
    const eased = Math.max(0, 1 - Math.abs(z[c] - bank) / 5);
    // The top of a bank rounds over into the ground beside it.
    if (z[c] > bank || (outside >= 14 && eased > 0)) z[c] = Math.min(z[c], bank) - (outside > 0 ? eased * eased * 1.25 * Math.min(1, outside / 30) : 0);
    // Low ground beside the river gets a bank, except in a bed cut before this one.
    else if (outside < 14 && !channel[c]) z[c] = bank + (z[c] - bank) * (outside / 14) ** 2;
    if (outside === 0) channel[c] = 1;
  }
}
