/**
 * The cliffs of a town map on a region map: along the coast where steep land meets the sea, along the rivers, and
 * where the ground breaks off into a steep slope. They are as large as on a town map, so on the full-size map they
 * show from close by; the terrain's cells are too coarse for them, so each is a band along a traced line.
 */
import type { GroundShape } from "../structures/types";
import type { MountainDEMData } from "../terrain/mountainBaseDEM";
import {
  createCliffBrush, emptyCliffLayer, facesAway, HILL_BREAK, paintCliffLayer, RIVER_BANK, type CliffLayer, type CliffPaint,
} from "../townmap/townCliffs";
import { contours, createNoise, createRandom, Field, signedDistance, type Point } from "../townmap/townGeometry";
import { createPen, line } from "../townmap/townPen";
import type { ForestInkGeometry, ForestInkMark } from "./forestInkStands";
import type { TerrainCliffs } from "./terrainCliffs";
import { buildRiverSplinesForExport } from "./waterRenderer";

/** How the map draws its rivers (see buildRiverSplinesForExport). */
export interface RegionCliffRivers { riverThresholdKm2: number; outlineThickness: number; fillSmoothing: number }

/** Lengths are in units: this many across the map, about one pixel each on a 16K export, like a metre on a 4K town map. */
const PAGE = 16800;
/** Points of a traced line lie this far apart. */
const SPACING = 2;
/** Cells of the mask that keeps bands off the water. */
const WATER_CELL = 4;
/** Cliffs are painted together per square of this size. */
const PART_SIZE = 1200;
/** Shorter bands read as specks. */
const SHORTEST_BAND = 36;

/** Land rising from the sea this steeply (degrees) has bluffs. */
const BLUFF_DEG = 7;
/** Open slopes steeper than this share of the land break off, within these limits in degrees. */
const STEEP_SHARE = 0.8;
const STEEP_DEG = [18, 32] as const;
/** The ground gets at least this much steeper (degrees) below a lip. */
const BREAK_DEG = 5;
/** Colder ground is snow; the mountains show bare rock until then (see mountainPatternRenderer). */
const SNOW_COLD = 0.75;

interface BandStyle { paint: CliffPaint; pen: number; low: number; inkFoot: boolean; footWidth: number; least: number }
/** The bluffs and banks of a town map (see townLayout and terrainCliffs). */
const BLUFF: BandStyle = { paint: HILL_BREAK, pen: 2.9, low: 1, inkFoot: true, footWidth: 4, least: 5.5 };
const BANK: BandStyle = { paint: RIVER_BANK, pen: 2.5, low: 0.4, inkFoot: false, footWidth: 4.5, least: 4.5 };

/** Even points along a line; `closed` lines come without a repeated first point. */
function evenPoints(points: readonly Point[], closed: boolean): Point[] {
  const source = closed ? [...points, points[0]] : points;
  const even: Point[] = [];
  let carry = 0;
  for (let i = 1; i < source.length; i++) {
    const [x, y] = source[i - 1];
    const dx = source[i][0] - x;
    const dy = source[i][1] - y;
    const length = Math.hypot(dx, dy);
    let at = carry;
    for (; at < length; at += SPACING) even.push([x + dx * at / length, y + dy * at / length]);
    carry = at - length;
  }
  return even;
}

/** Averages each value with `reach` neighbours to both sides. */
function smoothed(points: readonly Point[], reach: number, closed: boolean): Point[] {
  const n = points.length;
  return points.map((_, i) => {
    let x = 0;
    let y = 0;
    for (let k = -reach; k <= reach; k++) {
      const p = points[closed ? (i + k + n * reach) % n : Math.max(0, Math.min(n - 1, i + k))];
      x += p[0];
      y += p[1];
    }
    return [x / (2 * reach + 1), y / (2 * reach + 1)];
  });
}

/** Unit vectors to the right of the way the line runs. */
function rightOf(points: readonly Point[], closed: boolean): Point[] {
  const n = points.length;
  return points.map((_, i) => {
    const a = points[closed ? (i - 4 + n) % n : Math.max(0, i - 4)];
    const b = points[closed ? (i + 4) % n : Math.min(n - 1, i + 4)];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [-(b[1] - a[1]) / length, (b[0] - a[0]) / length];
  });
}

/** Collects bands per paint and square of the map. */
function createBands(seed: number, stamp: (x: number, y: number) => void) {
  const random = createRandom(seed);
  const squares = new Map<string, { style: BandStyle; layer: CliffLayer; bounds: [number, number, number, number] }>();
  /** A band `deep` wide from `foot` up; `up` points away from its foot. */
  const add = (style: BandStyle, foot: readonly Point[], up: readonly Point[], deep: readonly number[]) => {
    const lip = smoothed(foot.map(([x, y], i): Point => [x + up[i][0] * deep[i], y + up[i][1] * deep[i]]), 2, false);
    const middle = lip[lip.length >> 1];
    const key = `${style.low}:${Math.floor(middle[0] / PART_SIZE)}:${Math.floor(middle[1] / PART_SIZE)}`;
    let square = squares.get(key);
    if (!square) squares.set(key, square = { style, layer: emptyCliffLayer(), bounds: [Infinity, Infinity, -Infinity, -Infinity] });
    const { layer, bounds } = square;
    for (const [x, y] of [...lip, ...foot]) {
      // The soil above a lip reaches a little further.
      bounds[0] = Math.min(bounds[0], x - 20);
      bounds[1] = Math.min(bounds[1], y - 20);
      bounds[2] = Math.max(bounds[2], x + 20);
      bounds[3] = Math.max(bounds[3], y + 20);
    }
    lip.forEach(([x, y], i) => { for (let t = 0; t <= 1; t += 0.5) stamp(x + (foot[i][0] - x) * t, y + (foot[i][1] - y) * t); });
    layer.bands += line([...lip, ...[...foot].reverse()], true);
    const down = (i: number): Point => [-up[i][0], -up[i][1]];
    const brush = createCliffBrush(layer, style.pen, style.low, random);
    brush.lip(lip, down, (i) => deep[i], () => true);
    brush.foot(foot, down, style.footWidth, style.inkFoot);
  };
  /**
   * Bands along `points` wherever `depth` calls for one, narrowing to nothing at their ends.
   * The line is the foot of the band, or with `hangs` its lip.
   */
  const trace = (
    style: BandStyle, points: readonly Point[], up: readonly Point[], closed: boolean, depth: (i: number) => number, hangs = false,
  ) => {
    const n = points.length;
    const wanted = points.map((_, i) => {
      // Where the band lies inside a bend it would fold over itself.
      const a = up[closed ? (i - 4 + n) % n : Math.max(0, i - 4)];
      const b = up[closed ? (i + 4) % n : Math.min(n - 1, i + 4)];
      const p = points[closed ? (i - 4 + n) % n : Math.max(0, i - 4)];
      const q = points[closed ? (i + 4) % n : Math.min(n - 1, i + 4)];
      const long = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      const bend = ((b[0] - a[0]) * (q[0] - p[0]) + (b[1] - a[1]) * (q[1] - p[1])) / (long * long) * (hangs ? -1 : 1);
      return Math.min(depth(i), bend < 0 ? -0.75 / bend : Infinity);
    });
    const start = closed ? Math.max(0, wanted.findIndex((deep) => deep < style.least)) : 0;
    let run: number[] = [];
    const finish = () => {
      if (run.length * SPACING >= SHORTEST_BAND) {
        const last = run.length - 1;
        const deep = run.map((_, i) => {
          let sum = 0;
          let count = 0;
          for (let k = Math.max(0, i - 3); k <= Math.min(last, i + 3); k++) { sum += wanted[run[k]]; count++; }
          const t = Math.min(1, (Math.min(i, last - i) + 0.5) / 9);
          return sum / count * Math.sqrt(t * (2 - t));
        });
        add(style, run.map((k, i): Point => hangs
          ? [points[k][0] - up[k][0] * deep[i], points[k][1] - up[k][1] * deep[i]] : points[k]), run.map((k) => up[k]), deep);
      }
      run = [];
    };
    for (let i = 0; i < n; i++) {
      const k = (start + i) % n;
      if (wanted[k] >= style.least) run.push(k); else finish();
    }
    finish();
  };
  const parts = (): TerrainCliffs["parts"] => [...squares.values()].sort((a, b) => b.style.low - a.style.low).map(({ style, layer, bounds }) => {
    const shapes: GroundShape[] = [];
    paintCliffLayer(createPen(shapes), layer, style.paint, style.low, style.footWidth);
    return { shapes, bounds };
  });
  return { trace, parts };
}

/** `woods` are the stand masks on the terrain's grid. `hides` tells whether a lone tree or a tuft of grass stands in front of a band. */
export function buildRegionCliffs(
  terrain: MountainDEMData, woods: readonly Pick<ForestInkGeometry, "mask">[], seed: number, rivers: RegionCliffRivers,
): { cliffs: TerrainCliffs; hides: (tree: ForestInkMark) => boolean; shoreStands?: undefined } | undefined {
  const { width, height, isOcean, lakeDepthM } = terrain;
  const step = PAGE / Math.max(width, height);
  const grid = new Field(0, 0, step, width, height);
  const noise = createNoise((seed + 37) & 0xffff);
  const covered = new Uint8Array(width * height);
  const bands = createBands(seed, (x, y) => {
    const i = Math.round(x / step);
    const j = Math.round(y / step);
    if (i >= 0 && j >= 0 && i < width && j < height) covered[j * width + i] = 1;
  });

  /** Share of sea, softened like the drawn shoreline (see mountainExport.worker). */
  const sea = grid.map((_x, _y, k) => isOcean[k]).blurred(1).blurred(1);
  /** The slope in degrees, over land only, so a face runs on down to the water. */
  const landShare = grid.map((_x, _y, k) => 1 - isOcean[k]).blurred(1);
  const landSlope = grid.map((_x, _y, k) => (isOcean[k] ? 0 : terrain.slopeDeg[k])).blurred(1);
  const slope = landSlope.map((_x, _y, k) => landSlope.data[k] / Math.max(0.05, landShare.data[k]));

  const splines = buildRiverSplinesForExport(terrain, { ...rivers, useEcologicalBiomeWater: true });
  const columns = Math.ceil(width * step / WATER_CELL) + 1;
  const rows = Math.ceil(height * step / WATER_CELL) + 1;
  const water = new Uint8Array(columns * rows);
  for (let j = 0, k = 0; j < rows; j++) {
    for (let i = 0; i < columns; i++, k++) {
      const x = i * WATER_CELL;
      const y = j * WATER_CELL;
      const cell = Math.min(height - 1, Math.round(y / step)) * width + Math.min(width - 1, Math.round(x / step));
      if ((lakeDepthM?.[cell] ?? 0) > 0 || (sea.data[cell] > 0.02 && sea.at(x, y) > 0.5)) water[k] = 1;
    }
  }
  const courses = splines.map(({ samples }) => {
    const points = samples.map((s): Point => [s.x * step, s.y * step]);
    samples.forEach((s, index) => {
      const [x, y] = points[index];
      const r = s.radius * step;
      for (let j = Math.max(0, Math.ceil((y - r) / WATER_CELL)); j <= Math.min(rows - 1, (y + r) / WATER_CELL); j++) {
        const half = Math.sqrt(Math.max(0, r * r - (j * WATER_CELL - y) ** 2));
        for (let i = Math.max(0, Math.ceil((x - half) / WATER_CELL)); i <= Math.min(columns - 1, (x + half) / WATER_CELL); i++) water[j * columns + i] = 1;
      }
    });
    return { points, radii: samples.map((s) => s.radius * step) };
  });
  const isWater = (x: number, y: number): boolean => {
    const i = Math.round(x / WATER_CELL);
    const j = Math.round(y / WATER_CELL);
    return i < 0 || j < 0 || i >= columns || j >= rows || water[j * columns + i] === 1;
  };
  /** Whether a band `deep` wide above `p` lies on dry land. */
  const isDry = ([x, y]: Point, [ux, uy]: Point, deep: number): boolean => !isWater(x + ux * 5, y + uy * 5)
    && !isWater(x + ux * deep, y + uy * deep) && !isWater(x + ux * (deep + 6), y + uy * (deep + 6));

  // ---- bluffs along the coast ----
  for (const contour of contours(sea.map((_x, _y, k) => sea.data[k] - 0.5), 0)) {
    const ring = contour.points;
    const closed = contour.closed && ring.length > 2;
    const repeated = closed && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];
    const shore = smoothed(evenPoints(repeated ? ring.slice(0, -1) : ring, closed), 2, closed);
    if (shore.length * SPACING < 2 * SHORTEST_BAND) continue;
    const right = rightOf(shore, closed);
    let inland = 0;
    for (let i = 0; i < shore.length; i += 5) {
      const [x, y] = shore[i];
      const [rx, ry] = right[i];
      inland += sea.at(x - rx * step, y - ry * step) - sea.at(x + rx * step, y + ry * step);
    }
    const up = inland >= 0 ? right : right.map(([x, y]): Point => [-x, -y]);
    const foot = shore.map(([x, y], i): Point => [x + up[i][0] * 2.5, y + up[i][1] * 2.5]);
    bands.trace(BLUFF, foot, up, closed, (i) => {
      const [x, y] = foot[i];
      const [ux, uy] = up[i];
      const steep = Math.max(slope.at(x + ux * step, y + uy * step), slope.at(x + ux * 2.5 * step, y + uy * 2.5 * step));
      const clear = (steep - BLUFF_DEG) * 1.6 + 7 * noise(x / 110, y / 110, 72) + 2 * noise(x / 30, y / 30, 71);
      if (clear < 0) return 0;
      const deep = Math.min(10 + clear * 1.4, 26 + 9 * noise(x / 70, y / 70, 73)) * (1 - 0.65 * facesAway(uy)) + 2.5 * noise(x / 17, y / 17, 74);
      return isDry(foot[i], up[i], deep) ? deep : 0;
    });
  }

  // ---- open ground that breaks off into a steep slope ----
  const heights = grid.map((_x, _y, k) => terrain.elevation[k]).blurred(1).blurred(1);
  const down = (x: number, y: number): Point => {
    const gx = heights.at(x + step, y) - heights.at(x - step, y);
    const gy = heights.at(x, y + step) - heights.at(x, y - step);
    const g = Math.hypot(gx, gy) || 1;
    return [-gx / g, -gy / g];
  };
  const wood = signedDistance(grid, (k) => woods.some(({ mask }) => mask[k] >= 0.5));
  const { biomeType, normalizedElevation, temperatureC } = terrain;
  const isSnow = (x: number, y: number): boolean => {
    const k = Math.max(0, Math.min(height - 1, Math.round(y / step))) * width + Math.max(0, Math.min(width - 1, Math.round(x / step)));
    return biomeType?.[k] === 0
      || (5 - (temperatureC?.[k] ?? 20)) / 8 + 0.32 * Math.max(0, Math.min(1, ((normalizedElevation?.[k] ?? 0) - 0.48) / 0.28)) > SNOW_COLD;
  };
  const land: number[] = [];
  for (let k = 0; k < slope.data.length; k += 17) if (!isOcean[k]) land.push(slope.data[k]);
  land.sort((a, b) => a - b);
  const steepDeg = Math.max(STEEP_DEG[0], Math.min(STEEP_DEG[1], land[Math.floor(land.length * STEEP_SHARE)] ?? 0));
  const even = slope.blurred(1);
  for (const contour of contours(even.map((x, y, k) => even.data[k] - steepDeg + 3 * noise(x / 130, y / 130, 83)), 0)) {
    const ring = contour.points;
    const closed = contour.closed && ring.length > 2;
    const repeated = closed && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];
    const lip = smoothed(smoothed(evenPoints(repeated ? ring.slice(0, -1) : ring, closed), 4, closed), 3, closed);
    if (lip.length * SPACING < SHORTEST_BAND) continue;
    // Uphill of the line, wherever that is the level side of it.
    const right = rightOf(lip, closed);
    for (const side of [1, -1]) {
      const up = side === 1 ? right : right.map(([x, y]): Point => [-x, -y]);
      bands.trace(BLUFF, lip, up, closed, (i) => {
        const [x, y] = lip[i];
        const [ux, uy] = up[i];
        const [dx, dy] = down(x - ux * 8, y - uy * 8);
        if (-(dx * ux + dy * uy) < 0.35) return 0;
        const above = Math.min(even.at(x + ux * 14, y + uy * 14), even.at(x + ux * 24, y + uy * 24));
        const clear = even.at(x - ux * 18, y - uy * 18) - above - BREAK_DEG + 2 * noise(x / 60, y / 60, 85);
        if (clear < 0 || wood.at(x, y) > 6 || isSnow(x, y)) return 0;
        const deep = 9 + Math.min(12, clear) + 3 * noise(x / 22, y / 22, 84);
        return isDry([x, y], [-ux, -uy], deep) ? deep : 0;
      }, true);
    }
  }

  // ---- river banks: high on the outside of bends, open inside them (see riverBanks) ----
  courses.forEach(({ points, radii }, course) => {
    if (points.length < 3) return;
    const middle = smoothed(evenPoints(points, false), 3, false);
    const right = rightOf(middle, false);
    /** Drawn half width at each point: the samples' own, by distance along the course. */
    const half = new Array<number>(middle.length);
    let carry = 0;
    let filled = 0;
    for (let i = 1; i < points.length; i++) {
      const length = Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
      let at = carry;
      for (; at < length; at += SPACING) half[filled++] = radii[i - 1] + (radii[i] - radii[i - 1]) * at / length;
      carry = at - length;
    }
    const last = middle.length - 1;
    const turn = middle.map((p, i) => {
      const a = middle[Math.max(0, i - 35)];
      const b = middle[Math.min(last, i + 35)];
      const u: Point = [p[0] - a[0], p[1] - a[1]];
      const v: Point = [b[0] - p[0], b[1] - p[1]];
      return Math.atan2(u[0] * v[1] - u[1] * v[0], u[0] * v[0] + u[1] * v[1]);
    });
    for (const side of [1, -1]) {
      const up = side === 1 ? right : right.map(([x, y]): Point => [-x, -y]);
      const foot = smoothed(middle.map(([x, y], i): Point => [x + up[i][0] * (half[i] + 2), y + up[i][1] * (half[i] + 2)]), 3, false);
      bands.trace(BANK, foot, up, false, (i) => {
        const outside = Math.max(-0.7, Math.min(0.8, -side * turn[i] * 2.2));
        const at = i * SPACING;
        const deep = Math.min(20, Math.max(9, Math.min(17, 7 + half[i] * 0.3)) * (0.75 + outside
          + 0.75 * noise(at / 95, course * 5 + side, 91) + 0.25 * noise(at / 24, course * 5 + side, 92))) * (1 - 0.6 * facesAway(up[i][1]));
        return deep >= BANK.least && isDry(foot[i], up[i], deep) ? deep : 0;
      });
    }
  });

  const parts = bands.parts();
  if (parts.length === 0) return undefined;
  return {
    cliffs: { parts, scaleX: 1 / step, scaleY: 1 / step, offsetX: 0, offsetY: 0 },
    hides: (tree) => {
      if (tree.role !== "lone" && tree.role !== "grass") return false;
      const foot = Math.round(tree.y);
      for (let y = Math.min(height - 1, foot); y >= Math.max(0, foot - tree.height); y--) {
        for (const side of [-0.4, 0, 0.4]) {
          const column = Math.max(0, Math.min(width - 1, Math.round(tree.x + side * tree.width)));
          if (covered[y * width + column] === 1) return true;
        }
      }
      return false;
    },
  };
}
