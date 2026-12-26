/**
 * Main-thread side of mountain export: tile dimensions, camera framing and mapping patterns onto tiles.
 */
import { DEFAULT_BIOME_EDGE_NOISE_SCALE_M } from "../terrain/biomeEdgeNoise";
import type { MountainDEMData } from "../terrain/mountainBaseDEM";
import { deriveLocalTerrain } from "./localTerrain";
import {
  TILE_TERRAIN_OCEAN,
  TILE_TERRAIN_RIVER,
  TILE_TERRAIN_WATER,
  type TileTerrainGpuInput,
  type TileTerrainGpuSurface,
} from "./tileTerrainGpu";
import type {
  MountainDetailImageData,
  MountainRenderOptions,
  VegetationWashGrid,
} from "./mountainDetailRenderer";
import {
  getVegetationWashRGB,
  createVegetationWashCells,
  cropVegetationWashGrid,
  finishVegetationWashGrid,
  resolveMountainBiomeWashColors,
  vegetationWashGridStride,
  buildMountainIllustrationStageInputs,
  resolveMountainIllustrationOptions,
  renderMountainDetailDEM,
  renderMountainDetailDEMWithCache,
  renderMountainIllustrationStageFromInputs,
  renderMountainCameraIllustrationStageFromInputs,
  getMountainPatternOptions,
  mountainWaterOptions,
  renderMountainWaterOverlay,
  scaleWaterPresentationOptions,
  WATER_REFERENCE_LONG_EDGE,
} from "./mountainDetailRenderer";
import {
  createMountainFieldCache,
  renderMountainPatternOverlay,
  type MountainFieldCache,
  type MountainPatternOverlay,
} from "./mountainPatternRenderer";
import {
  renderMountainCameraLinework,
  type MountainIllustration,
  type MountainCameraIllustrationLayers,
} from "./mountainIllustrationRenderer";
import {
  MOUNTAIN_SURFACE_LINEWORK,
  MOUNTAIN_SURFACE_VISIBLE,
  MOUNTAIN_SURFACE_WATER,
  type MountainTileGpuInput,
  type MountainTileGpuSurface,
} from "./mountainTileGpu";
import type { MountainIllustrationPreparedFieldSet } from "./mountainIllustrationFields";
import type { MountainIllustrationFieldInputs } from "./mountainIllustrationFields";
import {
  COAST_LACE,
  paintDeepOceanWaves,
  type RiverSpline,
  type WaterOverlay,
  type WaterRendererOptions,
} from "./waterRenderer";
import type { WaterTileGpuInput, WaterTileGpuSurface } from "./waterTileGpu";
import type {
  MountainExportGlobalContext,
  MountainExportTile,
} from "./mountainExportTypes";
import {
  mapVegetationGeometryToTile,
} from "./vegetationRenderer";
import { FOREST_REFERENCE_LONG_EDGE } from "./forestCanvasRenderer";
import type { MountainProfiler } from "./mountainProfiler";
import {
  MOUNTAIN_MAX_LIFT_PIXELS,
  mountainProjectionLiftCoefficient,
  mountainProjectionSupportPixels,
  normalizeMountainSnowfallSettings,
} from "./mountainProjection";
import {
  mountainCameraIllustrationInkAlpha,
  mountainCameraIllustrationTexture,
  mountainIllustrationInkAlpha,
  type MountainCameraIllustrationStyle,
} from './mountainCameraLinework';
import {
  createMountainPathSpatialIndex,
  queryMountainPathSpatialIndex,
  type MountainPathSpatialIndex,
} from './mountainPathSpatialIndex';
import { packStrokePaths, unpackStrokePaths, type PackedStrokePaths } from './strokePathPacking';

export interface MountainExportIllustrationPreparationRequest {
  dem: MountainDEMData;
  options: MountainRenderOptions;
  pattern: MountainPatternOverlay;
  fieldCache: MountainFieldCache;
  fieldInputs: MountainIllustrationFieldInputs;
}

export type MountainExportIllustrationPreparation = (
  request: MountainExportIllustrationPreparationRequest,
) => Promise<MountainIllustrationPreparedFieldSet | undefined>
  | MountainIllustrationPreparedFieldSet
  | undefined;

export interface MountainExportTileDimensions {
  presentationScale: number;
  /** Output pixels per live-preview DEM pixel; water controls use this scale. */
  waterScale: number;
  illustrated: boolean;
  detailHalo: number;
  /** `detailHalo` without the water overlay's reach (pool rings, shoreline, ocean waves). */
  compositeHalo: number;
  mountainHalo: number;
  /** Region around the core that the mountain illustration needs. */
  mountainSupport: number;
  /** The reach behind each halo, in output pixels (for the profile). */
  halos: {
    forest: number;
    biomeWash: number;
    vegetationEffects: number;
    poolRing: number;
    shore: number;
    oceanWave: number;
  };
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Shared dimension calculation for rendering and bounded-worker estimates. */
export function getMountainExportTileDimensions(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
): MountainExportTileDimensions {
  const global = context.dem;
  const outputWidth = context.outputWidth;
  const outputHeight = context.outputHeight;
  const presentationScale = Math.min(
    outputWidth / Math.max(1, global.width),
    outputHeight / Math.max(1, global.height),
  );
  // The export DEM follows the output size, but water controls are authored
  // against the fixed-size live preview DEM.
  const waterScale = presentationScale *
    Math.max(global.width, global.height) / WATER_REFERENCE_LONG_EDGE;
  const illustrated =
    context.render.layer === 'vegetation_patterns' ||
    context.render.fullTerrainCameraElevationDeg !== undefined;
  const requestedHalo = Math.max(0, Math.floor(tile.halo));
  const maximumForestRadius = getMaximumForestRadius(context);
  const forestSettings = context.render.vegetation?.forestSettings;
  const forestFilterSupport = Math.max(
    forestSettings?.outlineShadowStrength === 0 ? 0 : 3 * 3.6 + 8 + 2,
    forestSettings?.outlineInsetStrength === 0
      ? 0
      : 3 * (forestSettings?.outlineInsetBlurRadius ?? 2.5) + (forestSettings?.outlineInsetBlurRadius ?? 2.5) * 0.6 + 2,
    2.28,
  ) * presentationScale;
  const forestHalo = maximumForestRadius > 0
    ? Math.ceil(maximumForestRadius * presentationScale * 1.2 + forestFilterSupport)
    : 0;
  const oceanWavesEnabled = context.render.showWaterDetails !== false &&
    context.render.showOceanDetails !== false &&
    context.render.deepOceanSwells !== false;
  const waveLengthPixels = Math.max(
    0,
    context.render.deepOceanWaveLength ?? context.render.waterOutlineLength ?? 1,
  ) * waterScale;
  const waveThicknessPixels = Math.max(
    0,
    context.render.deepOceanStrokeThickness ?? context.render.waterOutlineThickness ?? 1,
  ) * waterScale;
  const waveShadingScale = Math.max(
    0.5,
    Math.min(8, context.render.deepOceanWaveShadingScale ?? 4.5),
  );
  const wavePathReach = Math.max(
    12 * waterScale,
    20.2 * waveLengthPixels + 8 * waterScale,
  );
  const waveShadingReach = (
    Math.max(2.5 * waterScale, 2.7 * waveThicknessPixels) +
    3.2 * waterScale +
    1.15 * waterScale
  ) * waveShadingScale * 1.9 + 1.5 * waterScale;
  const wavePaintReach = Math.max(
    4.8 * waterScale,
    3.2 * waveThicknessPixels + 2.5 * waterScale,
    waveShadingReach + 2 * waterScale,
  );
  // Waves only ever paint ocean pixels, so a tile whose core holds no ocean
  // cannot receive any wave ink and needs no wave support region.
  const oceanWaveHalo = oceanWavesEnabled && exportTileTouchesOcean(context, tile)
    ? Math.ceil(wavePathReach + wavePaintReach + 2 * waterScale)
    : 0;
  const biomeWashHalo = context.render.layer === 'vegetation_patterns'
    ? Math.ceil(
        ((context.dem.biomeEdgeNoiseScaleM ?? DEFAULT_BIOME_EDGE_NOISE_SCALE_M) * 0.25 *
          Math.max(0, Math.min(3, context.render.vegetationBiomeTransitionStrength ?? 1)) /
          Math.max(
            1,
            Math.min(
              (global.domainWidthKm * 1000) / Math.max(1, outputWidth),
              (global.domainHeightKm * 1000) / Math.max(1, outputHeight),
            ),
          )) * 2.4 +
          Math.ceil(Math.sqrt((outputWidth * outputHeight) / 1_000_000)) +
          2,
      )
    : 0;
  // Vegetation effects that read other pixels of the tile: the motif shadow
  // reads ink one shadow distance away (plus its grain), the wash shadow reads
  // the wash tone one distance plus gap away and spread across, and that tone
  // is blurred over up to 14 px. Marks need no halo: geometry mapping keeps
  // every mark that touches the frame. Tile options scale patternScale by
  // presentationScale (finishMountainExportTile).
  const vegetationOptions = context.render.vegetation;
  const markScale = (vegetationOptions?.patternScale ?? 1) * presentationScale;
  const motifShadowDistance = Math.max(0, vegetationOptions?.motifShadowDistance ?? 2.2);
  const washShadowDistance = Math.max(0, vegetationOptions?.washShadowDistance ?? 2.2);
  const washShadowGap = Math.max(0, vegetationOptions?.washShadowGap ?? 1);
  // The two reaches are added, not maxed: with both shadows on, their larger
  // reach alone still changed a few ink pixels in tests, so the sum is the
  // safe bound (at 8K it stays below the biome-wash reach).
  const vegetationEffectHalo = context.render.layer === 'vegetation_patterns'
    ? Math.ceil(
        (motifShadowDistance > 0 ? motifShadowDistance * markScale + 3.2 : 0)
        + (washShadowDistance + washShadowGap > 0
          ? (washShadowDistance + washShadowGap) * markScale
            + Math.max(0.75, (0.9 + washShadowDistance * 0.28) * markScale) + 14
          : 14)
        + 2)
    : 0;
  // Pool charcoal rings are placed by distance to the shore and fitted to
  // each pool's deepest point (full layout ~33 preview px deep). A tile must
  // see the whole of any pool smaller than that, or its rings shift at the
  // tile seam.
  const poolSupport = Math.ceil(70 * Math.max(1, waterScale));
  const poolCoverage = global.wetlandPoolCoverage ?? global.wetlandPoolMask;
  const poolRingHalo = poolCoverage && exportTileTouchesMask(context, tile, poolCoverage, poolSupport)
    ? poolSupport : 0;
  // The water renderer smooths each shoreline over about 1.5 source cells and
  // pins it at the tile border, so a tile needs that reach of context for
  // neighbouring tiles to trace the same curve.
  const shoreHalo = context.render.showWaterDetails !== false
    ? Math.ceil(6 * Math.max(1, presentationScale)) + 8
    : 0;
  // Illustrated tiles split their compositor frame by who needs the reach:
  // the vegetation overlay and compositor need the forest, biome-wash and
  // shadow reach, while pool rings, shorelines and ocean waves are the water
  // overlay's, which then runs on its own water-only frame and is cropped in
  // (as the ocean-wave frame always was). Pool rings alone reach ~70 preview
  // px, far past the vegetation reach.
  // A global wash grid (context.vegetationWashGrid) already holds the blend
  // around the tile, so the frame needs no biome-wash reach then.
  const compositeHalo = illustrated
    ? Math.max(requestedHalo, 32, forestHalo, context.vegetationWashGrid ? 0 : biomeWashHalo, vegetationEffectHalo)
    : Math.max(requestedHalo, poolRingHalo, shoreHalo);
  // The water overlay's details (shoreline smoothing pinned at the frame
  // border, flow and contour placement) still change with its frame beyond
  // the reaches listed here, so its frame stays at least as large as the
  // shared frame used to be: the water is unchanged, and only the vegetation
  // and compositor frame above shrinks.
  const detailHalo = illustrated
    ? Math.max(
        compositeHalo, requestedHalo, 32, forestHalo, biomeWashHalo, vegetationEffectHalo,
        poolRingHalo, shoreHalo, oceanWaveHalo,
      )
    : Math.max(compositeHalo, oceanWaveHalo);
  // Support the mountain illustration needs around the core. The terrain
  // arrays cover the larger of this and the compositor's detail region.
  const mountainSupport = illustrated
    ? mountainProjectionSupportPixels(
        Math.max(presentationScale,
          getMountainPatternOptions(context.dem, context.render).scale * presentationScale),
        mountainExportLiftEnabled(context),
        normalizeMountainSnowfallSettings(
          context.render.snowfallAmount,
          context.render.snowfallDrift,
          context.render.snowfallPersistence,
          context.render.snowRedistributionSteps,
        ).redistributionSteps,
      )
      + Math.ceil(2 * Math.max(1, context.render.waterOutlineThickness ?? 1) * waterScale)
      + 4
    : 0;
  // Illustrated tiles composite on a smaller frame than the ocean-wave reach;
  // the wave frame then gets its own water-only terrain (see
  // planMountainExportTileSampling), so the full terrain arrays only need to
  // cover the compositor and the illustration.
  const separateWaveFrame = illustrated && compositeHalo < detailHalo;
  const mountainHalo = Math.max(separateWaveFrame ? compositeHalo : detailHalo, mountainSupport);
  const x = illustrated ? Math.max(0, tile.x - mountainHalo) : tile.x - mountainHalo;
  const y = illustrated ? Math.max(0, tile.y - mountainHalo) : tile.y - mountainHalo;
  const width = illustrated
    ? Math.min(outputWidth, tile.x + tile.width + mountainHalo) - x
    : tile.width + mountainHalo * 2;
  const height = illustrated
    ? Math.min(outputHeight, tile.y + tile.height + mountainHalo) - y
    : tile.height + mountainHalo * 2;
  return {
    presentationScale,
    waterScale,
    illustrated,
    detailHalo,
    compositeHalo,
    mountainHalo,
    mountainSupport,
    halos: {
      forest: forestHalo,
      biomeWash: biomeWashHalo,
      vegetationEffects: vegetationEffectHalo,
      poolRing: poolRingHalo,
      shore: shoreHalo,
      oceanWave: oceanWaveHalo,
    },
    x,
    y,
    width,
    height,
  };
}

/** 1 where a terrain cell or one of its eight neighbours holds any ocean. */
function oceanWithinOneCell(ocean: ArrayLike<number>, width: number, height: number): Uint8Array {
  const near = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (ocean[y * width + x] === 0) continue;
      const fromX = Math.max(0, x - 1);
      const toX = Math.min(width - 1, x + 1);
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
        for (let nx = fromX; nx <= toX; nx++) near[ny * width + nx] = 1;
      }
    }
  }
  return near;
}

/**
 * The vegetation layer's biome wash grid for the whole output, from the same
 * per-pixel samples a tile takes (nearest biome and river channel, ocean
 * where the bilinear ocean coverage reaches 0.5; see composeTileSurface), so
 * each tile's cells equal the grid it would build over its own frame.
 */
export function buildExportVegetationWashGrid(
  dem: MountainDEMData,
  oceanCoverage: ArrayLike<number>,
  render: MountainRenderOptions,
  outputWidth: number,
  outputHeight: number,
): VegetationWashGrid {
  const colors = resolveMountainBiomeWashColors(render.vegetationBiomeColors);
  const noiseScaleM = dem.biomeEdgeNoiseScaleM ?? DEFAULT_BIOME_EDGE_NOISE_SCALE_M;
  const radiusM = Math.max(0, noiseScaleM * 0.25 * Math.max(0, render.vegetationBiomeTransitionStrength ?? 1));
  const stride = vegetationWashGridStride(outputWidth, outputHeight);
  const cells = createVegetationWashCells(
    stride, 0, 0, Math.max(1, Math.ceil(outputWidth / stride)), Math.max(1, Math.ceil(outputHeight / stride)),
  );
  const plan = createTileSamplePlan(0, 0, outputWidth, outputHeight, outputWidth, outputHeight, dem.width, dem.height);
  // addVegetationWashPixel for every output pixel (67M at 8K). The cell sums
  // are integers, so the order is free; a barrier pixel skips the ocean
  // sample it doesn't need.
  const cellColumn = new Uint32Array(outputWidth);
  for (let x = 0; x < outputWidth; x++) cellColumn[x] = Math.floor(x / cells.stride) - cells.startX;
  const washColors: Array<ReturnType<typeof getVegetationWashRGB> | undefined> = [];
  const { red, green, blue, count, barrier } = cells;
  const demWidth = dem.width;
  const { biomeType, isRiverChannel } = dem;
  // Pixels that share their terrain cell and their grid cell add the same
  // thing, so they are added as one block. `spanStart` begins each run of
  // such columns; only blocks near a coast look at the ocean pixel by pixel.
  const spanStart: number[] = [];
  for (let x = 0; x < outputWidth; x++) {
    if (x === 0 || plan.x.nearest[x] !== plan.x.nearest[x - 1] || cellColumn[x] !== cellColumn[x - 1]) spanStart.push(x);
  }
  const spans = Uint32Array.from([...spanStart, outputWidth]);
  const nearCoast = oceanWithinOneCell(oceanCoverage, demWidth, dem.height);
  let endY = 0;
  for (let y = 0; y < outputHeight; y = endY) {
    const nearestY = plan.y.nearest[y];
    const gridY = Math.floor(y / cells.stride);
    endY = y + 1;
    while (endY < outputHeight && plan.y.nearest[endY] === nearestY && Math.floor(endY / cells.stride) === gridY) endY++;
    const nearestRow = nearestY * demWidth;
    const cellRow = (gridY - cells.startY) * cells.width;
    for (let span = 0; span < spans.length - 1; span++) {
      const startX = spans[span];
      const nearest = nearestRow + plan.x.nearest[startX];
      const gridIndex = cellRow + cellColumn[startX];
      const biome = biomeType[nearest];
      if (biome === 0 || biome === 6 || biome === 8 || isRiverChannel[nearest]) {
        barrier[gridIndex] = 1;
        continue;
      }
      const endX = spans[span + 1];
      let land = (endX - startX) * (endY - y);
      if (nearCoast[nearest]) {
        for (let py = y; py < endY; py++) {
          for (let px = startX; px < endX; px++) {
            if (samplePlannedBilinear(oceanCoverage, demWidth, plan, px, py) >= 0.5) land--;
          }
        }
        if (land < (endX - startX) * (endY - y)) barrier[gridIndex] = 1;
      }
      const color = washColors[biome] ??= getVegetationWashRGB(biome, colors);
      red[gridIndex] += color[0] * land;
      green[gridIndex] += color[1] * land;
      blue[gridIndex] += color[2] * land;
      count[gridIndex] += land;
    }
  }
  return finishVegetationWashGrid(
    cells,
    radiusM,
    noiseScaleM,
    (dem.domainWidthKm * 1000) / outputWidth,
    (dem.domainHeightKm * 1000) / outputHeight,
  );
}

const exportTileOceanPresence = new WeakMap<MountainExportGlobalContext, Map<string, boolean>>();

/** Whether any ocean coverage reaches the tile core (plus bilinear support). */
function exportTileTouchesOcean(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
): boolean {
  let byTile = exportTileOceanPresence.get(context);
  if (!byTile) {
    byTile = new Map();
    exportTileOceanPresence.set(context, byTile);
  }
  const key = `${tile.x},${tile.y},${tile.width},${tile.height}`;
  const cached = byTile.get(key);
  if (cached !== undefined) return cached;
  const dem = context.dem;
  const coverage = context.oceanMaskCoverage ?? dem.isOcean;
  const touches = exportTileTouchesMask(context, tile, coverage);
  byTile.set(key, touches);
  return touches;
}

/** Include bilinear support and any effect that can reach the retained core. */
function exportTileTouchesMask(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
  coverage: ArrayLike<number>,
  padding = 0,
): boolean {
  const dem = context.dem;
  const x0 = Math.max(0, Math.floor(mapCoordinate(tile.x - padding, context.outputWidth, dem.width)) - 2);
  const x1 = Math.min(dem.width - 1,
    Math.ceil(mapCoordinate(tile.x + tile.width - 1 + padding, context.outputWidth, dem.width)) + 2);
  const y0 = Math.max(0, Math.floor(mapCoordinate(tile.y - padding, context.outputHeight, dem.height)) - 2);
  const y1 = Math.min(dem.height - 1,
    Math.ceil(mapCoordinate(tile.y + tile.height - 1 + padding, context.outputHeight, dem.height)) + 2);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (coverage[y * dem.width + x] > 0) return true;
    }
  }
  return false;
}

/** Camera exports draw straight down (90°), so the 2D oblique lift is zero. */
function mountainExportLiftEnabled(context: MountainExportGlobalContext): boolean {
  return mountainProjectionLiftCoefficient(
    context.render.mountainViewAngleDeg,
    context.render.mountainHeightExaggeration,
  ) > 0;
}

function cameraIllustrationStageLabel(
  stage: 'terrain fields' | 'lighting and snow' | 'projection and material' | 'stroke painting',
): string {
  switch (stage) {
    case 'terrain fields': return 'Preparing mountain terrain fields';
    case 'lighting and snow': return 'Preparing mountain lighting and snow';
    case 'projection and material': return 'Projecting mountain material';
    case 'stroke painting': return 'Painting mountain strokes';
  }
}

interface AxisSamplePlan {
  first: Uint32Array;
  second: Uint32Array;
  nearest: Uint32Array;
  weight: Float64Array;
}

interface TileSamplePlan {
  x: AxisSamplePlan;
  y: AxisSamplePlan;
}

function createAxisSamplePlan(
  start: number,
  length: number,
  outputSize: number,
  sourceSize: number,
): AxisSamplePlan {
  const first = new Uint32Array(length);
  const second = new Uint32Array(length);
  const nearest = new Uint32Array(length);
  const weight = new Float64Array(length);
  for (let index = 0; index < length; index++) {
    const coordinate = mapCoordinate(start + index, outputSize, sourceSize);
    const low = Math.max(0, Math.min(sourceSize - 1, Math.floor(coordinate)));
    first[index] = low;
    second[index] = Math.min(sourceSize - 1, low + 1);
    nearest[index] = Math.max(0, Math.min(sourceSize - 1, Math.round(coordinate)));
    weight[index] = coordinate - low;
  }
  return { first, second, nearest, weight };
}

function createTileSamplePlan(
  x: number,
  y: number,
  width: number,
  height: number,
  outputWidth: number,
  outputHeight: number,
  sourceWidth: number,
  sourceHeight: number,
): TileSamplePlan {
  return {
    x: createAxisSamplePlan(x, width, outputWidth, sourceWidth),
    y: createAxisSamplePlan(y, height, outputHeight, sourceHeight),
  };
}

function samplePlannedBilinear(
  field: ArrayLike<number>,
  width: number,
  plan: TileSamplePlan,
  x: number,
  y: number,
): number {
  const x0 = plan.x.first[x];
  const x1 = plan.x.second[x];
  const y0 = plan.y.first[y];
  const y1 = plan.y.second[y];
  const tx = plan.x.weight[x];
  const ty = plan.y.weight[y];
  const top = field[y0 * width + x0] * (1 - tx) + field[y0 * width + x1] * tx;
  const bottom = field[y1 * width + x0] * (1 - tx) + field[y1 * width + x1] * tx;
  return top * (1 - ty) + bottom * ty;
}

function samplePlannedNearest<T extends ArrayLike<number>>(
  field: T,
  width: number,
  plan: TileSamplePlan,
  x: number,
  y: number,
): number {
  return field[plan.y.nearest[y] * width + plan.x.nearest[x]];
}

// An export context is a fixed request snapshot. Its mountain drawing is built
// once, at the selected global export-analysis resolution, just like
// vegetation geometry, and kept on the context (see ensureMountainExportPattern).
const exportMountainPathIndexes = new WeakMap<MountainExportGlobalContext, MountainPathSpatialIndex>();
const exportMaximumForestRadius = new WeakMap<MountainExportGlobalContext, number>();

function getMaximumForestRadius(context: MountainExportGlobalContext): number {
  const cached = exportMaximumForestRadius.get(context);
  if (cached !== undefined) return cached;
  const forestAssetByKey = new Map(
    (context.render.vegetation?.rasterPropAssets ?? [])
      .filter((asset) => asset.outlineGroup === 'alpine-forest')
      .map((asset) => [asset.key, asset]),
  );
  let maximumRadius = 0;
  for (const placement of context.vegetationGeometry?.rasterProps ?? []) {
    const asset = forestAssetByKey.get(placement.assetKey);
    if (!asset) continue;
    const crownWidth = placement.cellSize * (asset.renderWidthCells ?? asset.footprintWidthCells);
    const crownHeight = placement.cellSize * (asset.renderHeightCells ?? asset.footprintHeightCells);
    maximumRadius = Math.max(maximumRadius, Math.hypot(crownWidth * 0.5, crownHeight));
  }
  exportMaximumForestRadius.set(context, maximumRadius);
  return maximumRadius;
}

/**
 * The global mountain drawing for an export. It needs only the DEM and render
 * options, so the export can build it while vegetation is still being placed
 * and hand it to the context as `mountainPattern`.
 */
export function buildMountainExportPattern(
  dem: MountainDEMData,
  render: MountainRenderOptions,
  profiler?: MountainProfiler,
  fieldCache?: MountainFieldCache,
): MountainPatternOverlay {
  return renderMountainPatternOverlay(dem, getMountainPatternOptions(dem, render), profiler, fieldCache);
}

function ensureMountainExportPattern(context: MountainExportGlobalContext): MountainPatternOverlay {
  let pattern = context.mountainPattern;
  if (!pattern) {
    pattern = buildMountainExportPattern(context.dem, context.render, context.profiler);
    context.mountainPattern = pattern;
  }
  return pattern;
}

/** Returns the global surface used by the deferred export camera. */
export function getMountainExportCameraElevation(
  context: MountainExportGlobalContext,
): ArrayLike<number> {
  return ensureMountainExportPattern(context).surfaceElevation ?? context.dem.elevation;
}

/** Original global paths, never the halo-relative paths of individual tiles. */
export function getMountainExportCameraRidges(context: MountainExportGlobalContext): MountainPatternOverlay['paths'] {
  const pattern = ensureMountainExportPattern(context);
  return pattern.cameraRidgePaths ?? pattern.paths;
}

export function mapMountainPatternToExportTile(
  context: MountainExportGlobalContext,
  x: number, y: number, width: number, height: number,
): MountainPatternOverlay {
  const requests: ExportFieldSampleRequest[] = [];
  const slots = addMountainPatternRequests(
    context,
    (field) => requests.push({
      source: field,
      sourceWidth: context.dem.width,
      sourceHeight: context.dem.height,
      x, y, width, height,
    }) - 1,
  );
  const samples = sampleExportFieldsCpu(requests, context.outputWidth, context.outputHeight);
  return mapMountainPatternToExportTileFromSamples(context, x, y, samples, slots);
}

/** Request slots of the global mountain pattern's rasters over one region. */
interface MountainPatternSlots {
  coverage: number;
  lineworkCoverage: number;
  snow: number;
  wash: number;
  ink: number;
  ridgeInk?: number;
  surfaceElevation: number;
}

/**
 * Requests the global mountain pattern's rasters, bilinear and float32 like
 * the tile's other sampled fields, so the export's GPU sampler resamples them
 * with the rest of the tile.
 */
function addMountainPatternRequests(
  context: MountainExportGlobalContext,
  add: (field: ArrayLike<number>) => number,
): MountainPatternSlots {
  context.profiler?.recordCache('export mountain pattern', Boolean(context.mountainPattern));
  const patternStop = context.profiler?.begin('export mountain pattern');
  const pattern = ensureMountainExportPattern(context);
  patternStop?.();
  const coverage = add(pattern.coverage);
  return {
    coverage,
    lineworkCoverage: pattern.lineworkCoverage ? add(pattern.lineworkCoverage) : coverage,
    snow: add(pattern.snow),
    wash: add(pattern.wash),
    ink: add(pattern.ink),
    ridgeInk: pattern.ridgeInk ? add(pattern.ridgeInk) : undefined,
    surfaceElevation: add(pattern.surfaceElevation ?? context.dem.elevation),
  };
}

type MountainPathRegion = { x: number; y: number; width: number; height: number; support: number };

/** Global pattern paths in the pixels of the region at `x`, `y`: those near `pathRegion`, or all of them. */
function packMountainPatternPaths(
  context: MountainExportGlobalContext,
  paths: MountainPatternOverlay['paths'],
  x: number, y: number,
  pathRegion?: MountainPathRegion,
): PackedStrokePaths | undefined {
  const dem = context.dem;
  const scaleX = (context.outputWidth - 1) / Math.max(1, dem.width - 1);
  const scaleY = (context.outputHeight - 1) / Math.max(1, dem.height - 1);
  const scale = Math.min(context.outputWidth / dem.width, context.outputHeight / dem.height);
  let selectedPaths = paths;
  if (pathRegion && paths) {
    let pathIndex = exportMountainPathIndexes.get(context);
    if (!pathIndex || pathIndex.paths !== paths) {
      pathIndex = createMountainPathSpatialIndex(
        paths, dem.width, dem.height, context.outputWidth, context.outputHeight,
      );
      exportMountainPathIndexes.set(context, pathIndex);
    }
    const query = queryMountainPathSpatialIndex(
      pathIndex,
      pathRegion.x,
      pathRegion.y,
      pathRegion.width,
      pathRegion.height,
      pathRegion.support,
    );
    selectedPaths = query.paths;
    context.profiler?.recordMetric('mountain paths available', query.totalPaths, 'paths');
    context.profiler?.recordMetric('mountain path points available', query.totalPoints, 'points');
    context.profiler?.recordMetric('mountain paths selected', query.paths.length, 'paths');
    context.profiler?.recordMetric('mountain path points selected', query.selectedPoints, 'points');
  }
  return selectedPaths && packStrokePaths(selectedPaths, scaleX, scaleY, x, y, scale);
}

function mapMountainPatternPaths(
  ...input: Parameters<typeof packMountainPatternPaths>
): MountainPatternOverlay['paths'] {
  const packed = packMountainPatternPaths(...input);
  return packed && unpackStrokePaths(packed);
}

/**
 * The global mountain pattern on the region at `x`, `y` (its samples in
 * `slots`): the rasters from the samples, the paths moved into region pixels.
 */
function mapMountainPatternToExportTileFromSamples(
  context: MountainExportGlobalContext,
  x: number, y: number,
  samples: readonly ExportFieldSample[],
  slots: MountainPatternSlots,
  pathRegion?: MountainPathRegion,
): MountainPatternOverlay {
  const pattern = ensureMountainExportPattern(context);
  const mappingStop = context.profiler?.begin('export mountain pattern tile mapping');
  const float = (slot: number) => samples[slot] as Float32Array;
  // Bytes round the float32 sample, as the pattern mapping always did.
  const byte = (slot: number) => {
    const values = samples[slot];
    const result = new Uint8Array(values.length);
    for (let index = 0; index < values.length; index++) result[index] = Math.round(values[index]);
    return result;
  };
  const mapped = {
    coverage: byte(slots.coverage),
    lineworkCoverage: byte(slots.lineworkCoverage),
    snow: float(slots.snow),
    wash: float(slots.wash),
    ink: byte(slots.ink),
    ridgeInk: slots.ridgeInk !== undefined ? byte(slots.ridgeInk) : undefined,
    surfaceElevation: float(slots.surfaceElevation),
    paths: mapMountainPatternPaths(context, pattern.paths, x, y, pathRegion),
    cameraRidgePaths: pathRegion ? undefined : mapMountainPatternPaths(context, pattern.cameraRidgePaths, x, y),
  };
  mappingStop?.();
  return mapped;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function mapCoordinate(value: number, outputSize: number, sourceSize: number): number {
  if (outputSize <= 1 || sourceSize <= 1) return 0;
  return clamp01(value / (outputSize - 1)) * (sourceSize - 1);
}

function createMappedRiverSplines(
  splines: readonly RiverSpline[] | undefined,
  globalWidth: number,
  globalHeight: number,
  outputWidth: number,
  outputHeight: number,
  tileX: number,
  tileY: number,
  tileWidth: number,
  tileHeight: number,
): RiverSpline[] | undefined {
  if (!splines) return undefined;
  const scaleX = (outputWidth - 1) / Math.max(1, globalWidth - 1);
  const scaleY = (outputHeight - 1) / Math.max(1, globalHeight - 1);
  const radiusScale = Math.min(scaleX, scaleY);
  const mapped: RiverSpline[] = [];
  for (const spline of splines) {
    if (spline.samples.length === 0) continue;
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let maxRadius = 0;
    const samples = spline.samples.map((sample) => {
      const x = sample.x * scaleX - tileX;
      const y = sample.y * scaleY - tileY;
      const radius = sample.radius * radiusScale;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      maxRadius = Math.max(maxRadius, radius);
      return { ...sample, x, y, radius };
    });
    // `tileWidth`/`tileHeight` are the size of the whole mapped region (core
    // plus halo) measured from `tileX`/`tileY`. Keep only splines whose
    // segment bounds can touch it; the extra margin covers the raster brush.
    // Passing the core size here dropped every spline in the last halo-width
    // of a tile's right and bottom edge and left a seam of fallback water.
    const margin = maxRadius + 2;
    if (
      maxX < -margin ||
      minX > tileWidth + margin ||
      maxY < -margin ||
      minY > tileHeight + margin
    )
      continue;
    mapped.push({ key: spline.key, samples });
  }
  return mapped;
}

/** `deriveLocalTerrain`'s slope alone, with identical arithmetic, for water-only terrain. */
function deriveLocalSlope(
  elevation: Float32Array,
  width: number,
  height: number,
  dxMeters: number,
  dyMeters: number,
): Float32Array {
  const slopeDeg = new Float32Array(elevation.length);
  for (let y = 0; y < height; y++) {
    const yPrev = Math.max(0, y - 1);
    const yNext = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const xPrev = Math.max(0, x - 1);
      const xNext = Math.min(width - 1, x + 1);
      const zNW = elevation[yPrev * width + xPrev];
      const zN = elevation[yPrev * width + x];
      const zNE = elevation[yPrev * width + xNext];
      const zW = elevation[y * width + xPrev];
      const zE = elevation[y * width + xNext];
      const zSW = elevation[yNext * width + xPrev];
      const zS = elevation[yNext * width + x];
      const zSE = elevation[yNext * width + xNext];
      const dzdx = (zNE + 2 * zE + zSE - zNW - 2 * zW - zSW) / (8 * dxMeters);
      const dzdy = (zSW + 2 * zS + zSE - zNW - 2 * zN - zNE) / (8 * dyMeters);
      slopeDeg[y * width + x] = Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy)) * (180 / Math.PI);
    }
  }
  return slopeDeg;
}

type NumericTileField = Float32Array | Uint8Array | Uint8ClampedArray | Int8Array;

function cropNumericTileField<T extends NumericTileField>(
  field: T,
  sourceWidth: number,
  x: number,
  y: number,
  width: number,
  height: number,
  components = 1,
): T {
  const Constructor = field.constructor as { new(length: number): T };
  // A field the tile never sampled stays empty in every frame.
  if (field.length === 0) return new Constructor(0);
  const result = new Constructor(width * height * components);
  for (let row = 0; row < height; row++) {
    const sourceOffset = ((y + row) * sourceWidth + x) * components;
    const targetOffset = row * width * components;
    result.set(field.subarray(sourceOffset, sourceOffset + width * components), targetOffset);
  }
  return result;
}

function cropMountainDEM(
  source: MountainDEMData,
  x: number,
  y: number,
  width: number,
  height: number,
): MountainDEMData {
  // A full-frame crop (coastal tiles, where the wave halo equals the terrain
  // region) is read-only downstream; copying ~30 fields of a 19 Mpx tile cost
  // ~15 s and gigabytes.
  if (x === 0 && y === 0 && width === source.width && height === source.height) return source;
  const crop = <T extends NumericTileField>(field: T, components = 1): T =>
    cropNumericTileField(field, source.width, x, y, width, height, components);
  return {
    width,
    height,
    domainWidthKm: (width * source.dxMeters) / 1000,
    domainHeightKm: (height * source.dyMeters) / 1000,
    dxMeters: source.dxMeters,
    dyMeters: source.dyMeters,
    biomeRegionScaleKm: source.biomeRegionScaleKm,
    biomeEdgeNoiseScaleM: source.biomeEdgeNoiseScaleM,
    biomeEdgeStrength: source.biomeEdgeStrength,
    minElevationM: source.minElevationM,
    maxElevationM: source.maxElevationM,
    oceanSurfaceElevationM: source.oceanSurfaceElevationM,
    elevation: crop(source.elevation),
    normalizedElevation: crop(source.normalizedElevation),
    slopeDeg: crop(source.slopeDeg),
    aspectDeg: crop(source.aspectDeg),
    normals: crop(source.normals, 3),
    hillshade: crop(source.hillshade),
    ambientOcclusion: crop(source.ambientOcclusion),
    curvature: crop(source.curvature),
    tpi: crop(source.tpi),
    flowAccumulation: crop(source.flowAccumulation),
    drainageAreaKm2: crop(source.drainageAreaKm2),
    rainfallWeightedAreaKm2: crop(source.rainfallWeightedAreaKm2),
    runoffDepthMmYr: crop(source.runoffDepthMmYr),
    dischargeM3s: crop(source.dischargeM3s),
    strahlerOrder: crop(source.strahlerOrder),
    riverCenterlineMask: crop(source.riverCenterlineMask),
    isRiverChannel: crop(source.isRiverChannel),
    riverChannelRadius: source.riverChannelRadius ? crop(source.riverChannelRadius) : undefined,
    riverMouthMask: source.riverMouthMask ? crop(source.riverMouthMask) : undefined,
    riverMouthAreaKm2: source.riverMouthAreaKm2 ? crop(source.riverMouthAreaKm2) : undefined,
    waterDepthM: crop(source.waterDepthM),
    flowDirection: crop(source.flowDirection),
    erosionDepthM: crop(source.erosionDepthM),
    precipitationMmYr: crop(source.precipitationMmYr),
    solarInsolation: crop(source.solarInsolation),
    temperatureC: crop(source.temperatureC),
    biomeType: crop(source.biomeType),
    isOcean: crop(source.isOcean),
    lakeDepthM: source.lakeDepthM ? crop(source.lakeDepthM) : undefined,
    wetlandPoolMask: source.wetlandPoolMask ? crop(source.wetlandPoolMask) : undefined,
    visualWaterMask: source.visualWaterMask ? crop(source.visualWaterMask) : undefined,
    wetlandPoolCoverage: source.wetlandPoolCoverage ? crop(source.wetlandPoolCoverage) : undefined,
    visualWaterCoverage: source.visualWaterCoverage ? crop(source.visualWaterCoverage) : undefined,
    siltDepth: source.siltDepth ? crop(source.siltDepth) : undefined,
    siltCreaseDepth: source.siltCreaseDepth ? crop(source.siltCreaseDepth) : undefined,
    coastSand: source.coastSand ? crop(source.coastSand) : undefined,
  };
}

/** Crop every full-frame buffer of a water overlay to a sub-frame. */
function cropWaterOverlay(
  overlay: WaterOverlay,
  sourceWidth: number,
  x: number,
  y: number,
  width: number,
  height: number,
): WaterOverlay {
  const cropped: Record<string, unknown> = { ...overlay, width, height };
  for (const [key, value] of Object.entries(overlay)) {
    if (ArrayBuffer.isView(value) && (value as unknown as ArrayLike<number>).length === overlay.width * overlay.height) {
      cropped[key] = cropNumericTileField(value as unknown as NumericTileField, sourceWidth, x, y, width, height);
    }
  }
  return cropped as unknown as WaterOverlay;
}

/** Copy the illustration into the detail frame; pixels it doesn't cover stay
 * transparent (they lie in the halo, which is cropped after compositing). */
function placeMountainIllustrationPixels<T extends Uint8Array | Uint8ClampedArray>(
  pixels: T,
  channels: number,
  sourceX: number,
  sourceY: number,
  sourceWidth: number,
  sourceHeight: number,
  targetX: number,
  targetY: number,
  targetWidth: number,
  targetHeight: number,
): T {
  const result = new (pixels.constructor as new (length: number) => T)(
    targetWidth * targetHeight * channels,
  );
  const x0 = Math.max(sourceX, targetX);
  const x1 = Math.min(sourceX + sourceWidth, targetX + targetWidth);
  if (x1 <= x0) return result;
  for (let y = Math.max(sourceY, targetY); y < Math.min(sourceY + sourceHeight, targetY + targetHeight); y++) {
    const sourceOffset = ((y - sourceY) * sourceWidth + (x0 - sourceX)) * channels;
    result.set(
      pixels.subarray(sourceOffset, sourceOffset + (x1 - x0) * channels),
      ((y - targetY) * targetWidth + (x0 - targetX)) * channels,
    );
  }
  return result;
}

/** Hooks the render half of a tile reports through. */
export interface MountainExportTileHooks {
  profiler?: MountainProfiler;
  onTileStage?: (label: string) => void;
}

/** One compositor frame of an illustrated tile, with the global fields it needs. */
export interface PreparedDetailFrame {
  waterOnly: boolean;
  frame: { x: number; y: number; width: number; height: number; offsetX: number; offsetY: number };
  /**
   * Water-only frames wider than the tile terrain: just the fields the water
   * overlay reads, sampled over the whole frame, with its ocean overrides.
   */
  water?: {
    dem: MountainDEMData;
    oceanMaskCoverage: Float32Array;
    openOceanMask?: Float32Array;
    oceanDistanceToCoast?: Float32Array;
  };
  vegetationWaterDistance?: Float32Array;
  riverSplines: ReturnType<typeof createMappedRiverSplines>;
  vegetationGeometry?: ReturnType<typeof mapVegetationGeometryToTile>;
}

/**
 * Everything the render half of a tile needs, as tile-sized data: it never
 * touches the multi-GB export context, so it can be posted to another worker
 * whatever the size of the export.
 */
type PreparedMountainStage =
  | {
    surface?: undefined;
    mappedSlopeDeg: Float32Array;
    mappedSnowTransport: MountainRenderOptions["snowTransportOverride"];
    mountainPattern: MountainPatternOverlay;
  }
  | { surface: MountainTileGpuSurface; paths?: PackedStrokePaths };

/** A tile's water from the GPU chain (waterTileGpu.ts), which leaves the deep-ocean waves to the renderer. */
interface PreparedTileWater {
  surface: WaterTileGpuSurface;
  /** Origin of the surface within the wave region. */
  cropX: number;
  cropY: number;
  waveWidth: number;
  waveHeight: number;
  options: WaterRendererOptions;
}

export interface PreparedMountainExportTile {
  tile: MountainExportTile;
  dimensions: MountainExportTileDimensions;
  outputWidth: number;
  outputHeight: number;
  /** Handed over to the renderer, which clears them to let the memory go. */
  tileDem?: MountainDEMData;
  /**
   * The tile DEM's slope, aspect, normals, hillshade, ambient occlusion,
   * curvature and TPI are left empty: the renderer derives them from its
   * elevation (completeDeferredTerrain), on the helper instead of the export
   * worker that prepares every tile.
   */
  localTerrainPending?: boolean;
  /** The GPU's packed terrain, which the renderer unpacks into `tileDem`. */
  terrainSurface?: TileTerrainGpuSurface;
  renderOptions?: MountainRenderOptions;
  oceanDistanceToCoastMax?: number;
  /** Illustrated tiles only. */
  illustration?: {
    mountainX: number;
    mountainY: number;
    mountainWidth: number;
    mountainHeight: number;
    /** The stage's inputs, or its surface when the GPU chain already shaded it. */
    stage: PreparedMountainStage;
    cameraTile: boolean;
    frames: PreparedDetailFrame[];
    /** Replaces the wave frame when the GPU chain built the water. */
    water?: PreparedTileWater;
  };
}

/** One global raster resampled onto an output-space rectangle of a tile. */
export interface ExportFieldSampleRequest {
  source: ArrayLike<number>;
  sourceWidth: number;
  sourceHeight: number;
  /** Output-pixel rectangle the samples cover. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Nearest-cell lookup for categorical fields; bilinear otherwise. */
  nearest?: boolean;
  /** Multiplies bilinear samples (e.g. distances into output pixels). */
  scale?: number;
  /**
   * Keep full precision on the CPU: these samples feed thresholds and sums,
   * so storing them as float32 first would change the tile.
   */
  precise?: boolean;
  output?: "f32" | "u8" | "i8";
}

export type ExportFieldSample = Float32Array | Float64Array | Uint8Array | Int8Array;

/** Samples tile requests, on the CPU or on the GPU; results follow request order. */
export type ExportFieldSampler = (
  requests: readonly ExportFieldSampleRequest[],
  outputWidth: number,
  outputHeight: number,
) => Promise<ExportFieldSample[]>;

/** The output-to-source sample positions of one axis, shared with the GPU sampler. */
export function createExportAxisSamplePlan(
  start: number,
  length: number,
  outputSize: number,
  sourceSize: number,
): AxisSamplePlan {
  return createAxisSamplePlan(start, length, outputSize, sourceSize);
}

/** Reference sampler: the same plan and arithmetic tile preparation always used. */
export function sampleExportFieldsCpu(
  requests: readonly ExportFieldSampleRequest[],
  outputWidth: number,
  outputHeight: number,
): ExportFieldSample[] {
  const plans = new Map<string, TileSamplePlan>();
  return requests.map((request) => {
    const planKey = `${request.x},${request.y},${request.width},${request.height},${request.sourceWidth},${request.sourceHeight}`;
    let plan = plans.get(planKey);
    if (!plan) {
      plan = createTileSamplePlan(
        request.x, request.y, request.width, request.height,
        outputWidth, outputHeight, request.sourceWidth, request.sourceHeight,
      );
      plans.set(planKey, plan);
    }
    const total = request.width * request.height;
    const output = request.precise
      ? new Float64Array(total)
      : request.output === "u8"
        ? new Uint8Array(total)
        : request.output === "i8"
          ? new Int8Array(total)
          : new Float32Array(total);
    const scale = request.scale ?? 1;
    for (let y = 0; y < request.height; y++) {
      for (let x = 0; x < request.width; x++) {
        output[y * request.width + x] = request.nearest
          ? samplePlannedNearest(request.source, request.sourceWidth, plan, x, y)
          : samplePlannedBilinear(request.source, request.sourceWidth, plan, x, y) * scale;
      }
    }
    return output;
  });
}

/** Fallback rasters for optional river fields, one per global DEM so GPU uploads are reused. */
const exportZeroFields = new WeakMap<MountainDEMData, { u8: Uint8Array; f32: Float32Array }>();

function zeroFieldsFor(dem: MountainDEMData): { u8: Uint8Array; f32: Float32Array } {
  let fields = exportZeroFields.get(dem);
  if (!fields) {
    fields = {
      u8: new Uint8Array(dem.elevation.length),
      f32: new Float32Array(dem.elevation.length),
    };
    exportZeroFields.set(dem, fields);
  }
  return fields;
}

type SampleRect = { x: number; y: number; width: number; height: number };

/** Every global field a tile samples, with the request index of each. */
interface MountainExportTileSamplingPlan {
  dimensions: MountainExportTileDimensions;
  requests: ExportFieldSampleRequest[];
  terrain: {
    oceanCoverage: number;
    openOcean?: number;
    oceanDistance?: number;
    sourceNorm: number;
    erosion: number;
    globalElevation: number;
    float: Record<
      "precipitationMmYr" | "rainfallWeightedAreaKm2" | "runoffDepthMmYr" | "dischargeM3s"
      | "flowAccumulation" | "drainageAreaKm2" | "waterDepthM" | "solarInsolation" | "temperatureC"
      | "riverMouthAreaKm2",
      number
    >;
    byte: Record<
      "biomeType" | "strahlerOrder" | "riverCenterlineMask" | "isRiverChannel"
      | "riverChannelRadius" | "riverMouthMask",
      number
    >;
    flowDirection: number;
    wetlandCoverage?: number;
    visualCoverage?: number;
    siltDepth?: number;
    siltCreaseDepth?: number;
    coastSand?: number;
    lakeDepthM?: number;
  };
  /** Non-illustrated tiles: wetland water distance over the whole tile. */
  vegetationWaterDistance?: number;
  /** Illustrated tiles: the mountain region and the compositor frames. */
  illustration?: {
    mountain: SampleRect;
    snow?: { roughness: number; windShelter: number; windLoading: number; slopeBreak: number };
    /** Absent when the GPU chain samples the mountain region itself. */
    slopeDeg?: number;
    pattern?: MountainPatternSlots;
    frames: Array<{
      waterOnly: boolean;
      frame: SampleRect & { offsetX: number; offsetY: number };
      vegetationWaterDistance?: number;
      water?: WaterTerrainSlots;
    }>;
  };
}

/** Samples that compose a terrain surface: elevation, ocean and water coverage. */
interface SurfaceSlots {
  oceanCoverage: number;
  sourceNorm: number;
  erosion: number;
  globalElevation: number;
  wetlandCoverage?: number;
  visualCoverage?: number;
}

/** The fields the water overlay reads (renderWaterOverlay), for a water-only frame. */
interface WaterTerrainSlots extends SurfaceSlots {
  openOcean?: number;
  oceanDistance?: number;
  float: Record<"rainfallWeightedAreaKm2" | "drainageAreaKm2" | "riverMouthAreaKm2", number>;
  byte: Record<
    "biomeType" | "strahlerOrder" | "riverCenterlineMask" | "isRiverChannel"
    | "riverChannelRadius" | "riverMouthMask",
    number
  >;
  flowDirection: number;
  lakeDepthM?: number;
}

/** Which layers of a tile the GPU chains take, so their fields need no readback. */
interface TileLayersOnGpu {
  mountain: boolean;
  water: boolean;
}

function planMountainExportTileSampling(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
  { mountain: mountainOnGpu, water: waterOnGpu }: TileLayersOnGpu = { mountain: false, water: false },
): MountainExportTileSamplingPlan {
  const global = context.dem;
  const source = context.source;
  const dimensions = getMountainExportTileDimensions(context, tile);
  const {
    presentationScale,
    illustrated,
    detailHalo,
    compositeHalo,
    mountainSupport,
    x: tileX,
    y: tileY,
    width,
    height,
  } = dimensions;
  const requests: ExportFieldSampleRequest[] = [];
  const add = (
    field: ArrayLike<number>,
    rect: SampleRect,
    options: Partial<ExportFieldSampleRequest> = {},
  ): number => requests.push({
    source: field,
    sourceWidth: global.width,
    sourceHeight: global.height,
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    ...options,
  }) - 1;
  const tileRect = { x: tileX, y: tileY, width, height };
  const zeros = zeroFieldsFor(global);
  // Fields a vegetation-layer tile never reads get no sample (slot -1, an
  // empty array in the tile DEM): placement and river splines are global, so
  // only the global geometry needs them.
  const skipped = context.render.layer === 'vegetation_patterns'
    ? VEGETATION_TILE_UNREAD_FIELDS
    : NO_SKIPPED_FIELDS;
  const addField = (name: string, field: ArrayLike<number>, rect: SampleRect, options?: Partial<ExportFieldSampleRequest>): number =>
    skipped.has(name) ? -1 : add(field, rect, options);
  const globalWetlandPoolCoverage =
    global.wetlandPoolCoverage?.length === global.elevation.length
      ? global.wetlandPoolCoverage
      : global.wetlandPoolMask;
  const globalVisualWaterCoverage =
    global.visualWaterCoverage?.length === global.elevation.length
      ? global.visualWaterCoverage
      : global.visualWaterMask;
  // The samples a terrain surface is composed from (composeTileSurface).
  const addSurface = (rect: SampleRect): SurfaceSlots => ({
    oceanCoverage: add(context.oceanMaskCoverage ?? global.isOcean, rect, { precise: true }),
    sourceNorm: add(source.luminance, rect, {
      sourceWidth: source.width,
      sourceHeight: source.height,
      precise: true,
    }),
    erosion: add(global.erosionDepthM, rect, { precise: true }),
    globalElevation: add(global.elevation, rect, { precise: true }),
    wetlandCoverage: global.wetlandPoolMask && globalWetlandPoolCoverage
      ? add(globalWetlandPoolCoverage, rect, { precise: true })
      : undefined,
    visualCoverage: global.visualWaterMask && globalVisualWaterCoverage
      ? add(globalVisualWaterCoverage, rect, { precise: true })
      : undefined,
  });
  const terrain: MountainExportTileSamplingPlan["terrain"] = {
    ...addSurface(tileRect),
    openOcean: context.openOceanMask && !waterOnGpu ? add(context.openOceanMask, tileRect) : undefined,
    oceanDistance: context.oceanDistanceToCoast && !waterOnGpu
      ? add(context.oceanDistanceToCoast, tileRect, { scale: presentationScale })
      : undefined,
    float: {
      precipitationMmYr: add(global.precipitationMmYr, tileRect),
      rainfallWeightedAreaKm2: add(global.rainfallWeightedAreaKm2, tileRect),
      runoffDepthMmYr: addField("runoffDepthMmYr", global.runoffDepthMmYr, tileRect),
      dischargeM3s: addField("dischargeM3s", global.dischargeM3s, tileRect),
      flowAccumulation: addField("flowAccumulation", global.flowAccumulation, tileRect),
      drainageAreaKm2: add(global.drainageAreaKm2, tileRect),
      waterDepthM: addField("waterDepthM", global.waterDepthM, tileRect),
      solarInsolation: add(global.solarInsolation, tileRect),
      temperatureC: add(global.temperatureC, tileRect),
      riverMouthAreaKm2: addField("riverMouthAreaKm2", global.riverMouthAreaKm2 ?? zeros.f32, tileRect),
    },
    byte: {
      biomeType: add(global.biomeType, tileRect, { nearest: true, output: "u8" }),
      strahlerOrder: addField("strahlerOrder", global.strahlerOrder, tileRect, { nearest: true, output: "u8" }),
      riverCenterlineMask: addField("riverCenterlineMask", global.riverCenterlineMask, tileRect, { nearest: true, output: "u8" }),
      isRiverChannel: add(global.isRiverChannel, tileRect, { nearest: true, output: "u8" }),
      riverChannelRadius: addField("riverChannelRadius", global.riverChannelRadius ?? zeros.u8, tileRect, { nearest: true, output: "u8" }),
      riverMouthMask: addField("riverMouthMask", global.riverMouthMask ?? zeros.u8, tileRect, { nearest: true, output: "u8" }),
    },
    flowDirection: add(global.flowDirection, tileRect, { nearest: true, output: "i8" }),
    // Silt depth is smooth, so bilinear upsampling keeps the layer edges
    // crisp at the tile's resolution.
    siltDepth: global.siltDepth ? add(global.siltDepth, tileRect) : undefined,
    siltCreaseDepth: global.siltCreaseDepth ? add(global.siltCreaseDepth, tileRect) : undefined,
    coastSand: global.coastSand ? add(global.coastSand, tileRect) : undefined,
    // Also with the water on the GPU: hedgerow trees keep off the lakes.
    lakeDepthM: global.lakeDepthM ? add(global.lakeDepthM, tileRect) : undefined,
  };
  const plan: MountainExportTileSamplingPlan = { dimensions, requests, terrain };
  if (!illustrated) {
    if (context.vegetationWaterDistance) {
      plan.vegetationWaterDistance = add(context.vegetationWaterDistance, tileRect);
    }
    return plan;
  }
  // The illustration only has to be correct on the core; the compositor
  // uses it per pixel and the detail halo is cropped away. Build it on the
  // core plus its own support rather than on the (often much wider, e.g.
  // ocean-wave) detail region, reusing the already-sampled terrain arrays.
  const mountainX = Math.max(tileX, tile.x - mountainSupport);
  const mountainY = Math.max(tileY, tile.y - mountainSupport);
  const mountain = {
    x: mountainX,
    y: mountainY,
    width: Math.min(tileX + width, tile.x + tile.width + mountainSupport) - mountainX,
    height: Math.min(tileY + height, tile.y + tile.height + mountainSupport) - mountainY,
  };
  const detailFrame = (halo: number) => {
    const rect = tileFrameRect(context, tile, halo);
    return { ...rect, offsetX: rect.x - tileX, offsetY: rect.y - tileY };
  };
  // Ocean waves reach far beyond every other halo, so the compositor runs on
  // a smaller frame and takes the overlay computed on the wave-sized frame.
  const splitWaveFrame = compositeHalo < detailHalo && !waterOnGpu;
  const frameHalos = splitWaveFrame
    ? [{ halo: compositeHalo, waterOnly: false }, { halo: detailHalo, waterOnly: true }]
    : [{ halo: compositeHalo, waterOnly: false }];
  plan.illustration = {
    mountain,
    snow: context.snowTransport && !mountainOnGpu
      ? {
          roughness: add(context.snowTransport.roughness, mountain),
          windShelter: add(context.snowTransport.windShelter, mountain),
          windLoading: add(context.snowTransport.windLoading, mountain),
          slopeBreak: add(context.snowTransport.slopeBreak, mountain),
        }
      : undefined,
    slopeDeg: mountainOnGpu ? undefined : add(global.slopeDeg, mountain),
    pattern: mountainOnGpu ? undefined : addMountainPatternRequests(context, (field) => add(field, mountain)),
    frames: frameHalos.map(({ halo, waterOnly }) => {
      const frame = detailFrame(halo);
      // A wave frame reaching past the tile terrain samples the water
      // overlay's own fields over its full extent instead.
      const beyondTerrain = frame.x < tileX || frame.y < tileY
        || frame.x + frame.width > tileX + width || frame.y + frame.height > tileY + height;
      return {
        waterOnly,
        frame,
        vegetationWaterDistance: context.vegetationWaterDistance && !waterOnly
          ? add(context.vegetationWaterDistance, frame)
          : undefined,
        water: waterOnly && beyondTerrain
          ? {
              ...addSurface(frame),
              openOcean: context.openOceanMask ? add(context.openOceanMask, frame) : undefined,
              oceanDistance: context.oceanDistanceToCoast
                ? add(context.oceanDistanceToCoast, frame, { scale: presentationScale })
                : undefined,
              float: {
                rainfallWeightedAreaKm2: add(global.rainfallWeightedAreaKm2, frame),
                drainageAreaKm2: add(global.drainageAreaKm2, frame),
                riverMouthAreaKm2: addField("riverMouthAreaKm2", global.riverMouthAreaKm2 ?? zeros.f32, frame),
              },
              byte: {
                biomeType: add(global.biomeType, frame, { nearest: true, output: "u8" }),
                strahlerOrder: addField("strahlerOrder", global.strahlerOrder, frame, { nearest: true, output: "u8" }),
                riverCenterlineMask: addField("riverCenterlineMask", global.riverCenterlineMask, frame, { nearest: true, output: "u8" }),
                isRiverChannel: add(global.isRiverChannel, frame, { nearest: true, output: "u8" }),
                riverChannelRadius: addField("riverChannelRadius", global.riverChannelRadius ?? zeros.u8, frame, { nearest: true, output: "u8" }),
                riverMouthMask: addField("riverMouthMask", global.riverMouthMask ?? zeros.u8, frame, { nearest: true, output: "u8" }),
              },
              // The wave frame has no illustration: only river splines read it.
              flowDirection: addField("waveFrameFlowDirection", global.flowDirection, frame, { nearest: true, output: "i8" }),
              lakeDepthM: global.lakeDepthM ? add(global.lakeDepthM, frame) : undefined,
            }
          : undefined,
      };
    }),
  };
  return plan;
}

/** The tile's core plus `halo` pixels, clipped to the output. */
function tileFrameRect(context: MountainExportGlobalContext, tile: MountainExportTile, halo: number): SampleRect {
  const x = Math.max(0, tile.x - halo);
  const y = Math.max(0, tile.y - halo);
  return {
    x,
    y,
    width: Math.min(context.outputWidth, tile.x + tile.width + halo) - x,
    height: Math.min(context.outputHeight, tile.y + tile.height + halo) - y,
  };
}

/**
 * The water of a tile as input for the GPU chain (waterTileGpu.ts), or
 * undefined where the chain does not apply: it covers what the vegetation
 * layer's compositor reads, from the export's own global ocean fields.
 */
function planWaterTileGpu(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
  plan: MountainExportTileSamplingPlan,
): WaterTileGpuInput | undefined {
  const global = context.dem;
  const { render, openOceanMask, oceanDistanceToCoast } = context;
  const { dimensions } = plan;
  const poolCoverage = global.wetlandPoolMask
    ? global.wetlandPoolCoverage?.length === global.elevation.length
      ? global.wetlandPoolCoverage
      : global.wetlandPoolMask
    : undefined;
  if (!plan.illustration || render.fullTerrainCameraElevationDeg === undefined
    || render.layer !== "vegetation_patterns" || !render.showRivers
    || render.showWaterDetails === false || render.showOceanDetails === false
    // The erosion overlay normalises by the depth found in the wave frame's terrain.
    || (render.erosionOverlayOpacity ?? 0) > 0
    || !openOceanMask || !oceanDistanceToCoast
    // Without a pool mask the CPU path generates pools in wetlands.
    || (!poolCoverage && global.biomeType.includes(7))) return undefined;
  const frame = tileFrameRect(context, tile, dimensions.detailHalo);
  const { x, y, width, height } = plan.illustration.frames[0].frame;
  const field = (
    source: ArrayLike<number>, options: Partial<ExportFieldSampleRequest> = {},
  ): ExportFieldSampleRequest => ({
    source, sourceWidth: global.width, sourceHeight: global.height, ...frame, ...options,
  });
  return {
    frame,
    crop: { x, y, width, height },
    fields: {
      ocean: field(context.oceanMaskCoverage ?? global.isOcean),
      river: field(global.isRiverChannel, { nearest: true }),
      area: field(global.rainfallWeightedAreaKm2),
      biome: field(global.biomeType, { nearest: true }),
      pool: poolCoverage && field(poolCoverage),
      lake: global.lakeDepthM && field(global.lakeDepthM),
      open: field(openOceanMask),
      coast: field(oceanDistanceToCoast, { scale: dimensions.presentationScale }),
    },
    riverSplines: createMappedRiverSplines(
      context.riverSplines, global.width, global.height, context.outputWidth, context.outputHeight,
      frame.x, frame.y, frame.width, frame.height,
    ) ?? [],
    outputWidth: context.outputWidth,
    outputHeight: context.outputHeight,
    dxMeters: (global.domainWidthKm * 1000) / context.outputWidth,
    dyMeters: (global.domainHeightKm * 1000) / context.outputHeight,
    options: mountainWaterOptions({
      ...exportTileRenderOptions(context, dimensions),
      oceanCoordinateOffsetX: frame.x,
      oceanCoordinateOffsetY: frame.y,
      wetlandPuddleCoordinateOffsetX: frame.x,
      wetlandPuddleCoordinateOffsetY: frame.y,
      waterPaintWindow: {
        x0: tile.x - frame.x,
        y0: tile.y - frame.y,
        x1: tile.x - frame.x + tile.width,
        y1: tile.y - frame.y + tile.height,
      },
    }),
    skipWaves: dimensions.halos.oceanWave === 0,
  };
}

/**
 * What a helper still reads of a tile's terrain once the mountain and the
 * water come from their chains, over the compositor's frame.
 */
function planTileTerrainGpu(
  context: MountainExportGlobalContext,
  plan: MountainExportTileSamplingPlan,
): TileTerrainGpuInput {
  const global = context.dem;
  const { source } = context;
  const { x, y, width, height } = plan.illustration!.frames[0].frame;
  const field = (
    values: ArrayLike<number>, options: Partial<ExportFieldSampleRequest> = {},
  ): ExportFieldSampleRequest => ({
    source: values, sourceWidth: global.width, sourceHeight: global.height, x, y, width, height, ...options,
  });
  const optional = (values: ArrayLike<number> | undefined) => values && field(values);
  const coverage = (mask: Uint8Array | undefined, values: Float32Array | undefined) => (
    optional(mask && (values?.length === global.elevation.length ? values : mask)));
  return {
    frame: { x, y, width, height },
    fields: {
      ocean: field(context.oceanMaskCoverage ?? global.isOcean),
      sourceNorm: field(source.luminance, { sourceWidth: source.width, sourceHeight: source.height }),
      erosion: field(global.erosionDepthM),
      globalElevation: field(global.elevation),
      river: field(global.isRiverChannel, { nearest: true }),
      biome: field(global.biomeType, { nearest: true }),
      solar: field(global.solarInsolation),
      pool: coverage(global.wetlandPoolMask, global.wetlandPoolCoverage),
      visualWater: coverage(global.visualWaterMask, global.visualWaterCoverage),
      waterDistance: optional(context.vegetationWaterDistance),
      siltDepth: optional(global.siltDepth),
      siltCreaseDepth: optional(global.siltCreaseDepth),
      coastSand: optional(global.coastSand),
    },
    outputWidth: context.outputWidth,
    outputHeight: context.outputHeight,
    minElevationM: global.minElevationM,
    maxElevationM: global.maxElevationM,
  };
}

/** The plan of a tile whose terrain covers the compositor's frame alone. */
function compositeFramePlan(plan: MountainExportTileSamplingPlan): MountainExportTileSamplingPlan {
  const { x, y, width, height } = plan.illustration!.frames[0].frame;
  return {
    ...plan,
    dimensions: { ...plan.dimensions, x, y, width, height },
    illustration: {
      ...plan.illustration!,
      frames: [{ waterOnly: false, frame: { x, y, width, height, offsetX: 0, offsetY: 0 } }],
    },
  };
}

/**
 * The mountain layer of a tile as input for the GPU chain (mountainTileGpu.ts),
 * or undefined where the chain does not apply: it covers the straight-down
 * view of camera exports with the export's global snow transport.
 */
function planMountainTileGpu(
  context: MountainExportGlobalContext,
  plan: MountainExportTileSamplingPlan,
): MountainTileGpuInput | undefined {
  const global = context.dem;
  const { dimensions, requests, terrain } = plan;
  const snow = context.snowTransport;
  if (!plan.illustration || !snow || context.render.fullTerrainCameraElevationDeg === undefined
    || mountainExportLiftEnabled(context)) return undefined;
  const region = plan.illustration.mountain;
  const field = (
    source: ArrayLike<number>, options: Partial<ExportFieldSampleRequest> = {},
  ): ExportFieldSampleRequest => ({
    source, sourceWidth: global.width, sourceHeight: global.height, ...region, ...options,
  });
  const patternRequests: ExportFieldSampleRequest[] = [];
  const pattern = addMountainPatternRequests(context, source => patternRequests.push(field(source)) - 1);
  const dxMeters = (global.domainWidthKm * 1000) / context.outputWidth;
  const dyMeters = (global.domainHeightKm * 1000) / context.outputHeight;
  const stageOptions = mountainStageOptions(exportTileRenderOptions(context, dimensions), region.x, region.y);
  return {
    region,
    tile: { x: dimensions.x, y: dimensions.y, width: dimensions.width, height: dimensions.height },
    regionFields: {
      precipitation: field(global.precipitationMmYr),
      temperature: field(global.temperatureC),
      solar: field(global.solarInsolation),
      slope: field(global.slopeDeg),
      biome: field(global.biomeType, { nearest: true }),
      river: field(global.isRiverChannel, { nearest: true }),
      flow: field(global.flowDirection, { nearest: true }),
      roughness: field(snow.roughness),
      windShelter: field(snow.windShelter),
      windLoading: field(snow.windLoading),
      slopeBreak: field(snow.slopeBreak),
      coverage: patternRequests[pattern.coverage],
      linework: patternRequests[pattern.lineworkCoverage],
      patternSnow: patternRequests[pattern.snow],
      patternWash: patternRequests[pattern.wash],
      ink: patternRequests[pattern.ink],
      ridgeInk: patternRequests[pattern.ridgeInk ?? pattern.ink],
      surface: patternRequests[pattern.surfaceElevation],
    },
    surfaceFields: {
      ocean: requests[terrain.oceanCoverage],
      sourceNorm: requests[terrain.sourceNorm],
      erosion: requests[terrain.erosion],
      globalElevation: requests[terrain.globalElevation],
      visualWater: terrain.visualCoverage !== undefined ? requests[terrain.visualCoverage] : undefined,
    },
    outputWidth: context.outputWidth,
    outputHeight: context.outputHeight,
    minElevationM: global.minElevationM,
    maxElevationM: global.maxElevationM,
    dxMeters,
    dyMeters,
    options: mountainStageIllustrationOptions(stageOptions, region.width, dxMeters, dyMeters),
  };
}

/** The mountain stage's render options: world-anchored grain and noise follow the region's own origin. */
function mountainStageOptions(options: MountainRenderOptions, x: number, y: number): MountainRenderOptions {
  return {
    ...options,
    oceanCoordinateOffsetX: x,
    oceanCoordinateOffsetY: y,
    textureCoordinateOffsetX: x,
    textureCoordinateOffsetY: y,
    wetlandPuddleCoordinateOffsetX: x,
    wetlandPuddleCoordinateOffsetY: y,
    vegetation: options.vegetation
      ? { ...options.vegetation, coordinateOffsetX: x, coordinateOffsetY: y }
      : undefined,
  };
}

function mountainStageIllustrationOptions(
  stageOptions: MountainRenderOptions, width: number, dxMeters: number, dyMeters: number,
) {
  const patternOptions = getMountainPatternOptions({ width, dxMeters, dyMeters }, stageOptions);
  return resolveMountainIllustrationOptions(patternOptions, stageOptions).illustrationOptions;
}

/**
 * First half of rendering a tile: samples the global export context into
 * tile-sized terrain, vector and pattern inputs.
 */
export function prepareMountainExportTile(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
): PreparedMountainExportTile {
  const preparationStop = context.profiler?.begin("export tile preparation");
  const plan = planMountainExportTileSampling(context, tile);
  logMountainExportTile(context, tile, plan.dimensions);
  context.onTileStage?.("Preparing tile terrain arrays");
  const samplingStop = context.profiler?.begin("export tile field sampling");
  const samples = sampleExportFieldsCpu(plan.requests, context.outputWidth, context.outputHeight);
  samplingStop?.();
  const prepared = finishMountainExportTile(context, tile, plan, samples);
  preparationStop?.();
  return prepared;
}

/** The layers a tile's preparation may finish on the GPU. Each returns undefined to leave its layer to the renderer. */
export interface MountainExportTileChains {
  mountain?: (input: MountainTileGpuInput) => Promise<MountainTileGpuSurface | undefined>;
  water?: (input: WaterTileGpuInput) => Promise<WaterTileGpuSurface | undefined>;
  /** Used with both layers: the rest of the tile's terrain. */
  terrain?: (input: TileTerrainGpuInput) => Promise<TileTerrainGpuSurface | undefined>;
}

/**
 * `prepareMountainExportTile` with the field sampling done by `sampler`
 * (the GPU sampler in exports) and whole layers by `chains`. Everything after
 * that is shared.
 */
export async function prepareMountainExportTileWithSampler(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
  sampler: ExportFieldSampler,
  chains: MountainExportTileChains = {},
): Promise<PreparedMountainExportTile> {
  const wanted: TileLayersOnGpu = { mountain: chains.mountain !== undefined, water: chains.water !== undefined };
  let plan = planMountainExportTileSampling(context, tile, wanted);
  const mountainInput = wanted.mountain ? planMountainTileGpu(context, plan) : undefined;
  const waterInput = wanted.water ? planWaterTileGpu(context, tile, plan) : undefined;
  const planned: TileLayersOnGpu = { mountain: mountainInput !== undefined, water: waterInput !== undefined };
  if (planned.mountain !== wanted.mountain || planned.water !== wanted.water) {
    plan = planMountainExportTileSampling(context, tile, planned);
  }
  logMountainExportTile(context, tile, plan.dimensions);
  context.onTileStage?.("Sampling tile terrain on the GPU");
  const samplingStarted = performance.now();
  // All run on the same GPU queue; the layers are built while the terrain
  // samples are copied out. Settle every one, so a failing one never leaves
  // the others in flight.
  const terrainInput = mountainInput && waterInput && chains.terrain ? planTileTerrainGpu(context, plan) : undefined;
  const [sampled, mountain, water, terrain] = await Promise.allSettled([
    terrainInput ? undefined : sampler(plan.requests, context.outputWidth, context.outputHeight),
    mountainInput && chains.mountain!(mountainInput),
    waterInput && chains.water!(waterInput),
    terrainInput && chains.terrain!(terrainInput),
  ]);
  if (sampled.status === "rejected") throw sampled.reason;
  if (mountain.status === "rejected") throw mountain.reason;
  if (water.status === "rejected") throw water.reason;
  if (terrain.status === "rejected") throw terrain.reason;
  context.profiler?.recordExternalStage("export tile GPU field sampling", performance.now() - samplingStarted);
  // A chain declined: prepare the tile again with the inputs the helper's
  // CPU stage needs for that layer.
  const declined = {
    mountain: mountainInput && !mountain.value,
    water: waterInput && !water.value,
    terrain: terrainInput && !terrain.value,
  };
  if (declined.mountain || declined.water || declined.terrain) {
    return prepareMountainExportTileWithSampler(context, tile, sampler, {
      mountain: declined.mountain ? undefined : chains.mountain,
      water: declined.water ? undefined : chains.water,
      terrain: declined.terrain ? undefined : chains.terrain,
    });
  }
  const preparationStop = context.profiler?.begin("export tile preparation");
  const prepared = terrain.value
    ? finishMountainExportTile(context, tile, compositeFramePlan(plan), [], mountain.value, terrain.value)
    : finishMountainExportTile(context, tile, plan, sampled.value!, mountain.value);
  if (waterInput && water.value) {
    const { frame, crop, options } = waterInput;
    prepared.illustration!.water = {
      surface: water.value,
      cropX: crop.x - frame.x,
      cropY: crop.y - frame.y,
      waveWidth: frame.width,
      waveHeight: frame.height,
      options,
    };
  }
  preparationStop?.();
  return prepared;
}

/** The request list a tile samples, for checking a sampler against the CPU. */
export function getMountainExportTileSampleRequests(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
): ExportFieldSampleRequest[] {
  return planMountainExportTileSampling(context, tile).requests;
}

function logMountainExportTile(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
  dimensions: MountainExportTileDimensions,
): void {
  const { presentationScale, detailHalo, mountainSupport, width, height } = dimensions;
  const total = width * height;
  // Printed immediately (not in the end-of-export report) so a crash still
  // leaves the size of the tile that was being built.
  if (context.profiler) {
    console.log(
      `[mountain export] tile ${tile.x},${tile.y} core ${tile.width}x${tile.height} ` +
      `expanded ${width}x${height} (${(total / 1e6).toFixed(1)} Mpx) ` +
      `detailHalo ${detailHalo} mountainSupport ${mountainSupport} scale ${presentationScale.toFixed(2)}`,
    );
  }
  context.profiler?.recordMetric('tile interior width', tile.width, 'pixels');
  context.profiler?.recordMetric('tile interior height', tile.height, 'pixels');
  context.profiler?.recordMetric('tile expanded width', width, 'pixels');
  context.profiler?.recordMetric('tile expanded height', height, 'pixels');
  context.profiler?.recordMetric('tile interior pixels', tile.width * tile.height, 'pixels');
  context.profiler?.recordMetric('tile expanded pixels', width * height, 'pixels');
  context.profiler?.recordMetric('tile halo pixels', Math.max(0, width * height - tile.width * tile.height), 'pixels');
  // Each neighbourhood effect's reach; averages are total / tiles in the summary.
  context.profiler?.recordMetric('tile halo reach · mountain illustration', mountainSupport, 'pixels');
  context.profiler?.recordMetric('tile halo reach · forest', dimensions.halos.forest, 'pixels');
  context.profiler?.recordMetric('tile halo reach · biome wash', dimensions.halos.biomeWash, 'pixels');
  context.profiler?.recordMetric('tile halo reach · vegetation shadows and wash blur', dimensions.halos.vegetationEffects, 'pixels');
  context.profiler?.recordMetric('tile halo reach · pool rings', dimensions.halos.poolRing, 'pixels');
  context.profiler?.recordMetric('tile halo reach · shoreline', dimensions.halos.shore, 'pixels');
  context.profiler?.recordMetric('tile halo reach · ocean waves', dimensions.halos.oceanWave, 'pixels');
}

/**
 * Sampled fields a vegetation-layer tile never reads. Raster props, stands
 * and foothill props are placed globally (runoff, flow accumulation), river
 * splines come mapped from the global geometry (Strahler order, centreline,
 * channel radius, mouth fields; and flow direction in the wave frame, which
 * has no illustration), and nothing reads discharge or water depth.
 */
const VEGETATION_TILE_UNREAD_FIELDS: ReadonlySet<string> = new Set([
  "runoffDepthMmYr", "dischargeM3s", "flowAccumulation", "waterDepthM", "riverMouthAreaKm2",
  "strahlerOrder", "riverCenterlineMask", "riverChannelRadius", "riverMouthMask", "waveFrameFlowDirection",
]);
const NO_SKIPPED_FIELDS: ReadonlySet<string> = new Set();

/** A sampled field, or an empty one for a slot the plan skipped (-1). */
function sampledOrEmpty<T extends ExportFieldSample>(
  samples: readonly ExportFieldSample[],
  index: number,
  Empty: { new(length: number): T },
): T {
  return index < 0 ? new Empty(0) : samples[index] as T;
}

/**
 * Elevation, ocean and water coverage of a tile region from its surface
 * samples. Thresholds and the elevation sum use the samples as given, so the
 * CPU path keeps its double-precision results.
 */
function composeTileSurface(
  global: MountainDEMData,
  total: number,
  samples: readonly ExportFieldSample[],
  slots: SurfaceSlots,
) {
  const elevation = new Float32Array(total);
  const normalizedElevation = new Float32Array(total);
  const isOcean = new Uint8Array(total);
  const oceanMaskCoverage = new Float32Array(total);
  const erosionDepthM = new Float32Array(total);
  const wetlandPoolMask = global.wetlandPoolMask ? new Uint8Array(total) : undefined;
  const wetlandPoolCoverage = global.wetlandPoolMask ? new Float32Array(total) : undefined;
  const visualWaterMask = global.visualWaterMask ? new Uint8Array(total) : undefined;
  const visualWaterCoverage = global.visualWaterMask ? new Float32Array(total) : undefined;
  const oceanCoverageSamples = samples[slots.oceanCoverage];
  const sourceNormSamples = samples[slots.sourceNorm];
  const erosionSamples = samples[slots.erosion];
  const globalElevationSamples = samples[slots.globalElevation];
  const wetlandSamples = slots.wetlandCoverage !== undefined ? samples[slots.wetlandCoverage] : undefined;
  const visualSamples = slots.visualCoverage !== undefined ? samples[slots.visualCoverage] : undefined;
  const minElevationM = global.minElevationM;
  const elevationRange = Math.max(1, global.maxElevationM - minElevationM);
  for (let index = 0; index < total; index++) {
    const coverage = oceanCoverageSamples[index];
    const ocean = coverage >= 0.5;
    oceanMaskCoverage[index] = coverage;
    isOcean[index] = ocean ? 1 : 0;
    const baseElevation = minElevationM + clamp01(sourceNormSamples[index]) * elevationRange;
    const erosion = erosionSamples[index];
    elevation[index] = ocean
      ? globalElevationSamples[index]
      : Math.max(minElevationM, baseElevation - erosion);
    normalizedElevation[index] = clamp01((elevation[index] - minElevationM) / elevationRange);
    erosionDepthM[index] = erosion;
    if (wetlandPoolMask && wetlandPoolCoverage && wetlandSamples) {
      const wetland = wetlandSamples[index];
      wetlandPoolCoverage[index] = wetland;
      wetlandPoolMask[index] = wetland >= 0.5 ? 1 : 0;
    }
    if (visualWaterMask && visualWaterCoverage && visualSamples) {
      const visual = visualSamples[index];
      visualWaterCoverage[index] = visual;
      visualWaterMask[index] = visual >= 0.5 ? 1 : 0;
    }
  }
  return {
    elevation,
    normalizedElevation,
    isOcean,
    oceanMaskCoverage,
    erosionDepthM,
    wetlandPoolMask,
    wetlandPoolCoverage,
    visualWaterMask,
    visualWaterCoverage,
  };
}

/**
 * The water overlay's terrain for a wave frame wider than the tile terrain:
 * only the fields renderWaterOverlay reads, the rest left empty.
 */
function composeWaterFrameTerrain(
  global: MountainDEMData,
  samples: readonly ExportFieldSample[],
  slots: WaterTerrainSlots,
  width: number,
  height: number,
  dxMeters: number,
  dyMeters: number,
): NonNullable<PreparedDetailFrame["water"]> {
  const surface = composeTileSurface(global, width * height, samples, slots);
  const float = (index: number): Float32Array => sampledOrEmpty(samples, index, Float32Array);
  const bytes = (index: number): Uint8Array => sampledOrEmpty(samples, index, Uint8Array);
  const empty = () => new Float32Array(0);
  const dem: MountainDEMData = {
    width,
    height,
    domainWidthKm: (width * dxMeters) / 1000,
    domainHeightKm: (height * dyMeters) / 1000,
    dxMeters,
    dyMeters,
    biomeRegionScaleKm: global.biomeRegionScaleKm,
    biomeEdgeNoiseScaleM: global.biomeEdgeNoiseScaleM,
    biomeEdgeStrength: global.biomeEdgeStrength,
    minElevationM: global.minElevationM,
    maxElevationM: global.maxElevationM,
    oceanSurfaceElevationM: global.oceanSurfaceElevationM,
    elevation: surface.elevation,
    normalizedElevation: surface.normalizedElevation,
    // Derived by the renderer (completeDeferredTerrain).
    slopeDeg: empty(),
    aspectDeg: empty(),
    normals: empty(),
    hillshade: empty(),
    ambientOcclusion: empty(),
    curvature: empty(),
    tpi: empty(),
    flowAccumulation: empty(),
    drainageAreaKm2: float(slots.float.drainageAreaKm2),
    rainfallWeightedAreaKm2: float(slots.float.rainfallWeightedAreaKm2),
    runoffDepthMmYr: empty(),
    dischargeM3s: empty(),
    strahlerOrder: bytes(slots.byte.strahlerOrder),
    riverCenterlineMask: bytes(slots.byte.riverCenterlineMask),
    isRiverChannel: bytes(slots.byte.isRiverChannel),
    riverChannelRadius: bytes(slots.byte.riverChannelRadius),
    riverMouthMask: bytes(slots.byte.riverMouthMask),
    riverMouthAreaKm2: float(slots.float.riverMouthAreaKm2),
    waterDepthM: empty(),
    flowDirection: sampledOrEmpty(samples, slots.flowDirection, Int8Array),
    erosionDepthM: surface.erosionDepthM,
    precipitationMmYr: empty(),
    solarInsolation: empty(),
    temperatureC: empty(),
    biomeType: bytes(slots.byte.biomeType),
    isOcean: surface.isOcean,
    ...(surface.wetlandPoolMask && surface.wetlandPoolCoverage
      ? { wetlandPoolMask: surface.wetlandPoolMask, wetlandPoolCoverage: surface.wetlandPoolCoverage }
      : {}),
    ...(surface.visualWaterMask && surface.visualWaterCoverage
      ? { visualWaterMask: surface.visualWaterMask, visualWaterCoverage: surface.visualWaterCoverage }
      : {}),
    lakeDepthM: slots.lakeDepthM !== undefined ? float(slots.lakeDepthM) : undefined,
  };
  return {
    dem,
    oceanMaskCoverage: surface.oceanMaskCoverage,
    openOceanMask: slots.openOcean !== undefined ? float(slots.openOcean) : undefined,
    oceanDistanceToCoast: slots.oceanDistance !== undefined ? float(slots.oceanDistance) : undefined,
  };
}

/** A tile's render options, without the fields sampled or mapped for it. */
function exportTileRenderOptions(
  context: MountainExportGlobalContext,
  dimensions: MountainExportTileDimensions,
): MountainRenderOptions {
  const global = context.dem;
  const { outputWidth, outputHeight } = context;
  const { presentationScale, waterScale, illustrated, x: tileX, y: tileY } = dimensions;
  // Presentation controls are authored in preview pixels. Scale physical
  // stroke/radius/mark lengths and adjust density so the same visual spacing
  // survives at the output resolution; counts, smoothing passes, and material
  // UV scale remain resolution-independent.
  const forestOutputScale = presentationScale *
    (Math.max(global.width, global.height) / FOREST_REFERENCE_LONG_EDGE);
  return {
    ...context.render,
    deferFullTerrainCamera: context.render.fullTerrainCameraElevationDeg !== undefined,
    vegetation: context.render.vegetation || illustrated
      ? {
          ...context.render.vegetation,
          // Geometry is already mapped globally; only the raster dash cadence
          // still needs the presentation scale at export resolution.
          patternScale:
            (context.render.vegetation?.patternScale ?? 1) * presentationScale,
          coordinateOffsetX: tileX,
          coordinateOffsetY: tileY,
          coordinateStride: outputWidth,
          coordinateHeight: outputHeight,
          coordinateSourceWidth: global.width,
          coordinateSourceHeight: global.height,
          coordinatePatternScale: context.render.vegetation?.patternScale ?? 1,
          // Keep charcoal, shadows, and texture marks at the same map-relative
          // size as the 2048px live preview.
          forestRenderScale: forestOutputScale,
        }
      : undefined,
    ...scaleWaterPresentationOptions(context.render, waterScale),
    mountainPatternPixelScale: presentationScale,
    oceanCoordinateOffsetX: tileX,
    oceanCoordinateOffsetY: tileY,
    oceanCoordinateStride: outputWidth,
    distanceSmoothingIterations: 0,
    effectiveDistanceSmoothingIterations: 0,
    oceanDistanceNormalizationMax: context.oceanDistanceToCoastMax
      ? context.oceanDistanceToCoastMax * presentationScale
      : undefined,
    textureCoordinateOffsetX: tileX,
    textureCoordinateOffsetY: tileY,
    textureCoordinateDomainWidth: outputWidth,
    textureCoordinateDomainHeight: outputHeight,
    wetlandPuddleCoordinateOffsetX: tileX,
    wetlandPuddleCoordinateOffsetY: tileY,
    wetlandPuddleCoordinateDomainWidth: outputWidth,
    wetlandPuddleCoordinateDomainHeight: outputHeight,
  };
}

type TileTerrainFields = Omit<MountainDEMData, keyof ReturnType<typeof deriveLocalTerrain>
  | "width" | "height" | "domainWidthKm" | "domainHeightKm" | "dxMeters" | "dyMeters"
  | "biomeRegionScaleKm" | "biomeEdgeNoiseScaleM" | "biomeEdgeStrength"
  | "minElevationM" | "maxElevationM" | "oceanSurfaceElevationM">
  & { oceanMaskCoverage: Float32Array; oceanDistanceToCoast?: Float32Array; openOceanMask?: Float32Array };

/** The tile DEM's fields from its samples, with the ocean fields the renderer takes as overrides. */
function sampledTileTerrain(
  global: MountainDEMData,
  total: number,
  samples: readonly ExportFieldSample[],
  terrain: MountainExportTileSamplingPlan["terrain"],
): TileTerrainFields {
  const float = (index: number): Float32Array => sampledOrEmpty(samples, index, Float32Array);
  const bytes = (index: number): Uint8Array => sampledOrEmpty(samples, index, Uint8Array);
  const {
    wetlandPoolMask,
    wetlandPoolCoverage,
    visualWaterMask,
    visualWaterCoverage,
    ...surface
  } = composeTileSurface(global, total, samples, terrain);
  return {
    ...surface,
    ...(wetlandPoolMask && wetlandPoolCoverage ? { wetlandPoolMask, wetlandPoolCoverage } : {}),
    ...(visualWaterMask && visualWaterCoverage ? { visualWaterMask, visualWaterCoverage } : {}),
    oceanDistanceToCoast: terrain.oceanDistance !== undefined ? float(terrain.oceanDistance) : undefined,
    openOceanMask: terrain.openOcean !== undefined ? float(terrain.openOcean) : undefined,
    precipitationMmYr: float(terrain.float.precipitationMmYr),
    rainfallWeightedAreaKm2: float(terrain.float.rainfallWeightedAreaKm2),
    runoffDepthMmYr: float(terrain.float.runoffDepthMmYr),
    dischargeM3s: float(terrain.float.dischargeM3s),
    flowAccumulation: float(terrain.float.flowAccumulation),
    drainageAreaKm2: float(terrain.float.drainageAreaKm2),
    waterDepthM: float(terrain.float.waterDepthM),
    solarInsolation: float(terrain.float.solarInsolation),
    temperatureC: float(terrain.float.temperatureC),
    biomeType: bytes(terrain.byte.biomeType),
    strahlerOrder: bytes(terrain.byte.strahlerOrder),
    riverCenterlineMask: bytes(terrain.byte.riverCenterlineMask),
    isRiverChannel: bytes(terrain.byte.isRiverChannel),
    riverChannelRadius: bytes(terrain.byte.riverChannelRadius),
    riverMouthMask: bytes(terrain.byte.riverMouthMask),
    riverMouthAreaKm2: float(terrain.float.riverMouthAreaKm2),
    flowDirection: sampledOrEmpty(samples, terrain.flowDirection, Int8Array),
    siltDepth: terrain.siltDepth !== undefined ? float(terrain.siltDepth) : undefined,
    siltCreaseDepth: terrain.siltCreaseDepth !== undefined ? float(terrain.siltCreaseDepth) : undefined,
    coastSand: terrain.coastSand !== undefined ? float(terrain.coastSand) : undefined,
    lakeDepthM: terrain.lakeDepthM !== undefined ? float(terrain.lakeDepthM) : undefined,
  };
}

/** Fields the GPU leaves out or packs; the helper unpacks those it reads (unpackTileTerrain). */
function emptyTileTerrain(): TileTerrainFields {
  const floats = new Float32Array(0);
  const bytes = new Uint8Array(0);
  return {
    elevation: floats,
    normalizedElevation: floats,
    isOcean: bytes,
    oceanMaskCoverage: floats,
    erosionDepthM: floats,
    precipitationMmYr: floats,
    rainfallWeightedAreaKm2: floats,
    runoffDepthMmYr: floats,
    dischargeM3s: floats,
    flowAccumulation: floats,
    drainageAreaKm2: floats,
    waterDepthM: floats,
    solarInsolation: floats,
    temperatureC: floats,
    biomeType: bytes,
    strahlerOrder: bytes,
    riverCenterlineMask: bytes,
    isRiverChannel: bytes,
    flowDirection: new Int8Array(0),
  };
}

/** Fills the tile DEM from the GPU's packed terrain. */
function unpackTileTerrain(dem: MountainDEMData, surface: TileTerrainGpuSurface): void {
  const { elevation, cover, siltDepth, siltCreaseDepth, coastSand } = surface;
  const total = cover.length;
  const normalizedElevation = new Float32Array(total);
  const solarInsolation = new Float32Array(total);
  const biomeType = new Uint8Array(total);
  const isOcean = new Uint8Array(total);
  const isRiverChannel = new Uint8Array(total);
  const visualWaterMask = new Uint8Array(total);
  const { minElevationM } = dem;
  const elevationRange = Math.max(1, dem.maxElevationM - minElevationM);
  for (let index = 0; index < total; index++) {
    const packed = cover[index];
    normalizedElevation[index] = clamp01((elevation[index] - minElevationM) / elevationRange);
    solarInsolation[index] = (packed >>> 16) / 65535;
    biomeType[index] = packed & 0xff;
    isOcean[index] = packed & TILE_TERRAIN_OCEAN ? 1 : 0;
    isRiverChannel[index] = packed & TILE_TERRAIN_RIVER ? 1 : 0;
    visualWaterMask[index] = packed & TILE_TERRAIN_WATER ? 1 : 0;
  }
  Object.assign(dem, {
    elevation, normalizedElevation, solarInsolation, biomeType, isOcean, isRiverChannel, visualWaterMask, siltDepth, siltCreaseDepth, coastSand,
  });
}

/** Second step of tile preparation: builds the tile DEM and maps vectors from the samples. */
function finishMountainExportTile(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
  plan: MountainExportTileSamplingPlan,
  samples: readonly ExportFieldSample[],
  mountainSurface?: MountainTileGpuSurface,
  terrainSurface?: TileTerrainGpuSurface,
): PreparedMountainExportTile {
  const global = context.dem;
  const outputWidth = context.outputWidth;
  const outputHeight = context.outputHeight;
  const { dimensions, terrain } = plan;
  const {
    illustrated,
    x: tileX,
    y: tileY,
    width,
    height,
  } = dimensions;
  const total = width * height;
  const terrainPreparationStop = context.profiler?.begin('export tile terrain preparation');
  const float = (index: number): Float32Array => sampledOrEmpty(samples, index, Float32Array);
  const {
    oceanMaskCoverage,
    oceanDistanceToCoast,
    openOceanMask,
    ...fields
  } = terrainSurface ? emptyTileTerrain() : sampledTileTerrain(global, total, samples, terrain);
  const dxMeters = (global.domainWidthKm * 1000) / outputWidth;
  const dyMeters = (global.domainHeightKm * 1000) / outputHeight;
  // Derived from `elevation` by the renderer (completeDeferredTerrain).
  const localTerrain = {
    slopeDeg: new Float32Array(0),
    aspectDeg: new Float32Array(0),
    normals: new Float32Array(0),
    hillshade: new Float32Array(0),
    ambientOcclusion: new Float32Array(0),
    curvature: new Float32Array(0),
    tpi: new Float32Array(0),
  };
  let tileDem: MountainDEMData | undefined = {
    width,
    height,
    domainWidthKm: (width * dxMeters) / 1000,
    domainHeightKm: (height * dyMeters) / 1000,
    dxMeters,
    dyMeters,
    biomeRegionScaleKm: global.biomeRegionScaleKm,
    biomeEdgeNoiseScaleM: global.biomeEdgeNoiseScaleM,
    biomeEdgeStrength: global.biomeEdgeStrength,
    minElevationM: global.minElevationM,
    maxElevationM: global.maxElevationM,
    oceanSurfaceElevationM: global.oceanSurfaceElevationM,
    ...localTerrain,
    ...fields,
  };
  terrainPreparationStop?.();
  context.onTileStage?.("Mapping tile vectors and props");
  const tileMappingStop = context.profiler?.begin('export tile mapping');
  const mappedRiverSplines = illustrated
    ? undefined
    : createMappedRiverSplines(
        context.riverSplines,
        global.width,
        global.height,
        outputWidth,
        outputHeight,
        tileX,
        tileY,
        width,
        height,
      );
  const mappedVegetationGeometry = !illustrated && context.vegetationGeometry
    ? mapVegetationGeometryToTile(
        context.vegetationGeometry,
        outputWidth,
        outputHeight,
        tileX,
        tileY,
        width,
        height,
        context.render.vegetation?.rasterPropAssets,
        context.render.vegetation?.forestSettings?.inkWashSoftness ?? 1,
      )
    : undefined;
  const mappedVegetationWaterDistance = plan.vegetationWaterDistance !== undefined
    ? float(plan.vegetationWaterDistance)
    : undefined;
  tileMappingStop?.();
  const baseOptions = exportTileRenderOptions(context, dimensions);
  const renderOptions: MountainRenderOptions = {
    ...baseOptions,
    vegetation: baseOptions.vegetation
      ? { ...baseOptions.vegetation, waterDistanceOverride: mappedVegetationWaterDistance }
      : undefined,
    oceanDistanceToCoastOverride: oceanDistanceToCoast,
    openOceanMaskOverride: openOceanMask,
    oceanMaskCoverageOverride: oceanMaskCoverage,
    riverSplinesOverride: mappedRiverSplines,
    vegetationGeometryOverride: mappedVegetationGeometry,
    vegetationWashGridOverride: context.vegetationWashGrid
      ? cropVegetationWashGrid(context.vegetationWashGrid, tileX, tileY, tileX + width, tileY + height)
      : undefined,
  };
  let illustration: PreparedMountainExportTile["illustration"];
  if (plan.illustration) {
    const { mountain, snow, pattern, slopeDeg } = plan.illustration;
    const { x: mountainX, y: mountainY, width: mountainWidth, height: mountainHeight } = mountain;
    const mappedSnowTransport = snow
      ? {
          roughness: float(snow.roughness),
          windShelter: float(snow.windShelter),
          windLoading: float(snow.windLoading),
          slopeBreak: float(snow.slopeBreak),
        }
      : undefined;
    // Preserve ridge topology, charcoal seeds, and snow accumulation from
    // the global preview. Re-detecting them per tile changes the drawing when
    // a distant crest enters a tile's support region or output size changes.
    const cameraTile = context.render.fullTerrainCameraElevationDeg !== undefined;
    const exportScale = Math.max(
      outputWidth / Math.max(1, global.width),
      outputHeight / Math.max(1, global.height),
    );
    const pathProjectionScale = Math.max(
      exportScale,
      getMountainPatternOptions(context.dem, context.render).scale * exportScale,
    );
    context.onTileStage?.("Mapping mountain pattern and nearby paths");
    const pathRegion = cameraTile
      ? {
          x: mountainX,
          y: mountainY,
          width: mountainWidth,
          height: mountainHeight,
          // Keep projected path points, the largest ridge join bridge and
          // its endpoint overlap. Valley support applies to terrain-field
          // construction, while these global vectors move at most max lift.
          support: ((mountainExportLiftEnabled(context) ? MOUNTAIN_MAX_LIFT_PIXELS : 0) + 44)
            * pathProjectionScale,
        }
      : undefined;
    let stage: PreparedMountainStage;
    if (mountainSurface) {
      const paths = ensureMountainExportPattern(context).paths;
      stage = {
        surface: mountainSurface,
        paths: packMountainPatternPaths(context, paths, mountainX, mountainY, pathRegion),
      };
    } else {
      stage = {
        mappedSlopeDeg: float(slopeDeg!),
        mappedSnowTransport,
        mountainPattern: mapMountainPatternToExportTileFromSamples(
          context, mountainX, mountainY, samples, pattern!, pathRegion,
        ),
      };
    }
    // The global fields each compositor frame maps for itself.
    const frames = plan.illustration.frames.map(({ waterOnly, frame, vegetationWaterDistance, water }): PreparedDetailFrame => {
      const { x: detailTileX, y: detailTileY, width: detailWidth, height: detailHeight } = frame;
      return {
        waterOnly,
        frame,
        water: water
          ? composeWaterFrameTerrain(global, samples, water, detailWidth, detailHeight, dxMeters, dyMeters)
          : undefined,
        vegetationWaterDistance: vegetationWaterDistance !== undefined
          ? float(vegetationWaterDistance)
          : terrainSurface?.waterDistance,
        riverSplines: createMappedRiverSplines(
          context.riverSplines,
          global.width,
          global.height,
          outputWidth,
          outputHeight,
          detailTileX,
          detailTileY,
          detailWidth,
          detailHeight,
        ),
        vegetationGeometry: context.vegetationGeometry && !waterOnly
          ? mapVegetationGeometryToTile(
              context.vegetationGeometry,
              outputWidth,
              outputHeight,
              detailTileX,
              detailTileY,
              detailWidth,
              detailHeight,
              context.render.vegetation?.rasterPropAssets,
              context.render.vegetation?.forestSettings?.inkWashSoftness ?? 1,
            )
          : undefined,
      };
    });
    illustration = {
      mountainX,
      mountainY,
      mountainWidth,
      mountainHeight,
      stage,
      cameraTile,
      frames,
    };
  }
  return {
    tile,
    dimensions,
    outputWidth,
    outputHeight,
    tileDem,
    terrainSurface,
    localTerrainPending: true,
    renderOptions,
    oceanDistanceToCoastMax: context.oceanDistanceToCoastMax,
    illustration,
  };
}

/**
 * The terrain fields finishMountainExportTile leaves to the renderer: the
 * tile DEM's local terrain and each wave frame's slope, from their elevation
 * with the same arithmetic as before.
 */
function completeDeferredTerrain(prepared: PreparedMountainExportTile, profiler?: MountainProfiler): void {
  if (prepared.terrainSurface) {
    const unpackStop = profiler?.begin("export tile terrain unpacking");
    unpackTileTerrain(prepared.tileDem!, prepared.terrainSurface);
    prepared.terrainSurface = undefined;
    unpackStop?.();
  }
  // With the mountain and the water from the GPU chains only the compositor
  // shades the terrain, and it does that itself on the GPU.
  if (prepared.illustration?.stage.surface && prepared.illustration.water) return;
  const stop = profiler?.begin("export tile local terrain");
  const dem = prepared.tileDem;
  if (prepared.localTerrainPending && dem && prepared.renderOptions) {
    Object.assign(dem, deriveLocalTerrain(dem.elevation, dem.width, dem.height, dem.dxMeters, dem.dyMeters, prepared.renderOptions));
    prepared.localTerrainPending = false;
  }
  for (const frame of prepared.illustration?.frames ?? []) {
    const water = frame.water?.dem;
    if (water && water.slopeDeg.length === 0 && water.elevation.length > 0) {
      water.slopeDeg = deriveLocalSlope(water.elevation, water.width, water.height, water.dxMeters, water.dyMeters);
    }
  }
  stop?.();
}

/**
 * Second half of rendering a tile: works only on the prepared inputs. Illustrated
 * mountain geometry gets an expanded support region, while the regular map
 * compositor keeps its modest requested halo before the core is cropped.
 */
/** Hatch colour and opacities of the camera illustration texture. */
function exportCameraIllustrationStyle(options: MountainRenderOptions): MountainCameraIllustrationStyle {
  return {
    hatchColor: options.mountainHatchColor ?? options.vegetation?.inkColor,
    hatchOpacity:
      options.mountainHatchOpacity ??
      options.mountainLineworkOpacity ??
      options.vegetation?.strokeOpacity ??
      options.waterOutlineOpacity ??
      0.8,
    horizontalHatchOpacity:
      options.mountainHatchHorizontalOpacity ??
      options.mountainHatchOpacity ??
      options.mountainLineworkOpacity ??
      options.vegetation?.strokeOpacity ??
      options.waterOutlineOpacity ??
      0.8,
    verticalHatchOpacity:
      options.mountainHatchVerticalOpacity ??
      options.mountainHatchOpacity ??
      options.mountainLineworkOpacity ??
      options.vegetation?.strokeOpacity ??
      options.waterOutlineOpacity ??
      0.8,
  };
}

/** The lowest elevation and deepest erosion over the given terrains. */
function mountainExportTileExtent(dems: MountainDEMData[]): {
  heightmapLowerLimitM: number;
  maxErosionDepthM: number;
} {
  let heightmapLowerLimitM = -10;
  let maxErosionDepthM = 0;
  for (const dem of dems) {
    for (const elevationValue of dem.elevation) {
      heightmapLowerLimitM = Math.min(heightmapLowerLimitM, elevationValue);
    }
    for (const erosionDepth of dem.erosionDepthM) {
      maxErosionDepthM = Math.max(maxErosionDepthM, erosionDepth);
    }
  }
  return { heightmapLowerLimitM, maxErosionDepthM };
}

interface ExportTileDetailFrame {
  frame: PreparedDetailFrame["frame"];
  dem: MountainDEMData;
  options: MountainRenderOptions;
}

/** The compositor frame and, when split off, the wider wave frame. */
interface IllustratedExportTileFrames {
  composite: ExportTileDetailFrame;
  /** Cleared once its water overlay is taken (applyWaveFrameWaterOverlay). */
  wave?: ExportTileDetailFrame;
  /** The GPU chain's water, in place of a wave frame. */
  water?: PreparedTileWater;
}

/** The camera layers of a mountain surface the GPU chain shaded: only its strokes are left to paint. */
function renderShadedMountainStage(
  shaded: MountainTileGpuSurface,
  paths: MountainPatternOverlay["paths"],
  tileDem: MountainDEMData,
  stageOptions: MountainRenderOptions,
  hooks: MountainExportTileHooks,
): MountainCameraIllustrationLayers {
  const { width, height, rgba, flags, snowAndInterior, naturalElevation } = shaded;
  const stop = hooks.profiler?.begin("mountain illustration");
  const total = width * height;
  const sourceY = new Float32Array(total);
  const lineworkClip = new Uint8Array(total);
  const waterMask = new Uint8Array(total);
  const projectedSnow = new Float32Array(total);
  const inkInterior = new Float32Array(total);
  for (let y = 0, index = 0; y < height; y++) for (let x = 0; x < width; x++, index++) {
    const flag = flags[index];
    sourceY[index] = flag & MOUNTAIN_SURFACE_VISIBLE ? y : -1;
    lineworkClip[index] = flag & 0xff;
    waterMask[index] = flag & MOUNTAIN_SURFACE_WATER ? 1 : 0;
    projectedSnow[index] = snowAndInterior[index * 2] / 65535;
    inkInterior[index] = snowAndInterior[index * 2 + 1] / 65535;
  }
  hooks.onTileStage?.(cameraIllustrationStageLabel("stroke painting"));
  const { dxMeters, dyMeters, minElevationM, maxElevationM } = tileDem;
  const layers = renderMountainCameraLinework(
    { width, height, dxMeters, dyMeters, minElevationM, maxElevationM },
    { paths },
    { rgba, sourceY, lineworkClip, projectedSnow, inkInterior, waterMask, naturalElevation },
    index => (flags[index] & MOUNTAIN_SURFACE_LINEWORK) !== 0,
    mountainStageIllustrationOptions(stageOptions, width, dxMeters, dyMeters),
    hooks.profiler,
  );
  stop?.();
  return layers;
}

/**
 * An illustrated tile up to its compositor frames: the mountain stage over
 * the tile terrain, then the frames cropped from that terrain with the
 * illustration placed in them. It takes the tile terrain, options and
 * illustration inputs out of `prepared`, and everything it builds besides
 * the frames (terrain, stage inputs and field cache, stage layers) is
 * unreachable once it returns, so a helper does not hold them through the
 * composition. A helper's peak memory is what limits how many helpers run.
 */
function prepareIllustratedExportTileFrames(
  prepared: PreparedMountainExportTile,
  hooks: MountainExportTileHooks,
  prepareMountainIllustration?: MountainExportIllustrationPreparation,
): IllustratedExportTileFrames | Promise<IllustratedExportTileFrames> {
  const { tile, dimensions } = prepared;
  const {
    presentationScale,
    x: tileX,
    y: tileY,
    width,
  } = dimensions;
  const expandedTileDem = prepared.tileDem!;
  const expandedRenderOptions = prepared.renderOptions!;
  const illustration = prepared.illustration!;
  prepared.tileDem = undefined;
  prepared.renderOptions = undefined;
  prepared.illustration = undefined;
  const oceanMaskCoverage = expandedRenderOptions.oceanMaskCoverageOverride as Float32Array;
  const openOceanMask = expandedRenderOptions.openOceanMaskOverride;
  const oceanDistanceToCoast = expandedRenderOptions.oceanDistanceToCoastOverride;
  // Over the tile terrain and any wider wave-frame terrain together, which
  // is the region a single terrain covered before the wave frame split off.
  const { heightmapLowerLimitM, maxErosionDepthM } = mountainExportTileExtent([
    expandedTileDem,
    ...illustration.frames.flatMap(frame => (frame.water ? [frame.water.dem] : [])),
  ]);
  const {
    mountainX,
    mountainY,
    mountainWidth,
    mountainHeight,
    cameraTile,
  } = illustration;
  // The stage's inputs (cropped terrain, field cache, prepared fields) live
  // only inside this call, so they are gone once the stage is rendered.
  type MountainStage = MountainIllustration | MountainCameraIllustrationLayers | undefined;
  const renderMountainStage = (): MountainStage | Promise<MountainStage> => {
    const { stage: prepared } = illustration;
    const regionOptions = mountainStageOptions(expandedRenderOptions, mountainX, mountainY);
    if (prepared.surface) {
      return renderShadedMountainStage(
        prepared.surface, prepared.paths && unpackStrokePaths(prepared.paths), expandedTileDem, regionOptions, hooks,
      );
    }
    const { mappedSlopeDeg, mappedSnowTransport, mountainPattern } = prepared;
    const stageOptions: MountainRenderOptions = { ...regionOptions, snowTransportOverride: mappedSnowTransport };
    const stageDem: MountainDEMData = {
      ...cropMountainDEM(
        expandedTileDem,
        mountainX - tileX,
        mountainY - tileY,
        mountainWidth,
        mountainHeight,
      ),
      slopeDeg: mappedSlopeDeg,
    };
    const fieldCache = createMountainFieldCache();
    hooks.onTileStage?.("Preparing mountain illustration fields");
    const stageInputs = buildMountainIllustrationStageInputs(
      stageDem,
      stageOptions,
      undefined,
      mountainPattern,
      hooks.profiler,
      fieldCache,
    );
    const renderStage = (preparedFields: MountainIllustrationPreparedFieldSet | undefined) => {
      const stage = cameraTile
        ? renderMountainCameraIllustrationStageFromInputs(
            stageInputs,
            preparedFields,
            hooks.profiler,
            stage => hooks.onTileStage?.(cameraIllustrationStageLabel(stage)),
          )
        : renderMountainIllustrationStageFromInputs(stageInputs, preparedFields, hooks.profiler);
      // Cached derived fields the stage no longer needs.
      fieldCache.entries.clear();
      return stage;
    };
    const preparation = prepareMountainIllustration?.({
      dem: stageDem,
      options: stageOptions,
      pattern: mountainPattern,
      fieldCache,
      fieldInputs: stageInputs.fieldInputs,
    });
    if (preparation && typeof (preparation as PromiseLike<MountainIllustrationPreparedFieldSet | undefined>).then === 'function') {
      return Promise.resolve(preparation).then(renderStage);
    }
    return renderStage(preparation as MountainIllustrationPreparedFieldSet | undefined);
  };
  const buildFrames = (mountainStage: MountainStage): IllustratedExportTileFrames => {
    hooks.onTileStage?.(cameraTile ? "Composing camera illustration texture" : "Preparing mountain illustration texture");
    const cameraStyle = exportCameraIllustrationStyle(expandedRenderOptions);
    const cameraTexture = mountainStage && cameraTile
      ? mountainCameraIllustrationTexture(mountainStage as MountainCameraIllustrationLayers, cameraStyle)
      : undefined;
    // Ink coverage of the same texture keeps the compositor's washes off it.
    const mountainInkAlpha = mountainStage
      ? cameraTile
        ? mountainCameraIllustrationInkAlpha(mountainStage as MountainCameraIllustrationLayers, cameraStyle)
        : mountainIllustrationInkAlpha(mountainStage as MountainIllustration)
      : undefined;
    // `waterOnly` frames feed just the ocean-wave water overlay, so they skip
    // the illustration and vegetation inputs that the compositor frame needs.
    const buildDetailFrame = (waterOnly: boolean) => {
    const preparedFrame = illustration.frames.find(candidate => candidate.waterOnly === waterOnly)!;
    const frame = preparedFrame.frame;
    const {
      x: detailTileX,
      y: detailTileY,
      width: detailWidth,
      height: detailHeight,
      offsetX: detailOffsetX,
      offsetY: detailOffsetY,
    } = frame;
    const water = preparedFrame.water;
    const detailDem = water
      ? water.dem
      : cropMountainDEM(
          expandedTileDem,
          detailOffsetX,
          detailOffsetY,
          detailWidth,
          detailHeight,
        );
    const mountainIllustrationRGBA = mountainStage && !waterOnly
      ? placeMountainIllustrationPixels(
          cameraTile
            ? cameraTexture!
            : (mountainStage as MountainIllustration).rgba,
          4,
          mountainX, mountainY, mountainWidth, mountainHeight,
          detailTileX, detailTileY, detailWidth, detailHeight,
        )
      : undefined;
    const mountainIllustrationInkAlpha = mountainInkAlpha && !waterOnly
      ? placeMountainIllustrationPixels(
          mountainInkAlpha,
          1,
          mountainX, mountainY, mountainWidth, mountainHeight,
          detailTileX, detailTileY, detailWidth, detailHeight,
        )
      : undefined;
    // The rock and snow without linework, for the ground under forest stands.
    const mountainIllustrationMaterialRGBA = mountainStage && !waterOnly
      ? placeMountainIllustrationPixels(
          mountainStage.materialRgba,
          4,
          mountainX, mountainY, mountainWidth, mountainHeight,
          detailTileX, detailTileY, detailWidth, detailHeight,
        )
      : undefined;
    const detailOceanMaskCoverage = water
      ? water.oceanMaskCoverage
      : cropNumericTileField(
          oceanMaskCoverage,
          width,
          detailOffsetX,
          detailOffsetY,
          detailWidth,
          detailHeight,
        );
    const detailOpenOceanMask = water
      ? water.openOceanMask
      : openOceanMask
        ? cropNumericTileField(
            openOceanMask,
            width,
            detailOffsetX,
            detailOffsetY,
            detailWidth,
            detailHeight,
          )
        : undefined;
    const detailOceanDistanceToCoast = water
      ? water.oceanDistanceToCoast
      : oceanDistanceToCoast
        ? cropNumericTileField(
            oceanDistanceToCoast,
            width,
            detailOffsetX,
            detailOffsetY,
            detailWidth,
            detailHeight,
          )
        : undefined;
    const detailVegetationWaterDistance = preparedFrame.vegetationWaterDistance;
    const detailRiverSplines = preparedFrame.riverSplines;
    const detailVegetationGeometry = preparedFrame.vegetationGeometry;
    const coreWindow = {
      x0: tile.x - detailTileX,
      y0: tile.y - detailTileY,
      x1: tile.x - detailTileX + tile.width,
      y1: tile.y - detailTileY + tile.height,
    };
    const detailOptions: MountainRenderOptions = {
      ...expandedRenderOptions,
      // The illustration is supplied below; the compositor never rebuilds
      // snow from these fields.
      snowTransportOverride: undefined,
      vegetation: expandedRenderOptions.vegetation
        ? {
            ...expandedRenderOptions.vegetation,
            coordinateOffsetX: detailTileX,
            coordinateOffsetY: detailTileY,
            waterDistanceOverride: detailVegetationWaterDistance,
          }
        : undefined,
      oceanCoordinateOffsetX: detailTileX,
      oceanCoordinateOffsetY: detailTileY,
      oceanDistanceToCoastOverride: detailOceanDistanceToCoast,
      openOceanMaskOverride: detailOpenOceanMask,
      oceanDistanceNormalizationMax: prepared.oceanDistanceToCoastMax
        ? prepared.oceanDistanceToCoastMax * presentationScale
        : undefined,
      oceanMaskCoverageOverride: detailOceanMaskCoverage,
      riverSplinesOverride: detailRiverSplines,
      vegetationGeometryOverride: detailVegetationGeometry,
      textureCoordinateOffsetX: detailTileX,
      textureCoordinateOffsetY: detailTileY,
      wetlandPuddleCoordinateOffsetX: detailTileX,
      wetlandPuddleCoordinateOffsetY: detailTileY,
      waterPaintWindow: coreWindow,
      compositionWindow: coreWindow,
      heightmapLowerLimitMOverride: heightmapLowerLimitM,
      maxErosionDepthMOverride: maxErosionDepthM,
      mountainIllustrationRGBA,
      mountainIllustrationInkAlpha,
      mountainIllustrationMaterialRGBA,
    };
    return { frame, dem: detailDem, options: detailOptions };
    };
    // Ocean waves reach far beyond every other halo (and only the water overlay
    // needs that reach), so the compositor runs on the smaller frame and takes
    // the overlay computed on the wave-sized frame, cropped to match.
    return {
      composite: buildDetailFrame(false),
      wave: illustration.frames.some(frame => frame.waterOnly) ? buildDetailFrame(true) : undefined,
      water: illustration.water,
    };
  };
  const mountainStage = renderMountainStage();
  return mountainStage instanceof Promise
    ? mountainStage.then(buildFrames)
    : buildFrames(mountainStage);
}

/**
 * The water overlay of a tile whose water the GPU chain built: its surface
 * unpacked, and the deep-ocean waves painted along its coast distance.
 */
function assembleTileWaterOverlay(
  { surface, cropX, cropY, waveWidth, waveHeight, options }: PreparedTileWater,
  profiler: MountainExportTileHooks["profiler"],
): WaterOverlay {
  const { width, height, body, marks, waveDistance } = surface;
  const total = width * height;
  /** One of the four bytes per pixel. */
  const channel = (packed: Uint8Array, offset: number): Uint8Array => {
    const values = new Uint8Array(total);
    for (let index = 0, source = offset; index < total; index++, source += 4) values[index] = packed[source];
    return values;
  };
  const unpackStop = profiler?.begin("water surface unpacking");
  const overlay = { width, height, waterAlpha: channel(body, 0), packed: { body, marks } } as WaterOverlay;
  // The GPU compositor reads the packed bytes: the rest is unpacked only if
  // the CPU composes the tile after all.
  const unpacked = (packed: Uint8Array, offset: number, ...names: Array<keyof WaterOverlay>): void => {
    let values: Uint8Array | undefined;
    for (const name of names) {
      Object.defineProperty(overlay, name, {
        configurable: true,
        enumerable: true,
        get() {
          values ??= channel(packed, offset);
          Object.defineProperty(overlay, name, { value: values, enumerable: true });
          return values;
        },
      });
    }
  };
  unpacked(body, 1, "wetlandPuddlePriorityAlpha");
  unpacked(body, 2, "waterTone");
  unpacked(body, 3, "bankAlpha", "outlineBankAlpha");
  unpacked(marks, 0, "oceanTurbulenceAlpha");
  unpacked(marks, 1, "flowAlpha");
  unpacked(marks, 2, "flowTone");
  const coastalFoam = channel(marks, 3);
  unpackStop?.();
  if (!waveDistance) {
    for (let index = 0; index < total; index++) {
      if (coastalFoam[index] > 0) {
        overlay.crestAlpha = coastalFoam;
        break;
      }
    }
    return overlay;
  }
  const wavePathStop = profiler?.begin("water ocean wave path rasterization");
  const clip = new Uint8Array(waveDistance.length);
  for (let index = 0; index < waveDistance.length; index++) {
    if (waveDistance[index] >= 0) clip[index] = 1;
    else waveDistance[index] = -1 - waveDistance[index];
  }
  const waves = paintDeepOceanWaves(clip, waveDistance, waveWidth, waveHeight, options);
  const crop = (values: Uint8Array | undefined) =>
    values && cropNumericTileField(values, waveWidth, cropX, cropY, width, height);
  overlay.oceanFlowAlpha = crop(waves.alpha);
  overlay.oceanFlowTone = crop(waves.tone);
  overlay.oceanWaveLightAlpha = crop(waves.lightAlpha);
  overlay.oceanWaveShadowAlpha = crop(waves.shadowAlpha);
  const waveInk = crop(waves.inkAlpha);
  const waveFoam = crop(waves.foamAlpha);
  if (waveFoam) {
    for (let index = 0; index < total; index++) {
      const cf = coastalFoam[index];
      if (cf > waveFoam[index]) waveFoam[index] = cf;
      if (waveInk && cf > 36 * COAST_LACE) {
        const t = Math.min(1, Math.max(0, (cf / COAST_LACE - 36) / (107 - 36)));
        const s = t * t * (3 - 2 * t);
        waveInk[index] = Math.round(waveInk[index] * (1 - s));
      }
    }
    overlay.crestAlpha = waveFoam;
  } else {
    overlay.crestAlpha = coastalFoam;
  }
  overlay.oceanWaveInkAlpha = waveInk;
  wavePathStop?.();
  return overlay;
}

/**
 * Puts the wave frame's water overlay, cropped, into the compositor frame and
 * drops the wave frame. A call of its own, so the wave-sized terrain and
 * overlay are released on return.
 */
function applyWaveFrameWaterOverlay(
  frames: IllustratedExportTileFrames,
  profiler: MountainExportTileHooks["profiler"],
): void {
  const waveFrame = frames.wave;
  if (!waveFrame) return;
  frames.wave = undefined;
  const compositeFrame = frames.composite.frame;
  const waveOverlay = renderMountainWaterOverlay(waveFrame.dem, waveFrame.options, profiler);
  if (waveOverlay) {
    frames.composite.options.waterOverlayOverride = cropWaterOverlay(
      waveOverlay,
      waveFrame.frame.width,
      compositeFrame.x - waveFrame.frame.x,
      compositeFrame.y - waveFrame.frame.y,
      compositeFrame.width,
      compositeFrame.height,
    );
  }
}

export function renderPreparedMountainExportTile(
  prepared: PreparedMountainExportTile,
  hooks: MountainExportTileHooks,
  prepareMountainIllustration?: MountainExportIllustrationPreparation,
): MountainDetailImageData | Promise<MountainDetailImageData> {
  const tileStop = hooks.profiler?.begin("export tile rendering");
  completeDeferredTerrain(prepared, hooks.profiler);
  const { tile, dimensions } = prepared;
  const {
    illustrated,
    x: tileX,
    y: tileY,
    width,
    height,
  } = dimensions;
  let rendered: MountainDetailImageData;
  let renderedX = tileX;
  let renderedY = tileY;
  let renderedWidth = width;
  let renderedHeight = height;
  const finishTile = (): MountainDetailImageData => {
    const sourceX = tile.x - renderedX;
    const sourceY = tile.y - renderedY;
    if (
      sourceX === 0 &&
      sourceY === 0 &&
      renderedWidth === tile.width &&
      renderedHeight === tile.height
    ) {
      tileStop?.();
      return rendered;
    }
    hooks.onTileStage?.("Cropping camera texture tile");
    const assemblyStop = hooks.profiler?.begin('export tile assembly');
    const core = new Uint8ClampedArray(tile.width * tile.height * 4);
    const foreground = rendered.foregroundPropsRGBA;
    const foregroundCore = foreground && foreground.length === renderedWidth * renderedHeight * 4
      ? new Uint8ClampedArray(tile.width * tile.height * 4)
      : undefined;
    const cover = rendered.standCover;
    const coverCore = cover && cover.length === renderedWidth * renderedHeight
      ? new Uint8Array(tile.width * tile.height)
      : undefined;
    for (let y = 0; y < tile.height; y++) {
      const sourceOffset = ((y + sourceY) * renderedWidth + sourceX) * 4;
      core.set(rendered.data.subarray(sourceOffset, sourceOffset + tile.width * 4), y * tile.width * 4);
      if (foregroundCore && foreground) {
        foregroundCore.set(
          foreground.subarray(sourceOffset, sourceOffset + tile.width * 4),
          y * tile.width * 4,
        );
      }
      if (coverCore && cover) {
        const coverOffset = (y + sourceY) * renderedWidth + sourceX;
        coverCore.set(cover.subarray(coverOffset, coverOffset + tile.width), y * tile.width);
      }
    }
    assemblyStop?.();
    tileStop?.();
    const result = (typeof ImageData !== "undefined"
      ? new ImageData(core, tile.width, tile.height)
      : { width: tile.width, height: tile.height, data: core } as unknown as ImageData) as MountainDetailImageData;
    if (foregroundCore) result.foregroundPropsRGBA = foregroundCore;
    if (coverCore) result.standCover = coverCore;
    return result;
  };
  if (illustrated) {
    hooks.onTileStage?.("Preparing mountain tile detail");
    const illustrationPreparationStop = hooks.profiler?.begin('export tile illustration preparation');
    const composeFrames = (frames: IllustratedExportTileFrames): MountainDetailImageData => {
      illustrationPreparationStop?.();
      hooks.onTileStage?.("Compositing mountain tile");
      const detailRenderStop = hooks.profiler?.begin('export tile detail composition');
      if (frames.water) {
        frames.composite.options.waterOverlayOverride = assembleTileWaterOverlay(frames.water, hooks.profiler);
        frames.water = undefined;
      } else applyWaveFrameWaterOverlay(frames, hooks.profiler);
      const { frame, dem, options } = frames.composite;
      rendered = renderMountainDetailDEMWithCache(dem, options, undefined, hooks.profiler, undefined, {
        gpuFrame: true,
        cropToWindow: true,
      });
      detailRenderStop?.();
      // The GPU returns the tile itself, the CPU loop the whole frame.
      const cropped = rendered.width === tile.width && rendered.height === tile.height;
      renderedX = cropped ? tile.x : frame.x;
      renderedY = cropped ? tile.y : frame.y;
      renderedWidth = rendered.width;
      renderedHeight = rendered.height;
      return finishTile();
    };
    const frames = prepareIllustratedExportTileFrames(prepared, hooks, prepareMountainIllustration);
    if (frames instanceof Promise) {
      return frames.then(composeFrames, error => {
        illustrationPreparationStop?.();
        throw error;
      });
    }
    return composeFrames(frames);
  } else {
    const tileDem = prepared.tileDem!;
    const renderOptions = prepared.renderOptions!;
    // The caller keeps no reference, so these can be freed once the tile is done.
    prepared.tileDem = undefined;
    prepared.renderOptions = undefined;
    const detailRenderStop = hooks.profiler?.begin('export tile detail composition');
    rendered = renderMountainDetailDEM(tileDem, renderOptions, hooks.profiler);
    detailRenderStop?.();
  }
  return finishTile();
}

/**
 * Renders one high-resolution tile. Illustrated mountain geometry gets an
 * expanded support region, while the regular map compositor keeps its modest
 * requested halo before the core is cropped for PNG encoding.
 */
export function renderMountainExportTile(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
): MountainDetailImageData;
export function renderMountainExportTile(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
  prepareMountainIllustration: MountainExportIllustrationPreparation,
): Promise<MountainDetailImageData>;
export function renderMountainExportTile(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
  prepareMountainIllustration?: MountainExportIllustrationPreparation,
): MountainDetailImageData | Promise<MountainDetailImageData> {
  return renderPreparedMountainExportTile(
    prepareMountainExportTile(context, tile),
    { profiler: context.profiler, onTileStage: context.onTileStage },
    prepareMountainIllustration,
  );
}

/** Async ordinary-export entry point. Camera exports intentionally keep using
 * the two-argument synchronous overload above. */
export function renderMountainExportTileAsync(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
  prepareMountainIllustration: MountainExportIllustrationPreparation,
): Promise<MountainDetailImageData> {
  return Promise.resolve(renderMountainExportTile(context, tile, prepareMountainIllustration));
}

