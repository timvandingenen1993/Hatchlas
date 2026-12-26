/**
 * Terrain-aware road routing over the analysed DEM.
 *
 * The DEM is reduced to a routing grid (at most `maxEdge` cells on the long
 * side). A* runs on that grid with 16-connected moves (8 neighbours plus
 * knight moves) so headings are not limited to 45° steps. Move cost grows
 * with the directional grade, which lets a road contour or switchback across
 * a slope instead of climbing it head-on.
 *
 * Ordinary moves stay on land. Rivers and pools are crossed only by a
 * crossing jump: a straight hop from a bank cell, over water alone, to the
 * first land cell on the far side, no longer than the maximum bridge length.
 * Every cost is in metres of equivalent detour. A bridge costs a modest
 * fixed amount plus a length cost that climbs steeply past the typical
 * bridge length, so a moderate detour that halves a long bridge pays off,
 * while a short bridge is never avoided by a long detour. A road can never
 * run lengthwise along a river. Ocean and lakes are blocked.
 */
import type {
  MapPoint,
  RoadKind,
  RoadRoute,
  RouteCrossing,
  RoutingSettings,
} from "./types";
import { ROAD_KIND_GRADE_SCALE } from "./types";
import { buildDistanceField } from "../rendering/cartographicStrokeRenderer";

/**
 * Share of each cell covered by placed props (forest stands, shrubs,
 * boulders), 0..255, on its own coarse grid spanning the whole map.
 */
export interface VegetationCoverGrid {
  width: number;
  height: number;
  data: Uint8Array;
}

/** DEM fields the router reads; a structural subset of `MountainDEMData`. */
export interface RoutingDemFields {
  width: number;
  height: number;
  dxMeters: number;
  dyMeters: number;
  elevation: ArrayLike<number>;
  /** Crossable water: river channels and, when known, wetland pools. */
  isRiverChannel: ArrayLike<number>;
  strahlerOrder: ArrayLike<number>;
  isOcean: ArrayLike<number>;
  biomeType: ArrayLike<number>;
  lakeDepthM?: ArrayLike<number>;
  wetlandPoolMask?: ArrayLike<number>;
  vegetationCover?: VegetationCoverGrid | null;
}

export const WATER_LAND = 0;
export const WATER_RIVER = 1;
export const WATER_BLOCKED = 2;

export interface RoutingTerrain {
  width: number;
  height: number;
  cellWidthM: number;
  cellHeightM: number;
  elevation: Float32Array;
  /** WATER_LAND, WATER_RIVER or WATER_BLOCKED (ocean, lake). */
  water: Uint8Array;
  /** Largest Strahler order inside the cell (at least 1 for river cells). */
  riverSize: Uint8Array;
  /** Ground difficulty multiplier, >= 1. */
  terrainFactor: Float32Array;
  /** Prop cover 0..1 (forest and shrub stands), smoothed at corridor scale. */
  vegetation: Float32Array;
  /** Full terrain gradient magnitude |∇z| (rise over run) for cross-slope earthwork cost. */
  localSlope: Float32Array;
  /** Positive local topographic prominence (ridge/crest exposure >= 0; 0 in valleys and saddles). */
  ridgeScore: Float32Array;
}

/** Linear-time separable sliding-window box blur on a 2D scalar field. */
function boxBlurField(source: Float32Array, width: number, height: number, radius: number): Float32Array {
  if (radius <= 0) return source.slice();
  const middle = new Float32Array(source.length);
  const result = new Float32Array(source.length);
  const span = 2 * radius + 1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let k = -radius; k <= radius; k++) {
      sum += source[row + Math.max(0, Math.min(width - 1, k))];
    }
    for (let x = 0; x < width; x++) {
      middle[row + x] = sum / span;
      sum += source[row + Math.min(width - 1, x + radius + 1)] - source[row + Math.max(0, x - radius)];
    }
  }
  for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let k = -radius; k <= radius; k++) {
      sum += middle[Math.max(0, Math.min(height - 1, k)) * width + x];
    }
    for (let y = 0; y < height; y++) {
      result[y * width + x] = sum / span;
      sum += middle[Math.min(height - 1, y + radius + 1) * width + x] - middle[Math.max(0, y - radius) * width + x];
    }
  }
  return result;
}

/** Biome travel difficulty, indexed by `MountainBiomeId`. */
const BIOME_TERRAIN_FACTOR = [
  6, // glacier
  2, // bare rock & scree
  1.1, // alpine tundra
  1.25, // subalpine conifer
  1.2, // montane broadleaf
  1.4, // riparian shrubland
  2.5, // braided gravel bar
  2.2, // floodplain & wetland
  1, // ocean (blocked separately)
  1.1, // river silt
  1.8, // river rock & scree bank
  1.3, // sandy beach
  1.8, // silty beach & river mouth
  2, // rocky shore
  5, // coastal cliff
];
const WETLAND_POOL_FACTOR = 4;

/**
 * Seen from close by, a road keeps off the beach: level as it is, it lies under
 * the waves half the year. Coarser cells cannot tell a beach from the land behind it.
 */
const CLOSE_MAP_CELL_M = 6;
/** There, whole hillsides near the sea count as cliff; their slope alone makes them hard to cross. */
const CLOSE_TERRAIN_FACTOR_MAX = 1.3;
const BEACH_M = 48;
const BEACH_COST = 3.5;

export function buildRoutingTerrain(
  dem: RoutingDemFields,
  maxEdge = 1024,
): RoutingTerrain {
  const factor = Math.max(1, Math.ceil(Math.max(dem.width, dem.height) / maxEdge));
  const width = Math.ceil(dem.width / factor);
  const height = Math.ceil(dem.height / factor);
  const total = width * height;
  const biomeFactorMax = Math.max(dem.dxMeters, dem.dyMeters) * factor < CLOSE_MAP_CELL_M ? CLOSE_TERRAIN_FACTOR_MAX : Infinity;
  const elevation = new Float32Array(total);
  const water = new Uint8Array(total);
  const riverSize = new Uint8Array(total);
  const terrainFactor = new Float32Array(total);
  for (let gy = 0; gy < height; gy++) {
    const y0 = gy * factor;
    const y1 = Math.min(dem.height, y0 + factor);
    for (let gx = 0; gx < width; gx++) {
      const x0 = gx * factor;
      const x1 = Math.min(dem.width, x0 + factor);
      let count = 0;
      let elevationSum = 0;
      let blocked = 0;
      let river = 0;
      let pool = false;
      let maxOrder = 0;
      let factorSum = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const index = y * dem.width + x;
          count++;
          elevationSum += dem.elevation[index];
          const isBlocked = dem.isOcean[index] > 0 || (dem.lakeDepthM?.[index] ?? 0) > 0;
          if (isBlocked) {
            blocked++;
            factorSum += 1;
            continue;
          }
          const isPool = (dem.wetlandPoolMask?.[index] ?? 0) > 0;
          if (dem.isRiverChannel[index] > 0) {
            river++;
            maxOrder = Math.max(maxOrder, dem.strahlerOrder[index]);
            if (isPool) pool = true;
          }
          factorSum += isPool
            ? WETLAND_POOL_FACTOR
            : Math.min(biomeFactorMax, BIOME_TERRAIN_FACTOR[dem.biomeType[index]] ?? 1.2);
        }
      }
      const cell = gy * width + gx;
      elevation[cell] = elevationSum / count;
      terrainFactor[cell] = Math.max(1, factorSum / count);
      if (blocked * 2 > count) {
        water[cell] = WATER_BLOCKED;
      } else if (river > 0) {
        water[cell] = WATER_RIVER;
        // Pools are crossed on a causeway or bridge, never forded.
        riverSize[cell] = Math.max(1, maxOrder, pool ? 3 : 0);
      }
    }
  }
  const vegetation = new Float32Array(total);
  const cover = dem.vegetationCover;
  if (cover && cover.width > 0 && cover.height > 0) {
    for (let gy = 0; gy < height; gy++) {
      const cy = Math.min(cover.height - 1, Math.floor(((gy + 0.5) / height) * cover.height));
      for (let gx = 0; gx < width; gx++) {
        const cx = Math.min(cover.width - 1, Math.floor(((gx + 0.5) / width) * cover.width));
        vegetation[gy * width + gx] = cover.data[cy * cover.width + cx] / 255;
      }
    }
  }
  // Wide channels carry their Strahler order only near the centerline. Spread
  // the order across each channel so every bridge cell knows the river size.
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (let index = 0; index < total; index++) {
      if (water[index] !== WATER_RIVER) continue;
      const x = index % width;
      const y = (index - x) / width;
      let best = riverSize[index];
      if (x > 0 && water[index - 1] === WATER_RIVER) best = Math.max(best, riverSize[index - 1]);
      if (x < width - 1 && water[index + 1] === WATER_RIVER) best = Math.max(best, riverSize[index + 1]);
      if (y > 0 && water[index - width] === WATER_RIVER) best = Math.max(best, riverSize[index - width]);
      if (y < height - 1 && water[index + width] === WATER_RIVER) best = Math.max(best, riverSize[index + width]);
      if (best !== riverSize[index]) {
        riverSize[index] = best;
        changed = true;
      }
    }
    if (!changed) break;
  }
  const cellWidthM = Math.max(1e-6, dem.dxMeters) * factor;
  const cellHeightM = Math.max(1e-6, dem.dyMeters) * factor;
  const avgCellM = (cellWidthM + cellHeightM) * 0.5;

  // Smooth forest/shrub cover and ground friction at road-corridor scale so
  // routes sweep cleanly around obstacles instead of wiggling cell-by-cell.
  const vegRadius = Math.max(1, Math.min(3, Math.round(120 / avgCellM)));
  const smoothedVegetation = cover && cover.width > 0 && cover.height > 0
    ? boxBlurField(vegetation, width, height, vegRadius)
    : vegetation;
  const blurredFactor = boxBlurField(terrainFactor, width, height, 1);
  for (let index = 0; index < total; index++) {
    if (water[index] === WATER_LAND) {
      terrainFactor[index] = Math.max(1, terrainFactor[index] * 0.7 + blurredFactor[index] * 0.3);
    }
  }

  if (avgCellM < CLOSE_MAP_CELL_M && water.includes(WATER_BLOCKED)) {
    const toWater = buildDistanceField(Uint8Array.from(water, (kind) => (kind === WATER_BLOCKED ? 0 : 1)), width, height);
    for (let index = 0; index < total; index++) {
      terrainFactor[index] *= 1 + BEACH_COST * Math.max(0, 1 - (toWater[index] * avgCellM) / BEACH_M);
    }
  }

  // Full local terrain slope |∇z| (Galin 2010 cross-slope earthwork penalty).
  // Clamp ocean/lake neighbors to the cell's own elevation so flat beaches next
  // to deep bathymetry do not read as steep coastal cliffs.
  const localSlope = new Float32Array(total);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const index = row + x;
      const center = elevation[index];
      const leftIdx = x > 0 ? index - 1 : index;
      const rightIdx = x + 1 < width ? index + 1 : index;
      const upIdx = y > 0 ? index - width : index;
      const downIdx = y + 1 < height ? index + width : index;
      const zL = water[leftIdx] === WATER_BLOCKED ? center : elevation[leftIdx];
      const zR = water[rightIdx] === WATER_BLOCKED ? center : elevation[rightIdx];
      const zU = water[upIdx] === WATER_BLOCKED ? center : elevation[upIdx];
      const zD = water[downIdx] === WATER_BLOCKED ? center : elevation[downIdx];
      const dxSpan = (x > 0 && x + 1 < width ? 2 : 1) * cellWidthM;
      const dySpan = (y > 0 && y + 1 < height ? 2 : 1) * cellHeightM;
      localSlope[index] = Math.hypot((zR - zL) / dxSpan, (zD - zU) / dySpan);
    }
  }

  // Positive Topographic Position Index (TPI) over a ~600 m horizon (Herzog /
  // Llobera): penalizes exposed convex mountain ridges while leaving valleys
  // and saddles (negative or near-zero TPI) cheap.
  const ridgeRadius = Math.max(3, Math.min(10, Math.round(600 / avgCellM)));
  const smoothedElevation = boxBlurField(elevation, width, height, ridgeRadius);
  const ridgeScaleM = Math.max(20, ridgeRadius * avgCellM * 0.08);
  const ridgeScore = new Float32Array(total);
  for (let index = 0; index < total; index++) {
    if (water[index] !== WATER_LAND) continue;
    const tpi = elevation[index] - smoothedElevation[index];
    if (tpi > 0) {
      const normalized = tpi / ridgeScaleM;
      ridgeScore[index] = Math.min(4, normalized * Math.sqrt(normalized));
    }
  }

  return {
    width,
    height,
    cellWidthM,
    cellHeightM,
    elevation,
    water,
    riverSize,
    terrainFactor,
    vegetation: smoothedVegetation,
    localSlope,
    ridgeScore,
  };
}

export interface RoutingParams {
  /** Comfortable grade as a fraction (0.12 = 12 %). */
  maxGrade: number;
  slopeAvoidance: number;
  /** Penalty weight for steep side-slopes (earthwork cut-and-fill). */
  crossSlopeAvoidance: number;
  /** Penalty weight for convex mountain ridges/crests (positive TPI). */
  ridgeAvoidance: number;
  bridgePenaltyM: number;
  allowFords: boolean;
  forestAvoidance: number;
  /** Longest crossing, bank to bank, in metres. */
  maxBridgeM: number;
  /** Bridge length beyond which each extra metre gets steeply dearer. */
  typicalBridgeM: number;
  /** Extra cost (fraction) a straightened climbing leg may add over the routed path. */
  straightenTolerance: number;
  /** Shortest leg between two turns on a climb, in metres. */
  minLegM: number;
}

const ROAD_KIND_CROSS_SLOPE_SCALE: Record<RoadKind, number> = {
  highway: 0.9,
  road: 0.7,
  track: 0.35,
};

const ROAD_KIND_RIDGE_SCALE: Record<RoadKind, number> = {
  highway: 1.3,
  road: 1.0,
  track: 0.35,
};

export function resolveRoutingParams(
  settings: RoutingSettings,
  kind: RoadKind,
): RoutingParams {
  const slopeAvoidance = Math.max(0, settings.slopeAvoidance);
  const ridgeBase = Math.max(0, settings.ridgeAvoidance ?? 1.2);
  return {
    maxGrade: Math.max(0.01, (settings.maxGradePct / 100) * ROAD_KIND_GRADE_SCALE[kind]),
    slopeAvoidance,
    crossSlopeAvoidance: slopeAvoidance * ROAD_KIND_CROSS_SLOPE_SCALE[kind],
    ridgeAvoidance: ridgeBase * ROAD_KIND_RIDGE_SCALE[kind],
    bridgePenaltyM: Math.max(0, settings.bridgeReluctanceKm * 1000),
    allowFords: settings.allowFords,
    forestAvoidance: Math.max(0, settings.forestAvoidance ?? 0),
    maxBridgeM: Math.max(10, settings.maxBridgeLengthM ?? 300),
    typicalBridgeM: Math.max(10, settings.typicalBridgeLengthM ?? 150),
    straightenTolerance: 0.02 + 0.25 * Math.max(0, Math.min(1, settings.straightness ?? 0.5)),
    minLegM: Math.max(0, settings.minLegLengthM ?? 200),
  };
}

/** Grades above this multiple of the comfortable maximum are blocked in the strict pass and heavily penalized in fallback. */
export const HARD_GRADE_RATIO = 1.6;
/** Travel-cost discount when following an already-routed road corridor centerline (Galin 2011). */
export const CORRIDOR_COST_FACTOR = 0.22;
/** Shoulder discount 1 cell off the centerline: cheaper than open ground, pricier than snapping onto the centerline. */
const CORRIDOR_SHOULDER_FACTOR = 0.55;
/** Crossing-cost discount when reusing an existing corridor bridge. */
const CORRIDOR_BRIDGE_FACTOR = 0.15;

/** Cost multiplier for climbing at `grade` (rise over run). */
function slopeCostFactor(grade: number, params: RoutingParams): number {
  const ratio = grade / params.maxGrade;
  let factor = 1 + params.slopeAvoidance * ratio * ratio;
  if (ratio > 1) factor += 10 * (ratio - 1);
  if (grade > params.maxGrade * HARD_GRADE_RATIO) factor *= 60;
  return factor;
}

/** Full terrain cost multiplier for a land step onto `cell` at directional `grade`. */
function cellMoveMultiplier(
  terrain: RoutingTerrain,
  cell: number,
  grade: number,
  params: RoutingParams,
  corridor?: Uint8Array | null,
): number {
  const slope = terrain.localSlope[cell];
  const crossSlope = Math.sqrt(Math.max(0, slope * slope - grade * grade));
  const crossRatio = Math.min(2.6, crossSlope / (params.maxGrade * 1.8));
  // Additive topographic penalties (Galin 2010 / Herzog): penalizes contouring
  // across steep side-slopes or riding exposed ridges without compounding
  // multiplicatively against descending off a hillside onto flat ground.
  const crossPenalty = params.crossSlopeAvoidance * crossRatio * crossRatio;
  const ridgePenalty = params.ridgeAvoidance * terrain.ridgeScore[cell];
  let factor =
    (slopeCostFactor(grade, params) + crossPenalty + ridgePenalty) *
    terrain.terrainFactor[cell] *
    (1 + params.forestAvoidance * 2 * terrain.vegetation[cell]);
  if (corridor && corridor[cell] > 0) {
    if (corridor[cell] >= 2 && grade <= params.maxGrade * HARD_GRADE_RATIO) {
      // An already-built road corridor is graded and cleared, so following its exact
      // centerline stays strictly cheaper than cutting across virgin slope beside it.
      return CORRIDOR_COST_FACTOR;
    }
    const discount = corridor[cell] >= 2 ? CORRIDOR_COST_FACTOR : CORRIDOR_SHOULDER_FACTOR;
    factor = Math.max(discount, factor * discount);
  }
  return factor;
}

/**
 * Rasterize already-routed road polylines into a 2-level corridor mask
 * (`2` on the exact centerline, `1` on the 1-cell shoulder) so merging roads
 * snap directly onto the trunk centerline instead of running parallel beside it.
 */
export function buildCorridorMask(
  terrain: RoutingTerrain,
  paths: readonly (readonly MapPoint[])[],
): Uint8Array | null {
  if (paths.length === 0) return null;
  const { width, height } = terrain;
  const mask = new Uint8Array(width * height);
  let any = false;
  const mark = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const idx = y * width + x;
    mask[idx] = 2;
    if (x > 0 && mask[idx - 1] < 1) mask[idx - 1] = 1;
    if (x + 1 < width && mask[idx + 1] < 1) mask[idx + 1] = 1;
    if (y > 0 && mask[idx - width] < 1) mask[idx - width] = 1;
    if (y + 1 < height && mask[idx + width] < 1) mask[idx + width] = 1;
    any = true;
  };
  for (const path of paths) {
    for (let i = 0; i + 1 < path.length; i++) {
      const x0 = path[i].u * width;
      const y0 = path[i].v * height;
      const x1 = path[i + 1].u * width;
      const y1 = path[i + 1].v * height;
      const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 1.5));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        mark(Math.floor(x0 + (x1 - x0) * t), Math.floor(y0 + (y1 - y0) * t));
      }
    }
  }
  return any ? mask : null;
}

const MOVES: readonly (readonly [number, number])[] = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [1, 1], [1, -1], [-1, 1], [-1, -1],
  [2, 1], [2, -1], [-2, 1], [-2, -1],
  [1, 2], [1, -2], [-1, 2], [-1, -2],
];

function isFord(terrain: RoutingTerrain, cell: number, params: RoutingParams): boolean {
  return params.allowFords && terrain.riverSize[cell] <= 2;
}

/**
 * Cost of one crossing, in metres of equivalent detour. `waterM` is the
 * length over water; `size` is the largest river order crossed.
 */
function crossingCost(waterM: number, size: number, ford: boolean, params: RoutingParams): number {
  if (ford) {
    // Cheap enough to beat a long detour, but not so cheap that a road
    // weaves back and forth across one stream.
    return params.bridgePenaltyM * 0.25 * size + waterM * 3;
  }
  // Bigger rivers ask a little more of every bridge (piers, approaches);
  // most of the difference is already in their width.
  const fixed = params.bridgePenaltyM * (0.7 + 0.1 * Math.min(6, size));
  const relative = waterM / params.typicalBridgeM;
  return fixed + waterM * 4 * (1 + relative * relative);
}

/** Unit directions crossing jumps are tried along: the 16 move headings. */
const JUMP_DIRECTIONS = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [1, 1], [1, -1], [-1, 1], [-1, -1],
  [2, 1], [2, -1], [-2, 1], [-2, -1],
  [1, 2], [1, -2], [-1, 2], [-1, -2],
].map(([dx, dy]) => {
  const length = Math.hypot(dx, dy);
  return [dx / length, dy / length] as const;
});

/** Cells a non-orthogonal move sweeps across between its endpoints. */
function intermediateCells(
  x: number,
  y: number,
  dx: number,
  dy: number,
  width: number,
): [number, number] | null {
  const sx = Math.sign(dx);
  const sy = Math.sign(dy);
  if (Math.abs(dx) === 1 && Math.abs(dy) === 1) {
    return [y * width + x + sx, (y + sy) * width + x];
  }
  if (Math.abs(dx) === 2) {
    return [y * width + x + sx, (y + sy) * width + x + sx];
  }
  if (Math.abs(dy) === 2) {
    return [(y + sy) * width + x, (y + sy) * width + x + sx];
  }
  return null;
}

class MinHeap {
  private keys = new Float64Array(1024);
  private values = new Int32Array(1024);
  size = 0;

  push(key: number, value: number): void {
    if (this.size === this.keys.length) {
      const keys = new Float64Array(this.size * 2);
      keys.set(this.keys);
      this.keys = keys;
      const values = new Int32Array(this.size * 2);
      values.set(this.values);
      this.values = values;
    }
    let index = this.size++;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.keys[parent] <= key) break;
      this.keys[index] = this.keys[parent];
      this.values[index] = this.values[parent];
      index = parent;
    }
    this.keys[index] = key;
    this.values[index] = value;
  }

  pop(): number {
    const top = this.values[0];
    const lastKey = this.keys[--this.size];
    const lastValue = this.values[this.size];
    let index = 0;
    for (;;) {
      let child = index * 2 + 1;
      if (child >= this.size) break;
      if (child + 1 < this.size && this.keys[child + 1] < this.keys[child]) child++;
      if (this.keys[child] >= lastKey) break;
      this.keys[index] = this.keys[child];
      this.values[index] = this.values[child];
      index = child;
    }
    this.keys[index] = lastKey;
    this.values[index] = lastValue;
    return top;
  }
}

export function pointToCell(terrain: RoutingTerrain, point: MapPoint): number {
  const x = Math.max(0, Math.min(terrain.width - 1, Math.floor(point.u * terrain.width)));
  const y = Math.max(0, Math.min(terrain.height - 1, Math.floor(point.v * terrain.height)));
  return y * terrain.width + x;
}

/** Nearest dry land cell, searched in growing rings. */
function nearestPassableCell(terrain: RoutingTerrain, cell: number, maxRadius = 48): number {
  if (terrain.water[cell] === WATER_LAND) return cell;
  const { width, height } = terrain;
  const cx = cell % width;
  const cy = (cell - cx) / width;
  for (let radius = 1; radius <= maxRadius; radius++) {
    let best = -1;
    let bestDistance = Infinity;
    for (let y = cy - radius; y <= cy + radius; y++) {
      if (y < 0 || y >= height) continue;
      for (let x = cx - radius; x <= cx + radius; x++) {
        if (x < 0 || x >= width) continue;
        if (Math.max(Math.abs(x - cx), Math.abs(y - cy)) !== radius) continue;
        const index = y * width + x;
        if (terrain.water[index] !== WATER_LAND) continue;
        const distance = (x - cx) ** 2 + (y - cy) ** 2;
        if (distance < bestDistance) {
          bestDistance = distance;
          best = index;
        }
      }
    }
    if (best >= 0) return best;
  }
  return cell;
}

export interface SegmentRoute {
  /** Routing-grid cell indices from start to goal, inclusive. */
  cells: number[];
  /** False when no passable path exists and a straight line was used. */
  found: boolean;
}

function straightCells(terrain: RoutingTerrain, start: number, goal: number): number[] {
  const { width } = terrain;
  let x0 = start % width;
  let y0 = (start - x0) / width;
  const x1 = goal % width;
  const y1 = (goal - x1) / width;
  const dx = Math.abs(x1 - x0);
  const dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let error = dx + dy;
  const cells: number[] = [];
  for (;;) {
    cells.push(y0 * width + x0);
    if (x0 === x1 && y0 === y1) break;
    const doubled = error * 2;
    if (doubled >= dy) {
      error += dy;
      x0 += sx;
    }
    if (doubled <= dx) {
      error += dx;
      y0 += sy;
    }
  }
  return cells;
}

/** Least-cost route between two map points. */
export function routeSegment(
  terrain: RoutingTerrain,
  from: MapPoint,
  to: MapPoint,
  params: RoutingParams,
  corridor: Uint8Array | null = null,
): SegmentRoute {
  const { width, height, cellWidthM, cellHeightM, elevation, water, terrainFactor } = terrain;
  const start = nearestPassableCell(terrain, pointToCell(terrain, from));
  const goal = nearestPassableCell(terrain, pointToCell(terrain, to));
  if (start === goal) return { cells: [start], found: true };
  if (water[start] !== WATER_LAND || water[goal] !== WATER_LAND) {
    return { cells: straightCells(terrain, start, goal), found: false };
  }
  const total = width * height;
  const goalX = goal % width;
  const goalY = (goal - goalX) / width;
  const jumpStep = 0.5;
  const cellMinM = Math.min(cellWidthM, cellHeightM);
  const jumpLanding = new Int32Array(JUMP_DIRECTIONS.length);
  const jumpSpanM = new Float64Array(JUMP_DIRECTIONS.length);
  const jumpSize = new Uint8Array(JUMP_DIRECTIONS.length);
  const jumpFordable = new Uint8Array(JUMP_DIRECTIONS.length);
  const maxJumpCells = Math.max(2, Math.ceil(params.maxBridgeM / Math.min(cellWidthM, cellHeightM)) + 1);
  // Scale the heuristic down when a corridor discount is active so A* stays
  // admissible and discovers corridor merges cleanly.
  const heuristicWeight = corridor ? CORRIDOR_COST_FACTOR * 1.05 : 1.05;
  const heuristic = (cell: number): number => {
    const x = cell % width;
    const y = (cell - x) / width;
    return Math.hypot((x - goalX) * cellWidthM, (y - goalY) * cellHeightM) * heuristicWeight;
  };
  const moveDistance = MOVES.map(([dx, dy]) => Math.hypot(dx * cellWidthM, dy * cellHeightM));

  const gScore = new Float64Array(total).fill(Infinity);
  const cameFrom = new Int32Array(total).fill(-1);
  // 1 where a cell was reached by a crossing jump from its `cameFrom` cell.
  const reachedByJump = new Uint8Array(total);
  const closed = new Uint8Array(total);
  const heap = new MinHeap();
  const relax = (fromCell: number, toCell: number, cost: number, jump: boolean) => {
    if (cost >= gScore[toCell]) return;
    gScore[toCell] = cost;
    cameFrom[toCell] = fromCell;
    reachedByJump[toCell] = jump ? 1 : 0;
    heap.push(cost + heuristic(toCell), toCell);
  };
  gScore[start] = 0;
  heap.push(heuristic(start), start);
  while (heap.size > 0) {
    const current = heap.pop();
    if (closed[current]) continue;
    if (current === goal) break;
    closed[current] = 1;
    const x = current % width;
    const y = (current - x) / width;
    const currentElevation = elevation[current];
    // If we just landed from a river crossing jump, remember the crossing
    // direction so the exit step does not hook sharply backward along the bank.
    let bridgeUx = 0;
    let bridgeUy = 0;
    if (reachedByJump[current] && cameFrom[current] >= 0) {
      const fromCell = cameFrom[current];
      const bdx = (x - (fromCell % width)) * cellWidthM;
      const bdy = (y - Math.floor(fromCell / width)) * cellHeightM;
      const bLen = Math.hypot(bdx, bdy);
      if (bLen > 1e-6) {
        bridgeUx = bdx / bLen;
        bridgeUy = bdy / bLen;
      }
    }
    let nextToWater = false;
    for (let move = 0; move < MOVES.length; move++) {
      const [dx, dy] = MOVES[move];
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const next = ny * width + nx;
      if (closed[next]) continue;
      if (water[next] !== WATER_LAND) {
        nextToWater = true;
        continue;
      }
      const between = intermediateCells(x, y, dx, dy, width);
      // No corner-cutting across water: a diagonal or knight move must sweep
      // over land only.
      if (between && (water[between[0]] !== WATER_LAND || water[between[1]] !== WATER_LAND)) {
        nextToWater = true;
        continue;
      }
      const distance = moveDistance[move];
      const grade = Math.abs(elevation[next] - currentElevation) / distance;
      let cost = distance * cellMoveMultiplier(terrain, next, grade, params, corridor);
      if (bridgeUx !== 0 || bridgeUy !== 0) {
        const exitDot = (bridgeUx * dx * cellWidthM + bridgeUy * dy * cellHeightM) / distance;
        if (exitDot < -0.05) {
          cost *= 1 + 4.5 * (-exitDot - 0.05);
        }
      }
      relax(current, next, gScore[current] + cost, false);
    }
    if (!nextToWater) continue;
    // Crossing jumps: straight over water to the first land cell beyond.
    // Only jumps close to the shortest crossing from this bank are kept, so
    // a crossing runs across the water rather than along it.
    let jumpCount = 0;
    let shortestSpanM = Infinity;
    for (const [ux, uy] of JUMP_DIRECTIONS) {
      let landing = -1;
      let maxSize = 0;
      let allFordable = true;
      let crossed = false;
      for (let t = jumpStep; t <= maxJumpCells; t += jumpStep) {
        const cx = Math.round(x + ux * t);
        const cy = Math.round(y + uy * t);
        if (cx < 0 || cy < 0 || cx >= width || cy >= height) break;
        const cell = cy * width + cx;
        if (cell === current) continue;
        const kind = water[cell];
        if (kind === WATER_BLOCKED) break;
        if (kind === WATER_LAND) {
          if (crossed) landing = cell;
          break;
        }
        crossed = true;
        maxSize = Math.max(maxSize, terrain.riverSize[cell]);
        if (!isFord(terrain, cell, params)) allFordable = false;
      }
      if (landing < 0) continue;
      const lx = landing % width;
      const ly = (landing - lx) / width;
      const spanM = Math.hypot((lx - x) * cellWidthM, (ly - y) * cellHeightM);
      if (spanM > params.maxBridgeM) continue;
      shortestSpanM = Math.min(shortestSpanM, spanM);
      jumpLanding[jumpCount] = landing;
      jumpSpanM[jumpCount] = spanM;
      jumpSize[jumpCount] = maxSize;
      jumpFordable[jumpCount] = allFordable ? 1 : 0;
      jumpCount++;
    }
    const spanLimitM = shortestSpanM * 1.7 + Math.min(cellWidthM, cellHeightM) * 1.5;
    // Multi-step incoming approach direction (up to 4 land steps back) so
    // crossing jumps align with the road instead of forming Z-jags or V-spikes.
    let approachUx = 0;
    let approachUy = 0;
    if (!reachedByJump[current]) {
      let backCell = current;
      for (let steps = 0; steps < 4; steps++) {
        const p = cameFrom[backCell];
        if (p < 0 || reachedByJump[backCell]) break;
        backCell = p;
      }
      if (backCell !== current) {
        const pdx = (x - (backCell % width)) * cellWidthM;
        const pdy = (y - Math.floor(backCell / width)) * cellHeightM;
        const pLen = Math.hypot(pdx, pdy);
        if (pLen > 1e-6) {
          approachUx = pdx / pLen;
          approachUy = pdy / pLen;
        }
      }
    }
    for (let jump = 0; jump < jumpCount; jump++) {
      const landing = jumpLanding[jump];
      const spanM = jumpSpanM[jump];
      if (closed[landing] || spanM > spanLimitM) continue;
      // Bridges and fords climb like the road: a steep crossing pays for it.
      const grade = Math.abs(elevation[landing] - currentElevation) / spanM;
      const fordable = jumpFordable[jump] === 1;
      // Bank cells are measured centre to centre; the water is one cell less.
      const waterM = Math.max(cellMinM * 0.5, spanM - cellMinM);
      const sharedBridge = corridor && corridor[current] > 0 && corridor[landing] > 0;
      const bridgeScale = sharedBridge ? CORRIDOR_BRIDGE_FACTOR : 1;
      let reversePenalty = 1;
      if (approachUx !== 0 || approachUy !== 0) {
        const jdx = ((landing % width) - x) * cellWidthM;
        const jdy = (Math.floor(landing / width) - y) * cellHeightM;
        const jLen = Math.hypot(jdx, jdy);
        if (jLen > 1e-6) {
          const dot = (approachUx * jdx + approachUy * jdy) / jLen;
          if (dot < -0.05) {
            reversePenalty = 1 + 3.5 * (-dot - 0.05);
          }
        }
      }
      const landingSlope = terrain.localSlope[landing];
      const landingCross = Math.min(2.6, Math.sqrt(Math.max(0, landingSlope * landingSlope - grade * grade)) / (params.maxGrade * 1.8));
      const landingTopo = slopeCostFactor(grade, params) + params.crossSlopeAvoidance * landingCross * landingCross;
      const cost = crossingCost(waterM, jumpSize[jump], fordable, params) *
        bridgeScale * reversePenalty * landingTopo * terrainFactor[landing];
      relax(current, landing, gScore[current] + cost, true);
    }
  }
  if (cameFrom[goal] < 0) {
    return { cells: straightCells(terrain, start, goal), found: false };
  }
  const cells: number[] = [];
  for (let cell = goal; cell >= 0; cell = cameFrom[cell]) {
    cells.push(cell);
    if (cell === start) break;
    if (reachedByJump[cell]) {
      // Spell out the crossing so the route knows which cells are water.
      const span = straightCells(terrain, cameFrom[cell], cell);
      for (let index = span.length - 2; index >= 1; index--) cells.push(span[index]);
    }
  }
  cells.reverse();
  return { cells, found: true };
}

function cellCenter(terrain: RoutingTerrain, cell: number): MapPoint {
  const x = cell % terrain.width;
  const y = (cell - x) / terrain.width;
  return { u: (x + 0.5) / terrain.width, v: (y + 0.5) / terrain.height };
}

/** Cost of one land step between two cells, priced like an A* move. */
function landStepCost(
  terrain: RoutingTerrain,
  from: number,
  to: number,
  params: RoutingParams,
  corridor: Uint8Array | null = null,
): number {
  const { width, cellWidthM, cellHeightM, elevation } = terrain;
  const fx = from % width;
  const tx = to % width;
  const distance = Math.hypot((tx - fx) * cellWidthM, ((to - tx) / width - (from - fx) / width) * cellHeightM);
  if (distance <= 0) return 0;
  const grade = Math.abs(elevation[to] - elevation[from]) / distance;
  return distance * cellMoveMultiplier(terrain, to, grade, params, corridor);
}

/** Elevation between cell centres, bilinearly interpolated. */
function sampleElevation(terrain: RoutingTerrain, x: number, y: number): number {
  const { width, height, elevation } = terrain;
  const fx = Math.max(0, Math.min(width - 1, x - 0.5));
  const fy = Math.max(0, Math.min(height - 1, y - 0.5));
  const x0 = Math.min(width - 2, Math.floor(fx));
  const y0 = Math.min(height - 2, Math.floor(fy));
  const tx = Math.max(0, Math.min(1, fx - x0));
  const ty = Math.max(0, Math.min(1, fy - y0));
  const index = y0 * width + x0;
  const top = elevation[index] * (1 - tx) + elevation[index + 1] * tx;
  const bottom = elevation[index + width] * (1 - tx) + elevation[index + width + 1] * tx;
  return top * (1 - ty) + bottom * ty;
}

/** Cost of a straight leg between two cell centres, or Infinity across water. */
function straightLegCost(
  terrain: RoutingTerrain,
  from: number,
  to: number,
  params: RoutingParams,
  capGrade: boolean,
  corridor: Uint8Array | null = null,
): number {
  const { width } = terrain;
  return legCostBetween(
    terrain,
    { x: (from % width) + 0.5, y: Math.floor(from / width) + 0.5 },
    { x: (to % width) + 0.5, y: Math.floor(to / width) + 0.5 },
    params,
    capGrade,
    corridor,
  );
}

/**
 * Prefix count of path steps steeper than the hard grade. A straightened leg
 * may only be that steep where the routed path already had to be.
 */
function hardStepPrefix(terrain: RoutingTerrain, runCells: readonly number[], params: RoutingParams): Int32Array {
  const { width, cellWidthM, cellHeightM, elevation } = terrain;
  const prefix = new Int32Array(runCells.length);
  for (let index = 1; index < runCells.length; index++) {
    const a = runCells[index - 1];
    const b = runCells[index];
    const ax = a % width;
    const bx = b % width;
    const run = Math.hypot((bx - ax) * cellWidthM, ((b - bx) / width - (a - ax) / width) * cellHeightM);
    const steep = run > 0 && Math.abs(elevation[b] - elevation[a]) / run > params.maxGrade * HARD_GRADE_RATIO;
    prefix[index] = prefix[index - 1] + (steep ? 1 : 0);
  }
  return prefix;
}

/** Cumulative cost of walking a cell path, step by step. */
function pathCostPrefix(
  terrain: RoutingTerrain,
  runCells: readonly number[],
  params: RoutingParams,
  corridor: Uint8Array | null = null,
): Float64Array {
  const prefix = new Float64Array(runCells.length);
  for (let index = 1; index < runCells.length; index++) {
    prefix[index] = prefix[index - 1] + landStepCost(terrain, runCells[index - 1], runCells[index], params, corridor);
  }
  return prefix;
}

interface CellPoint {
  x: number;
  y: number;
}

/**
 * Cost of a straight leg between two continuous cell positions. Infinity when
 * the leg touches water, leaves the map, or (with `capGrade`) climbs steeper
 * than the hard grade anywhere along it.
 */
function legCostBetween(
  terrain: RoutingTerrain,
  a: CellPoint,
  b: CellPoint,
  params: RoutingParams,
  capGrade = false,
  corridor: Uint8Array | null = null,
): number {
  const { width, height, cellWidthM, cellHeightM, water } = terrain;
  if (b.x < 0 || b.y < 0 || b.x >= width || b.y >= height) return Infinity;
  const lengthCells = Math.hypot(b.x - a.x, b.y - a.y);
  const steps = Math.max(1, Math.ceil(lengthCells));
  for (let sample = 1; sample < steps * 2; sample++) {
    const t = sample / (steps * 2);
    const cell = Math.floor(a.y + (b.y - a.y) * t) * width + Math.floor(a.x + (b.x - a.x) * t);
    if (water[cell] !== WATER_LAND) return Infinity;
  }
  const stepM = Math.hypot((b.x - a.x) * cellWidthM, (b.y - a.y) * cellHeightM) / steps;
  // The hard-grade cap looks over a few samples so one noisy cell on a
  // mountain face does not veto a whole leg.
  const capWindow = Math.min(3, steps);
  const elevations = [sampleElevation(terrain, a.x, a.y)];
  let cost = 0;
  let previousElevation = elevations[0];
  for (let step = 1; step <= steps; step++) {
    const t = step / steps;
    const x = a.x + (b.x - a.x) * t;
    const y = a.y + (b.y - a.y) * t;
    const elevationHere = sampleElevation(terrain, x, y);
    elevations.push(elevationHere);
    const grade = Math.abs(elevationHere - previousElevation) / Math.max(1e-6, stepM);
    if (capGrade && step >= capWindow) {
      const windowGrade = Math.abs(elevationHere - elevations[step - capWindow]) / Math.max(1e-6, stepM * capWindow);
      if (windowGrade > params.maxGrade * HARD_GRADE_RATIO) return Infinity;
    }
    previousElevation = elevationHere;
    const cell = Math.min(height - 1, Math.floor(y)) * width + Math.min(width - 1, Math.floor(x));
    cost += stepM * cellMoveMultiplier(terrain, cell, grade, params, corridor);
  }
  return cost;
}

/** How far a switchback may swing beyond the stretch it replaces, in metres. */
const SWITCHBACK_MAX_SWING_M = 600;
/** Legs shorter than this many cells are always grid jitter, not road. */
const MIN_LEG_CELLS = 4;
/** Extra cost a cleaner layout may add on top of the straightening tolerance. */
const SHAPE_COST_ALLOWANCE = 0.5;

/** Headings tried by the long-leg search. */
const LEG_HEADINGS = Array.from({ length: 32 }, (_, index) => {
  const angle = (index / 32) * Math.PI * 2;
  return [Math.cos(angle), Math.sin(angle)] as const;
});
/** Upper bound on long-leg search expansions per stretch. */
const LEG_SEARCH_BUDGET = 25000;
/** Greedier goal estimate: a little optimality traded for a bounded search. */
const LEG_HEURISTIC_WEIGHT = 1.3;
/**
 * On a close map, switchbacks that cost more than this many times the grid
 * path are no gain: a leg longer than the climb only overshoots it and comes
 * back as a spike, or across its own line.
 */
const CLOSE_LEG_COST_LIMIT = 2.5;
/** Switchbacks within that limit turn up early in the search; the rest of the budget only confirms there are none. */
const CLOSE_LEG_SEARCH_BUDGET = 5000;

/**
 * Least-cost path from `start` to `finish` made only of straight legs at
 * least `legCells` long. Each leg is priced along its true line, so the
 * search climbs a slope in proper switchbacks: long legs at a comfortable
 * grade, turning only where a leg ends. The search stays within `margin`
 * cells of the stretch's bounding box. Returns the vertices after `start`,
 * or null when the finish cannot be reached for less than `costLimit`.
 */
function longLegPath(
  terrain: RoutingTerrain,
  start: CellPoint,
  finish: CellPoint,
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  legCells: number,
  params: RoutingParams,
  capGrade: boolean,
  corridor: Uint8Array | null = null,
  costLimit = Infinity,
): CellPoint[] | null {
  const { width, height, cellWidthM, cellHeightM } = terrain;
  const metres = (a: CellPoint, b: CellPoint) => Math.hypot((b.x - a.x) * cellWidthM, (b.y - a.y) * cellHeightM);
  const nodes: CellPoint[] = [start];
  const parents: number[] = [-1];
  const costs: number[] = [0];
  const best = new Map<number, number>();
  const key = (point: CellPoint) => Math.floor(point.y) * width + Math.floor(point.x);
  best.set(key(start), 0);
  const closed = new Set<number>();
  const heap = new MinHeap();
  const cheapestM = corridor ? CORRIDOR_COST_FACTOR : 1;
  const hWeight = cheapestM * LEG_HEURISTIC_WEIGHT;
  heap.push(metres(start, finish) * hWeight, 0);
  // Price of one more turn, in metres of equivalent detour.
  const turnCost = legCells * Math.min(cellWidthM, cellHeightM) * 0.3;
  const budget = Number.isFinite(costLimit) ? CLOSE_LEG_SEARCH_BUDGET : LEG_SEARCH_BUDGET;
  let expansions = 0;
  let reached = -1;
  while (heap.size > 0 && expansions < budget) {
    const node = heap.pop();
    if (node === nodes.length) continue;
    if (closed.has(node)) continue;
    closed.add(node);
    expansions++;
    const here = nodes[node];
    if (here === finish) {
      reached = node;
      break;
    }
    const push = (next: CellPoint, legCost: number) => {
      if (!Number.isFinite(legCost)) return;
      const total = costs[node] + legCost;
      if (total + metres(next, finish) * cheapestM > costLimit) return;
      const nextKey = next === finish ? -1 : key(next);
      const known = best.get(nextKey);
      if (known !== undefined && costs[known] <= total) return;
      const index = nodes.length;
      nodes.push(next);
      parents.push(node);
      costs.push(total);
      best.set(nextKey, index);
      heap.push(total + metres(next, finish) * hWeight, index);
    };
    // Close in on the finish once it is within reach of one leg.
    if (Math.hypot(finish.x - here.x, finish.y - here.y) <= legCells * 1.6) {
      push(finish, legCostBetween(terrain, here, finish, params, capGrade, corridor));
    }
    for (const [dx, dy] of LEG_HEADINGS) {
      // Longer legs are offered too; a small fixed cost per leg makes the
      // search prefer few long legs, i.e. few turns, where terrain allows.
      for (const multiple of [1, 2, 3]) {
        const reach = legCells * multiple;
        const next = { x: here.x + dx * reach, y: here.y + dy * reach };
        if (next.x < bounds.minX || next.y < bounds.minY || next.x > bounds.maxX || next.y > bounds.maxY) break;
        if (next.x < 0.5 || next.y < 0.5 || next.x > width - 0.5 || next.y > height - 0.5) break;
        if (closed.has(best.get(key(next)) ?? -2)) continue;
        const legCost = legCostBetween(terrain, here, next, params, capGrade, corridor);
        if (!Number.isFinite(legCost)) break;
        push(next, legCost + turnCost);
      }
    }
  }
  if (reached < 0) return null;
  const path: CellPoint[] = [];
  for (let node = reached; node > 0; node = parents[node]) path.push(nodes[node]);
  path.reverse();
  // Merge legs that continue at (almost) the same heading into one.
  const merged: CellPoint[] = [];
  let previous = start;
  for (let index = 0; index < path.length; index++) {
    const vertex = path[index];
    const next = path[index + 1];
    if (next) {
      const inHeading = Math.atan2(vertex.y - previous.y, vertex.x - previous.x);
      const outHeading = Math.atan2(next.y - vertex.y, next.x - vertex.x);
      let turn = Math.abs(inHeading - outHeading);
      turn = Math.min(turn, Math.PI * 2 - turn);
      if (turn < (6 * Math.PI) / 180) continue;
    }
    merged.push(vertex);
    previous = vertex;
  }
  return merged;
}

/**
 * Replace stretches of short zigzag legs with switchbacks.
 *
 * On a slope steeper than the road allows, the grid search climbs in small
 * zigzags: a short leg is as cheap as a long one, so nothing prefers long
 * legs. Each stretch of legs shorter than the minimum leg length is rerouted
 * with the long-leg search, which only knows legs of at least that length.
 * The result is kept when it reaches the end of the stretch.
 */
function buildSwitchbacks(
  terrain: RoutingTerrain,
  runCells: readonly number[],
  kept: readonly number[],
  params: RoutingParams,
  anchors: ReadonlySet<number>,
  corridor: Uint8Array | null = null,
): CellPoint[] {
  const { width, cellWidthM, cellHeightM } = terrain;
  const cellM = Math.min(cellWidthM, cellHeightM);
  const minLegCells = Math.max(MIN_LEG_CELLS, params.minLegM / cellM);
  const marginCells = SWITCHBACK_MAX_SWING_M / cellM;
  const toPoint = (index: number): CellPoint => {
    const cell = runCells[index];
    const x = cell % width;
    return { x: x + 0.5, y: (cell - x) / width + 0.5 };
  };
  const hardSteps = hardStepPrefix(terrain, runCells, params);
  const gridCost = cellM < CLOSE_MAP_CELL_M ? pathCostPrefix(terrain, runCells, params, corridor) : null;
  const result: CellPoint[] = [toPoint(kept[0])];
  let corner = 0;
  while (corner < kept.length - 1) {
    // Gather a stretch of consecutive short legs, stopping at waypoints.
    let end = corner;
    while (end < kept.length - 1) {
      const a = toPoint(kept[end]);
      const b = toPoint(kept[end + 1]);
      if (Math.hypot(b.x - a.x, b.y - a.y) >= minLegCells) break;
      end++;
      if (anchors.has(kept[end])) break;
    }
    if (end - corner < 2) {
      // Not a zigzag: keep the next corner as it is.
      result.push(toPoint(kept[corner + 1]));
      corner++;
      continue;
    }
    const start = toPoint(kept[corner]);
    const finish = toPoint(kept[end]);
    const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    for (let index = kept[corner]; index <= kept[end]; index++) {
      const point = toPoint(index);
      bounds.minX = Math.min(bounds.minX, point.x - marginCells);
      bounds.minY = Math.min(bounds.minY, point.y - marginCells);
      bounds.maxX = Math.max(bounds.maxX, point.x + marginCells);
      bounds.maxY = Math.max(bounds.maxY, point.y + marginCells);
    }
    const capGrade = hardSteps[kept[end]] === hardSteps[kept[corner]];
    // Rough faces may not fit legs of the full minimum length; shorter legs
    // are still far better than the grid zigzag.
    const costLimit = gridCost ? (gridCost[kept[end]] - gridCost[kept[corner]]) * CLOSE_LEG_COST_LIMIT : Infinity;
    let legs: CellPoint[] | null = null;
    for (const share of [1, 0.6, 0.35]) {
      const legCells = Math.max(MIN_LEG_CELLS, minLegCells * share);
      legs = longLegPath(terrain, start, finish, bounds, legCells, params, capGrade, corridor, costLimit);
      if (legs || legCells === MIN_LEG_CELLS) break;
    }
    if (legs) {
      result.push(...legs);
    } else {
      for (let index = corner + 1; index <= end; index++) result.push(toPoint(kept[index]));
    }
    corner = end;
  }
  return result;
}

/**
 * Straighten a land run into long legs. From each corner the run is pulled
 * as far ahead as a straight leg stays dry and costs at most the routed path
 * plus the straightening tolerance. Wiggles collapse into straight legs,
 * while the hairpins of a switchback survive: cutting one would make the leg
 * far steeper and therefore far more expensive. Indices in `anchors` (the
 * user's waypoints) are always kept.
 */
function pullStraightLegs(
  terrain: RoutingTerrain,
  runCells: readonly number[],
  params: RoutingParams,
  anchors: ReadonlySet<number>,
  corridor: Uint8Array | null = null,
): number[] {
  const count = runCells.length;
  if (count <= 2) return runCells.map((_, index) => index);
  const prefix = pathCostPrefix(terrain, runCells, params, corridor);
  const hardSteps = hardStepPrefix(terrain, runCells, params);
  const slack = Math.min(terrain.cellWidthM, terrain.cellHeightM) * 0.5;
  const legFits = (from: number, to: number): boolean => {
    const capGrade = hardSteps[to] === hardSteps[from];
    const cost = straightLegCost(terrain, runCells[from], runCells[to], params, capGrade, corridor);
    return cost <= (prefix[to] - prefix[from]) * (1 + params.straightenTolerance) + slack;
  };
  const kept = [0];
  let corner = 0;
  while (corner < count - 1) {
    // The next waypoint bounds how far this leg may reach.
    let limit = count - 1;
    for (let index = corner + 1; index < count - 1; index++) {
      if (anchors.has(index)) {
        limit = index;
        break;
      }
    }
    let good = corner + 1;
    let bad = -1;
    for (let step = 2; ; step *= 2) {
      const probe = Math.min(limit, corner + step);
      if (legFits(corner, probe)) {
        good = probe;
        if (probe === limit) break;
      } else {
        bad = probe;
        break;
      }
    }
    while (bad > good + 1) {
      const middle = (good + bad) >> 1;
      if (legFits(corner, middle)) good = middle;
      else bad = middle;
    }
    kept.push(good);
    corner = good;
  }
  return kept;
}

/**
 * Round each corner with a smooth quadratic arc. Uses a generous radius on
 * moderate bends while tightening on steep hairpins so rounded curves never
 * shortcut uphill past the hard grade limit.
 */
function filletCorners(
  points: readonly { x: number; y: number }[],
  radius: number,
  terrain?: RoutingTerrain,
  hardGrade?: number,
): { x: number; y: number }[] {
  if (points.length <= 2) return points.slice();
  const sampleZ = (x: number, y: number): number => {
    if (!terrain) return 0;
    const gx = Math.max(0, Math.min(terrain.width - 1, Math.floor(x)));
    const gy = Math.max(0, Math.min(terrain.height - 1, Math.floor(y)));
    return terrain.elevation[gy * terrain.width + gx];
  };
  const cellM = terrain ? (terrain.cellWidthM + terrain.cellHeightM) * 0.5 : 1;
  const result = [points[0]];
  for (let index = 1; index < points.length - 1; index++) {
    const previous = points[index - 1];
    const corner = points[index];
    const next = points[index + 1];
    const inLength = Math.hypot(corner.x - previous.x, corner.y - previous.y);
    const outLength = Math.hypot(next.x - corner.x, next.y - corner.y);
    const rawTurn = Math.abs(
      Math.atan2(next.y - corner.y, next.x - corner.x) - Math.atan2(corner.y - previous.y, corner.x - previous.x),
    );
    const turn = Math.min(rawTurn, Math.PI * 2 - rawTurn);
    const maxCut = turn > (115 * Math.PI) / 180
      ? Math.min(4.5, inLength / 3, outLength / 3)
      : Math.min(radius, inLength * 0.42, outLength * 0.42);
    let cut = maxCut;
    if (terrain && hardGrade && cut > 4.5) {
      const sx = corner.x + (previous.x - corner.x) * (cut / inLength);
      const sy = corner.y + (previous.y - corner.y) * (cut / inLength);
      const ex = corner.x + (next.x - corner.x) * (cut / outLength);
      const ey = corner.y + (next.y - corner.y) * (cut / outLength);
      const spanM = Math.hypot(ex - sx, ey - sy) * cellM;
      if (spanM > 1e-3 && Math.abs(sampleZ(ex, ey) - sampleZ(sx, sy)) / spanM > hardGrade * 0.96) {
        cut = Math.min(4.5, inLength / 3, outLength / 3);
      }
    }
    if (cut <= 1e-6) {
      result.push(corner);
      continue;
    }
    const start = {
      x: corner.x + (previous.x - corner.x) * (cut / inLength),
      y: corner.y + (previous.y - corner.y) * (cut / inLength),
    };
    const end = {
      x: corner.x + (next.x - corner.x) * (cut / outLength),
      y: corner.y + (next.y - corner.y) * (cut / outLength),
    };
    // Quadratic curve from `start` to `end` with the corner as control point.
    for (let step = 0; step <= 4; step++) {
      const t = step / 4;
      const a = (1 - t) * (1 - t);
      const b = 2 * (1 - t) * t;
      const c = t * t;
      result.push({
        x: a * start.x + b * corner.x + c * end.x,
        y: a * start.y + b * corner.y + c * end.y,
      });
    }
  }
  result.push(points[points.length - 1]);
  return result;
}

/** Share of the maximum grade above which a stretch counts as a climb. */
const CLIMB_GRADE_SHARE = 0.85;
/** Stretches shorter than this many cells join their neighbour. */
const MIN_STRETCH_CELLS = 12;

/**
 * Split a land run into climbs and normal stretches by local grade. Short
 * stretches are absorbed by the stretch before them so the road does not
 * flick between the two styles every few cells.
 */
function classifyStretches(
  terrain: RoutingTerrain,
  runCells: readonly number[],
  params: RoutingParams,
): { start: number; end: number; climb: boolean }[] {
  const { width, cellWidthM, cellHeightM, elevation } = terrain;
  const count = runCells.length;
  const climb = new Uint8Array(count);
  const reach = 3;
  for (let index = 0; index < count; index++) {
    const a = runCells[Math.max(0, index - reach)];
    const b = runCells[Math.min(count - 1, index + reach)];
    const ax = a % width;
    const bx = b % width;
    const run = Math.hypot((bx - ax) * cellWidthM, ((b - bx) / width - (a - ax) / width) * cellHeightM);
    if (run <= 0) continue;
    climb[index] = Math.abs(elevation[b] - elevation[a]) / run >= params.maxGrade * CLIMB_GRADE_SHARE ? 1 : 0;
  }
  const stretches: { start: number; end: number; climb: boolean }[] = [];
  let start = 0;
  for (let index = 1; index <= count; index++) {
    if (index < count && climb[index] === climb[start]) continue;
    const stretch = { start, end: Math.min(count - 1, index), climb: climb[start] === 1 };
    const previous = stretches[stretches.length - 1];
    if (previous && (stretch.end - stretch.start < MIN_STRETCH_CELLS ||
      previous.end - previous.start < MIN_STRETCH_CELLS)) {
      // Absorb a short stretch; a climb wins so steep bits keep switchbacks.
      previous.end = stretch.end;
      previous.climb = previous.climb || stretch.climb;
    } else {
      stretches.push(stretch);
    }
    start = index;
  }
  return stretches;
}

/** Douglas-Peucker in cell units: keeps the shape within `tolerance` cells and preserves `pinned` indices. */
function simplifyCells(
  points: readonly CellPoint[],
  tolerance: number,
  pinned?: ReadonlySet<number>,
): CellPoint[] {
  if (points.length <= 2) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const cuts = [0];
  if (pinned && pinned.size > 0) {
    const sorted = [...pinned].filter((i) => i > 0 && i < points.length - 1).sort((a, b) => a - b);
    for (const index of sorted) {
      keep[index] = 1;
      cuts.push(index);
    }
  }
  cuts.push(points.length - 1);
  const stack: [number, number][] = [];
  for (let c = 0; c + 1 < cuts.length; c++) stack.push([cuts[c], cuts[c + 1]]);
  while (stack.length > 0) {
    const [first, last] = stack.pop()!;
    const a = points[first];
    const b = points[last];
    const lengthSquared = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
    let farthest = -1;
    let farthestDistance = tolerance;
    for (let index = first + 1; index < last; index++) {
      const p = points[index];
      const t = lengthSquared > 0
        ? Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / lengthSquared))
        : 0;
      const distance = Math.hypot(p.x - (a.x + (b.x - a.x) * t), p.y - (a.y + (b.y - a.y) * t));
      if (distance > farthestDistance) {
        farthestDistance = distance;
        farthest = index;
      }
    }
    if (farthest >= 0) {
      keep[farthest] = 1;
      stack.push([first, farthest], [farthest, last]);
    }
  }
  return points.filter((_, index) => keep[index] === 1);
}

/** Chaikin corner cutting; end points and any `fixed` waypoint corners stay put. */
function chaikinCells(points: CellPoint[], passes: number, fixed?: ReadonlySet<string>): CellPoint[] {
  if (fixed && fixed.size > 0 && points.length > 2) {
    const cuts = [0];
    for (let i = 1; i < points.length - 1; i++) {
      if (fixed.has(`${points[i].x},${points[i].y}`)) cuts.push(i);
    }
    if (cuts.length > 1) {
      cuts.push(points.length - 1);
      const stitched: CellPoint[] = [];
      for (let c = 0; c + 1 < cuts.length; c++) {
        const sub = chaikinCells(points.slice(cuts[c], cuts[c + 1] + 1), passes);
        for (let i = stitched.length > 0 ? 1 : 0; i < sub.length; i++) stitched.push(sub[i]);
      }
      return stitched;
    }
  }
  let current = points;
  for (let pass = 0; pass < passes && current.length > 2; pass++) {
    const next: CellPoint[] = [current[0]];
    for (let index = 0; index < current.length - 1; index++) {
      const a = current[index];
      const b = current[index + 1];
      next.push(
        { x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 },
        { x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 },
      );
    }
    next.push(current[current.length - 1]);
    current = next;
  }
  return current;
}

/**
 * Remove turns that leave a climbing leg shorter than the minimum leg
 * length. A corner goes when the merged leg stays dry, keeps within the hard
 * grade, and costs no more than the two legs it replaces plus the shape
 * allowance. Corners at the user's waypoints (`fixed`) always stay.
 */
function dropShortLegs(
  terrain: RoutingTerrain,
  corners: CellPoint[],
  params: RoutingParams,
  fixed: ReadonlySet<string>,
  corridor: Uint8Array | null = null,
): CellPoint[] {
  const minLegCells = Math.max(MIN_LEG_CELLS, params.minLegM / Math.min(terrain.cellWidthM, terrain.cellHeightM));
  const points = corners.slice();
  const length = (a: CellPoint, b: CellPoint) => Math.hypot(b.x - a.x, b.y - a.y);
  for (let pass = 0; pass < 4; pass++) {
    let removed = false;
    for (let index = 1; index < points.length - 1; index++) {
      const previous = points[index - 1];
      const corner = points[index];
      const next = points[index + 1];
      if (fixed.has(`${corner.x},${corner.y}`)) continue;
      if (length(previous, corner) >= minLegCells && length(corner, next) >= minLegCells) continue;
      const current = legCostBetween(terrain, previous, corner, params, false, corridor) +
        legCostBetween(terrain, corner, next, params, false, corridor);
      const merged = legCostBetween(terrain, previous, next, params, true, corridor);
      if (merged <= current * (1 + params.straightenTolerance + SHAPE_COST_ALLOWANCE)) {
        points.splice(index, 1);
        index--;
        removed = true;
      }
    }
    if (!removed) break;
  }
  return points;
}

/** Turns sharper than this count as hairpins. */
const HAIRPIN_TURN = (100 * Math.PI) / 180;
/**
 * Closest spacing, in routing cells, between the two legs of a hairpin. A
 * routing cell is about two pixels of the 2048 px frame, so legs any closer
 * blur into one smear of road.
 */
const HAIRPIN_SPACING_CELLS = 3;

/**
 * Cut straight through stacks of hairpins packed too close together. A
 * hairpin is tight when its legs run closer together than the hairpin
 * spacing: the road folds back onto itself instead of climbing in properly
 * spaced switchbacks. Each run of tight hairpins is dropped so the road
 * climbs the stack in one steep, straight cut, provided the cut stays dry.
 * The user's waypoints (`fixed`) always stay.
 */
function cutThroughHairpinStacks(
  terrain: RoutingTerrain,
  corners: CellPoint[],
  params: RoutingParams,
  fixed: ReadonlySet<string>,
): CellPoint[] {
  const points = corners.slice();
  const tight = (index: number): boolean => {
    const previous = points[index - 1];
    const corner = points[index];
    const next = points[index + 1];
    if (fixed.has(`${corner.x},${corner.y}`)) return false;
    // Compare the legs at the shorter one's length, so a spike that runs out
    // and back along a longer leg counts as well.
    const inLength = Math.hypot(corner.x - previous.x, corner.y - previous.y);
    const outLength = Math.hypot(next.x - corner.x, next.y - corner.y);
    const reach = Math.min(inLength, outLength);
    if (reach <= 0) return true;
    const inShare = reach / inLength;
    const outShare = reach / outLength;
    const gap = Math.hypot(
      (next.x - corner.x) * outShare - (previous.x - corner.x) * inShare,
      (next.y - corner.y) * outShare - (previous.y - corner.y) * inShare,
    );
    if (gap >= HAIRPIN_SPACING_CELLS) return false;
    let turn = Math.abs(
      Math.atan2(next.y - corner.y, next.x - corner.x) - Math.atan2(corner.y - previous.y, corner.x - previous.x),
    );
    turn = Math.min(turn, Math.PI * 2 - turn);
    return turn > HAIRPIN_TURN;
  };
  // Dropping a run shortens its neighbours' legs, so repeat until stable.
  for (let pass = 0; pass < 8; pass++) {
    let removed = false;
    for (let first = 1; first < points.length - 1; first++) {
      if (!tight(first)) continue;
      let last = first;
      while (last + 1 < points.length - 1 && tight(last + 1)) last++;
      // Drop the run, or as much of it as keeps the cut dry.
      for (let end = last; end >= first; end--) {
        if (Number.isFinite(legCostBetween(terrain, points[first - 1], points[end + 1], params))) {
          points.splice(first, end - first + 1);
          removed = true;
          break;
        }
      }
    }
    if (!removed) break;
  }
  return points;
}

/**
 * Remove local fishhooks, spear-tip spikes and acute backtrack loops from a
 * land polyline. Shortcuts are only taken when they stay on dry land, respect
 * the hard grade cap, do not skip user waypoints (`fixed`), and cost no more
 * than 1.35× the looped stretch they replace—preserving genuine mountain
 * switchbacks and obstacle detours while erasing backtrack hooks.
 */
function removeBacktrackLoops(
  terrain: RoutingTerrain,
  corners: readonly CellPoint[],
  params: RoutingParams,
  fixed: ReadonlySet<string>,
  corridor: Uint8Array | null = null,
  maxWindow = 7,
  anchorPoints: readonly CellPoint[] = [],
): CellPoint[] {
  const points = corners.slice();
  const isFixed = (point: CellPoint) => {
    if (fixed.has(`${point.x},${point.y}`)) return true;
    for (const anchor of anchorPoints) {
      if (Math.hypot(point.x - anchor.x, point.y - anchor.y) < 2) return true;
    }
    return false;
  };
  for (let pass = 0; pass < 6; pass++) {
    let removed = false;
    for (let i = 0; i + 2 < points.length; i++) {
      const maxJ = Math.min(points.length - 1, i + maxWindow);
      let arcLen = Math.hypot(points[i + 1].x - points[i].x, points[i + 1].y - points[i].y);
      let cutTo = -1;
      for (let j = i + 2; j <= maxJ; j++) {
        if (isFixed(points[j - 1])) break;
        arcLen += Math.hypot(points[j].x - points[j - 1].x, points[j].y - points[j - 1].y);
        const directLen = Math.hypot(points[j].x - points[i].x, points[j].y - points[i].y);
        let isBacktrack = directLen < 12 && arcLen > Math.max(directLen * 1.55, directLen + 3);
        if (!isBacktrack && j === i + 2) {
          // Single sharp reversal (> 105 deg) with at least one short leg (< 10 cells).
          const a = points[i];
          const b = points[i + 1];
          const c = points[i + 2];
          const l1 = Math.hypot(b.x - a.x, b.y - a.y);
          const l2 = Math.hypot(c.x - b.x, c.y - b.y);
          if (Math.min(l1, l2) < 10 && l1 > 1e-6 && l2 > 1e-6) {
            let turn = Math.abs(Math.atan2(c.y - b.y, c.x - b.x) - Math.atan2(b.y - a.y, b.x - a.x));
            turn = Math.min(turn, Math.PI * 2 - turn);
            if (turn > (105 * Math.PI) / 180) isBacktrack = true;
          }
        }
        if (!isBacktrack) continue;
        const directCost = legCostBetween(terrain, points[i], points[j], params, true, corridor);
        if (!Number.isFinite(directCost)) continue;
        let loopCost = 0;
        for (let k = i; k < j; k++) {
          loopCost += legCostBetween(terrain, points[k], points[k + 1], params, false, corridor);
        }
        if (directCost <= loopCost * 1.35) cutTo = j;
      }
      if (cutTo > i + 1) {
        points.splice(i + 1, cutTo - i - 1);
        removed = true;
        break;
      }
    }
    if (!removed) break;
  }
  return points;
}

/** Where a line crosses itself, drop the loop between: the road goes on from the crossing. Loops through `isFixed` points stay. */
function cutOwnCrossings(line: readonly CellPoint[], isFixed: (point: CellPoint) => boolean): CellPoint[] {
  const points = line.slice();
  for (let i = 0; i + 3 < points.length; i++) {
    for (let j = points.length - 2; j > i + 1; j--) {
      const [a, b, c, d] = [points[i], points[i + 1], points[j], points[j + 1]];
      const turn = (b.x - a.x) * (d.y - c.y) - (b.y - a.y) * (d.x - c.x);
      if (Math.abs(turn) < 1e-9) continue;
      const along = ((c.x - a.x) * (d.y - c.y) - (c.y - a.y) * (d.x - c.x)) / turn;
      const across = ((c.x - a.x) * (b.y - a.y) - (c.y - a.y) * (b.x - a.x)) / turn;
      if (along <= 0 || along >= 1 || across <= 0 || across >= 1) continue;
      if (points.slice(i + 1, j + 1).some(isFixed)) continue;
      points.splice(i + 1, j - i, { x: a.x + (b.x - a.x) * along, y: a.y + (b.y - a.y) * along });
      break;
    }
  }
  return points;
}

/**
 * Shape a land run for drawing. Normal stretches keep the routed line,
 * lightly simplified and smoothed into natural curves. Climbs are pulled
 * into long straight legs and switchbacks with rounded hairpins; where the
 * hairpins would crowd together, the road cuts straight up instead.
 */
function shapeLandRun(
  terrain: RoutingTerrain,
  runCells: readonly number[],
  params: RoutingParams,
  anchors: ReadonlySet<number>,
  corridor: Uint8Array | null = null,
): CellPoint[] {
  const { width } = terrain;
  const toPoint = (cell: number): CellPoint => {
    const x = cell % width;
    return { x: x + 0.5, y: (cell - x) / width + 0.5 };
  };
  const anchorPoints = [...anchors].map((index) => toPoint(runCells[index]));
  const allFixed = new Set(anchorPoints.map((point) => `${point.x},${point.y}`));
  const result: CellPoint[] = [];
  for (const stretch of classifyStretches(terrain, runCells, params)) {
    const cells = runCells.slice(stretch.start, stretch.end + 1);
    const stretchAnchors = new Set<number>();
    for (const anchor of anchors) {
      if (anchor > stretch.start && anchor < stretch.end) stretchAnchors.add(anchor - stretch.start);
    }
    let shaped: CellPoint[];
    if (stretch.climb && cells.length > 2) {
      const kept = pullStraightLegs(terrain, cells, params, stretchAnchors, corridor);
      const corners = buildSwitchbacks(terrain, cells, kept, params, stretchAnchors, corridor);
      const fixed = new Set([...stretchAnchors].map((index) => {
        const point = toPoint(cells[index]);
        return `${point.x},${point.y}`;
      }));
      const cleaned = removeBacktrackLoops(
        terrain,
        cutThroughHairpinStacks(terrain, dropShortLegs(terrain, corners, params, fixed, corridor), params, fixed),
        params,
        fixed,
        corridor,
        7,
        anchorPoints,
      );
      shaped = filletCorners(cleaned, 9.5, terrain, params.maxGrade * HARD_GRADE_RATIO);
    } else {
      const simplified = removeBacktrackLoops(
        terrain,
        simplifyCells(cells.map(toPoint), 1.35, stretchAnchors),
        params,
        allFixed,
        corridor,
        7,
        anchorPoints,
      );
      shaped = chaikinCells(simplified, 3, allFixed);
    }
    for (let index = result.length > 0 ? 1 : 0; index < shaped.length; index++) result.push(shaped[index]);
  }
  const isCornerFixed = (cur: CellPoint) =>
    allFixed.has(`${cur.x},${cur.y}`) || anchorPoints.some((a) => Math.hypot(cur.x - a.x, cur.y - a.y) < 2);
  const unlooped = removeBacktrackLoops(terrain, result, params, allFixed, corridor, 12, anchorPoints);
  const pruned = Math.min(terrain.cellWidthM, terrain.cellHeightM) < CLOSE_MAP_CELL_M
    ? cutOwnCrossings(unlooped, isCornerFixed) : unlooped;
  const cornerTurn = (prev: CellPoint, cur: CellPoint, next: CellPoint): number => {
    const l1 = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const l2 = Math.hypot(next.x - cur.x, next.y - cur.y);
    if (l1 <= 1e-6 || l2 <= 1e-6) return 0;
    const raw = Math.abs(Math.atan2(next.y - cur.y, next.x - cur.x) - Math.atan2(cur.y - prev.y, cur.x - prev.x));
    return Math.min(raw, Math.PI * 2 - raw);
  };
  // Backtrack pruning or climb/flat stretch seams can leave sharp angular knees:
  // re-fillet any abrupt non-fixed corner (> 48 deg) so curves stay smooth.
  const sharpThreshold = (48 * Math.PI) / 180;
  let needsRounding = false;
  for (let i = 1; i < pruned.length - 1; i++) {
    if (!isCornerFixed(pruned[i]) && cornerTurn(pruned[i - 1], pruned[i], pruned[i + 1]) > sharpThreshold) {
      needsRounding = true;
      break;
    }
  }
  if (!needsRounding) return pruned;
  const rounded: CellPoint[] = [pruned[0]];
  for (let i = 1; i < pruned.length - 1; i++) {
    const prev = pruned[i - 1];
    const cur = pruned[i];
    const next = pruned[i + 1];
    const turn = cornerTurn(prev, cur, next);
    if (!isCornerFixed(cur) && turn > sharpThreshold) {
      const l1 = Math.hypot(cur.x - prev.x, cur.y - prev.y);
      const l2 = Math.hypot(next.x - cur.x, next.y - cur.y);
      const cut = Math.min(9, l1 * 0.42, l2 * 0.42);
      const start = { x: cur.x + ((prev.x - cur.x) * cut) / l1, y: cur.y + ((prev.y - cur.y) * cut) / l1 };
      const end = { x: cur.x + ((next.x - cur.x) * cut) / l2, y: cur.y + ((next.y - cur.y) * cut) / l2 };
      for (let step = 0; step <= 4; step++) {
        const t = step / 4;
        const a = (1 - t) * (1 - t);
        const b = 2 * (1 - t) * t;
        const c = t * t;
        rounded.push({ x: a * start.x + b * cur.x + c * end.x, y: a * start.y + b * cur.y + c * end.y });
      }
    } else {
      rounded.push(cur);
    }
  }
  if (pruned.length > 1) rounded.push(pruned[pruned.length - 1]);
  return rounded;
}

/** Window used for reported grades, so single-cell DEM noise is not reported. */
const GRADE_WINDOW_M = 120;

/**
 * Length, total climb and steepest grade of the drawn road. Climb and grade
 * are sampled along the final geometry on land only: over a crossing the
 * DEM holds the channel bed, which would read as a false dip.
 */
function measureRoad(
  terrain: RoutingTerrain,
  points: readonly MapPoint[],
  bridges: readonly RouteCrossing[],
): { lengthM: number; ascentM: number; maxGrade: number } {
  const { width, height, cellWidthM, cellHeightM } = terrain;
  const onCrossing = (index: number) => bridges.some((bridge) => index >= bridge.from && index < bridge.to);
  const gradeWindow = Math.max(GRADE_WINDOW_M, 3 * Math.max(cellWidthM, cellHeightM));
  let lengthM = 0;
  let ascentM = 0;
  let maxGrade = 0;
  // Land samples: distance along the road and elevation, per land stretch.
  let samples: { distance: number; elevation: number }[] = [];
  const closeStretch = () => {
    let windowEnd = 0;
    for (let index = 0; index < samples.length; index++) {
      windowEnd = Math.max(windowEnd, index);
      while (windowEnd < samples.length - 1 && samples[windowEnd].distance - samples[index].distance < gradeWindow) windowEnd++;
      const span = samples[windowEnd].distance - samples[index].distance;
      if (span >= gradeWindow * 0.5) {
        maxGrade = Math.max(maxGrade, Math.abs(samples[windowEnd].elevation - samples[index].elevation) / span);
      }
    }
    samples = [];
  };
  for (let index = 0; index + 1 < points.length; index++) {
    const ax = points[index].u * width;
    const ay = points[index].v * height;
    const bx = points[index + 1].u * width;
    const by = points[index + 1].v * height;
    const segmentM = Math.hypot((bx - ax) * cellWidthM, (by - ay) * cellHeightM);
    if (onCrossing(index)) {
      closeStretch();
      lengthM += segmentM;
      continue;
    }
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay)));
    if (samples.length === 0) samples.push({ distance: lengthM, elevation: sampleElevation(terrain, ax, ay) });
    for (let step = 1; step <= steps; step++) {
      const t = step / steps;
      const elevation = sampleElevation(terrain, ax + (bx - ax) * t, ay + (by - ay) * t);
      ascentM += Math.max(0, elevation - samples[samples.length - 1].elevation);
      samples.push({ distance: lengthM + segmentM * t, elevation });
    }
    lengthM += segmentM;
  }
  closeStretch();
  return { lengthM, ascentM, maxGrade };
}

/**
 * Traces straight grid cells from `start` to `goal` while inserting any
 * corner-adjacent water cell crossed on a diagonal step so thin 1-cell
 * diagonal rivers are never silently hopped over.
 */
function traceCrossingSpan(terrain: RoutingTerrain, start: number, goal: number): number[] | null {
  const { width, water } = terrain;
  const raw = straightCells(terrain, start, goal);
  if (raw.length === 0) return null;
  const out: number[] = [raw[0]];
  if (water[raw[0]] === WATER_BLOCKED) return null;
  for (let i = 1; i < raw.length; i++) {
    const prev = raw[i - 1];
    const next = raw[i];
    if (water[next] === WATER_BLOCKED) return null;
    const px = prev % width;
    const py = (prev - px) / width;
    const nx = next % width;
    const ny = (next - nx) / width;
    if (px !== nx && py !== ny) {
      const c1 = py * width + nx;
      const c2 = ny * width + px;
      if (water[c1] === WATER_BLOCKED || water[c2] === WATER_BLOCKED) return null;
      if (water[prev] === WATER_LAND && water[next] === WATER_LAND) {
        if (water[c1] === WATER_RIVER) out.push(c1);
        else if (water[c2] === WATER_RIVER) out.push(c2);
      }
    }
    out.push(next);
  }
  return out;
}

function cellAngleBetween(terrain: RoutingTerrain, a: number, b: number, c: number): number {
  const { width, cellWidthM, cellHeightM } = terrain;
  const ax = a % width;
  const ay = (a - ax) / width;
  const bx = b % width;
  const by = (b - bx) / width;
  const cx = c % width;
  const cy = (c - cx) / width;
  const ux = (bx - ax) * cellWidthM;
  const uy = (by - ay) * cellHeightM;
  const vx = (cx - bx) * cellWidthM;
  const vy = (cy - by) * cellHeightM;
  const lu = Math.hypot(ux, uy);
  const lv = Math.hypot(vx, vy);
  if (lu < 1e-6 || lv < 1e-6) return 0;
  return Math.acos(Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv))));
}

function cellDistM(terrain: RoutingTerrain, a: number, b: number): number {
  const { width, cellWidthM, cellHeightM } = terrain;
  const ax = a % width;
  const bx = b % width;
  return Math.hypot((bx - ax) * cellWidthM, ((b - bx) / width - (a - ax) / width) * cellHeightM);
}

/** Walks `dir` (-1 or +1) along `cells` until at least `targetDistCells` away, stopping at anchors or water. */
function walkLandRef(
  terrain: RoutingTerrain,
  cells: readonly number[],
  startIdx: number,
  dir: -1 | 1,
  targetDistCells: number,
  anchors: ReadonlySet<number>,
): number {
  const { width, water } = terrain;
  const sx = cells[startIdx] % width;
  const sy = (cells[startIdx] - sx) / width;
  let idx = startIdx;
  while (idx + dir >= 0 && idx + dir < cells.length) {
    if (idx !== startIdx && anchors.has(idx)) break;
    const next = idx + dir;
    if (water[cells[next]] !== WATER_LAND) break;
    idx = next;
    const nx = cells[idx] % width;
    const ny = (cells[idx] - nx) / width;
    if (Math.hypot(nx - sx, ny - sy) >= targetDistCells) break;
  }
  return idx;
}

/**
 * Straightens sharp Z-jags and V-spikes at river crossings by replacing a short
 * bank-to-bank detour with a clean straight crossing whenever the cut stays off
 * ocean, crosses one river channel within the bridge span limit, respects grade
 * caps, and preserves every user waypoint anchor.
 */
function straightenCrossingKinks(
  terrain: RoutingTerrain,
  inputCells: readonly number[],
  params: RoutingParams,
  inputAnchors: ReadonlySet<number>,
): { cells: number[]; anchors: Set<number> } {
  const { water, elevation, cellWidthM, cellHeightM } = terrain;
  const cellMinM = Math.min(cellWidthM, cellHeightM);
  const hardGrade = params.maxGrade * HARD_GRADE_RATIO;
  const cells = inputCells.slice();
  const anchors = new Set(inputAnchors);
  const kinkRad = (55 * Math.PI) / 180;

  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    let index = 0;
    while (index < cells.length) {
      if (water[cells[index]] !== WATER_RIVER) {
        index++;
        continue;
      }
      const waterStart = index;
      let waterEnd = index;
      while (waterEnd + 1 < cells.length && water[cells[waterEnd + 1]] === WATER_RIVER) waterEnd++;
      index = waterEnd + 1;

      const bankIn = waterStart - 1;
      const bankOut = waterEnd + 1;
      if (bankIn < 0 || bankOut >= cells.length) continue;
      if (water[cells[bankIn]] !== WATER_LAND || water[cells[bankOut]] !== WATER_LAND) continue;

      const inRef = anchors.has(bankIn) ? bankIn : walkLandRef(terrain, cells, bankIn, -1, 4.5, anchors);
      const outRef = anchors.has(bankOut) ? bankOut : walkLandRef(terrain, cells, bankOut, 1, 4.5, anchors);

      const entryAngle = inRef < bankIn ? cellAngleBetween(terrain, cells[inRef], cells[bankIn], cells[bankOut]) : 0;
      const exitAngle = outRef > bankOut ? cellAngleBetween(terrain, cells[bankIn], cells[bankOut], cells[outRef]) : 0;
      const oldWorst = Math.max(entryAngle, exitAngle);
      if (oldWorst < kinkRad) continue;

      // Search bounds around the crossing (~8 cells of land on each side, inclusive of any town anchor).
      const minA = walkLandRef(terrain, cells, bankIn, -1, 8, anchors);
      const maxB = walkLandRef(terrain, cells, bankOut, 1, 8, anchors);

      const oldSpanM = cellDistM(terrain, cells[bankIn], cells[bankOut]);
      const oldWaterCells = waterEnd - waterStart + 1;
      const oldBridgeGrade = Math.abs(elevation[cells[bankOut]] - elevation[cells[bankIn]]) / Math.max(1e-6, oldSpanM);
      // Allow an existing crossing to tilt slightly oblique (~35-45 deg) to
      // eliminate a sharp Z-kink, while still bounding water cells tightly so
      // it never turns into a bridge running along a wider river.
      const maxAllowedSpanM = Math.min(
        Math.max(params.maxBridgeM * 1.35, oldSpanM * 1.65),
        oldSpanM * 2.1 + cellMinM * 2.5,
      );

      let best: { aIdx: number; bIdx: number; span: number[]; score: number } | null = null;
      for (let aIdx = bankIn; aIdx >= minA; aIdx--) {
        for (let bIdx = bankOut; bIdx <= maxB; bIdx++) {
          if (aIdx === bankIn && bIdx === bankOut) continue;
          let skipsAnchor = false;
          for (let k = aIdx + 1; k < bIdx; k++) {
            if (anchors.has(k)) { skipsAnchor = true; break; }
          }
          if (skipsAnchor) continue;

          const span = traceCrossingSpan(terrain, cells[aIdx], cells[bIdx]);
          if (!span || span.length < 2) continue;
          if (water[span[0]] !== WATER_LAND || water[span[span.length - 1]] !== WATER_LAND) continue;

          // Locate first and last river cell in candidate span. Allow a tiny 1-cell
          // land spit inside a braided/diagonal confluence, but reject crossing two distinct rivers.
          let firstW = -1;
          let lastW = -1;
          let maxDryGap = 0;
          let dryGap = 0;
          for (let s = 0; s < span.length; s++) {
            if (water[span[s]] === WATER_RIVER) {
              if (firstW < 0) firstW = s;
              else if (dryGap > maxDryGap) maxDryGap = dryGap;
              lastW = s;
              dryGap = 0;
            } else if (firstW >= 0) {
              dryGap++;
            }
          }
          if (maxDryGap > 1) continue;

          let newSpanM = 0;
          if (firstW >= 0) {
            const bIn = firstW - 1;
            const bOut = lastW + 1;
            if (bIn < 0 || bOut >= span.length) continue;
            const newWaterCells = lastW - firstW + 1;
            newSpanM = cellDistM(terrain, span[bIn], span[bOut]);
            if (newSpanM > maxAllowedSpanM) continue;
            if (newWaterCells > oldWaterCells + 4) continue;
            const bGrade = Math.abs(elevation[span[bOut]] - elevation[span[bIn]]) / Math.max(1e-6, newSpanM);
            if (bGrade > Math.max(hardGrade, oldBridgeGrade * 1.25)) continue;
          }

          // Compute old arc length & steepest old land grade on [aIdx..bIdx].
          let oldArcM = 0;
          let oldMaxLandGrade = hardGrade;
          for (let k = aIdx; k < bIdx; k++) {
            const d = cellDistM(terrain, cells[k], cells[k + 1]);
            oldArcM += d;
            if (water[cells[k]] === WATER_LAND && water[cells[k + 1]] === WATER_LAND && d > 0) {
              oldMaxLandGrade = Math.max(oldMaxLandGrade, Math.abs(elevation[cells[k + 1]] - elevation[cells[k]]) / d);
            }
          }
          const spanLenM = cellDistM(terrain, cells[aIdx], cells[bIdx]);
          if (spanLenM > oldArcM + cellMinM * 1.5) continue;

          // Check 2-step land grade along candidate span (outside the bridge).
          let steep = false;
          const gradeCap = Math.max(hardGrade, oldMaxLandGrade * 1.2);
          for (let s = 0; s + 1 < span.length; s++) {
            if (firstW >= 0 && s >= firstW - 1 && s <= lastW) continue;
            const s2 = Math.min(span.length - 1, s + 2);
            if (water[span[s]] !== WATER_LAND || water[span[s2]] !== WATER_LAND) continue;
            const d = cellDistM(terrain, span[s], span[s2]);
            if (d > 0 && Math.abs(elevation[span[s2]] - elevation[span[s]]) / d > gradeCap) {
              steep = true;
              break;
            }
          }
          if (steep) continue;

          // Measure resulting entry/exit turn angles against surrounding land (never across a town anchor).
          const beforeA = anchors.has(aIdx) ? aIdx : walkLandRef(terrain, cells, aIdx, -1, 4.5, anchors);
          const afterB = anchors.has(bIdx) ? bIdx : walkLandRef(terrain, cells, bIdx, 1, 4.5, anchors);
          const newEntry = beforeA < aIdx ? cellAngleBetween(terrain, cells[beforeA], cells[aIdx], cells[bIdx]) : 0;
          const newExit = afterB > bIdx ? cellAngleBetween(terrain, cells[aIdx], cells[bIdx], cells[afterB]) : 0;
          const newWorst = Math.max(newEntry, newExit);
          if (newWorst > oldWorst - (12 * Math.PI) / 180) continue;

          const score = newWorst * 5 + (newSpanM / Math.max(1, cellMinM)) * 0.2 + (spanLenM / Math.max(1, oldArcM)) * 0.4;
          if (!best || score < best.score) {
            best = { aIdx, bIdx, span, score };
          }
        }
      }

      if (best) {
        const delta = best.span.length - (best.bIdx - best.aIdx + 1);
        cells.splice(best.aIdx, best.bIdx - best.aIdx + 1, ...best.span);
        const updatedAnchors = new Set<number>();
        for (const a of anchors) {
          if (a <= best.aIdx) updatedAnchors.add(a);
          else if (a >= best.bIdx) updatedAnchors.add(a + delta);
        }
        anchors.clear();
        for (const a of updatedAnchors) anchors.add(a);
        index = best.aIdx + best.span.length;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return { cells, anchors };
}

/** Closer than this to an existing road, in routing cells, a road runs on that road. */
const CORRIDOR_SNAP_CELLS = 2.4;
/** A shared stretch may be this much longer than the loop it replaces, plus a few cells. */
const SHARED_STRETCH_SHARE = 1.35;
const SHARED_STRETCH_SLACK_CELLS = 12;
/** Roads that touch for less than this, in cells, only cross. */
const CROSSING_CELLS = 10;
/** Length over which a road eases onto and off a shared stretch. */
const JOIN_CELLS = 7;

/**
 * Pulls points that routed along an existing corridor onto the exact corridor
 * polyline so shared stretches render as one clean road instead of a ghost
 * double line separated by 1-2 routing cells.
 */
function snapPointsToCorridors(
  terrain: RoutingTerrain,
  points: MapPoint[],
  bridges: readonly RouteCrossing[],
  corridorPaths: readonly (readonly MapPoint[])[] | undefined,
): void {
  if (!corridorPaths || corridorPaths.length === 0 || points.length < 3) return;
  const { width, height } = terrain;
  const snapRadiusCells = CORRIDOR_SNAP_CELLS;
  const onBridge = (index: number) => bridges.some((b) => index >= b.from && index <= b.to);
  for (let i = 1; i < points.length - 1; i++) {
    if (onBridge(i)) continue;
    const p = points[i];
    let bestDist = snapRadiusCells;
    let bestU = p.u;
    let bestV = p.v;
    for (const path of corridorPaths) {
      for (let k = 1; k < path.length; k++) {
        const a = path[k - 1];
        const b = path[k];
        const dx = (b.u - a.u) * width;
        const dy = (b.v - a.v) * height;
        const len2 = dx * dx + dy * dy;
        const t = len2 > 1e-9
          ? Math.max(0, Math.min(1, (((p.u - a.u) * width) * dx + ((p.v - a.v) * height) * dy) / len2))
          : 0;
        const qu = a.u + (b.u - a.u) * t;
        const qv = a.v + (b.v - a.v) * t;
        const d = Math.hypot((p.u - qu) * width, (p.v - qv) * height);
        if (d < bestDist) {
          bestDist = d;
          bestU = qu;
          bestV = qv;
        }
      }
    }
    if (bestDist < snapRadiusCells) {
      points[i] = { u: bestU, v: bestV };
    }
  }
}

/** An already-routed road that later roads may join. */
export interface CorridorRoute {
  points: readonly MapPoint[];
  bridges?: readonly RouteCrossing[];
}

/**
 * Lets a road share the line of an existing one wherever they run together.
 * Two roads that leave a town together, part and meet again further on would
 * draw as a double road, and so would two lines a few metres apart: from the
 * first place where they touch to the last, the road takes over the existing
 * line, bridges included. A loop stays when it passes one of the user's
 * waypoints (`fixed`) or when the existing road is a long way round.
 */
export function shareCorridorLines(
  terrain: Pick<RoutingTerrain, "width" | "height">,
  route: { points: MapPoint[]; bridges: RouteCrossing[] },
  corridors: readonly CorridorRoute[] | undefined,
  fixed: readonly MapPoint[] = [],
): { points: MapPoint[]; bridges: RouteCrossing[] } {
  const { width, height } = terrain;
  const cells = (a: MapPoint, b: MapPoint) => Math.hypot((b.u - a.u) * width, (b.v - a.v) * height);
  /** Length along a line up to each of its points. */
  const lengths = (points: readonly MapPoint[]) => {
    const along = [0];
    for (let i = 1; i < points.length; i++) along.push(along[i - 1] + cells(points[i - 1], points[i]));
    return along;
  };
  let current = route;
  for (const corridor of corridors ?? []) {
    const line = corridor.points;
    if (line.length < 2 || current.points.length < 2) continue;
    const lineAlong = lengths(line);
    const nearest = (p: MapPoint): { distance: number; along: number } => {
      const best = { distance: Infinity, along: 0 };
      for (let k = 1; k < line.length; k++) {
        const a = line[k - 1];
        const dx = (line[k].u - a.u) * width;
        const dy = (line[k].v - a.v) * height;
        const px = (p.u - a.u) * width;
        const py = (p.v - a.v) * height;
        const lengthSquared = dx * dx + dy * dy;
        const t = lengthSquared > 0 ? Math.max(0, Math.min(1, (px * dx + py * dy) / lengthSquared)) : 0;
        const distance = Math.hypot(px - dx * t, py - dy * t);
        if (distance < best.distance) {
          best.distance = distance;
          best.along = lineAlong[k - 1] + (lineAlong[k] - lineAlong[k - 1]) * t;
        }
      }
      return best;
    };
    // Straight legs carry few vertices, so walk the road about a cell at a time.
    const { points, bridges } = current;
    const samples: { point: MapPoint; segment: number; along: number }[] = [];
    let walked = 0;
    for (let i = 1; i < points.length; i++) {
      const length = cells(points[i - 1], points[i]);
      const steps = Math.max(1, Math.ceil(length));
      for (let step = i === 1 ? 0 : 1; step <= steps; step++) {
        const t = step / steps;
        samples.push({
          point: {
            u: points[i - 1].u + (points[i].u - points[i - 1].u) * t,
            v: points[i - 1].v + (points[i].v - points[i - 1].v) * t,
          },
          segment: i - 1,
          along: walked + length * t,
        });
      }
      walked += length;
    }
    const hits = samples.map(({ point }) => nearest(point));
    const onBridge = (segment: number) => bridges.some(({ from, to }) => segment >= from && segment < to);
    const touches = hits.map(({ distance }, i) => distance < CORRIDOR_SNAP_CELLS && !onBridge(samples[i].segment));
    // The road keeps passing through the user's waypoints: a stretch ends at each.
    const stops = new Set(fixed.map((waypoint) => {
      let at = 0;
      for (let i = 1; i < samples.length; i++) {
        if (cells(samples[i].point, waypoint) < cells(samples[at].point, waypoint)) at = i;
      }
      return at;
    }));
    const stretches: { from: number; to: number }[] = [];
    let open: { from: number; to: number } | null = null;
    const close = () => {
      if (open && samples[open.to].along - samples[open.from].along >= CROSSING_CELLS) stretches.push(open);
      open = null;
    };
    for (let i = 0; i < samples.length; i++) {
      if (touches[i]) {
        if (open && i > open.to + 1) {
          const own = samples[i].along - samples[open.to].along;
          const shared = Math.abs(hits[i].along - hits[open.to].along);
          if (shared > own * SHARED_STRETCH_SHARE + SHARED_STRETCH_SLACK_CELLS) close();
        }
        if (open) open.to = i;
        else open = { from: i, to: i };
      }
      if (stops.has(i)) {
        close();
        if (touches[i]) open = { from: i, to: i };
      }
    }
    close();
    if (stretches.length === 0) continue;

    const merged: MapPoint[] = [];
    const mergedBridges: RouteCrossing[] = [];
    const add = (point: MapPoint) => {
      const previous = merged[merged.length - 1];
      if (!previous || cells(previous, point) > 1e-6) merged.push({ u: point.u, v: point.v });
      return merged.length - 1;
    };
    /** Copies the vertices `from`..`to` of a road, in either direction, with the bridges between them. */
    const copy = (source: readonly MapPoint[], spans: readonly RouteCrossing[], from: number, to: number) => {
      const placed = new Map<number, number>();
      const step = to >= from ? 1 : -1;
      for (let i = from; step > 0 ? i <= to : i >= to; i += step) placed.set(i, add(source[i]));
      for (const span of spans) {
        const a = placed.get(span.from);
        const b = placed.get(span.to);
        if (a !== undefined && b !== undefined && a !== b) mergedBridges.push({ ...span, from: Math.min(a, b), to: Math.max(a, b) });
      }
    };
    let next = 0;
    for (const { from, to } of stretches) {
      copy(points, bridges, next, samples[from].segment);
      add(samples[from].point);
      // Ease on and off at a slant; at the road's own ends the lines simply meet.
      let [a, b] = [hits[from].along, hits[to].along];
      if (Math.abs(b - a) > JOIN_CELLS * 3) {
        const onward = Math.sign(b - a);
        if (from > 0) a += onward * JOIN_CELLS;
        if (to < samples.length - 1) b -= onward * JOIN_CELLS;
      }
      const between = lineAlong.flatMap((along, i) => (along > Math.min(a, b) && along < Math.max(a, b) ? [i] : []));
      if (between.length > 0) {
        const [first, end] = [between[0], between[between.length - 1]];
        if (a <= b) copy(line, corridor.bridges ?? [], first, end);
        else copy(line, corridor.bridges ?? [], end, first);
      }
      add(samples[to].point);
      next = samples[to].segment + 1;
    }
    copy(points, bridges, next, points.length - 1);
    current = { points: merged, bridges: mergedBridges.sort((a, b) => a.from - b.from) };
  }
  return current;
}

/**
 * Turn a routing-grid cell path into a road with crossing spans and travel
 * statistics. Bridge spans stay straight; land runs are pulled into long
 * straight legs whose corners are rounded. `anchors` holds the indices of
 * the user's waypoints in `cells`, which the road keeps passing through.
 */
export function finalizeRoute(
  terrain: RoutingTerrain,
  rawCells: readonly number[],
  params: RoutingParams,
  blocked = false,
  rawAnchors: ReadonlySet<number> = new Set(),
  corridor: Uint8Array | null = null,
  corridorRoutes?: readonly CorridorRoute[],
): RoadRoute {
  const { water } = terrain;
  const { cells, anchors } = straightenCrossingKinks(terrain, rawCells, params, rawAnchors);
  // Split into land runs and water spans. A span includes the bank cell on
  // each side so the bridge abuts the land run.
  interface Run { start: number; end: number; crossing: boolean; ford: boolean }
  const runs: Run[] = [];
  let index = 0;
  while (index < cells.length) {
    if (water[cells[index]] === WATER_RIVER) {
      let end = index;
      let ford = true;
      while (end < cells.length && water[cells[end]] === WATER_RIVER) {
        if (!isFord(terrain, cells[end], params)) ford = false;
        end++;
      }
      runs.push({
        start: Math.max(0, index - 1),
        end: Math.min(cells.length - 1, end),
        crossing: true,
        ford,
      });
      index = end;
    } else {
      let end = index;
      while (end + 1 < cells.length && water[cells[end + 1]] !== WATER_RIVER) end++;
      runs.push({ start: index, end, crossing: false, ford: false });
      index = end + 1;
    }
  }

  let points: MapPoint[] = [];
  let bridges: RouteCrossing[] = [];
  for (const run of runs) {
    if (run.crossing) {
      const from = cellCenter(terrain, cells[run.start]);
      const to = cellCenter(terrain, cells[run.end]);
      if (points.length === 0) points.push(from);
      const fromIndex = points.length - 1;
      points.push(to);
      bridges.push({ from: fromIndex, to: points.length - 1, ford: run.ford });
      continue;
    }
    // Land runs share their end cells with the neighbouring spans.
    const runCells = cells.slice(run.start, run.end + 1);
    const runAnchors = new Set<number>();
    for (const anchor of anchors) {
      if (anchor > run.start && anchor < run.end) runAnchors.add(anchor - run.start);
    }
    const shaped = shapeLandRun(terrain, runCells, params, runAnchors, corridor);
    const skipFirst = points.length > 0 ? 1 : 0;
    for (let point = skipFirst; point < shaped.length; point++) {
      points.push({ u: shaped[point].x / terrain.width, v: shaped[point].y / terrain.height });
    }
  }
  if (points.length === 1) points.push({ ...points[0] });
  roundBridgeApproaches(terrain, points, bridges);
  snapPointsToCorridors(terrain, points, bridges, corridorRoutes?.map((route) => route.points));
  ({ points, bridges } = shareCorridorLines(
    terrain, { points, bridges }, corridorRoutes, [...anchors].map((anchor) => cellCenter(terrain, cells[anchor])),
  ));
  const fordCount = bridges.filter(({ ford }) => ford).length;
  const bridgeCount = bridges.length - fordCount;
  const stats = measureRoad(terrain, points, bridges);

  return {
    points,
    bridges,
    lengthKm: stats.lengthM / 1000,
    ascentM: stats.ascentM,
    maxGradePct: stats.maxGrade * 100,
    bridgeCount,
    fordCount,
    blocked,
  };
}

/**
 * Smooths sharp miter knees right where land runs meet a straight bridge deck.
 * Pulls a short quadratic arc on the land side of each bank so approaches curve
 * naturally onto the bridge without sliding the deck into water or shifting endpoints.
 */
function roundBridgeApproaches(
  terrain: RoutingTerrain,
  points: MapPoint[],
  bridges: RouteCrossing[],
): void {
  if (bridges.length === 0 || points.length < 3) return;
  const { width, height, water } = terrain;
  const isLand = (pt: MapPoint): boolean => {
    const cx = Math.max(0, Math.min(width - 1, Math.floor(pt.u * width)));
    const cy = Math.max(0, Math.min(height - 1, Math.floor(pt.v * height)));
    return water[cy * width + cx] === WATER_LAND;
  };
  const distCells = (a: MapPoint, b: MapPoint) =>
    Math.hypot((b.u - a.u) * width, (b.v - a.v) * height);

  // Process from the end so index splices don't disturb earlier bridges.
  for (let bi = bridges.length - 1; bi >= 0; bi--) {
    const bridge = bridges[bi];
    const from = bridge.from;
    const to = bridge.to;
    const prevBridgeTo = bi > 0 ? bridges[bi - 1].to : -1;
    const nextBridgeFrom = bi + 1 < bridges.length ? bridges[bi + 1].from : points.length;

    // 1. Round exit bank (to) first so `from` index stays unchanged.
    if (to + 1 < nextBridgeFrom && from < to) {
      let far = to + 1;
      while (far + 1 < nextBridgeFrom && distCells(points[to], points[far]) < 2.2) far++;
      const a = points[from];
      const b = points[to];
      const c = points[far];
      const bridgeLen = distCells(a, b);
      const exitLen = distCells(b, c);
      if (bridgeLen > 0.6 && exitLen > 0.6) {
        const ux = ((b.u - a.u) * width) / bridgeLen;
        const uy = ((b.v - a.v) * height) / bridgeLen;
        const vx = ((c.u - b.u) * width) / exitLen;
        const vy = ((c.v - b.v) * height) / exitLen;
        const dot = Math.max(-1, Math.min(1, ux * vx + uy * vy));
        if (dot < 0.85) {
          const pullBack = Math.min(0.65, bridgeLen * 0.28) / bridgeLen;
          const p0: MapPoint = { u: b.u - (b.u - a.u) * pullBack, v: b.v - (b.v - a.v) * pullBack };
          const p2 = c;
          const q1: MapPoint = { u: 0.5625 * p0.u + 0.375 * b.u + 0.0625 * p2.u, v: 0.5625 * p0.v + 0.375 * b.v + 0.0625 * p2.v };
          const q2: MapPoint = { u: 0.25 * p0.u + 0.5 * b.u + 0.25 * p2.u, v: 0.25 * p0.v + 0.5 * b.v + 0.25 * p2.v };
          const q3: MapPoint = { u: 0.0625 * p0.u + 0.375 * b.u + 0.5625 * p2.u, v: 0.0625 * p0.v + 0.375 * b.v + 0.5625 * p2.v };
          if (isLand(q3)) {
            const removeCount = far - to;
            const replacement = [p0, q1, q2, q3];
            const delta = replacement.length - removeCount;
            points.splice(to, removeCount, ...replacement);
            // Keep bridge.to at the deck exit (p0).
            for (let k = bi + 1; k < bridges.length; k++) {
              bridges[k].from += delta;
              bridges[k].to += delta;
            }
          }
        }
      }
    }

    // 2. Round entry bank (from).
    if (from - 1 > prevBridgeTo && from < bridge.to) {
      let near = from - 1;
      while (near - 1 > prevBridgeTo && distCells(points[from], points[near]) < 2.2) near--;
      const a = points[near];
      const b = points[from];
      const c = points[bridge.to];
      const entryLen = distCells(a, b);
      const bridgeLen = distCells(b, c);
      if (entryLen > 0.6 && bridgeLen > 0.6) {
        const ux = ((b.u - a.u) * width) / entryLen;
        const uy = ((b.v - a.v) * height) / entryLen;
        const vx = ((c.u - b.u) * width) / bridgeLen;
        const vy = ((c.v - b.v) * height) / bridgeLen;
        const dot = Math.max(-1, Math.min(1, ux * vx + uy * vy));
        if (dot < 0.85) {
          const pullFwd = Math.min(0.65, bridgeLen * 0.28) / bridgeLen;
          const p2: MapPoint = { u: b.u + (c.u - b.u) * pullFwd, v: b.v + (c.v - b.v) * pullFwd };
          const q1: MapPoint = { u: 0.5625 * a.u + 0.375 * b.u + 0.0625 * p2.u, v: 0.5625 * a.v + 0.375 * b.v + 0.0625 * p2.v };
          const q2: MapPoint = { u: 0.25 * a.u + 0.5 * b.u + 0.25 * p2.u, v: 0.25 * a.v + 0.5 * b.v + 0.25 * p2.v };
          const q3: MapPoint = { u: 0.0625 * a.u + 0.375 * b.u + 0.5625 * p2.u, v: 0.0625 * a.v + 0.375 * b.v + 0.5625 * p2.v };
          if (isLand(q1)) {
            const removeCount = from - near + 1;
            const replacement = [a, q1, q2, q3, p2];
            const delta = replacement.length - removeCount;
            points.splice(near, removeCount, ...replacement);
            // Keep bridge.from at the deck entry (p2).
            for (let k = bi; k < bridges.length; k++) {
              bridges[k].from += delta;
              bridges[k].to += delta;
            }
          }
        }
      }
    }
  }
}

/** Route a road through every waypoint in order. */
export function routeRoad(
  terrain: RoutingTerrain,
  waypoints: readonly MapPoint[],
  params: RoutingParams,
  routeSegmentFn?: (from: MapPoint, to: MapPoint) => SegmentRoute,
  corridor: Uint8Array | null = null,
  corridorRoutes?: readonly CorridorRoute[],
): RoadRoute {
  const segmentRouter = routeSegmentFn ?? ((from, to) => routeSegment(terrain, from, to, params, corridor));
  const cells: number[] = [];
  const anchors = new Set<number>();
  let blocked = false;
  for (let index = 0; index + 1 < waypoints.length; index++) {
    const segment = segmentRouter(waypoints[index], waypoints[index + 1]);
    if (!segment.found) blocked = true;
    if (cells.length > 0) anchors.add(cells.length - 1);
    const skip = cells.length > 0 && cells[cells.length - 1] === segment.cells[0] ? 1 : 0;
    for (let cell = skip; cell < segment.cells.length; cell++) cells.push(segment.cells[cell]);
  }
  if (cells.length === 0) {
    return {
      points: waypoints.map((point) => ({ u: point.u, v: point.v })),
      bridges: [],
      lengthKm: 0,
      ascentM: 0,
      maxGradePct: 0,
      bridgeCount: 0,
      fordCount: 0,
      blocked: false,
    };
  }
  return finalizeRoute(terrain, cells, params, blocked, anchors, corridor, corridorRoutes);
}
