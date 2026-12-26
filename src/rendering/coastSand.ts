/**
 * The wash of bare ground on maps drawn from close by, 0..1: wet sand at the
 * water, paler sand up the beach, then ochre earth and dry grass where it runs
 * out into the meadow. Steep open slopes take the lower half of it, so a
 * hillside stands between the colour of the shore and that of the grass.
 * Widths are in metres on the ground, so the preview and every export size match.
 */
import { SimplexNoise } from "../core/noise";
import type { MountainDEMData } from "../terrain/mountainBaseDEM";
import { buildDistanceField } from "./cartographicStrokeRenderer";

/** Colour in full light and opacity along the wash, which runs evenly from one stop to the next. */
export const COAST_WASH: readonly { at: number; rgb: readonly [number, number, number]; alpha: number }[] = [
  { at: 0, rgb: [178, 180, 108], alpha: 0 },
  { at: 0.25, rgb: [190, 180, 114], alpha: 0.5 },
  { at: 0.5, rgb: [192, 163, 112], alpha: 0.74 },
  { at: 0.7, rgb: [226, 207, 162], alpha: 0.93 },
  { at: 1, rgb: [208, 180, 134], alpha: 0.95 },
];
/** From here on the wash is sand, which lies almost flat and hardly takes the shade of its slope. */
export const COAST_WASH_EARTH = 0.5;
export const COAST_WASH_SAND = 0.7;

/** Writes the colour and opacity of the wash at `amount` to `out`; the composite shader does the same. */
export function coastWashAt(amount: number, out: Float32Array): void {
  let k = 1;
  while (k < COAST_WASH.length - 1 && amount > COAST_WASH[k].at) k++;
  const [from, to] = [COAST_WASH[k - 1], COAST_WASH[k]];
  const t = Math.max(0, Math.min(1, (amount - from.at) / (to.at - from.at)));
  for (let i = 0; i < 3; i++) out[i] = from.rgb[i] + (to.rgb[i] - from.rgb[i]) * t;
  out[3] = from.alpha + (to.alpha - from.alpha) * t;
}

/** Above this cell size the band is narrower than a few cells: region maps draw their own beaches. */
const MAX_CELL_M = 6;
/** Width of the beach on a level shore and under a cliff. */
const LEVEL_SHORE_M = 17;
const CLIFF_SHORE_M = 4;
/** Width of the soft edge where the sand ends. */
const SAND_EDGE_M = 7;
/** How far earth and dry grass run on from there, on level ground and up a slope. */
const LEVEL_WASH_M = 20;
const STEEP_WASH_M = 58;
/** Strongest wash on an inland slope. */
const SLOPE_WASH = 0.3;
/** Slopes are averaged this far around, so single rocks do not fray the wash. */
const SLOPE_REACH_M = 14;

const smoothStep = (from: number, to: number, value: number): number => {
  const t = Math.max(0, Math.min(1, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
};

export function buildCoastSand(
  dem: Pick<MountainDEMData, "width" | "height" | "dxMeters" | "isOcean" | "slopeDeg" | "elevation">,
): Float32Array | undefined {
  const { width, height, dxMeters, isOcean, slopeDeg, elevation } = dem;
  if (!(dxMeters > 0) || dxMeters > MAX_CELL_M) return undefined;
  const land = Uint8Array.from(isOcean, (sea) => (sea ? 0 : 1));
  const distance = isOcean.includes(1) ? buildDistanceField(land, width, height) : undefined;

  // Mean slope of the land around each cell, from running sums.
  const stride = width + 1;
  const slopeSum = new Float64Array(stride * (height + 1));
  const landSum = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y++) {
    let slopes = 0;
    let cells = 0;
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if (land[index]) {
        slopes += slopeDeg[index];
        cells++;
      }
      const at = (y + 1) * stride + x + 1;
      slopeSum[at] = slopeSum[at - stride] + slopes;
      landSum[at] = landSum[at - stride] + cells;
    }
  }
  const reach = Math.max(1, Math.round(SLOPE_REACH_M / dxMeters));
  const noise = new SimplexNoise(7411);
  const sand = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const top = Math.max(0, y - reach) * stride;
    const bottom = Math.min(height, y + reach + 1) * stride;
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      // The sea counts as sand, so enlarging the field leaves no gap at the waterline.
      if (!land[index]) {
        sand[index] = 1;
        continue;
      }
      const left = Math.max(0, x - reach);
      const right = Math.min(width, x + reach + 1);
      const total = (sums: Float64Array) => sums[bottom + right] - sums[bottom + left] - sums[top + right] + sums[top + left];
      const slope = total(slopeSum) / Math.max(1, total(landSum));
      const [mx, my] = [x * dxMeters, y * dxMeters];
      const drift = 0.7 * noise.noise2D(mx / 85, my / 85) + 0.3 * noise.noise2D(mx / 24, my / 24);
      // Mountains, with their snow and bare rock, keep their own colours.
      const low = 1 - smoothStep(250, 450, elevation[index]);
      let amount = SLOPE_WASH * smoothStep(13, 30, slope + 5 * drift) * low;
      const metres = distance ? distance[index] * dxMeters : Infinity;
      if (metres < 140) {
        const beach = (1 + 0.45 * drift) * (LEVEL_SHORE_M + (CLIFF_SHORE_M - LEVEL_SHORE_M) * smoothStep(12, 30, slope));
        const wash = (1 + 0.5 * drift) * (LEVEL_WASH_M + (STEEP_WASH_M - LEVEL_WASH_M) * smoothStep(5, 18, slope));
        const past = metres - beach;
        const shore = past <= 0 ? 1 - (1 - COAST_WASH_SAND) * Math.sqrt(metres / beach)
          : past < SAND_EDGE_M ? COAST_WASH_SAND - (COAST_WASH_SAND - COAST_WASH_EARTH) * smoothStep(0, SAND_EDGE_M, past)
            : COAST_WASH_EARTH * Math.max(0, 1 - (past - SAND_EDGE_M) / wash);
        amount = Math.max(shore, amount);
      }
      sand[index] = amount;
    }
  }
  return sand;
}
