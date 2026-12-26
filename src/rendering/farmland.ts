/**
 * Procedural Mike Schley-style patchwork farmland around placed settlements.
 *
 * Fields grow organically within each town's hinterland radius on flat arable
 * terrain, pull back from saltwater ocean shores (while hugging freshwater
 * rivers), optionally clear bordering forest stands, and grow native
 * pen-and-ink hedgerow shrubs & deciduous trees along field borders.
 */
import type { ForestRenderSettings } from "./forestCanvasRenderer";
import { renderForestInkCanvas } from "./forestInkRenderer";
import {
  DEFAULT_FOREST_INK_PENS,
  markFromAbove,
  type ForestInkGeometry,
  type ForestInkMark,
  type ForestInkPens,
  type ForestInkType,
  type TreesFromAbove,
} from "./forestInkStands";

export interface FarmlandOptions {
  /** Render patchwork farmland around placed settlements. */
  enabled?: boolean;
  /** Multiplier on each settlement's agricultural hinterland radius. */
  reach?: number;
  /** Multiplier on Voronoi field parcel size and furrow scale. */
  parcelScale?: number;
  /** Multiplier on saltwater ocean setback buffer (0 allows fields to the coast). */
  oceanSetback?: number;
  /** Maximum terrain slope (degrees) for arable fields. */
  maxSlopeDeg?: number;
  /** Maximum normalized elevation (0..1) for arable valley floors. */
  maxElevation?: number;
  /** Opacity/strength multiplier on parcel washes, plowed furrows, and hedgerows. */
  intensity?: number;
  /** Fraction of parcels rendered as grazed green pastures/meadows (0..1). */
  pastureShare?: number;
  /** Density of living hedgerow bushes & trees along field boundaries (0..1). */
  hedgerowDensity?: number;
  /** Carve clearings out of overlapping forest stands inside settlement farmland. */
  clearForests?: boolean;
  /** Strength (0..1) of a field over patches of unsuitable ground: other vegetation, a steep bit. */
  showThrough?: number;
}

export interface ResolvedFarmlandOptions {
  enabled: boolean;
  reach: number;
  parcelScale: number;
  oceanSetback: number;
  maxSlopeDeg: number;
  maxElevation: number;
  intensity: number;
  pastureShare: number;
  hedgerowDensity: number;
  clearForests: boolean;
  showThrough: number;
}

export const FARMLAND_DEFAULTS: ResolvedFarmlandOptions = {
  enabled: true,
  reach: 1.0,
  parcelScale: 1.0,
  oceanSetback: 1.0,
  maxSlopeDeg: 7.0,
  maxElevation: 0.21,
  intensity: 1.0,
  pastureShare: 0.38,
  hedgerowDensity: 0.62,
  clearForests: true,
  showThrough: 0,
};

const FIELD_BIOMES = new Set([3, 4, 5, 7, 9, 18, 20]);
/** Open ground a field may run on over faintly: rock, alpine meadow, scree, sand, steppe, oasis. */
const THIN_FIELD_BIOMES = new Set([1, 2, 10, 11, 15, 17, 19]);

/** How much of a field the ground carries (0..1); mirrors farmGround in mountainCompositeGl.ts. */
export function farmGround(biome: number, slopeDeg: number, { maxSlopeDeg, showThrough }: ResolvedFarmlandOptions): number {
  const kind = FIELD_BIOMES.has(biome) ? 1 : THIN_FIELD_BIOMES.has(biome) ? showThrough : 0;
  return kind * Math.max(
    1 - smoothStep(maxSlopeDeg * 0.55, maxSlopeDeg, slopeDeg),
    showThrough * (1 - smoothStep(maxSlopeDeg, maxSlopeDeg * 2, slopeDeg)),
  );
}

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value));

export function resolveFarmlandOptions(
  options: FarmlandOptions | undefined,
): ResolvedFarmlandOptions {
  const d = FARMLAND_DEFAULTS;
  return {
    enabled: options?.enabled ?? d.enabled,
    reach: clamp(options?.reach ?? d.reach, 0.25, 2.5),
    // A town map shows its fields from closer by than the inspector's own range covers.
    parcelScale: clamp(options?.parcelScale ?? d.parcelScale, 0.5, 24),
    oceanSetback: clamp(options?.oceanSetback ?? d.oceanSetback, 0, 2.5),
    maxSlopeDeg: clamp(options?.maxSlopeDeg ?? d.maxSlopeDeg, 2, 15),
    maxElevation: clamp(options?.maxElevation ?? d.maxElevation, 0.08, 0.65),
    intensity: clamp(options?.intensity ?? d.intensity, 0.1, 1.5),
    pastureShare: clamp(options?.pastureShare ?? d.pastureShare, 0, 1),
    hedgerowDensity: clamp(options?.hedgerowDensity ?? d.hedgerowDensity, 0, 1),
    clearForests: options?.clearForests ?? d.clearForests,
    showThrough: clamp(options?.showThrough ?? d.showThrough, 0, 1),
  };
}

export interface FarmlandHedgerowRaster {
  data: Uint8ClampedArray;
  x0: number;
  y0: number;
  width: number;
  height: number;
}

export interface FarmlandHedgerowInput {
  /** The stands of trees on the map; rows of hedge stop at them. */
  woods?: readonly Pick<ForestInkGeometry, "mask" | "maskWidth" | "maskHeight" | "scaleX" | "scaleY" | "offsetX" | "offsetY">[];
  width: number;
  height: number;
  window?: { x0: number; y0: number; x1: number; y1: number };
  offsetX: number;
  offsetY: number;
  domainScale: number;
  farmland: ResolvedFarmlandOptions;
  farmTowns: readonly [number, number, number][];
  biomeType: Uint8Array;
  isOcean?: Uint8Array;
  isRiverChannel?: Uint8Array;
  lakeDepthM?: Float32Array;
  /** The drawn water: the terrain of an export tile may lack its lakes. */
  waterAlpha?: Uint8Array;
  slopeDeg: Float32Array;
  normalizedElevation: Float32Array;
  siltDepth?: Float32Array;
  roadClearanceAt?: (index: number) => number;
  /** Target tree mark size in tile pixels, matching the map's forest ink stands. */
  markSize: number;
  seed: number;
  forestSettings: Pick<
    ForestRenderSettings,
    | "outlineColor"
    | "inkWeight"
    | "inkTint"
    | "inkWashVariation"
    | "inkWashSoftness"
    | "inkLight"
    | "inkCharcoal"
    | "inkInterruptions"
    | "wetlandShrubColor"
    | "alpineCanopyColor"
  >;
  shrubColor?: string;
  treesFromAbove?: TreesFromAbove;
  /** Width in pixels of the whole map, which places the marks for `treesFromAbove`. */
  domainWidth?: number;
}

/** Fields larger than this are seen from close by: their hedges are rows of bushes, not bushes strewn near a border. */
const HEDGE_ROW_PARCEL_SCALE = 4;
/** Distance between the bushes of such a row, in tree sizes, and how many places in it are filled. */
const HEDGE_ROW_STEP = 0.6;
const HEDGE_ROW_FILL = 0.86;

const HEDGEROW_LINE_WEIGHTS: ForestInkPens = {
  front: 1.43,
  second: 1.4,
  back: 1.34,
  nearEdge: 1.31,
  fill: 1.3,
  lone: 1.28,
  grass: 1.1,
};

/**
 * 0..1 for a place in the field pattern, in steps of a tenth. Whole-number
 * arithmetic, so the shader's farmHash (mountainCompositeGl.ts) finds exactly
 * the same fields; a sine would differ between the two and between GPUs.
 */
export function farmHash(px: number, py: number): number {
  let h = Math.imul(Math.floor(px * 10 + 0.5), 0x27d4eb2d) ^ Math.imul(Math.floor(py * 10 + 0.5), 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 8) / 16777216;
}

function farmValueNoise(px: number, py: number): number {
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = farmHash(ix, iy);
  const b = farmHash(ix + 1, iy);
  const c = farmHash(ix, iy + 1);
  const d = farmHash(ix + 1, iy + 1);
  return (a * (1 - ux) + b * ux) * (1 - uy) + (c * (1 - ux) + d * ux) * uy;
}

function smoothStep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-6, edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function nearBisector(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  tol: number,
): boolean {
  const abx = bx - ax;
  const aby = by - ay;
  const abLen = Math.hypot(abx, aby);
  if (abLen < 1e-4) return false;
  const mx = 0.5 * (ax + bx);
  const my = 0.5 * (ay + by);
  return Math.abs(((px - mx) * abx + (py - my) * aby) / abLen) < tol;
}

function oceanClearAt(
  isOcean: Uint8Array | undefined,
  width: number,
  height: number,
  x: number,
  y: number,
  domainScale: number,
  oceanSetback: number,
): number {
  if (!isOcean || oceanSetback <= 0.01) return 1;
  const rInner = Math.max(1, Math.round(7 * oceanSetback * domainScale));
  const rOuter = Math.max(2, Math.round(16 * oceanSetback * domainScale));
  for (let i = 0; i < 8; i++) {
    const a = i * 0.78539816;
    const ox = Math.round(Math.cos(a) * rInner);
    const oy = Math.round(Math.sin(a) * rInner);
    const sx = Math.max(0, Math.min(width - 1, x + ox));
    const sy = Math.max(0, Math.min(height - 1, y + oy));
    if (isOcean[sy * width + sx] === 1) return 0;
  }
  let outerHits = 0;
  for (let i = 0; i < 8; i++) {
    const a = i * 0.78539816 + 0.39269908;
    const ox = Math.round(Math.cos(a) * rOuter);
    const oy = Math.round(Math.sin(a) * rOuter);
    const sx = Math.max(0, Math.min(width - 1, x + ox));
    const sy = Math.max(0, Math.min(height - 1, y + oy));
    if (isOcean[sy * width + sx] === 1) outerHits++;
  }
  return Math.max(0, 1 - outerHits * 0.38);
}

/**
 * Generates and rasterizes genuine pen-and-ink hedgerow shrubs and scattered
 * deciduous corner trees along farmland Voronoi parcel borders using Hatchlas's
 * native `renderForestInkCanvas` pipeline, so field borders match forest stands.
 */
export function rasterizeFarmlandHedgerows(
  input: FarmlandHedgerowInput,
): FarmlandHedgerowRaster | null {
  const {
    width,
    height,
    offsetX,
    offsetY,
    domainScale,
    farmland,
    farmTowns,
    biomeType,
    isOcean,
    isRiverChannel,
    lakeDepthM,
    waterAlpha,
    slopeDeg,
    normalizedElevation,
    siltDepth,
    roadClearanceAt,
    forestSettings,
    woods,
  } = input;

  if (
    !farmland.enabled ||
    farmland.hedgerowDensity <= 0.01 ||
    farmland.intensity <= 0.01 ||
    farmTowns.length === 0 ||
    typeof OffscreenCanvas === "undefined"
  ) {
    return null;
  }

  const x0 = Math.max(0, Math.floor(input.window?.x0 ?? 0));
  const y0 = Math.max(0, Math.floor(input.window?.y0 ?? 0));
  const x1 = Math.min(width, Math.ceil(input.window?.x1 ?? width));
  const y1 = Math.min(height, Math.ceil(input.window?.y1 ?? height));
  const winW = x1 - x0;
  const winH = y1 - y0;
  if (winW <= 0 || winH <= 0) return null;

  const markSize = Math.max(1.4, input.markSize);
  const parcelPx = 17.5 * farmland.parcelScale * domainScale;
  const hedgeScale = (0.72 + 0.28 * farmland.parcelScale) * domainScale;
  const inRows = farmland.parcelScale > HEDGE_ROW_PARCEL_SCALE;
  const gridPx = inRows ? markSize * HEDGE_ROW_STEP : Math.max(markSize * 1.45, 4.2 * hedgeScale);
  const tol = inRows ? gridPx * 0.5 : Math.max(markSize * 0.42, 1.05 * hedgeScale);
  const margin = markSize * 4;

  // Find bounding box of towns that overlap this tile window.
  let minWX = Infinity;
  let minWY = Infinity;
  let maxWX = -Infinity;
  let maxWY = -Infinity;
  const viewMinWX = offsetX + x0 - margin;
  const viewMinWY = offsetY + y0 - margin;
  const viewMaxWX = offsetX + x1 + margin;
  const viewMaxWY = offsetY + y1 + margin;

  for (let t = 0; t < farmTowns.length; t++) {
    const [tx, ty, tr] = farmTowns[t];
    const reach = tr * 1.62 + parcelPx * 1.5;
    if (tx + reach < viewMinWX || tx - reach > viewMaxWX || ty + reach < viewMinWY || ty - reach > viewMaxWY) {
      continue;
    }
    minWX = Math.min(minWX, Math.max(viewMinWX, tx - reach));
    minWY = Math.min(minWY, Math.max(viewMinWY, ty - reach));
    maxWX = Math.max(maxWX, Math.min(viewMaxWX, tx + reach));
    maxWY = Math.max(maxWY, Math.min(viewMaxWY, ty + reach));
  }
  if (!Number.isFinite(minWX) || maxWX <= minWX || maxWY <= minWY) return null;

  // Paint in 1/4 mask scale so `standWash` allocates a tiny wash texture while
  // vector pen paths still draw at full crisp output pixel resolution.
  const washDown = 4;
  const invWash = 1 / washDown;
  const scaledMark = markSize * invWash;
  const shrubScale = scaledMark * 0.72;
  const treeScale = scaledMark * 0.86;

  const marks: ForestInkMark[] = [];
  const gx0 = Math.floor(minWX / gridPx);
  const gx1 = Math.floor(maxWX / gridPx);
  const gy0 = Math.floor(minWY / gridPx);
  const gy1 = Math.floor(maxWY / gridPx);

  for (let hcy = gy0; hcy <= gy1; hcy++) {
    for (let hcx = gx0; hcx <= gx1; hcx++) {
      const hExist = farmHash(hcx + 19.3, hcy + 61.7);
      if (hExist > (inRows ? HEDGE_ROW_FILL : farmland.hedgerowDensity)) continue;

      const hjx = 0.16 + 0.68 * farmHash(hcx + 37.1, hcy + 83.9);
      const hjy = 0.16 + 0.68 * farmHash(hcx + 71.7, hcy + 13.3);
      let worldX = (hcx + hjx) * gridPx;
      let worldY = (hcy + hjy) * gridPx;
      if (worldX < viewMinWX || worldX > viewMaxWX || worldY < viewMinWY || worldY > viewMaxWY) continue;

      let nearAnyTown = false;
      for (let t = 0; t < farmTowns.length; t++) {
        const [tx, ty, tr] = farmTowns[t];
        const reach = tr * 1.62 + parcelPx * 1.5;
        const dx = worldX - tx;
        const dy = worldY - ty;
        if (dx * dx + dy * dy <= reach * reach) {
          nearAnyTown = true;
          break;
        }
      }
      if (!nearAnyTown) continue;

      let localX = worldX - offsetX;
      let localY = worldY - offsetY;
      const sx = Math.max(0, Math.min(width - 1, Math.round(localX)));
      const sy = Math.max(0, Math.min(height - 1, Math.round(localY)));
      const idx = sy * width + sx;

      if (isOcean?.[idx] === 1 || isRiverChannel?.[idx] === 1 || (lakeDepthM?.[idx] ?? 0) > 0 || (waterAlpha?.[idx] ?? 0) > 0) continue;
      const bId = biomeType[idx];
      if (bId === 0 || bId === 1 || bId === 6 || bId === 8 || bId === 10 || bId === 11 || bId === 12 || bId === 13 || bId === 14 || bId === 15 || bId === 16) {
        continue;
      }
      if (roadClearanceAt && roadClearanceAt(idx) > 0.25) continue;

      const slopeMask = 1 - smoothStep(farmland.maxSlopeDeg, farmland.maxSlopeDeg * 1.65, slopeDeg[idx]);
      const elevMask = 1 - smoothStep(farmland.maxElevation, farmland.maxElevation + 0.12, normalizedElevation[idx]);
      const topoMask = slopeMask * elevMask;
      if (topoMask <= 0.15) continue;

      // Exact Voronoi 3-nearest parcel lookup matching mountainCompositeGl.ts
      const px = worldX / parcelPx;
      const py = worldY / parcelPx;
      const ix = Math.floor(px);
      const iy = Math.floor(py);
      let d1 = 999;
      let d2 = 999;
      let d3 = 999;
      let bestCx = ix;
      let bestCy = iy;
      let c1x = ix;
      let c1y = iy;
      let c2x = ix + 1;
      let c2y = iy;
      let c3x = ix;
      let c3y = iy + 1;
      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          const cx = ix + ox;
          const cy = iy + oy;
          const centerX = cx + 0.18 + 0.64 * farmHash(cx + 13.7, cy + 29.3);
          const centerY = cy + 0.18 + 0.64 * farmHash(cx + 47.1, cy + 11.9);
          const d = Math.hypot(px - centerX, py - centerY);
          if (d < d1) {
            d3 = d2; c3x = c2x; c3y = c2y;
            d2 = d1; c2x = c1x; c2y = c1y;
            d1 = d; bestCx = cx; bestCy = cy; c1x = centerX; c1y = centerY;
          } else if (d < d2) {
            d3 = d2; c3x = c2x; c3y = c2y;
            d2 = d; c2x = centerX; c2y = centerY;
          } else if (d < d3) {
            d3 = d; c3x = centerX; c3y = centerY;
          }
        }
      }

      // Only the line between the two nearest fields is a border here; the third field marks a corner of it.
      if (!nearBisector(worldX, worldY, c1x * parcelPx, c1y * parcelPx, c2x * parcelPx, c2y * parcelPx, tol)) continue;
      if (inRows) {
        // A border is hedged along its whole length or not at all, whichever of its fields is nearer.
        const border = farmHash(Math.round((c1x + c2x) * 97), Math.round((c1y + c2y) * 97));
        if (border > farmland.hedgerowDensity) continue;
        const span = Math.hypot(c2x - c1x, c2y - c1y) || 1;
        const [nx, ny] = [(c2x - c1x) / span, (c2y - c1y) / span];
        const off = (worldX - ((c1x + c2x) / 2) * parcelPx) * nx + (worldY - ((c1y + c2y) / 2) * parcelPx) * ny;
        const stray = (farmHash(hcx + 31.7, hcy + 3.9) - 0.5) * 0.16 * markSize;
        worldX += nx * (stray - off);
        worldY += ny * (stray - off);
        localX = worldX - offsetX;
        localY = worldY - offsetY;
        // A hedge ends where a wood begins.
        if (woods?.some(({ mask, maskWidth, maskHeight, scaleX, scaleY, offsetX: left, offsetY: top }) => {
          const mx = Math.round((localX + left) / scaleX);
          const my = Math.round((localY + top) / scaleY);
          return mx >= 0 && my >= 0 && mx < maskWidth && my < maskHeight && mask[my * maskWidth + mx] >= 0.4;
        })) continue;
      }
      const hits = 1 +
        (nearBisector(worldX, worldY, c1x * parcelPx, c1y * parcelPx, c3x * parcelPx, c3y * parcelPx, tol) ? 1 : 0) +
        (nearBisector(worldX, worldY, c2x * parcelPx, c2y * parcelPx, c3x * parcelPx, c3y * parcelPx, tol) ? 1 : 0);

      const parcelWX = c1x * parcelPx;
      const parcelWY = c1y * parcelPx;
      const hParcel = farmHash(bestCx + 91.3, bestCy + 23.7);
      const warp =
        (farmValueNoise(parcelWX / (85 * domainScale) + 4.7, parcelWY / (85 * domainScale) + 9.1) - 0.5) * 0.58 +
        (farmValueNoise(parcelWX / (36 * domainScale) + 17.3, parcelWY / (36 * domainScale) + 2.5) - 0.5) * 0.22;
      let minNormDist = 999;
      for (let t = 0; t < farmTowns.length; t++) {
        const [tx, ty, tr] = farmTowns[t];
        const nd = Math.hypot(parcelWX - tx, parcelWY - ty) / Math.max(1, tr) + warp;
        if (nd < minNormDist) minNormDist = nd;
      }
      const siltBonus = Math.min(0.14, (siltDepth?.[idx] ?? 0) * 0.25);
      const townInfluence = 1 - smoothStep(0.68, 1.04, minNormDist + (hParcel - 0.5) * 0.24 - siltBonus);
      if (townInfluence <= 0.16) continue;

      const oceanClear = oceanClearAt(isOcean, width, height, sx, sy, domainScale, farmland.oceanSetback);
      const farmMask = townInfluence * oceanClear * topoMask;
      if (farmMask <= 0.22) continue;

      const hKind = farmHash(hcx + 5.7, hcy + 97.1);
      const hR = farmHash(hcx + 43.3, hcy + 29.1);
      const hH = farmHash(hcx + 11.9, hcy + 53.7);
      const hTilt = farmHash(hcx + 89.1, hcy + 7.3);
      const hPen = farmHash(hcx + 63.1, hcy + 41.9);
      const isTree = inRows ? hKind < (hits >= 2 ? 0.5 : 0.07) : (hits >= 2 && hKind < 0.72) || hKind < 0.24;
      const forest: ForestInkType = isTree ? "deciduous" : "shrub";
      const markW = isTree
        ? treeScale * (0.58 + 0.26 * hR)
        : shrubScale * (0.56 + 0.26 * hR) * 1.3;
      const markH = isTree
        ? markW * (2.0 + 0.55 * hH)
        : markW * (1.0 + 0.28 * hH);
      const shape = (((hcx * 374761393) ^ (hcy * 668265263) ^ input.seed) >>> 0) || 1;
      marks.push({
        kind: "oval",
        x: localX * invWash,
        y: (localY + markH * washDown * 0.28) * invWash,
        width: markW,
        height: markH,
        cut: 1,
        count: 1,
        tip: 1,
        role: "lone",
        edge: 0,
        forest,
        tilt: (hTilt - 0.5) * 0.16,
        pen: DEFAULT_FOREST_INK_PENS.lone * (0.94 + 0.12 * hPen),
        shape,
      });

      // Occasional companion shrub tucked beside a border bush or corner tree.
      if (!inRows && farmHash(hcx + 109.7, hcy + 17.3) < 0.36 * farmland.hedgerowDensity) {
        const side = farmHash(hcx + 23.9, hcy + 77.1) < 0.5 ? -1 : 1;
        const pairW = shrubScale * (0.48 + 0.22 * farmHash(hcx + 51.1, hcy + 88.3)) * 1.3;
        const pairH = pairW * (1.0 + 0.25 * hR);
        const step = (markW * 0.52 + pairW * 0.38) * washDown;
        const offY = (farmHash(hcx + 9.3, hcy + 44.7) - 0.5) * markSize * 0.45;
        marks.push({
          kind: "oval",
          x: (localX + side * step) * invWash,
          y: (localY + offY + pairH * washDown * 0.28) * invWash,
          width: pairW,
          height: pairH,
          cut: 1,
          count: 1,
          tip: 1,
          role: "lone",
          edge: 0,
          forest: "shrub",
          tilt: (hH - 0.5) * 0.14,
          pen: DEFAULT_FOREST_INK_PENS.lone * 0.96,
          shape: (shape ^ 0x5bf03635) >>> 0 || 1,
        });
      }
    }
  }

  if (marks.length === 0) return null;
  const { treesFromAbove, domainWidth } = input;
  const seen = treesFromAbove && domainWidth
    ? marks.map((mark) => markFromAbove(mark, treesFromAbove,
        (mark.x * washDown + offsetX) / domainWidth, (mark.y * washDown + offsetY) / domainWidth))
    : marks;
  seen.sort((a, b) => a.y - b.y);

  const maskW = Math.max(1, Math.ceil(width * invWash));
  const maskH = Math.max(1, Math.ceil(height * invWash));
  const geometry: ForestInkGeometry = {
    markSize: scaledMark,
    seed: (input.seed ^ 0x4b1d9c3) >>> 0,
    mask: new Float32Array(maskW * maskH),
    maskWidth: maskW,
    maskHeight: maskH,
    marks: seen,
    scaleX: washDown,
    scaleY: washDown,
    offsetX: 0,
    offsetY: 0,
  };

  const canvas = renderForestInkCanvas(
    width,
    height,
    geometry,
    {
      inkColor: forestSettings.outlineColor,
      inkWeight: forestSettings.inkWeight,
      washColor: input.shrubColor ?? forestSettings.wetlandShrubColor ?? forestSettings.alpineCanopyColor,
      washAlpha: forestSettings.inkTint,
      washVariation: forestSettings.inkWashVariation,
      washSoftness: forestSettings.inkWashSoftness,
      lightStrength: forestSettings.inkLight,
      charcoal: forestSettings.inkCharcoal,
      interruptions: forestSettings.inkInterruptions,
      thickness: HEDGEROW_LINE_WEIGHTS,
      gpu: false,
    },
    undefined,
    { window: { x0, y0, x1, y1 } },
  );
  if (!canvas) return null;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const imgData = ctx.getImageData(0, 0, winW, winH);
  return { data: imgData.data, x0, y0, width: winW, height: winH };
}

/**
 * Composites pen-and-ink farmland hedgerows onto a 2D map image or 3D camera
 * foreground RGBA buffer, clipped out of road corridors.
 */
export function blendFarmlandHedgerows(
  target: Uint8ClampedArray,
  targetWidth: number,
  raster: FarmlandHedgerowRaster,
  demWidth: number,
  roadClearanceAt?: (index: number) => number,
  cropOffsetX = 0,
  cropOffsetY = 0,
): void {
  const { data, x0, y0, width, height } = raster;
  for (let ry = 0; ry < height; ry++) {
    const dy = y0 + ry;
    const ty = dy - cropOffsetY;
    if (ty < 0) continue;
    const srcRow = ry * width;
    const dstRow = ty * targetWidth;
    const demRow = dy * demWidth;
    for (let rx = 0; rx < width; rx++) {
      const srcOff = (srcRow + rx) * 4;
      const srcA = data[srcOff + 3];
      if (srcA === 0) continue;
      const dx = x0 + rx;
      const tx = dx - cropOffsetX;
      if (tx < 0 || tx >= targetWidth) continue;
      const keep = roadClearanceAt ? 1 - roadClearanceAt(demRow + dx) : 1;
      if (keep <= 0.01) continue;
      const alpha = (srcA / 255) * keep;
      const dstOff = (dstRow + tx) * 4;
      const dstA = (target[dstOff + 3] / 255) * (1 - alpha);
      const outA = alpha + dstA;
      if (outA <= 1e-6) continue;
      target[dstOff] = Math.round((data[srcOff] * alpha + target[dstOff] * dstA) / outA);
      target[dstOff + 1] = Math.round((data[srcOff + 1] * alpha + target[dstOff + 1] * dstA) / outA);
      target[dstOff + 2] = Math.round((data[srcOff + 2] * alpha + target[dstOff + 2] * dstA) / outA);
      target[dstOff + 3] = Math.round(outA * 255);
    }
  }
}
