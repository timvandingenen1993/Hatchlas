/**
 * Small cliffs on a town map, where flat ground breaks off and below a wood that ends above a steep open slope.
 * A region map has its own (see regionCliffs).
 */
import type { GroundShape } from "../structures/types";
import type { MountainDEMData } from "../terrain/mountainBaseDEM";
import { drawCliffs, HILL_BREAK, RIVER_BANK, SEA_CLIFF, SHADED_BREAK } from "../townmap/townCliffs";
import { createNoise, createRandom, Field, signedDistance, type Point } from "../townmap/townGeometry";
import { createPen } from "../townmap/townPen";
import { lakeInk } from "../townmap/townLakes";
import { riverInk, riversInMetres } from "../townmap/townRivers";
import type { ForestInkGeometry, ForestInkMark, TreesFromAbove } from "./forestInkStands";
import { paintGroundShapes } from "./groundArtwork";
import { hillPenwork, type HillPen } from "./hillPenwork";
import { buildRiverBanks } from "./riverBanks";
import { SHORE_REACH_M, shoreFlowLines, shoreStandCoverage } from "./shoreGrowth";

export interface TerrainCliffs {
  /** Drawing steps, later ones on top; `bounds` (left, top, right, bottom) tell where a part lies. */
  parts: { shapes: GroundShape[]; bounds?: readonly [number, number, number, number] }[];
  /** Output pixel = unit * scale - offset; a unit is a metre on a town map. */
  scaleX: number;
  scaleY: number;
  offsetX: number;
  offsetY: number;
}

/** Grass strokes along the water. */
const FLOW_INK = "#4a5a30";

export type CliffTerrain = Pick<MountainDEMData, "width" | "height" | "domainWidthKm" | "elevation" | "slopeDeg" | "isOcean">
  & Partial<Pick<MountainDEMData, "isRiverChannel" | "riverCourses" | "hillshade" | "lakeDepthM" | "biomeType" | "normalizedElevation" | "temperatureC" | "coastSand">>;

/** Slope above and below a lip, in degrees, and the least it steepens between them. */
const FLAT_ABOVE_DEG = 22;
const STEEP_BELOW_DEG = 19;
const BREAK_DEG = 6;
/** A lip runs on along a weak break, but needs one clear place (degrees past the limits above). */
const CLEAR_BREAK_DEG = 3.5;
/** Open ground below a wood that takes a cliff. */
const STEEP_UNDER_WOOD_DEG = 19;
/** Slope, in degrees, from which ground beside the sea is a cliff, and how far inland one may stand. */
const SEA_CLIFF_DEG = 29;
const SEA_CLIFF_REACH_M = 34;
/** Other breaks keep this far from the sea cliffs; lakes and rivers have their banks. */
const SEA_CLEARANCE_M = 48;
const BANK_CLEARANCE_M = 24;
const SNOW_CLEARANCE_M = 15;
const SNOW_COLD = 0.2;
/** Share of the light on level ground below which a mountainside is dark. */
const SHADED = 0.8;
/** How far a river's current shows in a lake, in pixels of the 2048 px map. */
const LAKE_REACH = 60;
const SMALLEST_CLIFF_M2 = 650;

/** Marks the patches above 0 that have a clear break somewhere. */
function clearPatches({ data, width }: Field): Uint8Array {
  const kept = new Uint8Array(data.length);
  const stack: number[] = [];
  for (let k = 0; k < data.length; k++) if (data[k] > CLEAR_BREAK_DEG) { kept[k] = 1; stack.push(k); }
  while (stack.length > 0) {
    const k = stack.pop()!;
    for (const n of [k - 1, k + 1, k - width, k + width]) {
      if (kept[n] !== 0 || !(data[n] > 0)) continue;
      kept[n] = 1;
      stack.push(n);
    }
  }
  return kept;
}

/**
 * `woods` are the stand masks on the terrain's grid; `town` the built-up ground,
 * which stays free. `hides` tells whether a tree stands in a river, or a lone
 * one stands in front of a cliff or bank; the stands' dotted grass is always hidden.
 */
export function buildTerrainCliffs(
  terrain: CliffTerrain, woods: readonly Pick<ForestInkGeometry, "mask">[], seed: number, town?: TreesFromAbove,
  growth = false, hillPen?: HillPen | "none",
): { cliffs: TerrainCliffs; hides: (tree: ForestInkMark) => boolean; shoreStands?: Float32Array } | undefined {
  const { width, height, domainWidthKm, isOcean, isRiverChannel, lakeDepthM } = terrain;
  const mapM = domainWidthKm * 1000;
  const step = mapM / width;
  const grid = new Field(0, 0, step, width, height);
  const smooth = (values: Float32Array, metres: number): Field => {
    const field = new Field(0, 0, step, width, height);
    field.data.set(values);
    const radius = Math.max(1, Math.round(metres / step / 2));
    return field.blurred(radius).blurred(radius);
  };
  const heights = smooth(terrain.elevation, 24);
  const slope = smooth(terrain.slopeDeg, 6);
  const broad = smooth(terrain.slopeDeg, 40);
  const noise = createNoise(seed & 0xffff);
  const wood = signedDistance(grid, (k) => woods.some(({ mask }) => mask[k] >= 0.5));
  const sea = signedDistance(grid, (k) => isOcean[k] === 1);
  const water = signedDistance(grid, (k) => isRiverChannel?.[k] === 1 || (lakeDepthM?.[k] ?? 0) > 0);
  // Snow lies over the breaks of the high tops; the same cold as the painted snow (see mountainPatternRenderer).
  const { biomeType, normalizedElevation, temperatureC } = terrain;
  const snow = signedDistance(grid, (k) => biomeType?.[k] === 0
    || (5 - (temperatureC?.[k] ?? 20)) / 8 + 0.32 * Math.max(0, Math.min(1, ((normalizedElevation?.[k] ?? 0) - 0.48) / 0.28)) > SNOW_COLD);
  const down = (x: number, y: number): Point => {
    const gx = heights.at(x + 8, y) - heights.at(x - 8, y);
    const gy = heights.at(x, y + 8) - heights.at(x, y - 8);
    const g = Math.hypot(gx, gy) || 1;
    return [-gx / g, -gy / g];
  };
  /** Above 0 on a cliff, higher the clearer it is. */
  const strength = grid.map((x, y, k) => {
    // Up to a crown's width into the wood, so its trees stand on the lip.
    const outside = -wood.data[k];
    if (outside < -4 || slope.data[k] < 9 || sea.data[k] > -SEA_CLEARANCE_M || water.data[k] > -BANK_CLEARANCE_M) return -9;
    if (town && Math.hypot(x / mapM - town.u, y / mapM - town.v) < town.inner) return -9;
    const [dx, dy] = down(x, y);
    const rough = noise(x / 16, y / 16, 81);
    let best = -9;
    if (outside < 26) {
      const away = -(wood.at(x + dx * 6, y + dy * 6) - wood.at(x - dx * 6, y - dy * 6)) / 12;
      const steep = slope.at(x + dx * 8, y + dy * 8) - STEEP_UNDER_WOOD_DEG + 4 * noise(x / 110, y / 110, 82);
      if (away > 0.2) best = Math.min(steep, 10 + Math.min(9, steep * 0.7) + 3 * rough - outside);
    }
    if (outside < 0 || snow.data[k] > -SNOW_CLEARANCE_M) return best;
    const above = broad.at(x - dx * 36, y - dy * 36);
    const below = broad.at(x + dx * 14, y + dy * 14);
    return Math.max(best, Math.min(below - above - BREAK_DEG, below - STEEP_BELOW_DEG, FLAT_ABOVE_DEG - above)
      + 1.5 * noise(x / 90, y / 90, 83) + 0.5 * rough);
  });
  const smoothStrength = strength.blurred(Math.max(1, Math.round(4 / step)));
  const patches = clearPatches(smoothStrength);
  const inPatch = (x: number, y: number): boolean => {
    const i = Math.round(x / step);
    const j = Math.round(y / step);
    return i >= 0 && j >= 0 && i < width && j < height && patches[j * width + i] === 1;
  };
  // A cliff hangs below its lip: only the upper rim of a patch is bare earth, thinning out toward its ends.
  const cliff = grid.map((x, y, k) => {
    if (patches[k] === 0) return 0;
    const [dx, dy] = down(x, y);
    // The break is clearest a little below its lip.
    const clear = Math.max(smoothStrength.data[k], smoothStrength.at(x + dx * 8, y + dy * 8));
    const deep = 6.5 + Math.min(10, clear * 2) + 3 * noise(x / 22, y / 22, 84);
    for (let up = step; up < deep; up += step) if (!inPatch(x - dx * up, y - dy * up)) return 1;
    return 0;
  }).blurred(1).data;
  const light = terrain.hillshade?.length === width * height ? smooth(terrain.hillshade, 30) : undefined;
  let level = 0;
  let levelCells = 0;
  if (light) for (let k = 0; k < slope.data.length; k++) if (slope.data[k] < 6 && isOcean[k] === 0) { level += light.data[k]; levelCells++; }
  const isShaded = (x: number, y: number) => Boolean(light && levelCells > 0 && light.at(x, y) < SHADED * level / levelCells);
  // The pen work of the rivers comes first: banks, stands and trees lie over it.
  const shapes: GroundShape[] = terrain.riverCourses?.length
    ? riverInk(riversInMetres(terrain.riverCourses, mapM, terrain, LAKE_REACH * mapM / 2048), mapM / 2048, seed) : [];
  const lake = lakeDepthM?.some((depth) => depth > 0) ? signedDistance(grid, (k) => lakeDepthM[k] > 0) : undefined;
  if (lake) shapes.push(...lakeInk(lake, water, mapM / 2048, seed));
  const cellAt = (x: number, y: number): number => Math.max(0, Math.min(height - 1, Math.round(y / step))) * width
    + Math.max(0, Math.min(width - 1, Math.round(x / step)));
  // Slopes of the land alone: the step down to the sea bed is no cliff.
  const dry = grid.map((_x, _y, k) => (isOcean[k] ? 0 : 1)).blurred(1);
  const shoreSlope = grid.map((_x, _y, k) => (isOcean[k] ? 0 : terrain.slopeDeg[k])).blurred(1);
  const seaCliff = grid.map((x, y, k) => {
    const inland = -sea.data[k];
    if (inland < 0 || inland > SEA_CLIFF_REACH_M + 8) return -9;
    return Math.min(
      (shoreSlope.data[k] / Math.max(0.2, dry.data[k]) - SEA_CLIFF_DEG) * 0.5 + 1.2 * noise(x / 24, y / 24, 85),
      inland - 1.5, SEA_CLIFF_REACH_M + 6 * noise(x / 60, y / 60, 86) - inland, -water.data[k] - 12,
    );
  }).blurred(1);
  if (hillPen !== "none") hillPenwork(shapes, {
    pen: hillPen,
    heights: smooth(terrain.elevation, 11),
    slope,
    toSea: sea,
    sand: terrain.coastSand,
    free: (x, y) => {
      const k = cellAt(x, y);
      return wood.data[k] < -2 && cliff[k] < 0.4 && seaCliff.data[k] < -1 && sea.data[k] < -3 && water.data[k] < -4;
    },
    // Fields lie around the town; their furrows are lines enough.
    busy: (x, y) => Boolean(town && Math.hypot(x / mapM - town.u, y / mapM - town.v) < town.inner * 1.9),
    noise,
    random: createRandom(seed + 21),
    mapM,
  });
  drawCliffs(signedDistance(grid, (k) => cliff[k] > 0.5).blurred(1), down, createPen(shapes),
    2.9 * mapM / 4200, createRandom(seed), {
      smallest: SMALLEST_CLIFF_M2,
      paint: (ring) => ring.filter(([x, y]) => isShaded(x, y)).length * 2 > ring.length ? SHADED_BREAK : HILL_BREAK,
    });
  drawCliffs(seaCliff, down, createPen(shapes), 3.3 * mapM / 4200, createRandom(seed + 3),
    { smallest: 110, shallowest: 2.4, footWidth: 3, paint: () => SEA_CLIFF });
  const banks = terrain.riverCourses?.length ? buildRiverBanks(terrain.riverCourses, grid, seed) : undefined;
  // Banks end where the river opens into the sea or a lake.
  const bank = banks?.face.map((_x, _y, k) => Math.min(
    banks.face.data[k],
    -sea.data[k] - 5,
    lake ? -lake.data[k] - 5 : Infinity,
  ));
  if (banks && bank) {
    drawCliffs(bank, banks.toWater, createPen(shapes), 2.5 * mapM / 4200, createRandom(seed + 5),
      { smallest: 120, shallowest: 2.2, inkFoot: false, footWidth: 4.5, dry: (p) => water.at(...p) < -4, paint: () => RIVER_BANK });
  }
  let shoreStands: Float32Array | undefined;
  if (growth) {
    const shore = grid.map((_x, _y, k) => Math.min(
      banks?.distance.data[k] ?? SHORE_REACH_M,
      -sea.data[k],
      lake ? -lake.data[k] : Infinity,
    )).blurred(1);
    const stands = shoreStandCoverage(shore, wood, noise, town);
    shoreStands = stands;
    const free = (x: number, y: number) => {
      const i = Math.max(0, Math.min(width - 1, Math.round(x / step)));
      const j = Math.max(0, Math.min(height - 1, Math.round(y / step)));
      const k = j * width + i;
      return wood.data[k] < -2 && stands[k] < 0.3 && !((terrain.coastSand?.[k] ?? 0) > 0.55) && cliff[k] < 0.5 && seaCliff.data[k] < 0 && (!bank || bank.data[k] < -1);
    };
    createPen(shapes).fill(shoreFlowLines(shore, free, noise, createRandom(seed + 9), 1.15 * mapM / 4200), FLOW_INK, { alpha: 0.5 });
  }
  if (shapes.length === 0) return undefined;
  return {
    shoreStands,
    cliffs: { parts: [{ shapes }], scaleX: 1 / step, scaleY: 1 / step, offsetX: 0, offsetY: 0 },
    hides: (tree) => {
      // Dotted grass around the stands is as large as a house here.
      if (tree.role === "grass") return true;
      const foot = Math.round(tree.y);
      const alone = tree.role === "lone";
      // A crown may hang over a river, but no tree stands in it, nor the far end of a wide clump.
      if (!alone) {
        const inWater = (side: number, depth: number) => {
          const column = Math.round(tree.x + side * tree.width);
          return Boolean(banks) && column >= 0 && foot >= 0 && column < width && foot < height
            && banks!.distance.data[foot * width + column] < -depth;
        };
        return inWater(0, 2.5) || inWater(-0.4, 4) || inWater(0.4, 4);
      }
      for (let y = Math.min(height - 1, foot); y >= Math.max(0, foot - tree.height); y--) {
        for (const side of [-0.4, 0, 0.4]) {
          const column = Math.max(0, Math.min(width - 1, Math.round(tree.x + side * tree.width)));
          const k = y * width + column;
          if ((cliff[k] > 0.5 || (bank && bank.data[k] > 0))) return true;
        }
      }
      return false;
    },
  };
}

/** The cliffs in another pixel space; see mapForestInkGeometry. */
export function mapTerrainCliffs(cliffs: TerrainCliffs, scaleX: number, scaleY: number, offsetX: number, offsetY: number): TerrainCliffs {
  return {
    ...cliffs,
    scaleX: cliffs.scaleX * scaleX, scaleY: cliffs.scaleY * scaleY,
    offsetX: cliffs.offsetX * scaleX + offsetX, offsetY: cliffs.offsetY * scaleY + offsetY,
  };
}

/**
 * Paints the cliffs under the woods, into the `wash` the ground takes on; hill
 * lines run on through them. `cover` holds the crowns, which hide what lies behind.
 */
export function renderTerrainCliffs(
  { parts, scaleX, scaleY, offsetX, offsetY }: TerrainCliffs, wash: OffscreenCanvasRenderingContext2D,
  cover: OffscreenCanvasRenderingContext2D, window: { x0: number; y0: number },
): void {
  const { width, height } = wash.canvas;
  const left = offsetX + window.x0;
  const top = offsetY + window.y0;
  const seen = parts.filter(({ bounds }) => !bounds || (bounds[2] * scaleX > left && bounds[0] * scaleX < left + width
    && bounds[3] * scaleY > top && bounds[1] * scaleY < top + height));
  if (seen.length === 0) return;
  const context = new OffscreenCanvas(width, height).getContext("2d");
  if (!context) return;
  context.setTransform(scaleX, 0, 0, scaleY, -left, -top);
  for (const { shapes } of seen) paintGroundShapes(context, shapes, Math.min(scaleX, scaleY));
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.globalAlpha = 1;
  // Crowns hide the cliff behind them.
  context.globalCompositeOperation = "destination-out";
  context.drawImage(cover.canvas, 0, 0);
  wash.save();
  wash.setTransform(1, 0, 0, 1, 0, 0);
  wash.globalAlpha = 1;
  wash.globalCompositeOperation = "source-over";
  wash.drawImage(context.canvas, 0, 0);
  wash.restore();
}
