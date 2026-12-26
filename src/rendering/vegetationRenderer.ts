/**
 * Places and draws vegetation: trees, shrubs, reeds and stands, using the motif registry.
 */
import { MIN_POSITIVE_SCALE } from "../config/inspectorBounds";
import { SimplexNoise } from "../core/noise";
import { sampleCartographicGrain, sampleCartographicWashNoise, sampleCartographicPatchNoise,
  filterCartographicGradient as filterVegetationGradient,
  filterCartographicSignedGradient as filterVegetationSignedGradient } from './cartographicWash';
import type { MountainDEMData } from "../terrain/mountainBaseDEM";
import {
  PoissonGrid,
  buildDistanceField,
  charcoalStrokePressureFast,
  charcoalStrokePressureAt,
  clamp01,
  createCharcoalInterruptionPattern,
  createCharcoalStrokeRuns,
  findCharcoalStrokeRunAtDistance,
  getContourTangentAt,
  hash01,
  isCharcoalInkActiveAtDistance,
  paintInkSegment,
  paintInkSegmentsBatched,
  sampleScalarField,
  type BatchedInkSegment,
  type CharcoalStrokeRun,
} from "./cartographicStrokeRenderer";
import { VEGETATION_MOTIF_DEFINITIONS } from "./vegetationMotifs";
import {
  DESERT_DUNE_BIOME_ID,
  SANDY_BEACH_BIOME_ID,
  desertDuneSignature,
  isAnyDunePixel,
  paintDesertDunes,
  resolveCoastalDuneOptions,
  resolveDesertDuneOptions,
  type DesertDuneOptions,
  type ResolvedDesertDuneOptions,
} from "./desertDunes";

import {
  DEFAULT_FOREST_RENDER_SETTINGS,
  FOREST_REFERENCE_LONG_EDGE,
  forestRenderSettingsSignature,
  renderForestCanvasLayer,
  type ForestRenderSettings,
} from "./forestCanvasRenderer";
import type { MountainProfiler } from "./mountainProfiler";
import { boxBlur as standBoxBlur } from "./forestStandGeometry";
import {
  buildForestInkGeometry,
  INK_WASH_TREE_SIZE_PER_MARK,
  mapForestInkGeometry,
  markFromAbove,
  type ForestInkGeometry,
  type ForestInkPens,
  type ForestInkType,
  type TreesFromAbove,
} from "./forestInkStands";
import { buildRegionCliffs, type RegionCliffRivers } from "./regionCliffs";
import type { HillPen } from "./hillPenwork";
import { buildTerrainCliffs, mapTerrainCliffs, renderTerrainCliffs, type TerrainCliffs } from "./terrainCliffs";
import {
  addForestStandArea,
  renderForestInkCanvas,
  renderForestInkDebugCanvas,
  type ForestInkStandDebug,
  type ForestInkWashField,
} from "./forestInkRenderer";
import { parseHexColor } from "./propColorVariation";
import { traceGrassBiomeBorders } from "./biomeBorderInk";
import {
  renderForestCandidatesGl,
  type ForestCandidateTerrain,
  renderVegetationBackgroundGl,
  renderVegetationPotentialGl,
  renderVegetationMotifShadowGl,
  renderVegetationWashShadowGl,
  type VegetationFieldDomain,
  type VegetationBackgroundGlInput,
  type VegetationMotifShadowGlInput,
  type VegetationWashShadowGlInput,
} from "./vegetationFieldGl";
import {
  CompositeFrameError,
  markFrameLayers,
  vegetationFrameLayers,
  type CompositeFrameGl,
} from "./mountainCompositeGl";
import { FAINT_WASH_ALPHA, joinStandLayersGl } from "./standLayersGl";
import { isMountainTintBiome, mountainGrassAmount } from "./mountainTerrainTint";
import { DEFAULT_SILT_LAYERS, riverSiltCoverage } from "./riverSilt";

export type VegetationMotifFamily = "grass" | "reeds" | "shrub" | "universal" | "arid";
export type VegetationPatternPreset = "adaptive" | VegetationMotifFamily;

export interface VegetationMotifAsset {
  key: string;
  family: VegetationMotifFamily;
  width: number;
  height: number;
  data: Uint8ClampedArray;
  /** Vector source paths used by flow-following motifs. */
  vectorPaths?: readonly VegetationMotifVectorPath[];
}

/** Metadata for a raster prop whose size is authored in map grid cells. */
export interface VegetationRasterPropAsset extends VegetationMotifAsset {
  kind: "raster-prop";
  /** Placement pipeline used by the shared raster-prop compositor. */
  placementRole?: "vegetation" | "mountain-foothill" | "wetland";
  /** Visible canopy envelope, independent from the conservative grid footprint. */
  renderWidthCells?: number;
  renderHeightCells?: number;
  /** Visual anchor in the render envelope; (0.5, 1) means bottom-center. */
  renderAnchorX?: number;
  renderAnchorY?: number;
  /** Optional per-prop alpha-dilation outline for transparent forest props. */
  outlineMode?: "none" | "alpha-dilation";
  /** Identifies the visual treatment family; dilation remains per placement. */
  outlineGroup?: string;
  /** Which filled vector silhouette the forest canvas should treat as canopy. */
  forestCanopyPathIndex?: number;
  /** Paint closed vector fills using their authored SVG colors. */
  paintVectorFills?: boolean;
  footprintWidthCells: number;
  footprintHeightCells: number;
  heightCells: number;
  anchorX: number;
  anchorY: number;
  eligibleBiomeIds: readonly number[];
}

export interface VegetationRasterPropPlacement {
  x: number;
  y: number;
  rotation: number;
  cellSize: number;
  opacity: number;
  biomeId: number;
  assetKey: string;
  /** Placed on open ground to stay a lone tree, never part of a stand. */
  lone?: boolean;
}

export interface VegetationMotifVectorPath {
  points: readonly VegetationStrokePoint[];
  strokeWidth: number;
  /** True when the source path explicitly closes back to its start point. */
  closed?: boolean;
  /** Fill used by enclosed source regions, expressed as RGB. */
  fillColor?: readonly [number, number, number];
}

export interface VegetationStrokePoint {
  x: number;
  y: number;
}

/**
 * Cache identity for an SVG motif. Dimensions alone are not sufficient: two
 * different SVG paths can share the same viewBox, and reusing the old alpha
 * would make a changed motif keep its previous silhouette.
 */
export function vegetationMotifAssetSignature(
  assets: readonly VegetationMotifAsset[] | undefined,
): string {
  return (assets ?? [])
    .map((asset) => {
      const vectorSignature = asset.vectorPaths
        ?.map(
          (path) =>
            `${path.strokeWidth}:${path.points
              .map((point) => `${point.x},${point.y}`)
              .join(";")}:${path.closed ? "closed" : "open"}:${path.fillColor?.join(",") ?? ""}`,
        )
        .join("|");
      const rasterAsset = asset as Partial<VegetationRasterPropAsset>;
      const raster = rasterAsset.kind === "raster-prop"
        ? `:${rasterAsset.placementRole ?? "vegetation"}:${rasterAsset.footprintWidthCells}x${rasterAsset.footprintHeightCells}:${rasterAsset.heightCells}:${rasterAsset.anchorX},${rasterAsset.anchorY}:${rasterAsset.renderWidthCells ?? ""}x${rasterAsset.renderHeightCells ?? ""}:${rasterAsset.renderAnchorX ?? ""},${rasterAsset.renderAnchorY ?? ""}:${rasterAsset.outlineMode ?? "none"}:${rasterAsset.outlineGroup ?? ""}:${rasterAsset.forestCanopyPathIndex ?? ""}:${rasterAsset.paintVectorFills ?? false}:${rasterAsset.eligibleBiomeIds?.join(",") ?? ""}`
        : "";
      return `${asset.key}:${asset.width}x${asset.height}:${vectorSignature ?? ""}${raster}`;
    })
    .join("|");
}

export function vegetationRasterPropAssetSignature(
  assets: readonly VegetationRasterPropAsset[] | undefined,
): string {
  return (assets ?? [])
    .map(
      (asset) => {
        const vectorSignature = asset.vectorPaths
          ?.map(
            (path) =>
            `${path.strokeWidth}:${path.points
                .map((point) => `${point.x},${point.y}`)
                .join(";")}:${path.closed ? "closed" : "open"}:${path.fillColor?.join(",") ?? ""}`,
          )
          .join("|");
        return `${asset.key}:${asset.width}x${asset.height}:${asset.placementRole ?? "vegetation"}:${asset.footprintWidthCells}x${asset.footprintHeightCells}:${asset.heightCells}:${asset.anchorX},${asset.anchorY}:${asset.renderWidthCells ?? ""}x${asset.renderHeightCells ?? ""}:${asset.renderAnchorX ?? ""},${asset.renderAnchorY ?? ""}:${asset.outlineMode ?? "none"}:${asset.outlineGroup ?? ""}:${asset.forestCanopyPathIndex ?? ""}:${asset.paintVectorFills ?? false}:${asset.eligibleBiomeIds.join(",")}:${vectorSignature ?? ""}`;
      },
    )
    .join("|");
}

export interface VegetationStrokePath {
  key: number;
  biomeId: number;
  width: number;
  dashPhase: number;
  points: VegetationStrokePoint[];
  /** Traced along the border of grass ground rather than a streamline. */
  border?: true;
}

export interface VegetationMotifPlacement {
  x: number;
  y: number;
  rotation: number;
  size: number;
  opacity: number;
  biomeId: number;
  assetKey: string;
  /** Parent streamline used to bend the SVG instead of applying one rotation. */
  pathKey?: number;
  /** Normalized arc-length position on the parent streamline. */
  pathT?: number;
}

export interface VegetationGeometry {
  width: number;
  height: number;
  /** Shared two-pixel procedural field used by the broad wash and overlays. */
  flowCache?: VegetationFlowCache;
  paths: VegetationStrokePath[];
  motifs: VegetationMotifPlacement[];
  /** Generic raster props with explicit grid-cell footprints. */
  rasterProps?: VegetationRasterPropPlacement[];
  /** Stand groups (alpine forest, wetland shrubs) drawn as hand-drawn stands instead of per-prop art. */
  stands?: VegetationPropStand[];
  /** Earth cliffs on the ground under the stands. */
  cliffs?: TerrainCliffs;
}

export interface VegetationPropStand {
  /** Id of the stand group the geometry was built for. */
  group: string;
  /** Biomes whose plants form this stand; they share its stand colours. */
  biomeIds: number[];
  /** Tree shape of the stand. */
  forest: ForestInkType;
  geometry: ForestInkGeometry;
  /**
   * Where each biome's plants of this stand group grew, blurred across the
   * biome blend width; the wash colour grades by it. Shared by the group's
   * stands; unset when the group grows in one biome or blending is off.
   */
  biomeShares?: PropStandBiomeShares;
  /** Kept only while the stand debug view is on. */
  debug?: ForestInkStandDebug;
}

/** Share of each biome's plants per coarse cell, in the stand geometry's map pixels. */
export interface PropStandBiomeShares {
  /** Cell size in map pixels; cell (column, row) is centred at ((column + 0.5) * step, (row + 0.5) * step). */
  step: number;
  columns: number;
  rows: number;
  biomeIds: number[];
  /** Per cell, one share per biome in `biomeIds`: summing to 1 near plants, all 0 far from any. */
  shares: Float32Array;
}

/**
 * The raster prop placement pass only needs categorical habitat and water
 * masks. Keeping this shape separate avoids fabricating the many unrelated
 * DEM fields when a caller is interested in prop coordinates alone.
 */
export type VegetationPlacementTerrain = Pick<
  MountainDEMData,
  "width" | "height" | "biomeType"
> & Partial<Pick<
  MountainDEMData,
  | "elevation"
  | "slopeDeg"
  | "dxMeters"
  | "dyMeters"
  | "precipitationMmYr"
  | "runoffDepthMmYr"
  | "isOcean"
  | "isRiverChannel"
  | "visualWaterMask"
  | "visualWaterCoverage"
  | "wetlandPoolMask"
  | "wetlandPoolCoverage"
  | "siltDepth"
>>;

/** What placing props and building their stands read of the terrain. */
export type PropStandTerrain = VegetationPlacementTerrain & Partial<Pick<
  MountainDEMData,
  "hillshade" | "normalizedElevation" | "temperatureC"
>>;

/** Only the fields of PropStandTerrain, so a worker is not sent the rest of the terrain. */
export function propStandTerrain(dem: MountainDEMData): PropStandTerrain {
  return {
    width: dem.width,
    height: dem.height,
    dxMeters: dem.dxMeters,
    dyMeters: dem.dyMeters,
    biomeType: dem.biomeType,
    elevation: dem.elevation,
    slopeDeg: dem.slopeDeg,
    precipitationMmYr: dem.precipitationMmYr,
    runoffDepthMmYr: dem.runoffDepthMmYr,
    isOcean: dem.isOcean,
    isRiverChannel: dem.isRiverChannel,
    visualWaterMask: dem.visualWaterMask,
    visualWaterCoverage: dem.visualWaterCoverage,
    wetlandPoolMask: dem.wetlandPoolMask,
    wetlandPoolCoverage: dem.wetlandPoolCoverage,
    siltDepth: dem.siltDepth,
    hillshade: dem.hillshade,
    normalizedElevation: dem.normalizedElevation,
    temperatureC: dem.temperatureC,
  };
}

export type RasterPropBiomeSettings = Partial<Record<number, {
  /** Density of props outside the tree and shrub stands. */
  density?: number;
  /** Density of the trees drawn as forest stands. */
  treeDensity?: number;
  /** Density of the shrubs drawn as shrub stands. */
  shrubDensity?: number;
  clustering?: number;
  /** Stand tree foliage; also the accent trees inside shrub stands. */
  treeColor?: string;
  shrubColor?: string;
  /** Share of shrub-stand plants drawn as trees. */
  shrubTreeShare?: number;
}>>;

/** Biomes whose trees default to the biome's prop density, as before per-biome tree density. */
const DEFAULT_TREE_BIOMES: ReadonlySet<number> = new Set([2, 3, 4]);
/** Shrub density of biomes with shrub stands unless the inspector sets otherwise. */
const DEFAULT_SHRUB_DENSITY: Readonly<Record<number, number>> = { 17: 0.5 };

export function rasterPropSettingsForBiome(options: {
  rasterPropDensity?: number;
  rasterPropClustering?: number;
  rasterPropBiomeSettings?: RasterPropBiomeSettings;
  wetlandShrubDensity?: number;
} | undefined, biomeId: number) {
  const override = options?.rasterPropBiomeSettings?.[biomeId];
  const density = Math.max(0, override?.density ?? options?.rasterPropDensity ?? 0.42);
  // Wetland shrubs used to scale the wetland's prop density by a shrub
  // factor that saturated at 2; that product is the wetland's shrub density.
  const legacyShrubDensity = biomeId === 7
    ? density * clamp01(Math.max(0, options?.wetlandShrubDensity ?? 0.55) / 2)
    : DEFAULT_SHRUB_DENSITY[biomeId] ?? 0;
  return {
    density,
    treeDensity: Math.max(0, override?.treeDensity ?? (DEFAULT_TREE_BIOMES.has(biomeId) ? density : 0)),
    shrubDensity: Math.max(0, override?.shrubDensity ?? legacyShrubDensity),
    clustering: clamp01(override?.clustering ?? options?.rasterPropClustering ?? 0.65),
  };
}

/**
 * Stand look of one biome: colours and the share of trees among its shrubs.
 * Unset colours fall back to the forest palette. Only the wetland's shrub
 * stands carry trees unless a biome sets its own share.
 */
export function propStandStyleForBiome(
  forestSettings: Pick<
    ForestRenderSettings,
    "alpineCanopyColor" | "wetlandCanopyColor" | "wetlandShrubColor" | "standAccentTrees"
  >,
  biomeSettings: RasterPropBiomeSettings | undefined,
  biomeId: number,
): { tree: string; shrub: string; shrubTreeShare: number } {
  const override = biomeSettings?.[biomeId];
  return {
    shrubTreeShare: Math.max(0, override?.shrubTreeShare ?? (biomeId === 7 ? forestSettings.standAccentTrees : 0)),
    // Outside the forest biomes, trees default to the paler wetland tree
    // colour that the shrub stands' accent trees were tuned with.
    tree: override?.treeColor ??
      (DEFAULT_TREE_BIOMES.has(biomeId) ? forestSettings.alpineCanopyColor : forestSettings.wetlandCanopyColor),
    shrub: override?.shrubColor ?? forestSettings.wetlandShrubColor,
  };
}

export interface ForestClearing { u: number; v: number; radius: number }

/** The edge of a clearing winds in and out by a fifth of its radius. */
function inForestClearing({ u, v, radius }: ForestClearing, x: number, y: number): boolean {
  const angle = Math.atan2(y - v, x - u);
  const winding = 1 + 0.12 * Math.sin(3 * angle + 1.3) + 0.08 * Math.sin(7 * angle + 4.1);
  return Math.hypot(x - u, y - v) < radius * winding;
}

/**
 * Openings around houses, 0..1 over the map: 1 in the open, falling to 0 over
 * a short soft edge. Their outline winds, and neighbours run together.
 */
export function buildHouseClearings(clearings: readonly ForestClearing[], width: number, height: number): Float32Array {
  const open = new Float32Array(width * height);
  for (const { u, v, radius } of clearings) {
    const [cx, cy, reach] = [u * width, v * height, radius * width];
    const phase = (u * 531 + v * 917) * Math.PI;
    const outer = reach * 1.45;
    for (let y = Math.max(0, Math.floor(cy - outer)); y <= Math.min(height - 1, Math.ceil(cy + outer)); y++) {
      for (let x = Math.max(0, Math.floor(cx - outer)); x <= Math.min(width - 1, Math.ceil(cx + outer)); x++) {
        const angle = Math.atan2(y - cy, x - cx);
        const edge = reach * (1 + 0.14 * Math.sin(2 * angle + phase) + 0.09 * Math.sin(5 * angle + phase * 1.7));
        const value = 1 - smoothStep(edge * 0.88, edge * 1.12, Math.hypot(x - cx, y - cy));
        const index = y * width + x;
        if (value > open[index]) open[index] = value;
      }
    }
  }
  return open;
}

export interface VegetationPatternOptions extends DesertDuneOptions {
  preset?: VegetationPatternPreset;
  seed?: number;
  density?: number;
  patternScale?: number;
  swirlStrength?: number;
  terrainFollowing?: number;
  strokeLength?: number;
  strokeThickness?: number;
  strokeOpacity?: number;
  /** Density multiplier for terrain-following mountain side creases. */
  mountainSideRidgeDensity?: number;
  /** Thickness multiplier for the connected mountain crest outline. */
  mountainMainRidgeThickness?: number;
  /** Probability of seeded charcoal-style dry-ink skips. */
  drySkipProbability?: number;
  /** Probability that each water-sized flow mark introduces a real line gap. */
  lineInterruptionProbability?: number;
  motifDensity?: number;
  motifSize?: number;
  /** Density of the wetland shrubs that make up the wetland shrub stands. */
  wetlandShrubDensity?: number;
  /** 0 favours damp margins; 1 favours the driest wetland patches. */
  wetlandImagePropDrynessBias?: number;
  /** Generic grid-authored raster props, including biome-aware trees. */
  rasterPropAssets?: readonly VegetationRasterPropAsset[];
  /** Density of generic grid-authored raster props. */
  rasterPropDensity?: number;
  /** Density of terrain-led mountain foothill boulders. */
  mountainBoulderDensity?: number;
  /** Scale multiplier for mountain foothill boulder footprints. */
  mountainBoulderSize?: number;
  rasterPropBiomeSettings?: RasterPropBiomeSettings;
  /** Map pixels represented by one authored vegetation grid cell. */
  rasterPropCellSize?: number;
  /** Normalized forest prop size authored against the live preview map. */
  rasterPropScale?: number;
  /** 0 keeps props broadly distributed; 1 concentrates them into tight stands. */
  rasterPropClustering?: number;
  /** 0 keeps stands compact; 1 grows broad, populous vegetation stands. */
  rasterPropStandSize?: number;
  /** Open ground round a settlement: middle and radius as shares of the map width and height. */
  forestClearing?: ForestClearing;
  /** Openings in the woods around single houses. */
  houseClearings?: readonly ForestClearing[];
  treesFromAbove?: TreesFromAbove;
  /** Draws small earth cliffs where the ground breaks off (see terrainCliffs); a region map's follow its drawn rivers (see regionCliffs). */
  earthCliffs?: "town" | RegionCliffRivers;
  /** Pens of the hatching and ridges on a town map (see hillPenwork); "none" leaves them to the mountain linework. */
  hillPen?: HillPen | "none";
  /** Spatial scale of the seeded forest clearing/placement noise. */
  rasterPropPlacementNoiseScale?: number;
  /** Canvas forest appearance. Placement density remains governed by the raster-prop biome controls. */
  forestSettings?: Partial<ForestRenderSettings>;
  /** Scale forest ink, shadows, and texture marks with mapped export geometry. */
  forestRenderScale?: number;
  inkColor?: string;
  /** Ink for desert biomes (15, 16), a warm sepia that suits sand better than `inkColor`. */
  aridInkColor?: string;
  /** Subtle tonal lift around curl-field centres. */
  flowWashStrength?: number;
  /** Strength of the darker outer flow-wash colour stop. */
  flowWashDarkStrength?: number;
  /** Strength of the lighter centre flow-wash colour stop. */
  flowWashLightStrength?: number;
  /** Broad warm/cool variation in the vegetation wash. */
  flowWashNoiseStrength?: number;
  /** Spatial scale of the broad warm/cool variation. */
  flowWashNoiseScale?: number;
  /** Minimum water distance at which wetland dry patches may appear. */
  wetlandDryDistanceStart?: number;
  /** Water distance at which wetland dry patches use their full frequency. */
  wetlandDryDistanceEnd?: number;
  /** Spatial scale of wetland dry-patch noise. */
  wetlandDryNoiseScale?: number;
  /** Contrast of the wetland dry-patch classification. */
  wetlandDryNoiseStrength?: number;
  /** Draw generated streamlines as a debug overlay in the detail studio. */
  showFlowGuides?: boolean;
  /** Show the visible-water dryness field used by wetland image-prop placement. */
  showWetlandDrynessOverlay?: boolean;
  /** Show the terrain suitability field used by alpine forest prop placement. */
  showAlpineTreeSuitabilityOverlay?: boolean;
  /** Global visible-water distance field supplied by tiled exports. */
  waterDistanceOverride?: Float32Array;
  /** Directional grain-shadow strength for the final motif/line alpha. */
  motifShadowStrength?: number;
  /** Shadow displacement in source-map pixels before export scaling. */
  motifShadowDistance?: number;
  /** Grain spread around the displaced motif in source-map pixels. */
  motifShadowSoftness?: number;
  /** Strength of the shadow cast by bright flow-wash regions. */
  washShadowStrength?: number;
  /** Down-sun displacement of the flow-wash shadow in source-map pixels. */
  washShadowDistance?: number;
  /** Extra separation between the neutral wash and its shadow receiver. */
  washShadowGap?: number;
  /** Amount of shared grain modulation applied to the flow-wash shadow. */
  washShadowGrain?: number;
  motifAssets?: readonly VegetationMotifAsset[];
  /** Internal global pixel domain used by deterministic tiled rasterization. */
  coordinateOffsetX?: number;
  coordinateOffsetY?: number;
  coordinateStride?: number;
  coordinateHeight?: number;
  coordinateSourceWidth?: number;
  coordinateSourceHeight?: number;
  /** Unscaled pattern control used for world-space flow fields in exports. */
  coordinatePatternScale?: number;
  /**
   * Compute the wash background and the wash and motif shadows on the GPU
   * (WebGL2) when available. Default true; `?mountainGpu=cpu` turns it off.
   */
  gpuFields?: boolean;
}

export interface ResolvedVegetationPatternOptions {
  preset: VegetationPatternPreset;
  /** Procedural dunes for sand desert; see desertDunes.ts. */
  desertDunes: ResolvedDesertDuneOptions;
  seed: number;
  density: number;
  patternScale: number;
  swirlStrength: number;
  terrainFollowing: number;
  strokeLength: number;
  strokeThickness: number;
  strokeOpacity: number;
  mountainSideRidgeDensity: number;
  mountainMainRidgeThickness: number;
  drySkipProbability: number;
  lineInterruptionProbability: number;
  motifDensity: number;
  motifSize: number;
  wetlandShrubDensity: number;
  wetlandImagePropDrynessBias: number;
  rasterPropAssets: readonly VegetationRasterPropAsset[];
  rasterPropDensity: number;
  mountainBoulderDensity: number;
  mountainBoulderSize: number;
  rasterPropBiomeSettings: RasterPropBiomeSettings;
  rasterPropCellSize: number;
  rasterPropScale?: number;
  rasterPropClustering: number;
  rasterPropStandSize: number;
  forestClearing?: ForestClearing;
  /** Openings in the woods around single houses. */
  houseClearings?: readonly ForestClearing[];
  treesFromAbove?: TreesFromAbove;
  /** Draws small earth cliffs where the ground breaks off (see terrainCliffs); a region map's follow its drawn rivers (see regionCliffs). */
  earthCliffs?: "town" | RegionCliffRivers;
  /** Pens of the hatching and ridges on a town map (see hillPenwork); "none" leaves them to the mountain linework. */
  hillPen?: HillPen | "none";
  rasterPropPlacementNoiseScale: number;
  forestSettings: ForestRenderSettings;
  forestRenderScale: number;
  inkColor: string;
  flowWashStrength: number;
  flowWashNoiseStrength: number;
  flowWashNoiseScale: number;
  wetlandDryDistanceStart: number;
  wetlandDryDistanceEnd: number;
  wetlandDryNoiseScale: number;
  wetlandDryNoiseStrength: number;
  showFlowGuides: boolean;
  showWetlandDrynessOverlay: boolean;
  showAlpineTreeSuitabilityOverlay: boolean;
  waterDistanceOverride?: Float32Array;
  motifShadowStrength: number;
  motifShadowDistance: number;
  motifShadowSoftness: number;
  washShadowStrength: number;
  washShadowDistance: number;
  washShadowGap: number;
  washShadowGrain: number;
  motifAssets: readonly VegetationMotifAsset[];
  coordinateOffsetX: number;
  coordinateOffsetY: number;
  coordinateStride: number;
  coordinateHeight: number;
  coordinateSourceWidth: number;
  coordinateSourceHeight: number;
  coordinatePatternScale: number;
  gpuFields: boolean;
}

export interface VegetationOverlay {
  width: number;
  height: number;
  alpha: Uint8Array;
  /** Smooth 0..1 flow-centre tone used beneath the ink layer. */
  backgroundTone: Float32Array;
  /** Signed warm/cool wash variation with shared integrated texture grain. */
  backgroundNoise: Float32Array;
  /** 0..1 mottled dry classification for wetland biome pixels. */
  backgroundDryness: Float32Array;
  /** 0..1 visible-water distance gradient for wetland biome pixels. */
  wetlandDryness: Float32Array;
  /** Current distance-based shrub habitat fit before colony/footprint checks. */
  wetlandImagePropHabitat: Float32Array;
  /** Directional shadow cast by bright flow-wash regions. */
  washShadowAlpha: Uint8Array;
  /** Directionally displaced, grain-modulated motif/guide shadow alpha. */
  shadowAlpha: Uint8Array;
  /** Optional visible debug overlay for the generated vegetation streamlines. */
  flowGuideAlpha: Uint8Array;
  /** RGBA pixels for generic raster props, composited as the topmost prop layer. */
  rasterPropRGBA: Uint8ClampedArray;
  /** Charcoal alpha for vector props that share the topmost prop layer. */
  rasterPropCharcoalAlpha: Uint8Array;
  /** Reserved shadow coverage buffer for generic raster props. */
  rasterPropShadowAlpha: Uint8Array;
  /**
   * Share (0..255) of each raster prop pixel that comes from forest stands.
   * Stands are already lit per tree, so the map's per-pixel terrain shade
   * skips this share.
   */
  rasterPropStandShare?: Uint8Array;
  /**
   * Coverage (0..255) of forest stands: their area and crowns. The map
   * shows its ground colours without linework there, under the stand wash
   * and ink, so no mountain or other lines run through a stand.
   */
  rasterPropStandCover?: Uint8Array;
  /**
   * Forest stand wash: its paint colour, alpha = how much of it to mix in.
   * The compositor mixes it into the ground as paint, under the stand ink.
   */
  rasterPropStandWash?: Uint8ClampedArray;
}

/**
 * Reusable buffers for the vegetation overlay pipeline.
 *
 * The interactive preview changes presentation controls much more often than
 * it changes the DEM or the flow pattern. Keep the expensive pixel fields
 * (flow wash and directional shadows) separate from the cheap compositor so
 * a stroke/guide/shadow adjustment does not evaluate every simplex sample
 * again. The owning mountain render cache controls the lifetime of this
 * object; one-shot callers simply omit it.
 */
export interface VegetationOverlayStageCache {
  clipKey?: string;
  clip?: Uint8Array;
  inkKey?: string;
  alpha?: Uint8Array;
  backgroundKey?: string;
  backgroundWaterDistance?: Float32Array;
  background?: {
    tone: Float32Array;
    noise: Float32Array;
    dryness: Float32Array;
    /** Continuous 0..1 visible-water distance gradient. */
    wetlandDryness: Float32Array;
    /** Current distance-based shrub habitat fit before colony/footprint checks. */
    wetlandImagePropHabitat: Float32Array;
  };
  washShadowCoverageKey?: string;
  washShadowCoverage?: Float32Array;
  washShadowKey?: string;
  washShadowAlpha?: Uint8Array;
  shadowCoverageKey?: string;
  shadowCoverage?: Float32Array;
  shadowKey?: string;
  shadowAlpha?: Uint8Array;
  guideKey?: string;
  flowGuideAlpha?: Uint8Array;
  rasterPropKey?: string;
  rasterPropRGBA?: Uint8ClampedArray;
  rasterPropCharcoalAlpha?: Uint8Array;
  rasterPropShadowAlpha?: Uint8Array;
  rasterPropStandShare?: Uint8Array;
  rasterPropStandCover?: Uint8Array;
  rasterPropStandWash?: Uint8ClampedArray;
}

const BIOME_SUITABILITY: Readonly<Record<number, number>> = {
  2: 0.65,
  4: 0.7,
  5: 0.8,
  7: 1,
  15: 0.3,
  16: 0.25,
  17: 0.55,
  18: 0.85,
  19: 0.95,
  20: 0.85,
};

type VegetationMotifPercentages = Readonly<
  Record<VegetationMotifFamily, number>
>;

/**
 * Percentage chance for each motif family when the adaptive preset is active.
 *
 * Keep each biome's values at a total of 100. Values are normalized if they
 * do not total 100, so temporarily editing one value remains safe.
 *
 * Mountain biome IDs:
 * 2 = Alpine Tundra & Meadow
 * 4 = Montane Broadleaf Woodland
 * 5 = Riparian Canyon & Shrubland
 * 7 = Valley Floodplain & Wetland
 * 15 = Sand Desert & Dunes
 * 16 = Rocky Desert & Hamada
 * 17 = Dry Steppe
 * 18 = Grassland & Prairie
 * 19 = Desert Oasis
 * 20 = Montane Meadow
 */
export const BIOME_MOTIF_PERCENTAGES: Readonly<
  Record<number, VegetationMotifPercentages>
> = {
  2: { grass: 67, reeds: 0, shrub: 11, universal: 22, arid: 0 },
  4: { grass: 30, reeds: 0, shrub: 48, universal: 22, arid: 0 },
  5: { grass: 25, reeds: 0, shrub: 53, universal: 22, arid: 0 },
  7: { grass: 0, reeds: 0, shrub: 80, universal: 20, arid: 0 },
  // Deserts use the sparse arid marks instead of grass and shrubs.
  15: { grass: 0, reeds: 0, shrub: 0, universal: 0, arid: 100 },
  16: { grass: 0, reeds: 0, shrub: 0, universal: 0, arid: 100 },
  17: { grass: 70, reeds: 0, shrub: 20, universal: 10, arid: 0 },
  18: { grass: 85, reeds: 0, shrub: 5, universal: 10, arid: 0 },
  19: { grass: 15, reeds: 0, shrub: 65, universal: 20, arid: 0 },
  20: { grass: 75, reeds: 0, shrub: 8, universal: 17, arid: 0 },
};

/**
 * Biomes whose flow lines draw grass (the grass, reed, shrub and universal
 * marks): their borders are inked with those marks too. Deserts use arid marks
 * and are left out.
 */
export const GRASS_GROUND_BIOME_IDS: ReadonlySet<number> = new Set(
  Object.entries(BIOME_MOTIF_PERCENTAGES)
    .filter(([, mix]) => mix.grass + mix.reeds + mix.shrub + mix.universal > 0)
    .map(([biomeId]) => Number(biomeId)),
);

export function resolveVegetationPatternOptions(
  options: VegetationPatternOptions | undefined,
): ResolvedVegetationPatternOptions {
  return {
    preset: options?.preset ?? "adaptive",
    desertDunes: resolveDesertDuneOptions(options),
    seed: Math.round(options?.seed ?? 23817),
    // Inspector values may be typed beyond their slider range, so only the
    // floors that keep each setting meaningful are enforced here.
    density: Math.max(0, options?.density ?? 1),
    patternScale: Math.max(MIN_POSITIVE_SCALE, options?.patternScale ?? 1),
    swirlStrength: clamp01(options?.swirlStrength ?? 0.65),
    terrainFollowing: clamp01(options?.terrainFollowing ?? 0.35),
    strokeLength: Math.max(MIN_POSITIVE_SCALE, options?.strokeLength ?? 1),
    strokeThickness: Math.max(MIN_POSITIVE_SCALE, options?.strokeThickness ?? 1),
    strokeOpacity: clamp01(options?.strokeOpacity ?? 0.72),
    mountainSideRidgeDensity: Math.max(0, options?.mountainSideRidgeDensity ?? 1),
    mountainMainRidgeThickness: Math.max(MIN_POSITIVE_SCALE, options?.mountainMainRidgeThickness ?? 0.75),
    drySkipProbability: clamp01(options?.drySkipProbability ?? 0.05),
    lineInterruptionProbability: clamp01(
      options?.lineInterruptionProbability ?? 0.3,
    ),
    motifDensity: Math.max(0, options?.motifDensity ?? 0.8),
    motifSize: Math.max(MIN_POSITIVE_SCALE, options?.motifSize ?? 1),
    wetlandShrubDensity: Math.max(0, options?.wetlandShrubDensity ?? 0.55),
    wetlandImagePropDrynessBias: clamp01(
      options?.wetlandImagePropDrynessBias ?? 0.65,
    ),
    rasterPropAssets: options?.rasterPropAssets ?? [],
    rasterPropBiomeSettings: options?.rasterPropBiomeSettings ?? {},
    rasterPropDensity: Math.max(0, options?.rasterPropDensity ?? 0.42),
    mountainBoulderDensity: Math.max(
      0,
      options?.mountainBoulderDensity ?? options?.rasterPropDensity ?? 0.42,
    ),
    mountainBoulderSize: Math.max(MIN_POSITIVE_SCALE, options?.mountainBoulderSize ?? 1),
    rasterPropCellSize: Math.max(
      4,
      Math.min(256, options?.rasterPropCellSize ?? 16),
    ),
    rasterPropScale:
      options?.rasterPropScale === undefined
        ? undefined
        : Math.max(MIN_POSITIVE_SCALE, options.rasterPropScale),
    rasterPropClustering: clamp01(options?.rasterPropClustering ?? 0.65),
    rasterPropStandSize: clamp01(options?.rasterPropStandSize ?? 0.5),
    forestClearing: options?.forestClearing,
    houseClearings: options?.houseClearings,
    treesFromAbove: options?.treesFromAbove,
    earthCliffs: options?.earthCliffs,
    hillPen: options?.hillPen,
    rasterPropPlacementNoiseScale: Math.max(MIN_POSITIVE_SCALE, options?.rasterPropPlacementNoiseScale ?? 1),
    forestSettings: { ...DEFAULT_FOREST_RENDER_SETTINGS, ...options?.forestSettings },
    forestRenderScale: Math.max(0.25, Math.min(128, options?.forestRenderScale ?? 1)),
    inkColor: options?.inkColor ?? "#2f4a2d",
    flowWashStrength: clamp01(options?.flowWashStrength ?? 0.24),
    flowWashNoiseStrength: clamp01(options?.flowWashNoiseStrength ?? 0.45),
    flowWashNoiseScale: Math.max(MIN_POSITIVE_SCALE, options?.flowWashNoiseScale ?? 1),
    wetlandDryDistanceStart: Math.max(0, options?.wetlandDryDistanceStart ?? 8),
    wetlandDryDistanceEnd: Math.max(1, options?.wetlandDryDistanceEnd ?? 32),
    wetlandDryNoiseScale: Math.max(MIN_POSITIVE_SCALE, options?.wetlandDryNoiseScale ?? 1.4),
    wetlandDryNoiseStrength: clamp01(options?.wetlandDryNoiseStrength ?? 0.9),
    showFlowGuides: options?.showFlowGuides ?? false,
    showWetlandDrynessOverlay: options?.showWetlandDrynessOverlay ?? false,
    showAlpineTreeSuitabilityOverlay:
      options?.showAlpineTreeSuitabilityOverlay ?? false,
    waterDistanceOverride: options?.waterDistanceOverride,
    motifShadowStrength: clamp01(options?.motifShadowStrength ?? 0.2),
    motifShadowDistance: Math.max(0, options?.motifShadowDistance ?? 2.2),
    motifShadowSoftness: Math.max(0, options?.motifShadowSoftness ?? 1.1),
    washShadowStrength: clamp01(options?.washShadowStrength ?? 0.2),
    washShadowDistance: Math.max(0, options?.washShadowDistance ?? 2.2),
    washShadowGap: Math.max(0, options?.washShadowGap ?? 1),
    washShadowGrain: clamp01(options?.washShadowGrain ?? 1),
    motifAssets: options?.motifAssets ?? [],
    coordinateOffsetX: Math.round(options?.coordinateOffsetX ?? 0),
    coordinateOffsetY: Math.round(options?.coordinateOffsetY ?? 0),
    coordinateStride: Math.max(1, Math.round(options?.coordinateStride ?? 1)),
    coordinateHeight: Math.max(1, Math.round(options?.coordinateHeight ?? 1)),
    coordinateSourceWidth: Math.max(
      1,
      Math.round(options?.coordinateSourceWidth ?? 1),
    ),
    coordinateSourceHeight: Math.max(
      1,
      Math.round(options?.coordinateSourceHeight ?? 1),
    ),
    coordinatePatternScale: Math.max(
      0.5,
      Math.min(
        2,
        options?.coordinatePatternScale ?? options?.patternScale ?? 1,
      ),
    ),
    gpuFields: options?.gpuFields ?? true,
  };
}

function biomeAt(dem: VegetationPlacementTerrain, x: number, y: number): number {
  const ix = Math.max(0, Math.min(dem.width - 1, Math.round(x)));
  const iy = Math.max(0, Math.min(dem.height - 1, Math.round(y)));
  return dem.biomeType[iy * dem.width + ix];
}

/**
 * Biome lookup with the borders warped by noise across a band about `blend`
 * pixels wide, so neighbouring biomes reach into each other in tongues and
 * islands instead of meeting on the biome map's line. Each point still has
 * one biome, so two biomes' plants never grow over each other. The warp
 * depends only on `seed`, so every biome's pass sees the same borders.
 */
/** A biome lookup, with the warp it applies (for the GPU candidate pass). */
type BiomeLookup = ((x: number, y: number) => number) & { blend: number; seed: number };

function blendedBiomeLookup(
  dem: VegetationPlacementTerrain,
  blend: number,
  seed: number,
): BiomeLookup {
  if (!(blend > 0)) return Object.assign((x: number, y: number) => biomeAt(dem, x, y), { blend: 0, seed });
  const warpX = new SimplexNoise(seed ^ 0x3b1e5a7d);
  const warpY = new SimplexNoise(seed ^ 0x6c0f92e1);
  // Three octaves: broad tongues with smaller fingers and detached islands.
  return Object.assign((x: number, y: number) => biomeAt(
    dem,
    x + warpX.fbm(x / blend, y / blend, 3, 2, 0.5) * blend * 1.2,
    y + warpY.fbm(x / blend, y / blend, 3, 2, 0.5) * blend * 1.2,
  ), { blend, seed });
}

/**
 * Share of plants left off river silt at full depth. Silted old channels are
 * bare sediment (the flow ink keeps out of them entirely); a few plants still
 * take root there.
 */
const SILT_PLANT_THINNING = 0.75;

/** River silt cover at a point, 0..1, as the map paints it. */
function siltCoverAt(dem: Pick<VegetationPlacementTerrain, "width" | "height" | "siltDepth">, x: number, y: number): number {
  if (!dem.siltDepth) return 0;
  const ix = Math.max(0, Math.min(dem.width - 1, Math.round(x)));
  const iy = Math.max(0, Math.min(dem.height - 1, Math.round(y)));
  return riverSiltCoverage(dem.siltDepth[iy * dem.width + ix] ?? 0, DEFAULT_SILT_LAYERS);
}

function isWaterAt(dem: VegetationPlacementTerrain, x: number, y: number): boolean {
  const ix = Math.max(0, Math.min(dem.width - 1, Math.round(x)));
  const iy = Math.max(0, Math.min(dem.height - 1, Math.round(y)));
  const index = iy * dem.width + ix;
  return Boolean(
    dem.isOcean?.[index] === 1 ||
    dem.isRiverChannel?.[index] === 1 ||
    dem.visualWaterMask?.[index] === 1 ||
    (dem.visualWaterCoverage?.[index] ?? 0) > 0.1 ||
    dem.wetlandPoolMask?.[index] === 1 ||
    (dem.wetlandPoolCoverage?.[index] ?? 0) > 0.1,
  );
}

function slopeSuitability(biomeId: number, slopeDeg: number): number {
  const fadeStart = biomeId === 7 ? 4 : biomeId === 5 ? 16 : 18;
  const fadeEnd = biomeId === 7 ? 14 : biomeId === 5 ? 36 : 40;
  return 1 - clamp01((slopeDeg - fadeStart) / Math.max(1, fadeEnd - fadeStart));
}

function sampleVegetationSuitabilityDirect(
  dem: MountainDEMData,
  x: number,
  y: number,
  densityNoise: SimplexNoise,
  options: ResolvedVegetationPatternOptions,
): number {
  if (
    x < 1 ||
    y < 1 ||
    x >= dem.width - 1 ||
    y >= dem.height - 1 ||
    isWaterAt(dem, x, y)
  )
    return 0;
  const biomeId = biomeAt(dem, x, y);
  const biomeWeight = BIOME_SUITABILITY[biomeId] ?? 0;
  if (biomeWeight <= 0) return 0;
  const slope = sampleScalarField(dem.slopeDeg, dem.width, dem.height, x, y);
  const slopeWeight = slopeSuitability(biomeId, slope);
  if (slopeWeight <= 0) return 0;

  const minDomainKm = Math.max(
    1,
    Math.min(dem.domainWidthKm, dem.domainHeightKm),
  );
  const worldX = (x / Math.max(1, dem.width - 1)) * dem.domainWidthKm;
  const worldY = (y / Math.max(1, dem.height - 1)) * dem.domainHeightKm;
  const macroScaleKm =
    Math.max(0.8, minDomainKm * 0.085) / options.patternScale;
  const warp = densityNoise.domainWarp(
    worldX / macroScaleKm,
    worldY / macroScaleKm,
    0.48,
  );
  const macro = clamp01(
    0.5 + densityNoise.fbm(warp.x, warp.y, 4, 2.03, 0.52) * 0.5,
  );
  const concentration = 0.3 + 0.7 * (macro * macro * (3 - 2 * macro));
  const precipitation = sampleScalarField(
    dem.precipitationMmYr,
    dem.width,
    dem.height,
    x,
    y,
  );
  const moisture = 0.78 + 0.22 * clamp01((precipitation - 350) / 1450);
  return clamp01(biomeWeight * slopeWeight * concentration * moisture);
}

/**
 * A two-pixel procedural grid is safe in homogeneous terrain, but categorical
 * biome and water masks must never be interpolated across their boundary. Keep
 * those boundary samples analytic so a streamline cannot step from eligible
 * wetland/grass into an excluded biome between cached grid points.
 */
function isNearVegetationMaterialBoundary(
  dem: MountainDEMData,
  x: number,
  y: number,
  radius = 2,
  boundary?: Uint8Array,
): boolean {
  const centreX = Math.max(0, Math.min(dem.width - 1, Math.round(x)));
  const centreY = Math.max(0, Math.min(dem.height - 1, Math.round(y)));
  if (boundary) return boundary[centreY * dem.width + centreX] !== 0;
  if (isWaterAt(dem, x, y)) return true;
  const centreBiome = dem.biomeType[centreY * dem.width + centreX];
  const minX = Math.max(0, centreX - radius);
  const maxX = Math.min(dem.width - 1, centreX + radius);
  const minY = Math.max(0, centreY - radius);
  const maxY = Math.min(dem.height - 1, centreY + radius);
  for (let sampleY = minY; sampleY <= maxY; sampleY++) {
    for (let sampleX = minX; sampleX <= maxX; sampleX++) {
      const index = sampleY * dem.width + sampleX;
      if (dem.biomeType[index] !== centreBiome || isWaterAt(dem, sampleX, sampleY)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Build the categorical fallback region once instead of scanning a 5x5
 * neighbourhood for every suitability and direction sample. A cell is a
 * boundary when its material changes across a four-neighbour edge; two
 * separable dilations reproduce the old Chebyshev-radius-two guard.
 */
function buildVegetationMaterialBoundary(dem: MountainDEMData): Uint8Array {
  const { width, height } = dem;
  const total = width * height;
  const edge = new Uint8Array(total);
  const waterAtIndex = (index: number): boolean => Boolean(
    dem.isOcean?.[index] === 1 ||
    dem.isRiverChannel?.[index] === 1 ||
    dem.visualWaterMask?.[index] === 1 ||
    (dem.visualWaterCoverage?.[index] ?? 0) > 0.1 ||
    dem.wetlandPoolMask?.[index] === 1 ||
    (dem.wetlandPoolCoverage?.[index] ?? 0) > 0.1,
  );
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const index = row + x;
      const water = waterAtIndex(index);
      const biome = dem.biomeType[index];
      let changed = water;
      if (!changed && x > 0) {
        const neighbour = index - 1;
        changed = waterAtIndex(neighbour) || dem.biomeType[neighbour] !== biome;
      }
      if (!changed && x + 1 < width) {
        const neighbour = index + 1;
        changed = waterAtIndex(neighbour) || dem.biomeType[neighbour] !== biome;
      }
      if (!changed && y > 0) {
        const neighbour = index - width;
        changed = waterAtIndex(neighbour) || dem.biomeType[neighbour] !== biome;
      }
      if (!changed && y + 1 < height) {
        const neighbour = index + width;
        changed = waterAtIndex(neighbour) || dem.biomeType[neighbour] !== biome;
      }
      edge[index] = changed ? 1 : 0;
    }
  }

  const horizontal = new Uint8Array(total);
  const radius = 2;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let count = 0;
    for (let x = 0; x < width; x++) {
      count += edge[row + x];
      if (x > radius) count -= edge[row + x - radius - 1];
      horizontal[row + x] = count > 0 ? 1 : 0;
    }
  }
  const boundary = new Uint8Array(total);
  for (let x = 0; x < width; x++) {
    let count = 0;
    for (let y = 0; y < height; y++) {
      const index = y * width + x;
      count += horizontal[index];
      if (y > radius) count -= horizontal[(y - radius - 1) * width + x];
      boundary[index] = count > 0 ? 1 : 0;
    }
  }
  return boundary;
}

type VegetationCachedFieldPopulate = (
  gridX: number,
  gridY: number,
  index: number,
) => number;

function ensureCachedVegetationFieldValue(
  cache: VegetationFlowCache,
  values: Float32Array,
  ready: Uint8Array,
  gx: number,
  gy: number,
  populate: VegetationCachedFieldPopulate,
): number {
  const index = gy * cache.width + gx;
  if (ready[index] === 0) {
    values[index] = populate(
      Math.max(0, Math.min(cache.sourceWidth - 1,
        (cache.gridOriginX + gx) * cache.stride - cache.originX)),
      Math.max(0, Math.min(cache.sourceHeight - 1,
        (cache.gridOriginY + gy) * cache.stride - cache.originY)),
      index,
    );
    ready[index] = 1;
  }
  return values[index];
}

function sampleCachedVegetationField(
  cache: VegetationFlowCache,
  values: Float32Array,
  ready: Uint8Array,
  x: number,
  y: number,
  populate: VegetationCachedFieldPopulate,
  lookup?: VegetationCachedFieldLookup,
): number {
  if (
    lookup &&
    Number.isInteger(x) &&
    Number.isInteger(y) &&
    x >= 0 &&
    x < lookup.x0.length &&
    y >= 0 &&
    y < lookup.y0.length
  ) {
    const x0 = lookup.x0[x];
    const x1 = lookup.x1[x];
    const y0 = lookup.y0[y];
    const y1 = lookup.y1[y];
    const tx = lookup.tx[x];
    const ty = lookup.ty[y];
    const top = ensureCachedVegetationFieldValue(cache, values, ready, x0, y0, populate) * (1 - tx)
      + ensureCachedVegetationFieldValue(cache, values, ready, x1, y0, populate) * tx;
    const bottom = ensureCachedVegetationFieldValue(cache, values, ready, x0, y1, populate) * (1 - tx)
      + ensureCachedVegetationFieldValue(cache, values, ready, x1, y1, populate) * tx;
    return top * (1 - ty) + bottom * ty;
  }
  const maxX = cache.width - 1;
  const maxY = cache.height - 1;
  const worldGridX = (x + cache.originX) / cache.stride;
  const worldGridY = (y + cache.originY) / cache.stride;
  const gridX = Math.max(0, Math.min(maxX, worldGridX - cache.gridOriginX));
  const gridY = Math.max(0, Math.min(maxY, worldGridY - cache.gridOriginY));
  const x0 = Math.floor(gridX);
  const y0 = Math.floor(gridY);
  const x1 = Math.min(maxX, x0 + 1);
  const y1 = Math.min(maxY, y0 + 1);
  const tx = gridX - x0;
  const ty = gridY - y0;
  const top = ensureCachedVegetationFieldValue(cache, values, ready, x0, y0, populate) * (1 - tx)
    + ensureCachedVegetationFieldValue(cache, values, ready, x1, y0, populate) * tx;
  const bottom = ensureCachedVegetationFieldValue(cache, values, ready, x0, y1, populate) * (1 - tx)
    + ensureCachedVegetationFieldValue(cache, values, ready, x1, y1, populate) * tx;
  return top * (1 - ty) + bottom * ty;
}

export function sampleVegetationSuitabilityAt(
  dem: MountainDEMData,
  x: number,
  y: number,
  densityNoise: SimplexNoise,
  options: ResolvedVegetationPatternOptions,
  sampling?: VegetationFlowSampling,
): number {
  const cache = sampling?.flowCache;
  if (!cache) {
    return sampleVegetationSuitabilityDirect(dem, x, y, densityNoise, options);
  }
  if (isNearVegetationMaterialBoundary(dem, x, y, 2, sampling?.materialBoundary)) {
    return sampleVegetationSuitabilityDirect(dem, x, y, densityNoise, options);
  }
  const cached = sampleCachedVegetationField(
    cache,
    cache.suitability,
    cache.suitabilityReady,
    x,
    y,
    sampling.suitabilityPopulate ?? ((gridX, gridY) => sampleVegetationSuitabilityDirect(
      dem,
      gridX,
      gridY,
      densityNoise,
      options,
    )),
    sampling.cachedFieldLookup,
  );
  // Streamline seeds stop at a narrow suitability threshold. Re-evaluate
  // those few ambiguous cells analytically so coarse interpolation cannot
  // move a path across the boundary.
  return Math.abs(cached - 0.12) <= 0.03
    ? sampleVegetationSuitabilityDirect(dem, x, y, densityNoise, options)
    : cached;
}

function alignDirection(
  direction: { x: number; y: number },
  reference: { x: number; y: number },
): { x: number; y: number } {
  return direction.x * reference.x + direction.y * reference.y < 0
    ? { x: -direction.x, y: -direction.y }
    : direction;
}

function sampleVegetationDirectionAtWithSampling(
  dem: MountainDEMData,
  waterDistance: Float32Array,
  flowNoise: SimplexNoise,
  x: number,
  y: number,
  options: ResolvedVegetationPatternOptions,
  sampling?: VegetationFlowSampling,
): { x: number; y: number; valid: boolean } {
  const epsilon = 1.4;
  const waterClearance = sampleScalarField(
    waterDistance,
    dem.width,
    dem.height,
    x,
    y,
  );
  const useDirectPotential = waterClearance < 4
    || isNearVegetationMaterialBoundary(dem, x, y, 2, sampling?.materialBoundary)
    || x < 4 || y < 4 || x > dem.width - 5 || y > dem.height - 5;
  const gradientX = useDirectPotential
    ? flowPotentialAtDirect(dem, flowNoise, x + epsilon, y, options, sampling) -
      flowPotentialAtDirect(dem, flowNoise, x - epsilon, y, options, sampling)
    : flowPotentialAt(dem, flowNoise, x + epsilon, y, options, sampling) -
      flowPotentialAt(dem, flowNoise, x - epsilon, y, options, sampling);
  const gradientY = useDirectPotential
    ? flowPotentialAtDirect(dem, flowNoise, x, y + epsilon, options, sampling) -
      flowPotentialAtDirect(dem, flowNoise, x, y - epsilon, options, sampling)
    : flowPotentialAt(dem, flowNoise, x, y + epsilon, options, sampling) -
      flowPotentialAt(dem, flowNoise, x, y - epsilon, options, sampling);
  const curlLength = Math.hypot(gradientX, gradientY);
  let curl =
    curlLength > 1e-5
      ? { x: -gradientY / curlLength, y: gradientX / curlLength }
      : { x: 1, y: 0 };

  const terrain = getContourTangentAt(
    dem.elevation,
    dem.width,
    dem.height,
    x,
    y,
  );
  const water = getContourTangentAt(waterDistance, dem.width, dem.height, x, y);
  if (terrain.valid) {
    const aligned = alignDirection({ x: terrain.tx, y: terrain.ty }, curl);
    terrain.tx = aligned.x;
    terrain.ty = aligned.y;
  }
  if (water.valid) {
    const aligned = alignDirection({ x: water.tx, y: water.ty }, curl);
    water.tx = aligned.x;
    water.ty = aligned.y;
  }

  const curlWeight = 0.35 + options.swirlStrength * 0.65;
  const terrainWeight = terrain.valid ? options.terrainFollowing * 0.85 : 0;
  const waterWeight = water.valid
    ? (1 - clamp01((waterClearance - 3) / 25)) * 0.55
    : 0;
  curl = {
    x:
      curl.x * curlWeight + terrain.tx * terrainWeight + water.tx * waterWeight,
    y:
      curl.y * curlWeight + terrain.ty * terrainWeight + water.ty * waterWeight,
  };
  const length = Math.hypot(curl.x, curl.y);
  return length < 1e-5
    ? { x: 1, y: 0, valid: false }
    : { x: curl.x / length, y: curl.y / length, valid: true };
}

export function sampleVegetationDirectionAt(
  dem: MountainDEMData,
  waterDistance: Float32Array,
  flowNoise: SimplexNoise,
  x: number,
  y: number,
  options: ResolvedVegetationPatternOptions,
): { x: number; y: number; valid: boolean } {
  return sampleVegetationDirectionAtWithSampling(
    dem,
    waterDistance,
    flowNoise,
    x,
    y,
    options,
  );
}

function createLandMask(dem: MountainDEMData): Uint8Array {
  const mask = new Uint8Array(dem.width * dem.height);
  for (let index = 0; index < mask.length; index++) {
    const water =
      dem.isOcean?.[index] === 1 ||
      dem.isRiverChannel?.[index] === 1 ||
      (dem.visualWaterCoverage?.[index] ?? dem.visualWaterMask?.[index] ?? 0) >
        0.1 ||
      (dem.wetlandPoolCoverage?.[index] ?? dem.wetlandPoolMask?.[index] ?? 0) >
        0.1;
    mask[index] = water ? 0 : 1;
  }
  return mask;
}

/** Distance from each dry cell to the nearest final visual-water cell. */
export function buildVegetationWaterDistance(
  dem: MountainDEMData,
  profiler?: MountainProfiler,
): Float32Array {
  const maskStop = profiler?.begin("vegetation water land mask");
  const landMask = createLandMask(dem);
  maskStop?.();
  const distanceStop = profiler?.begin("vegetation water distance transform");
  const distance = buildDistanceField(landMask, dem.width, dem.height);
  distanceStop?.();
  return distance;
}

/** Distance to water that is actually visible on the rendered map. Internal
 * sub-threshold drainage channels must not make the entire wetland read as a
 * shoreline habitat for raster props. */
export function buildWetlandImageWaterDistance(
  dem: VegetationPlacementTerrain,
  profiler?: MountainProfiler,
): Float32Array {
  const landMask = new Uint8Array(dem.width * dem.height);
  const maskStop = profiler?.begin("vegetation wetland image land mask");
  const { isOcean, visualWaterMask, visualWaterCoverage, wetlandPoolMask, wetlandPoolCoverage } = dem;
  // Routed channels count only where no drawn-water classification exists.
  const isRiverChannel = visualWaterCoverage || visualWaterMask ? undefined : dem.isRiverChannel;
  for (let index = 0; index < landMask.length; index++) {
    landMask[index] =
      (isOcean !== undefined && isOcean[index] === 1) ||
      (visualWaterMask !== undefined && visualWaterMask[index] === 1) ||
      (visualWaterCoverage !== undefined && visualWaterCoverage[index] > 0.1) ||
      (wetlandPoolMask !== undefined && wetlandPoolMask[index] === 1) ||
      (wetlandPoolCoverage !== undefined && wetlandPoolCoverage[index] > 0.1) ||
      (isRiverChannel !== undefined && isRiverChannel[index] === 1)
        ? 0
        : 1;
  }
  maskStop?.();
  const distanceStop = profiler?.begin(
    "vegetation wetland image distance transform",
  );
  const distance = buildDistanceField(landMask, dem.width, dem.height);
  distanceStop?.();
  return distance;
}

interface SourceCoordinate {
  x: number;
  y: number;
}

interface VegetationCachedFieldLookup {
  x0: Int32Array;
  x1: Int32Array;
  tx: Float64Array;
  y0: Int32Array;
  y1: Int32Array;
  ty: Float64Array;
}

interface VegetationFlowSampling {
  outputWidth: number;
  outputHeight: number;
  sourceWidth: number;
  sourceHeight: number;
  outputXDenominator: number;
  outputYDenominator: number;
  sourceXRange: number;
  sourceYRange: number;
  flowScale: number;
  swirlScale: number;
  cellSize: number;
  washNoiseScale: number;
  dryPatchScale: number;
  grainStride: number;
  /**
   * Affine source-domain coordinates for integer raster cells. The flow
   * integrator still uses sourceCoordinateAt for fractional path samples, but
   * the large wash/shadow raster passes can reuse these values without
   * repeating clamp, offset, and division work for every channel.
   */
  sourceXByPixel: Float64Array;
  sourceYByPixel: Float64Array;
  materialBoundary?: Uint8Array;
  /** Optional lazily populated two-pixel samples for safe field consumers. */
  flowCache?: VegetationFlowCache;
  /** Reused cache-population callbacks for broad raster passes. */
  potentialPopulate?: (gridX: number, gridY: number) => number;
  suitabilityPopulate?: (gridX: number, gridY: number) => number;
  /** Integer output-cell interpolation indices for broad raster passes. */
  cachedFieldLookup?: VegetationCachedFieldLookup;
}

export interface VegetationFlowCache {
  stride: number;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  /** Integer world-coordinate origin of the local DEM. */
  originX: number;
  originY: number;
  /** World grid coordinate represented by local cache cell zero. */
  gridOriginX: number;
  gridOriginY: number;
  potential: Float32Array;
  potentialReady: Uint8Array;
  suitability: Float32Array;
  suitabilityReady: Uint8Array;
  materialBoundary: Uint8Array;
}

/** The two-pixel world grid a flow cache samples, for a DEM at this origin. */
function vegetationFlowCacheGrid(
  dem: Pick<MountainDEMData, "width" | "height">,
  originX: number,
  originY: number,
) {
  const stride = 2;
  const resolvedOriginX = Math.round(originX);
  const resolvedOriginY = Math.round(originY);
  const gridOriginX = Math.floor(resolvedOriginX / stride);
  const gridOriginY = Math.floor(resolvedOriginY / stride);
  const gridEndX = Math.floor((resolvedOriginX + Math.max(0, dem.width - 1)) / stride);
  const gridEndY = Math.floor((resolvedOriginY + Math.max(0, dem.height - 1)) / stride);
  return {
    stride,
    originX: resolvedOriginX,
    originY: resolvedOriginY,
    gridOriginX,
    gridOriginY,
    width: Math.max(1, gridEndX - gridOriginX + 1),
    height: Math.max(1, gridEndY - gridOriginY + 1),
  };
}

function createVegetationFlowCache(
  dem: MountainDEMData,
  originX = 0,
  originY = 0,
  materialBoundary = buildVegetationMaterialBoundary(dem),
): VegetationFlowCache {
  const grid = vegetationFlowCacheGrid(dem, originX, originY);
  const total = grid.width * grid.height;
  return {
    ...grid,
    sourceWidth: dem.width,
    sourceHeight: dem.height,
    potential: new Float32Array(total),
    potentialReady: new Uint8Array(total),
    suitability: new Float32Array(total),
    suitabilityReady: new Uint8Array(total),
    materialBoundary,
  };
}

function createVegetationCachedFieldLookup(
  cache: VegetationFlowCache,
  width: number,
  height: number,
): VegetationCachedFieldLookup {
  const x0 = new Int32Array(width);
  const x1 = new Int32Array(width);
  const tx = new Float64Array(width);
  const y0 = new Int32Array(height);
  const y1 = new Int32Array(height);
  const ty = new Float64Array(height);
  const maxX = cache.width - 1;
  const maxY = cache.height - 1;
  for (let x = 0; x < width; x++) {
    const grid = Math.max(
      0,
      Math.min(maxX, (x + cache.originX) / cache.stride - cache.gridOriginX),
    );
    const lower = Math.floor(grid);
    x0[x] = lower;
    x1[x] = Math.min(maxX, lower + 1);
    tx[x] = grid - lower;
  }
  for (let y = 0; y < height; y++) {
    const grid = Math.max(
      0,
      Math.min(maxY, (y + cache.originY) / cache.stride - cache.gridOriginY),
    );
    const lower = Math.floor(grid);
    y0[y] = lower;
    y1[y] = Math.min(maxY, lower + 1);
    ty[y] = grid - lower;
  }
  return { x0, x1, tx, y0, y1, ty };
}

function vegetationFlowScale(
  dem: MountainDEMData,
  options: ResolvedVegetationPatternOptions,
): number {
  const sourceWidth =
    options.coordinateSourceWidth > 1
      ? options.coordinateSourceWidth
      : dem.width;
  const sourceHeight =
    options.coordinateSourceHeight > 1
      ? options.coordinateSourceHeight
      : dem.height;
  return (
    Math.max(28, Math.min(sourceWidth, sourceHeight) * 0.095) /
      Math.pow(options.coordinatePatternScale, 1.35)
  ) * 0.5;
}

function createVegetationFlowSampling(
  dem: MountainDEMData,
  options: ResolvedVegetationPatternOptions,
  materialBoundary?: Uint8Array,
): VegetationFlowSampling {
  const outputWidth =
    options.coordinateStride > 1 ? options.coordinateStride : dem.width;
  const outputHeight =
    options.coordinateHeight > 1 ? options.coordinateHeight : dem.height;
  const sourceWidth =
    options.coordinateSourceWidth > 1
      ? options.coordinateSourceWidth
      : dem.width;
  const sourceHeight =
    options.coordinateSourceHeight > 1
      ? options.coordinateSourceHeight
      : dem.height;
  const flowScale = vegetationFlowScale(dem, options);
  const outputXDenominator = Math.max(1, outputWidth - 1);
  const outputYDenominator = Math.max(1, outputHeight - 1);
  const sourceXRange = Math.max(1, sourceWidth - 1);
  const sourceYRange = Math.max(1, sourceHeight - 1);
  const sourceXByPixel = new Float64Array(dem.width);
  const sourceYByPixel = new Float64Array(dem.height);
  for (let x = 0; x < dem.width; x++) {
    const globalX = Math.max(
      0,
      Math.min(outputWidth - 1, x + options.coordinateOffsetX),
    );
    sourceXByPixel[x] = (globalX / outputXDenominator) * sourceXRange;
  }
  for (let y = 0; y < dem.height; y++) {
    const globalY = Math.max(
      0,
      Math.min(outputHeight - 1, y + options.coordinateOffsetY),
    );
    sourceYByPixel[y] = (globalY / outputYDenominator) * sourceYRange;
  }
  return {
    outputWidth,
    outputHeight,
    sourceWidth,
    sourceHeight,
    outputXDenominator,
    outputYDenominator,
    sourceXRange,
    sourceYRange,
    flowScale,
    swirlScale: flowScale * 1.45,
    cellSize: flowScale * 2.05,
    washNoiseScale:
      Math.max(42, Math.min(sourceWidth, sourceHeight) * 0.3) /
      options.flowWashNoiseScale,
    dryPatchScale:
      Math.max(18, Math.min(sourceWidth, sourceHeight) * 0.09) /
      options.wetlandDryNoiseScale,
    grainStride: Math.max(
      1,
      options.coordinateStride > 1 ? options.coordinateStride : dem.width,
    ),
    sourceXByPixel,
    sourceYByPixel,
    materialBoundary,
  };
}

/** The pixel-to-source map and grain constants the GPU field passes share. */
function vegetationFieldDomain(
  dem: Pick<MountainDEMData, "width" | "height">,
  options: ResolvedVegetationPatternOptions,
  sampling: VegetationFlowSampling,
): VegetationFieldDomain {
  return {
    width: dem.width,
    height: dem.height,
    offsetX: options.coordinateOffsetX,
    offsetY: options.coordinateOffsetY,
    outputWidth: sampling.outputWidth,
    outputHeight: sampling.outputHeight,
    outputXDenominator: sampling.outputXDenominator,
    outputYDenominator: sampling.outputYDenominator,
    sourceXRange: sampling.sourceXRange,
    sourceYRange: sampling.sourceYRange,
    grainStride: sampling.grainStride,
    // sampleCartographicGrain's salt and coarse scale.
    grainSalt: (options.seed + 3379) | 0,
    grainScale: Math.max(1.6, 2.6 / options.coordinatePatternScale),
  };
}

function sourceCoordinateAt(
  dem: MountainDEMData,
  x: number,
  y: number,
  options: ResolvedVegetationPatternOptions,
  sampling?: VegetationFlowSampling,
): SourceCoordinate {
  // Raster callers pass integer local coordinates. Reuse the precomputed
  // affine mapping in that case; fractional streamline samples continue
  // through the exact clamped calculation below.
  if (
    sampling &&
    Number.isInteger(x) &&
    Number.isInteger(y) &&
    x >= 0 &&
    x < sampling.sourceXByPixel.length &&
    y >= 0 &&
    y < sampling.sourceYByPixel.length
  ) {
    return {
      x: sampling.sourceXByPixel[x],
      y: sampling.sourceYByPixel[y],
    };
  }
  const outputWidth = sampling?.outputWidth ?? (
    options.coordinateStride > 1 ? options.coordinateStride : dem.width
  );
  const outputHeight = sampling?.outputHeight ?? (
    options.coordinateHeight > 1 ? options.coordinateHeight : dem.height
  );
  const outputXDenominator = sampling?.outputXDenominator ?? Math.max(1, outputWidth - 1);
  const outputYDenominator = sampling?.outputYDenominator ?? Math.max(1, outputHeight - 1);
  const sourceXRange = sampling?.sourceXRange ?? Math.max(
    1,
    (options.coordinateSourceWidth > 1
      ? options.coordinateSourceWidth
      : dem.width) - 1,
  );
  const sourceYRange = sampling?.sourceYRange ?? Math.max(
    1,
    (options.coordinateSourceHeight > 1
      ? options.coordinateSourceHeight
      : dem.height) - 1,
  );
  const globalX = Math.max(
    0,
    Math.min(outputWidth - 1, x + options.coordinateOffsetX),
  );
  const globalY = Math.max(
    0,
    Math.min(outputHeight - 1, y + options.coordinateOffsetY),
  );
  return {
    x: (globalX / outputXDenominator) * sourceXRange,
    y: (globalY / outputYDenominator) * sourceYRange,
  };
}

function flowPotentialAtDirect(
  dem: MountainDEMData,
  flowNoise: SimplexNoise,
  x: number,
  y: number,
  options: ResolvedVegetationPatternOptions,
  sampling?: VegetationFlowSampling,
  source?: SourceCoordinate,
): number {
  const resolvedSource = source ?? sourceCoordinateAt(dem, x, y, options, sampling);
  const roundedPotential =
    1 -
    smoothStep(
      0.08,
      0.67,
      roundedFlowCellDistanceAt(
        dem,
        flowNoise,
        x,
        y,
        options,
        sampling,
        resolvedSource,
      ),
    );
  const flowScale = sampling?.flowScale ?? vegetationFlowScale(dem, options);
  const swirlScale = sampling?.swirlScale ?? flowScale * 1.45;
  const warped = flowNoise.domainWarp(
    resolvedSource.x / swirlScale + 13.7,
    resolvedSource.y / swirlScale - 9.3,
    0.48,
  );
  const swirlPotential = clamp01(
    0.5 + flowNoise.fbm(warped.x, warped.y, 3, 1.92, 0.54) * 0.5,
  );
  const regionalMix = clamp01(
    0.5 +
      flowNoise.noise2D(
        resolvedSource.x / (flowScale * 4.6) - 21.1,
        resolvedSource.y / (flowScale * 4.6) + 17.4,
      ) *
        0.5,
  );
  // Every consumer sees this same hybrid potential. Most regions retain a
  // rounded open centre; others receive enough warped influence to elongate,
  // connect, or open the contour into the looser swirls seen in the reference.
  const swirlMix = 0.25 + options.swirlStrength * 0.18 + regionalMix * 0.2;
  return clamp01(roundedPotential * (1 - swirlMix) + swirlPotential * swirlMix);
}

function flowPotentialAt(
  dem: MountainDEMData,
  flowNoise: SimplexNoise,
  x: number,
  y: number,
  options: ResolvedVegetationPatternOptions,
  sampling?: VegetationFlowSampling,
  source?: SourceCoordinate,
  forceDirect = false,
): number {
  const cache = sampling?.flowCache;
  if (!cache || forceDirect) {
    return flowPotentialAtDirect(dem, flowNoise, x, y, options, sampling, source);
  }
  return sampleCachedVegetationField(
    cache,
    cache.potential,
    cache.potentialReady,
    x,
    y,
    sampling.potentialPopulate ?? ((gridX, gridY) => flowPotentialAtDirect(
      dem,
      flowNoise,
      gridX,
      gridY,
      options,
      // The direct sampler still needs the coordinate-domain constants, but
      // must not recurse into this cache while it is being populated.
      sampling,
    )),
    sampling.cachedFieldLookup,
  );
}

/**
 * Return the normalized distance to the nearest jittered flow-cell centre.
 * This is the single geometry source for line tangents, line placement, and
 * wash tone, so their rounded centres and narrow corridors stay registered.
 */
function roundedFlowCellDistanceAt(
  dem: MountainDEMData,
  flowNoise: SimplexNoise,
  x: number,
  y: number,
  options: ResolvedVegetationPatternOptions,
  sampling?: VegetationFlowSampling,
  source?: SourceCoordinate,
): number {
  const resolvedSource = source ?? sourceCoordinateAt(dem, x, y, options, sampling);
  const cellSize = sampling?.cellSize ?? vegetationFlowScale(dem, options) * 2.05;
  // A small shared warp keeps the cells organic without turning their centres
  // back into the long, unrelated swirls produced by the previous potential.
  const warped = flowNoise.domainWarp(
    resolvedSource.x / cellSize,
    resolvedSource.y / cellSize,
    0.23 + options.swirlStrength * 0.16,
  );
  const cellX = Math.floor(warped.x);
  const cellY = Math.floor(warped.y);
  let nearest = Number.POSITIVE_INFINITY;

  for (let offsetY = -1; offsetY <= 1; offsetY++) {
    for (let offsetX = -1; offsetX <= 1; offsetX++) {
      const candidateX = cellX + offsetX;
      const candidateY = cellY + offsetY;
      const key =
        (Math.imul(candidateX, 374761393) ^
          Math.imul(candidateY, 668265263) ^
          (options.seed + 1907)) |
        0;
      const jitterX = (hash01(key, 601) - 0.5) * 0.28;
      const jitterY = (hash01(key, 607) - 0.5) * 0.28;
      const centreX = candidateX + 0.5 + jitterX;
      const centreY = candidateY + 0.5 + jitterY;
      nearest = Math.min(
        nearest,
        Math.hypot(warped.x - centreX, warped.y - centreY),
      );
    }
  }

  return nearest;
}

/**
 * Return how strongly a point belongs to a rounded flow-cell contour.
 *
 * The old sampler seeded streamlines throughout the eligible land mask, which
 * made the vegetation marks read like a universal texture. Flow directions are
 * tangent to the potential contours, so the potential gradient is a useful
 * edge signal: it is quiet at the centre of a cell and stronger on the bands
 * surrounding it. Keeping this separate from suitability lets biome clipping
 * continue to decide where vegetation is legal without filling every legal
 * pixel with a line. Both the tangent and this placement weight sample the
 * same potential used by the wash.
 */
function sampleVegetationFlowEdgeWeightAt(
  dem: MountainDEMData,
  flowNoise: SimplexNoise,
  x: number,
  y: number,
  options: ResolvedVegetationPatternOptions,
  sampling?: VegetationFlowSampling,
): number {
  const flowScale = sampling?.flowScale ?? vegetationFlowScale(dem, options);
  const radius = Math.max(4, Math.min(10, flowScale * 0.34));
  const forceDirect = isNearVegetationMaterialBoundary(
    dem,
    x,
    y,
    2,
    sampling?.materialBoundary,
  );
  const cached = evaluateVegetationFlowEdgeWeight(
    dem, flowNoise, x, y, radius, options, sampling, forceDirect,
  );
  return !forceDirect && Math.abs(cached - 0.12) <= 0.03
    ? evaluateVegetationFlowEdgeWeight(
        dem, flowNoise, x, y, radius, options, sampling, true,
      )
    : cached;
}

function evaluateVegetationFlowEdgeWeight(
  dem: MountainDEMData,
  flowNoise: SimplexNoise,
  x: number,
  y: number,
  radius: number,
  options: ResolvedVegetationPatternOptions,
  sampling: VegetationFlowSampling | undefined,
  forceDirect: boolean,
): number {
  const potential = flowPotentialAt(dem, flowNoise, x, y, options, sampling, undefined, forceDirect);
  const left = flowPotentialAt(dem, flowNoise, x - radius, y, options, sampling, undefined, forceDirect);
  const right = flowPotentialAt(dem, flowNoise, x + radius, y, options, sampling, undefined, forceDirect);
  const up = flowPotentialAt(dem, flowNoise, x, y - radius, options, sampling, undefined, forceDirect);
  const down = flowPotentialAt(dem, flowNoise, x, y + radius, options, sampling, undefined, forceDirect);
  const localMean = (left + right + up + down) * 0.25;
  const gradient = Math.hypot(right - left, down - up) * 0.5;
  const gradientBand = smoothStep(0.025, 0.16, gradient);
  const contourBand =
    smoothStep(0.04, 0.28, potential) * (1 - smoothStep(0.72, 0.96, potential));
  const darkBand = 1 - smoothStep(0.18, 0.46, potential);
  // Keep a slight local-change term so broad flat parts of the contour do not
  // become uniformly dense, without inventing a second pattern.
  const localChange = smoothStep(0.012, 0.12, Math.abs(potential - localMean));
  const placementBand = Math.max(contourBand, darkBand * 0.55);
  const gradientSupport = Math.max(gradientBand, darkBand * 0.38);
  return clamp01(gradientSupport * placementBand * (0.72 + localChange * 0.28));
}

function flowWashNoiseAt(
  dem: MountainDEMData,
  noise: SimplexNoise,
  x: number,
  y: number,
  options: ResolvedVegetationPatternOptions,
  sampling?: VegetationFlowSampling,
  source?: SourceCoordinate,
): number {
  const resolvedSource = source ?? sourceCoordinateAt(dem, x, y, options, sampling);
  const scale = sampling?.washNoiseScale ?? (
    Math.max(
      42,
      Math.min(
        options.coordinateSourceWidth > 1
          ? options.coordinateSourceWidth
          : dem.width,
        options.coordinateSourceHeight > 1
          ? options.coordinateSourceHeight
          : dem.height,
      ) * 0.3,
    ) / options.flowWashNoiseScale
  );
  return sampleCartographicWashNoise(noise, resolvedSource.x, resolvedSource.y, scale);
}

/**
 * Shared high-frequency texture used to keep every vegetation material from
 * looking digitally smooth. The coarse simplex component makes connected
 * grain patches, while the fine hash component breaks their edges into
 * printed specks. Coordinates are mapped through the export source domain so
 * tiled renders keep the same pattern as the preview.
 */
function sampleVegetationTextureGrainAt(
  dem: MountainDEMData,
  grainNoise: SimplexNoise,
  x: number,
  y: number,
  options: ResolvedVegetationPatternOptions,
  sampling?: VegetationFlowSampling,
  source?: SourceCoordinate,
): number {
  const resolvedSource = source ?? sourceCoordinateAt(dem, x, y, options, sampling);
  const globalX = Math.round(x + options.coordinateOffsetX);
  const globalY = Math.round(y + options.coordinateOffsetY);
  const grainStride = sampling?.grainStride ?? Math.max(
    1,
    options.coordinateStride > 1 ? options.coordinateStride : dem.width,
  );
  return sampleCartographicGrain(grainNoise, resolvedSource.x, resolvedSource.y,
    globalY * grainStride + globalX, options.seed, options.coordinatePatternScale);
}

function wetlandDryPatchNoiseAt(
  dem: MountainDEMData,
  noise: SimplexNoise,
  x: number,
  y: number,
  options: ResolvedVegetationPatternOptions,
  sampling?: VegetationFlowSampling,
  source?: SourceCoordinate,
): number {
  const resolvedSource = source ?? sourceCoordinateAt(dem, x, y, options, sampling);
  const baseScale = sampling?.dryPatchScale ?? (
    Math.max(
      18,
      Math.min(
        options.coordinateSourceWidth > 1
          ? options.coordinateSourceWidth
          : dem.width,
        options.coordinateSourceHeight > 1
          ? options.coordinateSourceHeight
          : dem.height,
      ) * 0.09,
    ) / options.wetlandDryNoiseScale
  );
  return sampleCartographicPatchNoise(noise, resolvedSource.x, resolvedSource.y, baseScale);
}

function smoothStep(edge0: number, edge1: number, value: number): number {
  const t = clamp01((value - edge0) / Math.max(1e-6, edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function wetlandDistanceDrynessAtDistance(
  distance: number,
  options: ResolvedVegetationPatternOptions,
): number {
  const start = Math.min(
    options.wetlandDryDistanceStart,
    options.wetlandDryDistanceEnd - 1,
  );
  const end = Math.max(start + 1, options.wetlandDryDistanceEnd);
  // Shared blue-to-red water-distance position for the diagnostic overlay and
  // image-prop habitat targeting.
  return smoothStep(start, end, distance);
}

function wetlandImagePropHabitatAtDistance(
  distance: number,
  options: ResolvedVegetationPatternOptions,
): number {
  const gradientPosition = wetlandDistanceDrynessAtDistance(distance, options);
  const biasDistance = Math.abs(
    gradientPosition - options.wetlandImagePropDrynessBias,
  );
  // Treat the bias as a target position on the same blue-to-red gradient.
  // The narrow falloff keeps endpoint settings categorical while allowing
  // intermediate bias values to move colonies through the transition band.
  return 1 - smoothStep(0.08, 0.26, biasDistance);
}

function flowBackgroundRanges(
  options: ResolvedVegetationPatternOptions,
): { blurRadius: number; dryDistanceStart: number; dryDistanceEnd: number } {
  // Sample a much wider neighbourhood so the three-stop wash reads as broad
  // cartographic shading rather than a second line pattern.
  // Keep the support within the export halo (16px minimum in regression
  // renders, 32px in production exports) while still broadening the prior
  // 10px neighbourhood.
  const blurRadius = Math.min(
    14,
    Math.max(10, 18 / options.coordinatePatternScale),
  );
  const dryDistanceStart = Math.min(
    options.wetlandDryDistanceStart,
    options.wetlandDryDistanceEnd - 1,
  );
  const dryDistanceEnd = Math.max(dryDistanceStart + 1, options.wetlandDryDistanceEnd);
  return { blurRadius, dryDistanceStart, dryDistanceEnd };
}

function flowBackgroundWaterDistance(
  dem: MountainDEMData,
  options: ResolvedVegetationPatternOptions,
  profiler?: MountainProfiler,
): Float32Array {
  return options.waterDistanceOverride?.length === dem.width * dem.height
    ? options.waterDistanceOverride
    : profiler
      ? profiler.measure("vegetation wetland image distance", () =>
          buildWetlandImageWaterDistance(dem, profiler),
        )
      : buildWetlandImageWaterDistance(dem, profiler);
}

function flowBackgroundGlInput(
  dem: MountainDEMData,
  clip: Uint8Array,
  waterDistance: Float32Array,
  options: ResolvedVegetationPatternOptions,
): VegetationBackgroundGlInput {
  const { blurRadius, dryDistanceStart, dryDistanceEnd } = flowBackgroundRanges(options);
  const sampling = createVegetationFlowSampling(dem, options);
  const grid = vegetationFlowCacheGrid(dem, options.coordinateOffsetX, options.coordinateOffsetY);
  return {
    domain: vegetationFieldDomain(dem, options, sampling),
    seeds: {
      flow: options.seed + 907,
      wash: options.seed + 1403,
      dryPatch: options.seed + 1801,
      grain: options.seed + 3221,
    },
    clip,
    biomeType: dem.biomeType,
    waterDistance,
    gridOriginX: grid.gridOriginX,
    gridOriginY: grid.gridOriginY,
    gridWidth: grid.width,
    gridHeight: grid.height,
    flowSalt: (options.seed + 1907) | 0,
    swirlStrength: options.swirlStrength,
    flowScale: sampling.flowScale,
    swirlScale: sampling.swirlScale,
    cellSize: sampling.cellSize,
    washNoiseScale: sampling.washNoiseScale,
    dryPatchScale: sampling.dryPatchScale,
    blurRadius,
    dryDistanceStart,
    dryDistanceEnd,
    dryNoiseStrength: options.wetlandDryNoiseStrength,
  };
}

/** buildFlowBackgroundTone into the frame's layers; the returned arrays are empty. */
function drawFlowBackground(
  frame: CompositeFrameGl,
  dem: MountainDEMData,
  clip: Uint8Array,
  options: ResolvedVegetationPatternOptions,
  profiler?: MountainProfiler,
): ReturnType<typeof buildFlowBackgroundTone> {
  const stop = profiler?.begin("vegetation gpu wash background");
  const input = flowBackgroundGlInput(dem, clip, flowBackgroundWaterDistance(dem, options, profiler), options);
  const drawn = renderVegetationBackgroundGl(input, vegetationFrameLayers(frame));
  stop?.();
  if (!drawn) throw new CompositeFrameError();
  markFrameLayers(frame, "backgroundTone", "backgroundNoise", "backgroundDryness");
  const empty = new Float32Array(0);
  return { tone: empty, noise: empty, dryness: empty, wetlandDryness: empty, wetlandImagePropHabitat: empty };
}

function buildFlowBackgroundTone(
  dem: MountainDEMData,
  clip: Uint8Array,
  options: ResolvedVegetationPatternOptions,
  profiler?: MountainProfiler,
  sharedFlowCache?: VegetationFlowCache,
): {
  tone: Float32Array;
  noise: Float32Array;
  dryness: Float32Array;
  wetlandDryness: Float32Array;
  wetlandImagePropHabitat: Float32Array;
} {
  const wetlandDryness = new Float32Array(dem.width * dem.height);
  const wetlandImagePropHabitat = new Float32Array(dem.width * dem.height);
  const washNoise = new SimplexNoise(options.seed + 1403);
  const dryPatchNoise = new SimplexNoise(options.seed + 1801);
  const grainNoise = new SimplexNoise(options.seed + 3221);
  const waterDistance = flowBackgroundWaterDistance(dem, options, profiler);
  const { blurRadius, dryDistanceStart, dryDistanceEnd } = flowBackgroundRanges(options);
  if (options.gpuFields) {
    const gpuStop = profiler?.begin("vegetation gpu wash background");
    const gpu = renderVegetationBackgroundGl(flowBackgroundGlInput(dem, clip, waterDistance, options));
    gpuStop?.();
    if (gpu) {
      for (let index = 0; index < dem.biomeType.length; index++) {
        if (dem.biomeType[index] !== 7) continue;
        const gradientPosition = smoothStep(dryDistanceStart, dryDistanceEnd, waterDistance[index]);
        wetlandDryness[index] = gradientPosition;
        wetlandImagePropHabitat[index] = 1 - smoothStep(
          0.08,
          0.26,
          Math.abs(gradientPosition - options.wetlandImagePropDrynessBias),
        );
      }
      return { ...gpu, wetlandDryness, wetlandImagePropHabitat };
    }
  }
  const tone = new Float32Array(dem.width * dem.height);
  const noise = new Float32Array(dem.width * dem.height);
  const dryness = new Float32Array(dem.width * dem.height);
  const flowNoise = new SimplexNoise(options.seed + 907);
  const materialBoundary = sharedFlowCache?.materialBoundary
    ?? buildVegetationMaterialBoundary(dem);
  const flowSampling = createVegetationFlowSampling(
    dem,
    options,
    materialBoundary,
  );
  // Reuse the same two-pixel potential grid as streamline tracing. Wash
  // gradients and trace directions therefore share deterministic samples.
  const sharedCacheMatchesDomain = sharedFlowCache
    && sharedFlowCache.sourceWidth === dem.width
    && sharedFlowCache.sourceHeight === dem.height
    && sharedFlowCache.originX === options.coordinateOffsetX
    && sharedFlowCache.originY === options.coordinateOffsetY;
  flowSampling.flowCache = sharedCacheMatchesDomain
    ? sharedFlowCache
    : createVegetationFlowCache(
        dem,
        options.coordinateOffsetX,
        options.coordinateOffsetY,
        materialBoundary,
      );
  // The wash/background pass samples this cache at every output cell. Build
  // the interpolation indices once so the hot raster loop does not repeat
  // coordinate division, clamping, and flooring for each field channel.
  flowSampling.cachedFieldLookup = createVegetationCachedFieldLookup(
    flowSampling.flowCache,
    dem.width,
    dem.height,
  );
  // Bind the direct population function once. Without this, every cached
  // raster sample creates a new closure even though all samples share the
  // same DEM, noise object, options, and sampling domain.
  flowSampling.potentialPopulate = (gridX, gridY) => flowPotentialAtDirect(
    dem,
    flowNoise,
    gridX,
    gridY,
    options,
    flowSampling,
  );
  const leftX = new Int32Array(dem.width);
  const rightX = new Int32Array(dem.width);
  for (let x = 0; x < dem.width; x++) {
    leftX[x] = Math.max(
      0,
      Math.min(dem.width - 1, Math.round(x - blurRadius)),
    );
    rightX[x] = Math.max(
      0,
      Math.min(dem.width - 1, Math.round(x + blurRadius)),
    );
  }
  const upY = new Int32Array(dem.height);
  const downY = new Int32Array(dem.height);
  for (let y = 0; y < dem.height; y++) {
    upY[y] = Math.max(
      0,
      Math.min(dem.height - 1, Math.round(y - blurRadius)),
    );
    downY[y] = Math.max(
      0,
      Math.min(dem.height - 1, Math.round(y + blurRadius)),
    );
  }
  const potentialSupport = new Uint8Array(dem.width * dem.height);
  for (let y = 0; y < dem.height; y++) {
    const row = y * dem.width;
    for (let x = 0; x < dem.width; x++) {
      const index = row + x;
      if (clip[index] === 0) continue;
      potentialSupport[index] = 1;
      potentialSupport[row + leftX[x]] = 1;
      potentialSupport[row + rightX[x]] = 1;
      potentialSupport[upY[y] * dem.width + x] = 1;
      potentialSupport[downY[y] * dem.width + x] = 1;
    }
  }
  const potentialField = new Float32Array(dem.width * dem.height);
  const potentialStop = profiler?.begin("vegetation wash potential field");
  let potentialCellsEvaluated = 0;
  // All samples in these raster passes are consumed synchronously. Reusing a
  // single coordinate pair avoids allocating an object for every supported
  // cell (which is millions of short-lived objects at preview resolution).
  const source: SourceCoordinate = { x: 0, y: 0 };
  for (let y = 0; y < dem.height; y++) {
    const row = y * dem.width;
    for (let x = 0; x < dem.width; x++) {
      const index = row + x;
      if (potentialSupport[index] === 0) continue;
      source.x = flowSampling.sourceXByPixel[x];
      source.y = flowSampling.sourceYByPixel[y];
      potentialField[index] = flowPotentialAt(
        dem,
        flowNoise,
        x,
        y,
        options,
        flowSampling,
        source,
      );
      if (profiler) potentialCellsEvaluated++;
    }
  }
  potentialStop?.();
  profiler?.recordMetric(
    "vegetation wash potential cells evaluated",
    potentialCellsEvaluated,
    "count",
  );
  const toneStop = profiler?.begin("vegetation wash tone and dryness field");
  for (let y = 0; y < dem.height; y++) {
    for (let x = 0; x < dem.width; x++) {
      const index = y * dem.width + x;
      if (dem.biomeType[index] === 7) {
        // Keep the diagnostic independent from the vegetation ink clip. The
        // clip intentionally excludes simulation-only channels, while shrub
        // placement treats those cells as land when they are not visibly
        // covered by water.
        const gradientPosition = smoothStep(
          dryDistanceStart,
          dryDistanceEnd,
          waterDistance[index],
        );
        wetlandDryness[index] = gradientPosition;
        wetlandImagePropHabitat[index] =
          1 -
          smoothStep(
            0.08,
            0.26,
            Math.abs(gradientPosition - options.wetlandImagePropDrynessBias),
          );
      }
      if (clip[index] === 0) continue;
      source.x = flowSampling.sourceXByPixel[x];
      source.y = flowSampling.sourceYByPixel[y];
      const potential = potentialField[index];
      const left = potentialField[y * dem.width + leftX[x]];
      const right = potentialField[y * dem.width + rightX[x]];
      const up = potentialField[upY[y] * dem.width + x];
      const down = potentialField[downY[y] * dem.width + x];
      const localMean = (left + right + up + down) * 0.25;
      const broadCentre = smoothStep(0.06, 0.92, potential);
      const localCentre = smoothStep(
        0.025,
        0.22,
        Math.abs(potential - localMean),
      );
      const sharedGrain = sampleVegetationTextureGrainAt(
        dem,
        grainNoise,
        x,
        y,
        options,
        flowSampling,
        source,
      );
      const baseTone = 0.9 * broadCentre + 0.1 * localCentre;
      // Evaluate the gradient through the shared grain instead of adding a
      // second visible texture layer on top of it.
      tone[index] = filterVegetationGradient(baseTone, sharedGrain);
      const baseWashNoise = flowWashNoiseAt(
        dem,
        washNoise,
        x,
        y,
        options,
        flowSampling,
        source,
      );
      noise[index] = filterVegetationSignedGradient(baseWashNoise, sharedGrain);
      if (dem.biomeType[index] === 7) {
        const distance = waterDistance[index];
        const distanceBand =
          distance < dryDistanceStart
            ? 0
            : distance < dryDistanceEnd
              ? 0.38
              : 1;
        if (distanceBand > 0) {
          const patch = filterVegetationGradient(
            wetlandDryPatchNoiseAt(
              dem,
              dryPatchNoise,
              x,
              y,
              options,
              flowSampling,
              source,
            ),
            sharedGrain,
          );
          const threshold = 0.64 - distanceBand * 0.22;
          const classified = smoothStep(-0.055, 0.055, patch - threshold);
          // Dryness is a secondary material inside the same broad flow
          // channels as the vegetation wash. Without this gate, the wetland
          // noise reads as unrelated yellow blobs that ignore the curl/contour
          // structures used by the vegetation marks. The tone is high in flow
          // centres, so a soft threshold keeps the patch edges organic while
          // suppressing dry colour in the spaces between flows.
          const flowBand = smoothStep(0.42, 0.62, tone[index]);
          dryness[index] =
            classified * options.wetlandDryNoiseStrength * flowBand;
        }
      }
    }
  }
  toneStop?.();
  return { tone, noise, dryness, wetlandDryness, wetlandImagePropHabitat };
}

type VegetationTraceDirection = ReturnType<typeof sampleVegetationDirectionAt>;

interface VegetationTraceSeedState {
  suitability: number;
  edgeWeight: number;
  direction?: VegetationTraceDirection;
}

function traceHalfPath(
  dem: MountainDEMData,
  waterDistance: Float32Array,
  densityNoise: SimplexNoise,
  flowNoise: SimplexNoise,
  options: ResolvedVegetationPatternOptions,
  sampling: VegetationFlowSampling,
  startX: number,
  startY: number,
  directionSign: number,
  maximumSteps: number,
  seedState?: VegetationTraceSeedState,
): VegetationStrokePoint[] {
  const points: VegetationStrokePoint[] = [];
  const stepSize = Math.max(0.8, 1.35 * options.patternScale);
  let x = startX;
  let y = startY;
  let previous: { x: number; y: number } | null = null;
  let cachedSuitability = seedState?.suitability;
  let cachedEdgeWeight = seedState?.edgeWeight;
  for (let step = 0; step < maximumSteps; step++) {
    const suitability =
      cachedSuitability ??
      sampleVegetationSuitabilityAt(dem, x, y, densityNoise, options, sampling);
    cachedSuitability = undefined;
    if (suitability < 0.12) break;
    // Streamlines are accents on the perimeter of a flow cell. Stopping when
    // the trace reaches a quiet centre prevents a seed on the edge from
    // dragging a continuous mark across the clear interior.
    const edgeWeight =
      cachedEdgeWeight ??
      sampleVegetationFlowEdgeWeightAt(
        dem,
        flowNoise,
        x,
        y,
        options,
        sampling,
      );
    cachedEdgeWeight = undefined;
    if (edgeWeight < 0.12) break;
    const direction =
      step === 0 && seedState
        ? (seedState.direction ??= sampleVegetationDirectionAtWithSampling(
            dem,
            waterDistance,
            flowNoise,
            x,
            y,
            options,
            sampling,
          ))
        : sampleVegetationDirectionAtWithSampling(
            dem,
            waterDistance,
            flowNoise,
            x,
            y,
            options,
            sampling,
          );
    if (!direction.valid) break;
    let dx = direction.x * directionSign;
    let dy = direction.y * directionSign;
    if (previous && dx * previous.x + dy * previous.y < 0) {
      dx = -dx;
      dy = -dy;
    }
    if (previous && dx * previous.x + dy * previous.y < 0.26) break;
    const midpointX = x + dx * stepSize * 0.5;
    const midpointY = y + dy * stepSize * 0.5;
    const midpointDirection = sampleVegetationDirectionAtWithSampling(
      dem,
      waterDistance,
      flowNoise,
      midpointX,
      midpointY,
      options,
      sampling,
    );
    if (!midpointDirection.valid) break;
    let mx = midpointDirection.x * directionSign;
    let my = midpointDirection.y * directionSign;
    if (mx * dx + my * dy < 0) {
      mx = -mx;
      my = -my;
    }
    if (
      sampleVegetationFlowEdgeWeightAt(
        dem,
        flowNoise,
        midpointX,
        midpointY,
        options,
        sampling,
      ) < 0.1
    )
      break;
    x += mx * stepSize;
    y += my * stepSize;
    if (x < 1 || y < 1 || x >= dem.width - 1 || y >= dem.height - 1) break;
    const endpointSuitability = sampleVegetationSuitabilityAt(
      dem,
      x,
      y,
      densityNoise,
      options,
      sampling,
    );
    if (endpointSuitability < 0.12) break;
    cachedSuitability = endpointSuitability;
    points.push({ x, y });
    previous = { x: mx, y: my };
  }
  return points;
}

/**
 * Round the sampled streamline with a corner-cutting pass. The integrator is
 * intentionally conservative and samples in map pixels, so leaving the raw
 * samples as a polyline makes every change in heading visible as a hard bend.
 * Chaikin's pass keeps the curve inside the local point pairs and therefore
 * avoids the overshoot that a cubic spline could introduce across water or a
 * biome boundary.
 */
function smoothVegetationPath(
  points: readonly VegetationStrokePoint[],
  dem: MountainDEMData,
  densityNoise: SimplexNoise,
  options: ResolvedVegetationPatternOptions,
  sampling?: VegetationFlowSampling,
): VegetationStrokePoint[] {
  if (points.length < 5) return [...points];
  const smoothed: VegetationStrokePoint[] = [points[0]];
  for (let index = 0; index < points.length - 1; index++) {
    const start = points[index];
    const end = points[index + 1];
    smoothed.push({
      x: start.x * 0.75 + end.x * 0.25,
      y: start.y * 0.75 + end.y * 0.25,
    });
    smoothed.push({
      x: start.x * 0.25 + end.x * 0.75,
      y: start.y * 0.25 + end.y * 0.75,
    });
  }
  smoothed.push(points[points.length - 1]);

  // A corner-cutting curve can only move inside each adjacent pair, but a
  // narrow eligible strip can still be crossed at a boundary. In that rare
  // case keep the original traced path so water/biome clipping remains exact.
  for (const point of smoothed) {
    if (
      sampleVegetationSuitabilityAt(
        dem,
        point.x,
        point.y,
        densityNoise,
        options,
        sampling,
      ) < 0.12
    ) {
      return [...points];
    }
  }
  return smoothed;
}

type MotifChoice = Pick<VegetationMotifAsset, "key" | "family">;

/**
 * Pick a registered motif using the biome's family ratios. Family selection
 * and asset selection are deliberately separate: every placement first picks
 * a family by its configured percentage, then independently picks one of that
 * family's definitions. Therefore a family with three SVGs gives each SVG a
 * 1/3 chance whenever that family is selected.
 *
 * When a caller supplies a partial raster manifest (as focused tests do), the
 * supplied assets are the available definitions. Normal application renders
 * pass the complete VEGETATION_MOTIF_DEFINITIONS manifest as raster assets.
 */
function chooseMotifKey(
  biomeId: number,
  preset: VegetationPatternPreset,
  motifAssets: readonly VegetationMotifAsset[],
  familyRandom: number,
  assetRandom: number,
): string | undefined {
  const definitions: readonly MotifChoice[] = motifAssets.length
    ? motifAssets
    : VEGETATION_MOTIF_DEFINITIONS;
  const percentages = BIOME_MOTIF_PERCENTAGES[biomeId];
  const families = new Set<VegetationMotifFamily>();
  for (const definition of definitions) {
    families.add(definition.family);
  }

  // Until desert artwork is supplied, arid placements use the plain line
  // and dot marks, which are the least bushy registered family.
  const aridFallback =
    preset === "adaptive" && !families.has("arid")
      ? Math.max(0, percentages?.arid ?? 0)
      : 0;
  const weightedFamilies = [...families].map((family) => {
    const familyWeight =
      preset === "adaptive"
        ? Math.max(0, percentages?.[family] ?? 0) +
          (family === "universal" ? aridFallback : 0)
        : family === preset
          ? 100
          : 0;
    return { family, weight: familyWeight };
  });
  const total = weightedFamilies.reduce(
    (sum, choice) => sum + choice.weight,
    0,
  );
  if (total <= 0) return undefined;

  // Wetland flow marks have a distinct authored reed treatment whenever the
  // manifest supplies it. A partial audit manifest containing only universal
  // assets cannot represent that wetland family, so leave those placements
  // empty instead of silently turning them into unrelated universal marks.
  if (biomeId === 7 && preset === "adaptive") {
    const reeds = definitions.filter((definition) => definition.family === "reeds");
    if (reeds.length > 0) {
      const assetIndex = Math.min(
        reeds.length - 1,
        Math.floor(clamp01(assetRandom) * reeds.length),
      );
      return reeds[assetIndex]?.key;
    }
    if (!definitions.some((definition) => definition.family === "shrub")) {
      return undefined;
    }
  }

  let target = clamp01(familyRandom) * total;
  let selectedFamily = weightedFamilies[weightedFamilies.length - 1]?.family;
  for (const choice of weightedFamilies) {
    target -= choice.weight;
    if (target < 0) {
      selectedFamily = choice.family;
      break;
    }
  }

  if (!selectedFamily) return undefined;
  const familyDefinitions = definitions.filter(
    (definition) => definition.family === selectedFamily,
  );
  if (familyDefinitions.length === 0) return undefined;
  const assetIndex = Math.min(
    familyDefinitions.length - 1,
    Math.floor(clamp01(assetRandom) * familyDefinitions.length),
  );
  return familyDefinitions[assetIndex]?.key;
}

interface StrokeSample {
  x: number;
  y: number;
  rotation: number;
}

function sampleStrokeAtDistance(
  points: readonly VegetationStrokePoint[],
  cumulativeLengths: readonly number[],
  distance: number,
  segmentRotations?: readonly number[],
): StrokeSample {
  const result: StrokeSample = { x: 0, y: 0, rotation: 0 };
  sampleStrokeAtDistanceInto(
    points,
    cumulativeLengths,
    distance,
    result,
    segmentRotations,
  );
  return result;
}

/**
 * Fill a caller-owned sample record. Curved vegetation motifs call this once
 * per candidate raster cell, so reusing the record avoids allocating a small
 * object for every pixel while keeping the public sampling result unchanged.
 */
function sampleStrokeAtDistanceInto(
  points: readonly VegetationStrokePoint[],
  cumulativeLengths: readonly number[],
  distance: number,
  result: StrokeSample,
  segmentRotations?: readonly number[],
): void {
  const totalLength = cumulativeLengths[cumulativeLengths.length - 1] ?? 0;
  const target = Math.max(0, Math.min(totalLength, distance));
  // Find the first segment boundary at or after the target. This mirrors the
  // old forward scan's strict `< target` rule: an exact boundary belongs to
  // the segment before it and receives t=1.
  let low = 1;
  let high = Math.max(1, cumulativeLengths.length - 1);
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (cumulativeLengths[middle] < target) low = middle + 1;
    else high = middle;
  }
  const segmentIndex = Math.max(0, Math.min(points.length - 2, low - 1));
  const start = points[segmentIndex];
  const end = points[Math.min(points.length - 1, segmentIndex + 1)];
  const segmentStart = cumulativeLengths[segmentIndex] ?? 0;
  const segmentLength = Math.max(
    1e-6,
    (cumulativeLengths[segmentIndex + 1] ?? segmentStart) - segmentStart,
  );
  const t = Math.max(0, Math.min(1, (target - segmentStart) / segmentLength));
  result.x = start.x + (end.x - start.x) * t;
  result.y = start.y + (end.y - start.y) * t;
  result.rotation = segmentRotations?.[segmentIndex]
    ?? Math.atan2(end.y - start.y, end.x - start.x);
}

interface VegetationPathSampler {
  path: VegetationStrokePath;
  cumulativeLengths: number[];
  segmentRotations: number[];
  totalLength: number;
}

function createVegetationPathSampler(
  path: VegetationStrokePath,
): VegetationPathSampler {
  const cumulativeLengths = new Array<number>(path.points.length).fill(0);
  const segmentRotations = new Array<number>(Math.max(0, path.points.length - 1));
  for (let index = 1; index < path.points.length; index++) {
    const previous = path.points[index - 1];
    const point = path.points[index];
    segmentRotations[index - 1] = Math.atan2(
      point.y - previous.y,
      point.x - previous.x,
    );
    cumulativeLengths[index] =
      cumulativeLengths[index - 1] +
        Math.hypot(point.x - previous.x, point.y - previous.y);
  }
  return {
    path,
    cumulativeLengths,
    segmentRotations,
    totalLength: cumulativeLengths[cumulativeLengths.length - 1] ?? 0,
  };
}

function sampleVegetationPathAtDistance(
  sampler: VegetationPathSampler,
  distance: number,
): StrokeSample {
  return sampleStrokeAtDistance(
    sampler.path.points,
    sampler.cumulativeLengths,
    distance,
    sampler.segmentRotations,
  );
}

function sampleVegetationPathAtDistanceInto(
  sampler: VegetationPathSampler,
  distance: number,
  result: StrokeSample,
): void {
  sampleStrokeAtDistanceInto(
    sampler.path.points,
    sampler.cumulativeLengths,
    distance,
    result,
    sampler.segmentRotations,
  );
}

/** Largest brush radius produced by the registered flow-line SVGs. */
function maximumRenderedFlowStrokeRadius(
  options: ResolvedVegetationPatternOptions,
): number {
  const maximumMotifSize = 14 * options.patternScale * options.motifSize;
  let maximumRadius = 0.28;
  for (const asset of options.motifAssets) {
    if (!asset.vectorPaths?.length) continue;
    const flowScale =
      (maximumMotifSize / Math.max(1, asset.width)) *
      Math.max(0.4, options.strokeLength);
    const normalScale = maximumMotifSize / Math.max(1, asset.height);
    for (const vectorPath of asset.vectorPaths) {
      maximumRadius = Math.max(
        maximumRadius,
        vectorPath.strokeWidth *
          Math.min(flowScale, normalScale) *
          options.strokeThickness *
          1.6,
      );
    }
  }
  return maximumRadius;
}

/**
 * Space SVG marks along a streamline. A biome border passes its grass biome
 * as `borderBiomeId`: its marks are packed end to end so the border reads as
 * one line, and all of them take that biome's motif mix, since a sample on
 * the border itself lands on either side.
 */
export function placeMotifsAlongPath(
  geometry: VegetationGeometry,
  dem: MountainDEMData,
  path: VegetationStrokePath,
  options: ResolvedVegetationPatternOptions,
  borderBiomeId?: number,
): void {
  if (options.motifDensity <= 0 || path.points.length < 2) return;

  const cumulativeLengths = new Array<number>(path.points.length).fill(0);
  for (let index = 1; index < path.points.length; index++) {
    const previous = path.points[index - 1];
    const point = path.points[index];
    cumulativeLengths[index] =
      cumulativeLengths[index - 1] +
      Math.hypot(point.x - previous.x, point.y - previous.y);
  }
  const totalLength = cumulativeLengths[cumulativeLengths.length - 1];
  if (totalLength <= 0) return;

  const maximumSize = 14 * options.patternScale * options.motifSize;
  // SVGs are stretched along the flow axis during rasterization. Spacing by
  // their unstretched size made high Stroke length values overlap into one
  // continuous contour, especially with a low Motif density such as 0.25.
  // Use the largest possible rendered mark, then add a thickness-sized paper
  // gap. The length prevents end-to-end overlap; thickness controls only the
  // extra breathing room instead of multiplying the entire motif footprint.
  const renderedLength = maximumSize * options.strokeLength;
  const thicknessGap = maximumRenderedFlowStrokeRadius(options) * 2;
  const densitySpacing = 0.72 / Math.sqrt(Math.max(0.08, options.motifDensity));
  const spacing = borderBiomeId === undefined
    ? Math.max(renderedLength + thicknessGap, renderedLength * densitySpacing)
    : renderedLength + thicknessGap;
  const startDistance = Math.min(
    totalLength * 0.5,
    spacing * (0.2 + hash01(path.key, 61) * 0.55),
  );
  let placementIndex = 0;

  for (
    let distance = startDistance;
    distance <= totalLength;
    distance += spacing
  ) {
    const placementKey =
      (path.key ^ Math.imul(placementIndex + 1, 2246822519)) | 0;
    const sample = sampleStrokeAtDistance(
      path.points,
      cumulativeLengths,
      distance,
    );
    const placementBiome = borderBiomeId ?? biomeAt(dem, sample.x, sample.y);
    // Streamlines seeded next door can run into sand desert; the dune
    // renderer owns those pixels, so no flow-line marks are placed there.
    if (borderBiomeId === undefined && isAnyDunePixel(options.desertDunes, placementBiome)) {
      placementIndex++;
      continue;
    }
    const assetKey = chooseMotifKey(
      placementBiome,
      options.preset,
      options.motifAssets,
      hash01(placementKey, 71),
      hash01(placementKey, 89),
    );
    if (!assetKey) {
      placementIndex++;
      continue;
    }
    geometry.motifs.push({
      x: sample.x,
      y: sample.y,
      rotation: sample.rotation + (hash01(placementKey, 73) - 0.5) * 0.24,
      size:
        (9 + hash01(placementKey, 79) * 5) *
        options.patternScale *
        options.motifSize,
      opacity: 0.7 + hash01(placementKey, 83) * 0.3,
      biomeId: placementBiome,
      assetKey,
      pathKey: path.key,
      pathT: distance / totalLength,
    });
    placementIndex++;
  }
}

function distanceToSegment(
  x: number,
  y: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const lengthSquared = dx * dx + dy * dy;
  const t =
    lengthSquared <= 1e-6
      ? 0
      : Math.max(
          0,
          Math.min(1, ((x - x0) * dx + (y - y0) * dy) / lengthSquared),
        );
  return Math.hypot(x - (x0 + dx * t), y - (y0 + dy * t));
}

interface VegetationPathSegmentIndex {
  readonly cellSize: number;
  readonly originX: number;
  readonly originY: number;
  readonly columns: number;
  readonly rows: number;
  readonly cells: Map<number, number[]>;
  readonly starts: VegetationStrokePoint[];
  readonly ends: VegetationStrokePoint[];
  readonly visited: Uint32Array;
  visitToken: number;
}

function buildVegetationPathSegmentIndex(
  paths: readonly VegetationStrokePath[],
  cellSize = 32,
): VegetationPathSegmentIndex {
  const starts: VegetationStrokePoint[] = [];
  const ends: VegetationStrokePoint[] = [];
  const cells = new Map<number, number[]>();
  let minimumCellX = Number.POSITIVE_INFINITY;
  let minimumCellY = Number.POSITIVE_INFINITY;
  let maximumCellX = Number.NEGATIVE_INFINITY;
  let maximumCellY = Number.NEGATIVE_INFINITY;

  for (const path of paths) {
    for (let index = 0; index < path.points.length - 1; index++) {
      const start = path.points[index];
      const end = path.points[index + 1];
      starts.push(start);
      ends.push(end);
      minimumCellX = Math.min(
        minimumCellX,
        Math.floor(Math.min(start.x, end.x) / cellSize),
      );
      minimumCellY = Math.min(
        minimumCellY,
        Math.floor(Math.min(start.y, end.y) / cellSize),
      );
      maximumCellX = Math.max(
        maximumCellX,
        Math.floor(Math.max(start.x, end.x) / cellSize),
      );
      maximumCellY = Math.max(
        maximumCellY,
        Math.floor(Math.max(start.y, end.y) / cellSize),
      );
    }
  }

  const originX = Number.isFinite(minimumCellX) ? minimumCellX : 0;
  const originY = Number.isFinite(minimumCellY) ? minimumCellY : 0;
  const columns =
    starts.length === 0
      ? 1
      : Math.max(1, maximumCellX - originX + 1);
  const rows =
    starts.length === 0
      ? 1
      : Math.max(1, maximumCellY - originY + 1);
  for (let segmentIndex = 0; segmentIndex < starts.length; segmentIndex++) {
    const start = starts[segmentIndex];
    const end = ends[segmentIndex];
    const minCellX = Math.floor(Math.min(start.x, end.x) / cellSize);
    const maxCellX = Math.floor(Math.max(start.x, end.x) / cellSize);
    const minCellY = Math.floor(Math.min(start.y, end.y) / cellSize);
    const maxCellY = Math.floor(Math.max(start.y, end.y) / cellSize);
    for (let cellY = minCellY; cellY <= maxCellY; cellY++) {
      for (let cellX = minCellX; cellX <= maxCellX; cellX++) {
        const key =
          (cellY - originY) * columns + (cellX - originX);
        const bucket = cells.get(key);
        if (bucket) bucket.push(segmentIndex);
        else cells.set(key, [segmentIndex]);
      }
    }
  }

  return {
    cellSize,
    originX,
    originY,
    columns,
    rows,
    cells,
    starts,
    ends,
    visited: new Uint32Array(starts.length),
    visitToken: 0,
  };
}

function distanceToVegetationPaths(
  x: number,
  y: number,
  paths: readonly VegetationStrokePath[],
  maximumDistance: number,
): number {
  if (paths.length === 0) return Number.POSITIVE_INFINITY;
  // Keep the sentinel just above the rejection radius. This lets the
  // bounding-box shortcut distinguish "no nearby segment" from an exact
  // distance equal to the requested maximum.
  let nearest = maximumDistance + 1e-6;
  for (const path of paths) {
    for (let index = 0; index < path.points.length - 1; index++) {
      const start = path.points[index];
      const end = path.points[index + 1];
      if (
        x < Math.min(start.x, end.x) - nearest ||
        x > Math.max(start.x, end.x) + nearest ||
        y < Math.min(start.y, end.y) - nearest ||
        y > Math.max(start.y, end.y) + nearest
      ) {
        continue;
      }
      nearest = Math.min(
        nearest,
        distanceToSegment(x, y, start.x, start.y, end.x, end.y),
      );
      if (nearest <= 0.01) return 0;
    }
  }
  return nearest;
}

function distanceToIndexedVegetationPaths(
  x: number,
  y: number,
  index: VegetationPathSegmentIndex,
  maximumDistance: number,
  stats?: { segmentsExamined: number },
): number {
  if (index.starts.length === 0) {
    if (stats) stats.segmentsExamined = 0;
    return Number.POSITIVE_INFINITY;
  }
  index.visitToken++;
  if (index.visitToken === 0xffffffff) {
    index.visited.fill(0);
    index.visitToken = 1;
  }
  const token = index.visitToken;
  let nearest = maximumDistance + 1e-6;
  let segmentsExamined = 0;
  const minCellX = Math.max(
    index.originX,
    Math.floor((x - maximumDistance) / index.cellSize),
  );
  const maxCellX = Math.min(
    index.originX + index.columns - 1,
    Math.floor((x + maximumDistance) / index.cellSize),
  );
  const minCellY = Math.max(
    index.originY,
    Math.floor((y - maximumDistance) / index.cellSize),
  );
  const maxCellY = Math.min(
    index.originY + index.rows - 1,
    Math.floor((y + maximumDistance) / index.cellSize),
  );
  for (let cellY = minCellY; cellY <= maxCellY; cellY++) {
    for (let cellX = minCellX; cellX <= maxCellX; cellX++) {
      const bucket = index.cells.get(
        (cellY - index.originY) * index.columns +
          (cellX - index.originX),
      );
      if (!bucket) continue;
      for (const segmentIndex of bucket) {
        if (index.visited[segmentIndex] === token) continue;
        index.visited[segmentIndex] = token;
        segmentsExamined++;
        const start = index.starts[segmentIndex];
        const end = index.ends[segmentIndex];
        nearest = Math.min(
          nearest,
          distanceToSegment(x, y, start.x, start.y, end.x, end.y),
        );
        if (nearest <= 0.01) {
          if (stats) stats.segmentsExamined = segmentsExamined;
          return 0;
        }
      }
    }
  }
  if (stats) stats.segmentsExamined = segmentsExamined;
  return nearest;
}

/** Internal test hook for checking the indexed query against the reference scan. */
export function createVegetationPathDistanceTesterForTesting(
  paths: readonly VegetationStrokePath[],
  cellSize = 32,
): {
  bruteForce: (x: number, y: number, maximumDistance: number) => number;
  indexed: (x: number, y: number, maximumDistance: number) => number;
} {
  const index = buildVegetationPathSegmentIndex(paths, cellSize);
  return {
    bruteForce: (x, y, maximumDistance) =>
      distanceToVegetationPaths(x, y, paths, maximumDistance),
    indexed: (x, y, maximumDistance) =>
      distanceToIndexedVegetationPaths(x, y, index, maximumDistance),
  };
}

export interface VegetationRasterPropBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function rasterPropRenderEnvelope(
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
): { width: number; height: number; anchorX: number; anchorY: number } {
  return {
    width: Math.max(
      0.5,
      placement.cellSize * (asset.renderWidthCells ?? asset.footprintWidthCells),
    ),
    height: Math.max(
      0.5,
      placement.cellSize * (asset.renderHeightCells ?? asset.footprintHeightCells),
    ),
    anchorX: asset.renderAnchorX ?? asset.anchorX,
    anchorY: asset.renderAnchorY ?? asset.anchorY,
  };
}

/** Rotated bounds of the visible raster artwork, excluding its logical footprint. */
function isForestCanvasProp(asset: VegetationRasterPropAsset): boolean {
  return asset.outlineGroup === "alpine-forest";
}

export function rasterPropRenderBounds(
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
): VegetationRasterPropBounds {
  const envelope = rasterPropRenderEnvelope(placement, asset);
  const left = -envelope.width * envelope.anchorX;
  const right = envelope.width * (1 - envelope.anchorX);
  const top = -envelope.height * envelope.anchorY;
  const bottom = envelope.height * (1 - envelope.anchorY);
  const cos = Math.cos(placement.rotation);
  const sin = Math.sin(placement.rotation);
  const corners = [
    [left, top],
    [right, top],
    [left, bottom],
    [right, bottom],
  ] as const;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const [localX, localY] of corners) {
    const x = placement.x + localX * cos - localY * sin;
    const y = placement.y + localX * sin + localY * cos;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return { minX, minY, maxX, maxY };
}

export function rasterPropFootprintBounds(
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
): VegetationRasterPropBounds {
  const width = Math.max(0, placement.cellSize * asset.footprintWidthCells);
  const height = Math.max(0, placement.cellSize * asset.footprintHeightCells);
  const left = -width * asset.anchorX;
  const right = width * (1 - asset.anchorX);
  const top = -height * asset.anchorY;
  const bottom = height * (1 - asset.anchorY);
  const cos = Math.cos(placement.rotation);
  const sin = Math.sin(placement.rotation);
  const corners = [
    [left, top],
    [right, top],
    [left, bottom],
    [right, bottom],
  ] as const;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const [localX, localY] of corners) {
    const x = placement.x + localX * cos - localY * sin;
    const y = placement.y + localX * sin + localY * cos;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return { minX, minY, maxX, maxY };
}

function rasterPropFootprintRadius(
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
): number {
  return Math.hypot(
    placement.cellSize * asset.footprintWidthCells,
    placement.cellSize * asset.footprintHeightCells,
  ) * 0.5;
}

function rasterPropRenderRadius(
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
): number {
  const envelope = rasterPropRenderEnvelope(placement, asset);
  return Math.hypot(envelope.width, envelope.height) * 0.5;
}

function sampleRasterPropFootprint(
  dem: VegetationPlacementTerrain,
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
  predicate: (x: number, y: number) => boolean,
): boolean {
  const width = Math.max(0, placement.cellSize * asset.footprintWidthCells);
  const height = Math.max(0, placement.cellSize * asset.footprintHeightCells);
  const left = -width * asset.anchorX;
  const right = width * (1 - asset.anchorX);
  const top = -height * asset.anchorY;
  const bottom = height * (1 - asset.anchorY);
  const step = Math.max(2, placement.cellSize * 0.5);
  const cos = Math.cos(placement.rotation);
  const sin = Math.sin(placement.rotation);
  const xSamples = [left];
  const ySamples = [top];
  for (let localX = left + step; localX < right; localX += step)
    xSamples.push(localX);
  for (let localY = top + step; localY < bottom; localY += step)
    ySamples.push(localY);
  xSamples.push(right);
  ySamples.push(bottom);
  for (const localY of ySamples) {
    for (const localX of xSamples) {
      const x = placement.x + localX * cos - localY * sin;
      const y = placement.y + localX * sin + localY * cos;
      if (x < 0 || y < 0 || x >= dem.width || y >= dem.height) return false;
      if (predicate(x, y)) return true;
    }
  }
  return false;
}

function rasterPropBiomesAreEligible(
  dem: VegetationPlacementTerrain,
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
): boolean {
  const eligible = new Set(asset.eligibleBiomeIds);
  if (eligible.size === 0) return false;
  const bounds = rasterPropFootprintBounds(placement, asset);
  if (
    bounds.minX < 0 ||
    bounds.minY < 0 ||
    bounds.maxX >= dem.width ||
    bounds.maxY >= dem.height
  ) return false;
  // Forest canopies may straddle habitat boundaries; their centers must
  // remain in their eligible biome. Water is still checked over the footprint.
  if (isForestCanvasProp(asset)) {
    return eligible.has(biomeAt(dem, placement.x, placement.y));
  }
  let hasSample = false;
  const invalid = sampleRasterPropFootprint(
    dem,
    placement,
    asset,
    (x, y) => {
      hasSample = true;
      return !eligible.has(biomeAt(dem, x, y));
    },
  );
  return hasSample && !invalid;
}

export function isRasterPropPlacementValid(
  dem: VegetationPlacementTerrain,
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
): boolean {
  return (
    rasterPropBiomesAreEligible(dem, placement, asset) &&
    !sampleRasterPropFootprint(dem, placement, asset, (x, y) =>
      isWaterAt(dem, x, y),
    )
  );
}

/**
 * Generate an inhomogeneous Thomas-style cluster process for raster props.
 *
 * A jittered grid is useful for guaranteeing coverage, but it also leaves a
 * detectable rhythm in the final map: every cell gets one chance and the
 * collision pass only removes points. Vegetation usually has a two-stage
 * distribution instead. A sparse parent process establishes patches, then a
 * small number of offspring are scattered around each parent. The density
 * parameter still controls the expected number of props, while the parent
 * activation and offspring count create broad gaps between groups.
 */
export function buildClusteredRasterPropCandidates(
  dem: Pick<VegetationPlacementTerrain, "width" | "height">,
  spacing: number,
  density: number,
  clustering: number,
  standSize: number,
  seed: number,
  seedSalt: number,
): Array<{ key: number; x: number; y: number; habitatWeight?: number }> {
  const candidates: Array<{ key: number; x: number; y: number; habitatWeight?: number }> = [];
  const clusterStrength = clamp01(clustering);
  const standStrength = clamp01(standSize);
  const parentSpacing = Math.max(
    18,
    spacing *
      Math.max(
        1,
        1.2 + clusterStrength * 0.62 + (standStrength - 0.5) * 1.3,
      ),
  );
  // Keep at least two parent cells on each axis. This matters for small
  // preview tiles where a literal coarse grid would collapse into one patch.
  const columns = Math.max(2, Math.ceil(dem.width / parentSpacing));
  const rows = Math.max(2, Math.ceil(dem.height / parentSpacing));
  const expectedCellPresence = Math.min(1, density * 0.9);
  const sourceColumns = Math.ceil(dem.width / spacing) + 1;
  const sourceRows = Math.ceil(dem.height / spacing) + 1;
  const parentAreaRatio = Math.max(
    0.2,
    (sourceColumns * sourceRows) / Math.max(1, columns * rows),
  );
  const activation = Math.min(
    1,
    (0.18 + 0.55 * Math.sqrt(Math.max(0, expectedCellPresence))) *
      (1 - clusterStrength * 0.45),
  );
  const patchNoise = new SimplexNoise(seed ^ seedSalt ^ 0x6a09e667);
  const patchInfluence = standStrength * 0.78;
  const patchScale = 2.5 + standStrength * 2.5;
  // Larger stands carry a little extra local population. At the neutral
  // midpoint this is 1x, while the broadest setting makes each surviving
  // parent visibly denser instead of merely moving the same few props apart.
  const standMemberBoost = 0.55 + standStrength * 0.9;
  const expectedMembers = Math.max(
    0,
    ((expectedCellPresence * parentAreaRatio) / Math.max(1e-6, activation)) *
      standMemberBoost,
  );

  const parentCellWidth = dem.width / columns;
  const parentCellHeight = dem.height / rows;
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const parentKey =
        (Math.imul(column, 1597334677) ^
          Math.imul(row, 3812015801) ^
          seed ^
          seedSalt ^
          0x51ed270b) |
        0;
      const patchValue = clamp01(
        0.5 +
          patchNoise.fbm(
            column / patchScale,
            row / patchScale,
            3,
            1.9,
            0.55,
          ) *
            0.5,
      );
      const patchFactor =
        1 + patchInfluence * (patchValue - 0.5) * 1.6;
      if (hash01(parentKey, 853) > activation * patchFactor) continue;

      const centreX =
        (column + 0.5 + (hash01(parentKey, 857) - 0.5) * 0.28) *
        parentCellWidth;
      const centreY =
        (row + 0.5 + (hash01(parentKey, 859) - 0.5) * 0.28) *
        parentCellHeight;
      const memberCount = deterministicPoissonCount(
        expectedMembers,
        parentKey,
        863,
      );
      if (memberCount === 0) continue;
      const clusterRadius = Math.max(
        spacing *
          (0.76 - clusterStrength * 0.25) *
          (0.7 + standStrength * 0.6),
        spacing *
          ((0.76 - clusterStrength * 0.25) *
            (0.7 + standStrength * 0.6) +
            hash01(parentKey, 867) * 0.18),
      );

      for (let member = 0; member < memberCount; member++) {
        const key =
          (parentKey ^ Math.imul(member + 1, 2246822519) ^ 0x27d4eb2d) | 0;
        // Box-Muller gives a Thomas process its characteristic dense centre
        // and soft edge. The radius is capped so distant offspring do not
        // create isolated outliers that defeat the grouping effect.
        const radialSeed = Math.max(1e-4, hash01(key, 871));
        const radialDistance = Math.min(
          clusterRadius * 1.8,
          Math.sqrt(-2 * Math.log(radialSeed)) * clusterRadius * 0.55,
        );
        const angle = hash01(key, 877) * Math.PI * 2;
        candidates.push({
          key,
          x: centreX + Math.cos(angle) * radialDistance,
          y: centreY + Math.sin(angle) * radialDistance,
        });
      }
    }
  }
  return candidates;
}

/** Deterministic Poisson sampler used for a reproducible offspring count. */
function deterministicPoissonCount(
  mean: number,
  key: number,
  salt: number,
): number {
  if (mean <= 0) return 0;
  const threshold = Math.exp(-Math.min(24, mean));
  let product = 1;
  let count = 0;
  // Knuth's product method; the cap protects malformed inputs while leaving
  // the practical tail of the configured density range untouched.
  while (product > threshold && count < 32) {
    product *= Math.max(1e-6, hash01(key, salt + count));
    count++;
  }
  return Math.max(0, count - 1);
}

/** Shared woodland envelope: all tree variants inhabit the same stands and clearings. */
export type VegetationPreparationReporter = (
  stage: string,
  completed?: number,
  total?: number,
) => void;

function createThrottledPreparationReporter(
  onProgress?: VegetationPreparationReporter,
): VegetationPreparationReporter | undefined {
  if (!onProgress) return undefined;
  let activeStage = "";
  let lastUpdate = 0;
  return (stage, completed, total) => {
    const now = performance.now();
    if (stage !== activeStage || now - lastUpdate >= 250 || completed === total) {
      activeStage = stage;
      lastUpdate = now;
      onProgress(stage, completed, total);
    }
  };
}

/** A forest candidate; `lone` ones were placed on open ground to stay lone trees. */
export interface ForestCandidate {
  key: number;
  x: number;
  y: number;
  habitatWeight?: number;
  lone?: boolean;
}

/**
 * Smallest clearing scale, in canopies. Narrower clearings sit within the
 * stand joining distance (2.5 trees, about 2 canopies), so the plants either
 * side of them join and the clearing never separates two stands.
 */
const FOREST_MIN_GAP_SCALE_CANOPIES = 4;

/** Grid cell, in canopies, holding at most one group of lone trees. */
const FOREST_LONE_CELL_CANOPIES = 3;

/** The gap grid's cells as flat lists, indexed like the grid's cell keys. */
function gapCellLists(gapCells: ReadonlyMap<number, readonly number[]>): { gapStarts: Int32Array; gapIndices: Int32Array } {
  let cells = 0;
  let total = 0;
  for (const [cell, gapIds] of gapCells) {
    if (cell >= 0) cells = Math.max(cells, cell + 1);
    total += gapIds.length;
  }
  const gapStarts = new Int32Array(cells + 1);
  for (const [cell, gapIds] of gapCells) if (cell >= 0) gapStarts[cell + 1] = gapIds.length;
  for (let cell = 0; cell < cells; cell++) gapStarts[cell + 1] += gapStarts[cell];
  const gapIndices = new Int32Array(total);
  for (const [cell, gapIds] of gapCells) if (cell >= 0) gapIndices.set(gapIds, gapStarts[cell]);
  return { gapStarts, gapIndices };
}

/** The candidate pass's view of the terrain; the water mask is built on first use. */
const forestCandidateTerrains = new WeakMap<VegetationPlacementTerrain, ForestCandidateTerrain>();

function forestCandidateTerrain(terrain: VegetationPlacementTerrain): ForestCandidateTerrain {
  let view = forestCandidateTerrains.get(terrain);
  if (view) return view;
  let water: Uint8Array | undefined;
  view = {
    width: terrain.width,
    height: terrain.height,
    biomeType: terrain.biomeType,
    slopeDeg: terrain.slopeDeg,
    precipitationMmYr: terrain.precipitationMmYr,
    runoffDepthMmYr: terrain.runoffDepthMmYr,
    elevation: terrain.elevation,
    dxMeters: terrain.dxMeters,
    dyMeters: terrain.dyMeters,
    water: () => {
      if (water) return water;
      water = new Uint8Array(terrain.width * terrain.height);
      for (let y = 0; y < terrain.height; y++) {
        for (let x = 0; x < terrain.width; x++) water[y * terrain.width + x] = isWaterAt(terrain, x, y) ? 1 : 0;
      }
      return water;
    },
  };
  forestCandidateTerrains.set(terrain, view);
  return view;
}

/** @internal Deterministic forest stand candidates shared by all forest assets. */
export function buildForestCandidates(
  dem: Pick<VegetationPlacementTerrain, "width" | "height">,
  canopySize: number,
  options: ResolvedVegetationPatternOptions,
  reportProgress?: VegetationPreparationReporter,
  terrain?: VegetationPlacementTerrain,
  targetBiome?: number,
  biomeLookup?: ((x: number, y: number) => number) & Partial<Pick<BiomeLookup, "blend" | "seed">>,
): ForestCandidate[] {
  const candidates: ForestCandidate[] = [];
  const density = options.rasterPropDensity;
  if (density <= 0) return candidates;
  // Art-directed gap process: overlapping, irregular ellipses carve clearings
  // out of continuous woodland. No thresholded noise contours or candidate grid.
  // Smaller stands come from more clearings, never narrower ones: each
  // clearing stays wide enough to part the stands on either side of it.
  const standSize = clamp01(options.rasterPropStandSize);
  const gapScale = Math.max(
    canopySize * FOREST_MIN_GAP_SCALE_CANOPIES,
    Math.min(
      canopySize * (3.5 + standSize * 7),
      Math.min(dem.width, dem.height) * (0.2 + standSize * 0.24),
    ) * options.rasterPropPlacementNoiseScale,
  );
  const gapCount = 0.7 + 0.7 * (1 - standSize) ** 2;
  const gaps = Array.from({ length: Math.ceil(
    dem.width * dem.height / (gapScale * gapScale) * gapCount,
  ) }, (_, index) => {
    const key = Math.imul(index + 1, 1597334677) ^ options.seed ^ 0x3c6ef372;
    const angle = hash01(key, 901) * Math.PI * 2;
    return {
      x: hash01(key, 903) * dem.width,
      y: hash01(key, 907) * dem.height,
      radius: gapScale * (0.4 + hash01(key, 909) * 0.8),
      aspect: 0.45 + hash01(key, 913) * 0.5,
      cos: Math.cos(angle), sin: Math.sin(angle),
      phase: hash01(key, 917) * Math.PI * 2,
    };
  });
  // A gap's influence ends once its normalized radius reaches 1.25. Since
  // edge modulation is bounded by 1.28 and the minor axis is at most 0.95 of
  // the major axis, a point farther than 2 * radius on either axis cannot
  // change the woodland value. Add those conservative boxes to a sparse grid.
  const gapCellSize = Math.max(1, gapScale * 2);
  const gapPadding = 2;
  const gapColumns = Math.ceil(dem.width / gapCellSize) + gapPadding * 2 + 1;
  const gapCells = new Map<number, number[]>();
  for (let gapIndex = 0; gapIndex < gaps.length; gapIndex++) {
    const gap = gaps[gapIndex];
    const firstColumn = Math.floor((gap.x - gap.radius * 2) / gapCellSize);
    const lastColumn = Math.floor((gap.x + gap.radius * 2) / gapCellSize);
    const firstRow = Math.floor((gap.y - gap.radius * 2) / gapCellSize);
    const lastRow = Math.floor((gap.y + gap.radius * 2) / gapCellSize);
    for (let row = firstRow; row <= lastRow; row++) {
      for (let column = firstColumn; column <= lastColumn; column++) {
        const cellIndex = (row + gapPadding) * gapColumns + column + gapPadding;
        let occupants = gapCells.get(cellIndex);
        if (!occupants) {
          occupants = [];
          gapCells.set(cellIndex, occupants);
        }
        occupants.push(gapIndex);
      }
    }
  }
  const outsideBiome = (x: number, y: number) =>
    terrain !== undefined && targetBiome !== undefined &&
    (biomeLookup ? biomeLookup(x, y) : biomeAt(terrain, x, y)) !== targetBiome;
  const woodlandAt = (x: number, y: number, terrainShelter: number) => {
    // Shelter protects stands from the broad clearings in this existing
    // process; exposed terrain lets those gaps open farther into the canopy.
    const clearingInfluence = 1.5 - terrainShelter;
    let woodland = 1;
    const column = Math.floor(x / gapCellSize) + gapPadding;
    const row = Math.floor(y / gapCellSize) + gapPadding;
    const cellIndex = row * gapColumns + column;
    const nearbyGaps = gapCells.get(cellIndex);
    if (nearbyGaps) {
      for (let gapPosition = 0; gapPosition < nearbyGaps.length; gapPosition++) {
        const gap = gaps[nearbyGaps[gapPosition]];
        const dx = x - gap.x, dy = y - gap.y;
        const u = (dx * gap.cos + dy * gap.sin) / gap.radius;
        const v = (-dx * gap.sin + dy * gap.cos) / (gap.radius * gap.aspect);
        // The edge wanders between 0.72 and 1.28, so most points are settled
        // by their radius alone: past 1.6 the gap has no effect, and within
        // 0.57 it is fully open.
        const squared = u * u + v * v;
        if (squared > 1.601 * 1.601) continue;
        if (squared < 0.575 * 0.575) {
          woodland = 0;
          break;
        }
        const angle = Math.atan2(v, u);
        const edge = 1 + 0.18 * Math.sin(angle * 3 + gap.phase) +
          0.1 * Math.sin(angle * 5 - gap.phase);
        woodland = Math.min(woodland, smoothStep(0.8, 1.25, Math.hypot(u, v) / edge));
      }
    }
    return clamp01(1 - (1 - woodland) * clearingInfluence);
  };
  const attempts = Math.ceil(dem.width * dem.height /
    Math.max(16, canopySize * canopySize * 0.11) * density);
  reportProgress?.("Generating forest candidates", 0, attempts);
  // The GPU settles every attempt it can tell apart in float32; the ones
  // close to a rounding edge or threshold (code 2) take the exact path below.
  const gpu = options.gpuFields && (!biomeLookup || biomeLookup.blend !== undefined)
    ? renderForestCandidatesGl({
        attempts,
        seed: options.seed,
        width: dem.width,
        height: dem.height,
        gaps: Float32Array.from(gaps.flatMap((gap) => [gap.x, gap.y, gap.radius, gap.aspect, gap.cos, gap.sin, gap.phase])),
        gapCellSize,
        gapColumns,
        ...gapCellLists(gapCells),
        terrain: terrain ? forestCandidateTerrain(terrain) : undefined,
        targetBiome,
        biomeBlend: biomeLookup?.blend !== undefined
          ? { blend: biomeLookup.blend, seed: biomeLookup.seed ?? 0 }
          : undefined,
      })
    : null;
  for (let index = 0; index < attempts; index++) {
    const code = gpu ? gpu.codes[index] : 2;
    if (code === 0) continue;
    const key = Math.imul(index + 1, 3812015801) ^ options.seed;
    const x = hash01(key, 911) * dem.width;
    const y = hash01(key, 919) * dem.height;
    if (code === 1) {
      if (!terrain) {
        candidates.push({ key, x, y });
        continue;
      }
      // NaN: too close to its placement roll; use the exact weight.
      const habitat = gpu!.habitat[index];
      candidates.push({
        key,
        x,
        y,
        habitatWeight: Number.isNaN(habitat)
          ? sampleAlpineForestTerrainSuitability(terrain, x, y).habitatWeight
          : habitat,
      });
      continue;
    }
    // Candidate coordinates and keys stay unchanged, but points that cannot
    // produce a placement skip shelter and clearing work entirely.
    if (outsideBiome(x, y)) {
      if ((index & 4095) === 4095 || index === attempts - 1) {
        reportProgress?.("Generating forest candidates", index + 1, attempts);
      }
      continue;
    }
    const terrainSuitability = terrain
      ? sampleAlpineForestTerrainSuitability(terrain, x, y)
      : undefined;
    if (hash01(key, 929) < woodlandAt(x, y, terrainSuitability?.shelter ?? 0.5)) {
      candidates.push({
        key,
        x,
        y,
        ...(terrainSuitability ? { habitatWeight: terrainSuitability.habitatWeight } : {}),
      });
    }
    if ((index & 4095) === 4095 || index === attempts - 1) {
      reportProgress?.("Generating forest candidates", index + 1, attempts);
    }
  }

  // Lone trees: the less a biome clusters, the more single trees and pairs
  // grow out on the open ground, at most one group per grid cell so they
  // stand apart. They are marked lone, so no stand takes them in whatever
  // its joining distance, and they keep clear of the woodland so they never
  // read as a stand's ragged edge.
  const loneShare = (1 - clamp01(options.rasterPropClustering)) * Math.min(1, density) * 0.75;
  if (loneShare > 0) {
    const cell = canopySize * FOREST_LONE_CELL_CANOPIES;
    const clear = canopySize * 1.5;
    const columns = Math.ceil(dem.width / cell);
    const rows = Math.ceil(dem.height / cell);
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const key = (Math.imul(column + 1, 2246822519) ^ Math.imul(row + 1, 3266489917) ^
          options.seed ^ 0x2f6b9e1d) | 0;
        if (hash01(key, 971) >= loneShare) continue;
        const x = (column + 0.2 + hash01(key, 973) * 0.6) * cell;
        const y = (row + 0.2 + hash01(key, 977) * 0.6) * cell;
        if (x >= dem.width || y >= dem.height || outsideBiome(x, y)) continue;
        const terrainSuitability = terrain
          ? sampleAlpineForestTerrainSuitability(terrain, x, y)
          : undefined;
        const shelter = terrainSuitability?.shelter ?? 0.5;
        if ([[0, 0], [clear, 0], [-clear, 0], [0, clear], [0, -clear]].some(([dx, dy]) =>
          woodlandAt(x + dx, y + dy, shelter) > 0.02)) continue;
        const habitat = terrainSuitability ? { habitatWeight: terrainSuitability.habitatWeight } : {};
        candidates.push({ key, x, y, lone: true, ...habitat });
        // A third of them grow as a pair, crowns just touching.
        if (hash01(key, 979) < 0.3) {
          const side = hash01(key, 983) < 0.5 ? -1 : 1;
          const mateX = x + side * canopySize * (0.9 + hash01(key, 987) * 0.3);
          const mateY = y + canopySize * (hash01(key, 991) - 0.5) * 0.2;
          if (mateX >= 0 && mateX < dem.width) {
            candidates.push({ key: (Math.imul(key, 1597334677) ^ 0x7f4a7c15) | 0, x: mateX, y: mateY, lone: true, ...habitat });
          }
        }
      }
    }
  }
  return candidates;
}

const MOUNTAIN_FOOTHILL_PROP_CELL_SIZE = 8;
/** Default maximum receiver steps for the mountain boulder transport pass. */
export const MOUNTAIN_FOOTHILL_TRANSPORT_STEPS_DEFAULT = 100;

export interface MountainFoothillTerrainFeatures {
  slope: number;
  nearbySteepness: number;
  concavity: number;
  sourceBias: number;
  mountainProximity: number;
  /** Normalized routed-flow strength near the candidate. */
  flowAlignment: number;
  /** Downstream slope-break / hollow score where transported rock can settle. */
  depositionPotential: number;
  /** Upstream energy score used to distinguish scree source areas. */
  transportPotential: number;
  featureScore: number;
}

const MOUNTAIN_D8_OFFSETS: readonly [number, number][] = [
  [0, -1], [1, -1], [1, 0], [1, 1],
  [0, 1], [-1, 1], [-1, 0], [-1, -1],
];

/**
 * A compact, DEM-only rockfall field shared by preview and export. The
 * mountain illustration has a separate stroke pipeline, but both layers use
 * the same conditioned D8 receiver graph. Keeping the field here means a
 * boulder cluster follows the illustrated fall lines without making the SVG
 * or raster compositor responsible for geomorphic decisions.
 */
export interface MountainFoothillTransportField {
  /** Normalized supply generated on steep, exposed source cells. */
  source: Float32Array;
  /** Normalized material that arrived after downhill transport. */
  deposition: Float32Array;
  /** Normalized routed path strength, including the lateral fan spread. */
  routedFlow: Float32Array;
}

// Evans & Hungr's empirical minimum rockfall shadow angle for talus slopes;
// use it as a visual runout threshold, not as a universal stability limit.
const MOUNTAIN_ROCKFALL_RUNOUT_ANGLE_DEG = 27.5;
const MOUNTAIN_TALUS_ANGLE_DEG = 34;

function mountainFlowReceiver(dem: MountainDEMData, index: number): number {
  const x = index % dem.width;
  const y = Math.floor(index / dem.width);
  const direction = dem.flowDirection[index];
  if (direction >= 0 && direction < MOUNTAIN_D8_OFFSETS.length) {
    const [dx, dy] = MOUNTAIN_D8_OFFSETS[direction];
    const nx = x + dx;
    const ny = y + dy;
    if (nx >= 0 && ny >= 0 && nx < dem.width && ny < dem.height) {
      const next = ny * dem.width + nx;
      // A malformed or hand-built DEM can contain an uphill receiver. The
      // fallback below keeps the rock path downhill in that case.
      if (dem.elevation[next] <= dem.elevation[index] + 1e-3) return next;
    }
  }

  let receiver = -1;
  let lowest = dem.elevation[index];
  for (let candidateDirection = 0; candidateDirection < MOUNTAIN_D8_OFFSETS.length; candidateDirection++) {
    const [dx, dy] = MOUNTAIN_D8_OFFSETS[candidateDirection];
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= dem.width || ny >= dem.height) continue;
    const candidate = ny * dem.width + nx;
    if (dem.elevation[candidate] < lowest - 1e-3) {
      lowest = dem.elevation[candidate];
      receiver = candidate;
    }
  }
  return receiver;
}

function addMountainTransportDeposit(
  dem: MountainDEMData,
  field: Float32Array,
  index: number,
  amount: number,
  direction: number,
): void {
  if (amount <= 0 || index < 0 || index >= field.length) return;
  field[index] += amount;
  if (direction < 0 || direction >= MOUNTAIN_D8_OFFSETS.length) return;

  // A block fan is wider than a water pixel. Put a small, deterministic share
  // on either side of the receiver so adjacent gullies form a connected talus
  // patch instead of a one-cell line.
  const [dx, dy] = MOUNTAIN_D8_OFFSETS[direction];
  const x = index % dem.width;
  const y = Math.floor(index / dem.width);
  const lateralWeight = amount * 0.16;
  for (const sign of [-1, 1]) {
    const nx = x - dy * sign;
    const ny = y + dx * sign;
    if (nx < 0 || ny < 0 || nx >= dem.width || ny >= dem.height) continue;
    const lateral = ny * dem.width + nx;
    if (dem.isOcean[lateral] || dem.isRiverChannel[lateral] || dem.visualWaterMask?.[lateral]) continue;
    field[lateral] += lateralWeight;
  }
}

/**
 * Route a sparse set of rock sources through the mountain streamline graph.
 * This is intentionally an accumulated visual field rather than a physical
 * block solver: many steep cells feed the same receivers, and a slope break
 * converts that converging supply into a visible boulder/talus concentration.
 */
export function buildMountainFoothillTransportField(
  dem: MountainDEMData,
): MountainFoothillTransportField {
  const total = dem.width * dem.height;
  const source = new Float32Array(total);
  const deposition = new Float32Array(total);
  const routedFlow = new Float32Array(total);
  const minDimension = Math.min(dem.width, dem.height);
  // Keep the source count bounded for large export DEMs while allowing each
  // rockfall route enough receiver steps to reach a distant deposition fan.
  const sourceStride = Math.max(4, Math.round(minDimension / 180));
  const maxSteps = MOUNTAIN_FOOTHILL_TRANSPORT_STEPS_DEFAULT;
  const range = Math.max(1, dem.maxElevationM - dem.minElevationM);
  const logAccumulationScale = Math.log1p(Math.max(1, total));

  const sourcePotentialAt = (index: number): number => {
    if (dem.isOcean[index] || dem.isRiverChannel[index] || dem.visualWaterMask?.[index]) return 0;
    if (dem.biomeType[index] === 0) return 0;
    const slopePotential = clamp01((dem.slopeDeg[index] - 16) / 28);
    if (slopePotential <= 0) return 0;
    const mountainBand = clamp01((dem.normalizedElevation[index] - 0.18) / 0.64);
    const ruggedness = clamp01(
      Math.abs(dem.tpi[index]) / Math.max(1, range * 0.018) +
        Math.abs(dem.curvature[index]) / Math.max(1, range * 0.002),
    );
    const accumulation = clamp01(
      Math.log1p(Math.max(0, dem.flowAccumulation[index])) / logAccumulationScale,
    );
    const order = clamp01((dem.strahlerOrder[index] - 1) / 5);
    return clamp01(
      slopePotential *
        (0.38 + mountainBand * 0.38 + ruggedness * 0.24) *
        (0.68 + accumulation * 0.18 + order * 0.14),
    );
  };

  for (let sourceY = 1; sourceY < dem.height - 1; sourceY += sourceStride) {
    for (let sourceX = 1; sourceX < dem.width - 1; sourceX += sourceStride) {
      const sourceIndex = sourceY * dem.width + sourceX;
      const supply = sourcePotentialAt(sourceIndex);
      if (supply < 0.045) continue;
      source[sourceIndex] = Math.max(source[sourceIndex], supply);

      let current = sourceIndex;
      let energy = 0.34 + supply * 0.86;
      let previousSlope = dem.slopeDeg[current];
      for (let step = 0; step < maxSteps && energy > 0.035; step++) {
        if (dem.isOcean[current] || dem.isRiverChannel[current] || dem.visualWaterMask?.[current]) break;
        const receiver = mountainFlowReceiver(dem, current);
        const direction = receiver >= 0
          ? MOUNTAIN_D8_OFFSETS.findIndex(([dx, dy]) => {
              const x = current % dem.width;
              const y = Math.floor(current / dem.width);
              return y + dy === Math.floor(receiver / dem.width) &&
                x + dx === receiver % dem.width;
            })
          : -1;
        const currentSlope = dem.slopeDeg[current];
        const receiverSlope = receiver >= 0 ? dem.slopeDeg[receiver] : currentSlope;
        const slopeBreak = clamp01((currentSlope - receiverSlope - 1.0) / 18);
        const runoutSettling = clamp01(
          (MOUNTAIN_TALUS_ANGLE_DEG + 8 - receiverSlope) / 20,
        );
        const valley = clamp01(
          -dem.tpi[current] / Math.max(1, range * 0.025),
        );
        const accumulation = clamp01(
          Math.log1p(Math.max(0, dem.flowAccumulation[current])) / logAccumulationScale,
        );
        const residence = clamp01(
          0.08 + runoutSettling * 0.48 + slopeBreak * 0.48 +
            valley * 0.14 + accumulation * 0.14,
        );
        const depositIndex = receiver >= 0 ? receiver : current;
        const depositAmount = energy * residence * (0.82 + step * 0.012);
        addMountainTransportDeposit(dem, deposition, depositIndex, depositAmount, direction);
        addMountainTransportDeposit(dem, routedFlow, current, energy * (0.42 + accumulation * 0.58), direction);

        const mobility = clamp01((receiverSlope - MOUNTAIN_ROCKFALL_RUNOUT_ANGLE_DEG) / 30);
        const energyRetention = Math.max(
          0.52,
          Math.min(0.91, 0.61 + mobility * 0.22 + (1 - residence) * 0.08),
        );
        energy *= energyRetention;
        if (receiver < 0 || receiver === current) break;
        // Conditioned D8 flow should be acyclic. This guard also protects
        // small synthetic DEMs used by previews and tests.
        if (step > 0 && Math.abs(currentSlope - previousSlope) < 1e-6 && receiver === sourceIndex) break;
        previousSlope = currentSlope;
        current = receiver;
      }
    }
  }

  let maxDeposition = 0;
  let maxRouted = 0;
  for (let index = 0; index < total; index++) {
    maxDeposition = Math.max(maxDeposition, deposition[index]);
    maxRouted = Math.max(maxRouted, routedFlow[index]);
  }
  const depositionScale = Math.log1p(maxDeposition);
  const routedScale = Math.log1p(maxRouted);
  for (let index = 0; index < total; index++) {
    deposition[index] = depositionScale > 0
      ? clamp01(Math.log1p(deposition[index]) / depositionScale)
      : 0;
    routedFlow[index] = routedScale > 0
      ? clamp01(Math.log1p(routedFlow[index]) / routedScale)
      : 0;
  }
  return { source, deposition, routedFlow };
}

function sampleMountainFlowDeposition(
  dem: MountainDEMData,
  x: number,
  y: number,
  transportField?: MountainFoothillTransportField,
): Pick<MountainFoothillTerrainFeatures, 'flowAlignment' | 'depositionPotential' | 'transportPotential'> {
  if (transportField) {
    return {
      flowAlignment: clamp01(sampleScalarField(transportField.routedFlow, dem.width, dem.height, x, y)),
      depositionPotential: clamp01(sampleScalarField(transportField.deposition, dem.width, dem.height, x, y)),
      transportPotential: clamp01(
        sampleScalarField(transportField.source, dem.width, dem.height, x, y) * 0.62 +
          sampleScalarField(transportField.routedFlow, dem.width, dem.height, x, y) * 0.38,
      ),
    };
  }
  const startX = Math.max(0, Math.min(dem.width - 1, Math.round(x)));
  const startY = Math.max(0, Math.min(dem.height - 1, Math.round(y)));
  const total = dem.width * dem.height;
  const logAccumulationScale = Math.log1p(Math.max(1, total));
  let current = startY * dem.width + startX;
  let previousSlope = dem.slopeDeg[current];
  let deposition = 0;
  let transport = 0;
  let flowAlignment = 0;
  for (
    let step = 0;
    step < MOUNTAIN_FOOTHILL_TRANSPORT_STEPS_DEFAULT;
    step++
  ) {
    const cellX = current % dem.width;
    const cellY = Math.floor(current / dem.width);
    if (dem.isOcean[current] || dem.isRiverChannel[current] || dem.visualWaterMask?.[current]) break;
    const slope = dem.slopeDeg[current];
    const accumulation = clamp01(
      Math.log1p(Math.max(0, dem.flowAccumulation[current])) / logAccumulationScale,
    );
    const valley = clamp01(
      -dem.tpi[current] / Math.max(1, (dem.maxElevationM - dem.minElevationM) * 0.025),
    );
    const flat = 1 - clamp01((slope - 6) / 28);
    const slopeBreak = step === 0
      ? 0
      : clamp01((previousSlope - slope - 1.5) / 20);
    const residence = clamp01(flat * 0.44 + valley * 0.28 + slopeBreak * 0.42);
    const stepWeight = 0.72 + step * 0.045;
    deposition = Math.max(deposition, residence * stepWeight);
    transport = Math.max(
      transport,
      clamp01((slope - 12) / 34) * (0.42 + accumulation * 0.58),
    );
    flowAlignment = Math.max(flowAlignment, accumulation * (0.54 + step * 0.035));

    const direction = dem.flowDirection[current];
    if (direction < 0 || direction >= MOUNTAIN_D8_OFFSETS.length) break;
    const [dx, dy] = MOUNTAIN_D8_OFFSETS[direction];
    const nextX = cellX + dx;
    const nextY = cellY + dy;
    if (nextX < 0 || nextY < 0 || nextX >= dem.width || nextY >= dem.height) break;
    previousSlope = slope;
    current = nextY * dem.width + nextX;
  }
  return {
    flowAlignment: clamp01(flowAlignment),
    depositionPotential: clamp01(deposition),
    transportPotential: clamp01(transport),
  };
}

/**
 * Terrain signal for the small rock family. It deliberately samples a broad
 * neighbourhood: a boulder belongs below a face or at a gully outlet, not to
 * every individual pixel of a noisy slope raster.
 */
export function sampleMountainFoothillTerrain(
  dem: MountainDEMData,
  x: number,
  y: number,
  transportField?: MountainFoothillTransportField,
): MountainFoothillTerrainFeatures {
  const radius = Math.max(5, Math.min(18, Math.min(dem.width, dem.height) * 0.035));
  const range = Math.max(1, dem.maxElevationM - dem.minElevationM);
  const centreElevation = sampleScalarField(dem.elevation, dem.width, dem.height, x, y);
  const slope = sampleScalarField(dem.slopeDeg, dem.width, dem.height, x, y);
  let nearbySteepness = slope;
  let neighbourSum = 0;
  let neighbourCount = 0;
  for (let direction = 0; direction < 8; direction++) {
    const angle = direction * Math.PI / 4;
    for (const distance of [radius, radius * 1.8]) {
      const sampleX = x + Math.cos(angle) * distance;
      const sampleY = y + Math.sin(angle) * distance;
      nearbySteepness = Math.max(
        nearbySteepness,
        sampleScalarField(dem.slopeDeg, dem.width, dem.height, sampleX, sampleY),
      );
      neighbourSum += sampleScalarField(
        dem.elevation,
        dem.width,
        dem.height,
        sampleX,
        sampleY,
      );
      neighbourCount++;
    }
  }
  const neighbourAverage = neighbourSum / Math.max(1, neighbourCount);
  const concavity = clamp01((neighbourAverage - centreElevation) / (range * 0.018));
  const localRuggedness = clamp01(
    (Math.abs(neighbourAverage - centreElevation) / (range * 0.014) +
      (nearbySteepness - 18) / 34) * 0.5,
  );
  const footSuitability = 1 - clamp01((slope - 25) / 22);
  const sourceBias = clamp01(
    Math.max(
      (nearbySteepness - 22) / 28,
      concavity * 0.9,
      localRuggedness * 0.7,
    ) * footSuitability,
  );
  const normalized = sampleScalarField(
    dem.normalizedElevation,
    dem.width,
    dem.height,
    x,
    y,
  );
  const mountainBand = clamp01((normalized - 0.22) / 0.62);
  // A rugged patch elsewhere in the DEM is not automatically a mountain
  // foothill. Require a nearby highland core so the small rock marks do not
  // scatter across unrelated lowland terrain.
  const coreRadius = Math.max(
    8,
    Math.min(24, Math.min(dem.width, dem.height) * 0.025),
  );
  let mountainProximity = 0;
  const coreSamples = [
    [0, 0],
    [coreRadius, 0],
    [-coreRadius, 0],
    [0, coreRadius],
    [0, -coreRadius],
    [coreRadius * 0.72, coreRadius * 0.72],
    [-coreRadius * 0.72, coreRadius * 0.72],
    [coreRadius * 0.72, -coreRadius * 0.72],
    [-coreRadius * 0.72, -coreRadius * 0.72],
  ] as const;
  for (const [offsetX, offsetY] of coreSamples) {
    const sampleX = x + offsetX;
    const sampleY = y + offsetY;
    const ix = Math.max(0, Math.min(dem.width - 1, Math.round(sampleX)));
    const iy = Math.max(0, Math.min(dem.height - 1, Math.round(sampleY)));
    const index = iy * dem.width + ix;
    const coreBiome = dem.biomeType[index];
    const coreElevation = dem.normalizedElevation[index];
    const core = !isWaterAt(dem, sampleX, sampleY) &&
      (coreBiome === 0 || coreBiome === 1 ||
        (coreBiome === 2 && coreElevation > 0.42));
    if (!core) continue;
    const distance = Math.hypot(offsetX, offsetY);
    mountainProximity = Math.max(
      mountainProximity,
      clamp01(1 - distance / (coreRadius * 1.8)),
    );
  }
  const flowProcess = sampleMountainFlowDeposition(dem, x, y, transportField);
  return {
    slope,
    nearbySteepness,
    concavity,
    sourceBias,
    mountainProximity,
    ...flowProcess,
    featureScore: clamp01(
      sourceBias * (0.34 + mountainBand * 0.4) *
        (0.28 + mountainProximity * 0.5) *
        (0.76 + flowProcess.transportPotential * 0.24) +
        flowProcess.depositionPotential * 0.3 +
        flowProcess.flowAlignment * 0.1 +
        flowProcess.transportPotential * 0.08,
    ),
  };
}

function isMountainPermanentSnowAt(
  dem: MountainDEMData,
  x: number,
  y: number,
): boolean {
  const ix = Math.max(0, Math.min(dem.width - 1, Math.round(x)));
  const iy = Math.max(0, Math.min(dem.height - 1, Math.round(y)));
  const index = iy * dem.width + ix;
  const biome = dem.biomeType[index];
  const normalized = dem.normalizedElevation[index];
  const temperature = dem.temperatureC[index];
  return biome === 0 || (normalized > 0.72 && temperature < -2);
}

function chooseMountainFoothillAsset(
  assets: readonly VegetationRasterPropAsset[],
  key: number,
  salt: number,
): VegetationRasterPropAsset | undefined {
  if (assets.length === 0) return undefined;
  return assets[Math.min(assets.length - 1, Math.floor(hash01(key, salt) * assets.length))];
}

/**
 * Place terrain-led rock marks through the existing raster-prop path. The
 * boulder assets carry their 1x, 2x, and 3x footprints in the SVG metadata;
 * placements share a configurable cell scale and receive a deterministic
 * full-turn rotation so repeated charcoal outlines do not all face the same
 * direction.
 */
export function buildMountainFoothillPropPlacements(
  dem: MountainDEMData,
  options: ResolvedVegetationPatternOptions,
  profiler?: MountainProfiler,
  reportProgress?: VegetationPreparationReporter,
): VegetationRasterPropPlacement[] {
  const assets = options.rasterPropAssets.filter((asset) =>
    asset.placementRole === "mountain-foothill",
  );
  if (assets.length === 0 || options.mountainBoulderDensity <= 0) return [];

  const boulders = assets.filter((asset) => asset.key.includes("boulder"));
  const outcrops = assets.filter((asset) => asset.key.includes("outcrop"));
  const scree = assets.filter((asset) => asset.key.includes("scree"));
  const fallbackRockAssets = boulders.length > 0 ? boulders : assets;
  const chooseAvailableRockAsset = (
    candidates: readonly VegetationRasterPropAsset[],
    key: number,
    salt: number,
  ): VegetationRasterPropAsset | undefined =>
    chooseMountainFoothillAsset(
      candidates.length > 0 ? candidates : fallbackRockAssets,
      key,
      salt,
    );
  const densityScale = options.mountainBoulderDensity / 0.42;
  const mapReferenceScale = options.rasterPropScale === undefined
    ? Math.max(0.25, options.forestRenderScale)
    : Math.max(0.25, Math.max(dem.width, dem.height) / FOREST_REFERENCE_LONG_EDGE);
  const spacing = Math.max(16, 28 - Math.min(2, densityScale) * 7);
  const collisionGrid = new PoissonGrid(dem.width, dem.height, 4);
  reportProgress?.("Building mountain transport field");
  const transportFieldStop = profiler?.begin(
    "vegetation mountain foothill transport field",
  );
  const transportField = buildMountainFoothillTransportField(dem);
  transportFieldStop?.();
  const placements: VegetationRasterPropPlacement[] = [];

  const columns = Math.ceil(dem.width / spacing);
  const rows = Math.ceil(dem.height / spacing);
  reportProgress?.("Sampling mountain foothill placements", 0, (rows + 1) * (columns + 1));
  const candidateSamplingStop = profiler?.begin(
    "vegetation mountain foothill candidate sampling",
  );
  for (let row = 0; row <= rows; row++) {
    reportProgress?.(
      "Sampling mountain foothill placements",
      row * (columns + 1),
      (rows + 1) * (columns + 1),
    );
    for (let column = 0; column <= columns; column++) {
      const key = (
        Math.imul(column, 1103515245) ^
        Math.imul(row, 12345) ^
        options.seed ^
        0x4f1bbcdc
      ) | 0;
      const x = (column + 0.5 + (hash01(key, 941) - 0.5) * 0.72) * spacing;
      const y = (row + 0.5 + (hash01(key, 947) - 0.5) * 0.72) * spacing;
      if (x < 2 || y < 2 || x >= dem.width - 2 || y >= dem.height - 2) continue;
      const biome = biomeAt(dem, x, y);
      if (!assets.some((asset) => asset.eligibleBiomeIds.includes(biome))) continue;
      if (isWaterAt(dem, x, y) || isMountainPermanentSnowAt(dem, x, y)) continue;

      const terrain = sampleMountainFoothillTerrain(dem, x, y, transportField);
      if (
        terrain.slope > 39 ||
        terrain.mountainProximity < 0.28 ||
        terrain.featureScore < 0.05
      ) continue;
      const presence = (
        0.26 + terrain.featureScore * 0.34 + terrain.sourceBias * 0.12 +
        terrain.depositionPotential * 0.46 + terrain.flowAlignment * 0.1 +
        terrain.transportPotential * 0.12
      ) * Math.min(1.8, densityScale);
      if (hash01(key, 953) > presence) continue;

      const categoryRoll = hash01(key, 967);
      const sourceDriven = terrain.sourceBias > 0.48 || terrain.transportPotential > 0.5;
      const deposited = terrain.depositionPotential > 0.28;
      const asset = deposited && categoryRoll < 0.82
        ? chooseAvailableRockAsset(fallbackRockAssets, key, 969)
        : sourceDriven && categoryRoll < 0.06
        ? chooseAvailableRockAsset(scree, key, 971)
        : terrain.sourceBias > 0.34 && categoryRoll < 0.12
        ? chooseAvailableRockAsset(outcrops, key, 977)
          : chooseAvailableRockAsset(fallbackRockAssets, key, 983);
      if (!asset) continue;

      const placement: VegetationRasterPropPlacement = {
        x,
        y,
        rotation: hash01(key, 997) * Math.PI * 2,
        cellSize:
          MOUNTAIN_FOOTHILL_PROP_CELL_SIZE * options.mountainBoulderSize *
          mapReferenceScale,
        opacity: 0.84 + hash01(key, 991) * 0.12,
        biomeId: biome,
        assetKey: asset.key,
      };
      if (!isRasterPropPlacementValid(dem, placement, asset)) continue;
      const collisionRadius = Math.max(
        3,
        rasterPropFootprintRadius(placement, asset) * 0.46,
      );
      if (!collisionGrid.isClear(placement.x, placement.y, collisionRadius)) continue;
      collisionGrid.add(placement.x, placement.y, collisionRadius);
      placements.push(placement);
    }
  }
  reportProgress?.(
    "Sampling mountain foothill placements",
    (rows + 1) * (columns + 1),
    (rows + 1) * (columns + 1),
  );
  candidateSamplingStop?.();
  profiler?.recordMetric(
    "vegetation mountain foothill candidates",
    (columns + 1) * (rows + 1),
    "count",
  );
  profiler?.recordMetric(
    "vegetation mountain foothill props accepted",
    placements.length,
    "count",
  );
  return placements;
}

/** Which stand kind a raster prop belongs to, if any. */
function standPropKind(asset: VegetationRasterPropAsset): "tree" | "shrub" | undefined {
  if (asset.outlineGroup === "alpine-forest") return "tree";
  if (asset.outlineGroup === "wetland-forest") return "shrub";
  return undefined;
}

/** Seed salt for shrub candidates sharing a biome with trees, so the two kinds do not compete for the same spots. */
const SHRUB_CANDIDATE_SEED_SALT = 0x5a1b7e;

/** Raster props placed by biome (foothill boulders are placed separately). */
function placementRasterPropAssets(
  options: ResolvedVegetationPatternOptions,
): VegetationRasterPropAsset[] {
  return options.rasterPropAssets.filter((asset) =>
    (asset.placementRole ?? "vegetation") !== "mountain-foothill",
  );
}

/** The biomes props are placed in, in placement order. */
function rasterPropBiomeOrder(assets: readonly VegetationRasterPropAsset[]): number[] {
  return [...new Set(assets.flatMap((asset) => [...asset.eligibleBiomeIds]))];
}

/**
 * One biome's raster props. Each biome has its own collision grid and
 * candidates, so biomes can be placed independently (also on other workers)
 * and joined in `rasterPropBiomeOrder`.
 */
function placeRasterPropsInBiome(
  geometry: VegetationGeometry,
  dem: VegetationPlacementTerrain,
  options: ResolvedVegetationPatternOptions,
  vegetationAssets: readonly VegetationRasterPropAsset[],
  biome: number,
  profiler?: MountainProfiler,
  reportProgress?: VegetationPreparationReporter,
): void {
  const settings = rasterPropSettingsForBiome(options, biome);
  const kindDensity = { tree: settings.treeDensity, shrub: settings.shrubDensity };
  // Stand kinds turned off for this biome take no part in its placement,
  // including the habitat fields they would otherwise trigger.
  const biomeAssets = vegetationAssets.filter((asset) => {
    if (!asset.eligibleBiomeIds.includes(biome)) return false;
    const kind = standPropKind(asset);
    return kind === undefined || kindDensity[kind] > 0;
  });
  if (biomeAssets.length === 0) return;
  placeRasterProps(
    geometry,
    dem,
    {
      ...options,
      rasterPropAssets: biomeAssets,
      rasterPropDensity: settings.density,
      rasterPropClustering: settings.clustering,
    },
    biome,
    profiler,
    reportProgress,
    kindDensity,
  );
}

/** The biomes raster props are placed in, in placement order. */
export function rasterPropPlacementBiomes(rawOptions?: VegetationPatternOptions): number[] {
  return rasterPropBiomeOrder(placementRasterPropAssets(resolveVegetationPatternOptions(rawOptions)));
}

/**
 * The raster props of the given biomes, one list per biome. Concatenating
 * the lists of every biome in `rasterPropPlacementBiomes` order gives exactly
 * the placements of a full `buildVegetationGeometry` pass.
 */
export function placeRasterPropsInBiomes(
  dem: VegetationPlacementTerrain,
  rawOptions: VegetationPatternOptions | undefined,
  biomes: readonly number[],
  profiler?: MountainProfiler,
): VegetationRasterPropPlacement[][] {
  const options = resolveVegetationPatternOptions(rawOptions);
  const assets = placementRasterPropAssets(options);
  return biomes.map((biome) => {
    const geometry: VegetationGeometry = {
      width: dem.width,
      height: dem.height,
      paths: [],
      motifs: [],
      rasterProps: [],
    };
    placeRasterPropsInBiome(geometry, dem, options, assets, biome, profiler);
    return geometry.rasterProps ?? [];
  });
}

function placeRasterProps(
  geometry: VegetationGeometry,
  dem: VegetationPlacementTerrain,
  options: ResolvedVegetationPatternOptions,
  targetBiome?: number,
  profiler?: MountainProfiler,
  reportProgress?: VegetationPreparationReporter,
  standDensity?: { tree: number; shrub: number },
): void {
  const vegetationAssets = placementRasterPropAssets(options);
  if (vegetationAssets.length === 0) return;
  if (targetBiome === undefined) {
    for (const biome of rasterPropBiomeOrder(vegetationAssets)) {
      placeRasterPropsInBiome(geometry, dem, options, vegetationAssets, biome, profiler, reportProgress);
    }
    return;
  }
  if (options.rasterPropAssets.length === 0) return;
  const placements = (geometry.rasterProps ??= []);
  // The normalized forest control is authored against the live 2048px map.
  // Convert it to the current DEM domain before spacing, collision, and
  // placement geometry are generated. Legacy callers without the control keep
  // their existing pixel-valued behavior.
  const mapReferenceScale = options.rasterPropScale === undefined
    ? 1
    : Math.max(
        0.25,
        Math.max(dem.width, dem.height) / FOREST_REFERENCE_LONG_EDGE,
      ) * options.rasterPropScale;
  const propCellSize = options.rasterPropCellSize * mapReferenceScale;
  const collisionGrid = new PoissonGrid(
    dem.width,
    dem.height,
    Math.max(4, propCellSize * 0.5),
  );
  // Only biome 7 placements read it (placement keeps to the target biome).
  const hasWetlandHabitatRasterProps = targetBiome === 7 && vegetationAssets.some((asset) =>
    asset.eligibleBiomeIds.includes(7) && asset.placementRole !== "wetland",
  );
  const wetlandWaterDistance = hasWetlandHabitatRasterProps
    ? profiler
      ? profiler.measure("vegetation wetland image distance", () =>
          buildWetlandImageWaterDistance(dem, profiler),
        )
      : buildWetlandImageWaterDistance(dem, profiler)
    : undefined;
  // Trees and shrubs grow as stands: each kind gets its own woodland-style
  // candidates at that kind's density for this biome.
  const kindDensity = standDensity ?? { tree: options.rasterPropDensity, shrub: options.rasterPropDensity };
  // Stand plants see the biome borders blended (the "Biome blend" width).
  const standBiomeAt = blendedBiomeLookup(
    dem,
    Math.max(0, options.forestSettings.biomeBlend) * propCellSize * STAND_TREE_SIZE_CELLS,
    options.seed,
  );
  const forestAssets = vegetationAssets.filter((asset) =>
    asset.eligibleBiomeIds.includes(targetBiome) && standPropKind(asset) !== undefined,
  );
  const forestCandidatesByAsset = new Map<
    VegetationRasterPropAsset,
    ForestCandidate[]
  >();
  const forestCandidateStop = forestAssets.length > 0
    ? profiler?.begin("vegetation forest candidate generation and grouping")
    : undefined;
  const hasTrees = kindDensity.tree > 0 &&
    forestAssets.some((asset) => standPropKind(asset) === "tree");
  for (const kind of ["tree", "shrub"] as const) {
    const kindAssets = forestAssets.filter((asset) => standPropKind(asset) === kind);
    if (kindAssets.length === 0 || kindDensity[kind] <= 0) continue;
    const forestCandidates = buildForestCandidates(
      dem,
      propCellSize * Math.max(
        ...kindAssets.map(asset => Math.max(
          asset.renderWidthCells ?? asset.footprintWidthCells,
          asset.renderHeightCells ?? asset.footprintHeightCells,
        )),
      ),
      {
        ...options,
        rasterPropDensity: kindDensity[kind],
        seed: kind === "shrub" && hasTrees ? options.seed ^ SHRUB_CANDIDATE_SEED_SALT : options.seed,
      },
      reportProgress,
      // Trees read the terrain for shelter-shaped clearings and habitat.
      kind === "tree" ? dem : undefined,
      targetBiome,
      standBiomeAt,
    );
    reportProgress?.("Grouping forest candidates");
    for (let index = 0; index < forestCandidates.length; index++) {
      const candidate = forestCandidates[index];
      const assetIndex = Math.floor(hash01(candidate.key, 937) * kindAssets.length);
      // hash01 can produce exactly 1 for its maximum uint value. The previous
      // per-asset filter then matched no asset for that candidate.
      if (assetIndex >= kindAssets.length) continue;
      const asset = kindAssets[assetIndex];
      let grouped = forestCandidatesByAsset.get(asset);
      if (!grouped) {
        grouped = [];
        forestCandidatesByAsset.set(asset, grouped);
      }
      grouped.push(candidate);
      if ((index & 4095) === 4095 || index === forestCandidates.length - 1) {
        reportProgress?.("Grouping forest candidates", index + 1, forestCandidates.length);
      }
    }
  }
  forestCandidateStop?.();
  for (let assetIndex = 0; assetIndex < vegetationAssets.length; assetIndex++) {
    const asset = vegetationAssets[assetIndex];
    if (!asset.eligibleBiomeIds.includes(targetBiome)) continue;
    const forest = forestAssets.includes(asset);
    const kind = standPropKind(asset);
    const propDensity = kind ? kindDensity[kind] : options.rasterPropDensity;
    if (propDensity <= 0) continue;
    const footprint = Math.max(
      asset.footprintWidthCells,
      asset.footprintHeightCells,
    );
    const spacing = Math.max(
      12,
      propCellSize * footprint *
        (footprint > 1 ? 1.25 : 1.1) /
        Math.sqrt(Math.max(0.08, propDensity)),
    );
    const candidateGenerationStop = profiler?.begin(
      "vegetation raster prop candidate generation",
    );
    const candidates = forest
      ? forestCandidatesByAsset.get(asset) ?? []
      : buildClusteredRasterPropCandidates(
          dem,
          spacing,
          propDensity,
          options.rasterPropClustering,
          options.rasterPropStandSize,
          options.seed,
          0x4f1bbcdc ^ Math.imul(assetIndex + 1, 0x27d4eb2d),
        );
    candidateGenerationStop?.();
    profiler?.recordMetric(
      "vegetation raster prop candidates",
      candidates.length,
      "count",
    );
    let acceptedForAsset = 0;
    const tryPlaceCandidate = (candidate: ForestCandidate): boolean => {
      const candidateBiome = forest
        ? standBiomeAt(candidate.x, candidate.y)
        : biomeAt(dem, candidate.x, candidate.y);
      if (candidateBiome !== targetBiome) return false;
      if (options.forestClearing && inForestClearing(options.forestClearing, candidate.x / dem.width, candidate.y / dem.height)) {
        return false;
      }
      // River silt carries few plants (wetland plants excepted).
      if (
        asset.placementRole !== "wetland" &&
        hash01(candidate.key, 857) < siltCoverAt(dem, candidate.x, candidate.y) * SILT_PLANT_THINNING
      ) return false;
      if (forest && kind === "tree") {
        const habitatWeight = candidate.habitatWeight ??
          sampleAlpineForestTerrainSuitability(dem, candidate.x, candidate.y).habitatWeight;
        if (hash01(candidate.key, 941) >= habitatWeight) return false;
      }
      const placement: VegetationRasterPropPlacement = {
        x: candidate.x,
        y: candidate.y,
        rotation: forest || asset.placementRole === "wetland"
          ? 0
          : hash01(candidate.key, 829) * Math.PI * 2,
        cellSize: propCellSize,
        opacity: 1,
        biomeId: candidateBiome,
        assetKey: asset.key,
        ...(candidate.lone ? { lone: true } : {}),
      };
      if (
        placement.biomeId === 7 && wetlandWaterDistance &&
        asset.placementRole !== "wetland"
      ) {
        const index =
          Math.round(placement.y) * dem.width + Math.round(placement.x);
        const habitatAffinity = wetlandImagePropHabitatAtDistance(
          wetlandWaterDistance[index],
          options,
        );
        // Keep wetland-habitat props on the same normalized distance-gradient
        // band that is shown by the dryness-map diagnostic. The wetland's own
        // shrubs only build this field alongside such props, so they keep
        // their placement whether or not it exists.
        if (
          habitatAffinity <= 0 ||
          hash01(candidate.key, 839) > habitatAffinity
        ) {
          return false;
        }
      }
      if (!isRasterPropPlacementValid(dem, placement, asset)) return false;
      // Authored raster footprints describe the visible envelope, but natural
      // stands are allowed to overlap that envelope. Reserve only a fraction
      // of it so members of one cluster can interleave while separate patches
      // still remain legible.
      const footprintRadius = rasterPropFootprintRadius(placement, asset);
      const overlapFactor = forest ? 0.23 :
        footprint > 1
          ? 0.72 -
            options.rasterPropClustering * 0.15 -
            options.rasterPropStandSize * 0.08
          : 0.46 -
            options.rasterPropClustering * 0.12 -
            options.rasterPropStandSize * 0.06;
      const collisionRadius = forest
        ? Math.max(2, rasterPropRenderRadius(placement, asset) * 0.30)
        : footprintRadius * overlapFactor;
      if (!collisionGrid.isClear(placement.x, placement.y, collisionRadius)) {
        return false;
      }
      collisionGrid.add(placement.x, placement.y, collisionRadius);
      placements.push(placement);
      acceptedForAsset++;
      return true;
    };
    const candidateValidationStop = profiler?.begin(
      "vegetation raster prop candidate validation",
    );
    const forestValidationStop = forest
      ? profiler?.begin("vegetation forest placement validation")
      : undefined;
    reportProgress?.(`Checking ${asset.key} placements`, 0, candidates.length);
    for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
      const candidate = candidates[candidateIndex];
      tryPlaceCandidate(candidate);
      if ((candidateIndex & 1023) === 1023 || candidateIndex === candidates.length - 1) {
        reportProgress?.(`Checking ${asset.key} placements`, candidateIndex + 1, candidates.length);
      }
    }

    // Forest props can be sparse relative to the whole DEM. A single candidate
    // pass can miss narrow valid interiors, so sample a coarse grid only when
    // the normal pass found nothing.
    const needsCoverageFallback = asset.outlineGroup === "wetland-forest" ||
      asset.eligibleBiomeIds.some((biomeId) => biomeId === 2 || biomeId === 3);
    if (acceptedForAsset === 0 && needsCoverageFallback) {
      const coverageSpacing = Math.max(
        12,
        Math.min(spacing * 0.5, propCellSize * 2),
      );
      const columns = Math.ceil(dem.width / coverageSpacing);
      const rows = Math.ceil(dem.height / coverageSpacing);
      const targetPlacements = Math.max(
        3,
        Math.round(
          (dem.width * dem.height) /
            Math.max(1, spacing * spacing) *
            propDensity *
            0.15,
        ),
      );
      for (let row = 0; row <= rows && acceptedForAsset < targetPlacements; row++) {
        for (
          let column = 0;
          column <= columns && acceptedForAsset < targetPlacements;
          column++
        ) {
          const key =
            (Math.imul(column, 1103515245) ^
              Math.imul(row, 12345) ^
              options.seed ^
              0x6d2b79f5 ^
              Math.imul(assetIndex + 1, 0x27d4eb2d)) |
            0;
          tryPlaceCandidate({
            key,
            x:
              (column + 0.5 + (hash01(key, 881) - 0.5) * 0.54) *
              coverageSpacing,
            y:
              (row + 0.5 + (hash01(key, 883) - 0.5) * 0.54) *
              coverageSpacing,
          });
        }
      }
    }
    forestValidationStop?.();
    candidateValidationStop?.();
    profiler?.recordMetric(
      "vegetation raster props accepted",
      acceptedForAsset,
      "count",
    );
  }
}

/** Build only raster prop coordinates without the broader vegetation fields. */
export function buildVegetationRasterPropPlacements(
  terrain: VegetationPlacementTerrain,
  rawOptions?: VegetationPatternOptions,
  profiler?: MountainProfiler,
): VegetationRasterPropPlacement[] {
  const options = resolveVegetationPatternOptions(rawOptions);
  const geometry: VegetationGeometry = {
    width: terrain.width,
    height: terrain.height,
    paths: [],
    motifs: [],
    rasterProps: [],
  };
  placeRasterProps(geometry, terrain, options, undefined, profiler);
  return geometry.rasterProps ?? [];
}

/**
 * Which half of the vegetation pipeline to run. Streamline paths and motifs
 * ("flow") and raster props with their forest stands ("props") share no
 * state, so two workers can build them side by side and merge the halves.
 */
export type VegetationLayerPart = "all" | "flow" | "props";

/** Montane meadow: the biome the land tint's grass flats are drawn as. */
const MEADOW_BIOME_ID = 20;

/**
 * The flow lines' view of the ground. Flat, low ground that the land tint
 * paints green counts as meadow even inside the rock and forest belts, so it
 * gets flow lines and an inked border like any meadow. Props keep the real
 * biomes.
 */
export function withMountainGrassGround(dem: MountainDEMData): MountainDEMData {
  let biomeType: Uint8Array | undefined;
  const elevationRange = Math.max(1e-6, dem.maxElevationM - dem.minElevationM);
  for (let index = 0; index < dem.biomeType.length; index++) {
    const biome = dem.biomeType[index];
    if (GRASS_GROUND_BIOME_IDS.has(biome) || !isMountainTintBiome(biome)) continue;
    const normElev = dem.normalizedElevation?.[index]
      ?? (dem.elevation[index] - dem.minElevationM) / elevationRange;
    if (mountainGrassAmount(dem.slopeDeg[index], normElev, dem.tpi?.[index] ?? 0) < 0.5) continue;
    biomeType ??= dem.biomeType.slice();
    biomeType[index] = MEADOW_BIOME_ID;
  }
  return biomeType ? { ...dem, biomeType } : dem;
}

/**
 * A flow cache for tracing: the potential grid from the GPU (or filled
 * lazily on the CPU when the GPU is unavailable), attached to `sampling`
 * with lazy population for anything still missing.
 */
function buildTracingFlowCache(
  dem: MountainDEMData,
  options: ResolvedVegetationPatternOptions,
  sampling: VegetationFlowSampling,
  materialBoundary: Uint8Array,
  flowNoise: SimplexNoise,
  densityNoise: SimplexNoise,
  profiler?: MountainProfiler,
): VegetationFlowCache {
  const stop = profiler?.begin("vegetation flow field grid");
  const cache = createVegetationFlowCache(dem, options.coordinateOffsetX, options.coordinateOffsetY, materialBoundary);
  const potential = renderVegetationPotentialGl({
    domain: vegetationFieldDomain(dem, options, sampling),
    flowSeed: options.seed + 907,
    gridOriginX: cache.gridOriginX,
    gridOriginY: cache.gridOriginY,
    gridWidth: cache.width,
    gridHeight: cache.height,
    flowSalt: (options.seed + 1907) | 0,
    swirlStrength: options.swirlStrength,
    flowScale: sampling.flowScale,
    swirlScale: sampling.swirlScale,
    cellSize: sampling.cellSize,
  });
  if (potential) {
    cache.potential.set(potential);
    cache.potentialReady.fill(1);
  }
  profiler?.recordMetric("vegetation flow field grid on GPU", potential ? 1 : 0, "gpu");
  sampling.flowCache = cache;
  sampling.potentialPopulate = (gridX, gridY) => flowPotentialAtDirect(dem, flowNoise, gridX, gridY, options, sampling);
  sampling.suitabilityPopulate = (gridX, gridY) => sampleVegetationSuitabilityDirect(dem, gridX, gridY, densityNoise, options);
  stop?.();
  return cache;
}

function buildVegetationFlowGeometry(
  geometry: VegetationGeometry,
  sourceDem: MountainDEMData,
  options: ResolvedVegetationPatternOptions,
  profiler: MountainProfiler | undefined,
  reportProgress: VegetationPreparationReporter | undefined,
): void {
  const dem = withMountainGrassGround(sourceDem);
  const densityNoise = new SimplexNoise(options.seed + 101);
  const flowNoise = new SimplexNoise(options.seed + 907);
  reportProgress?.("Preparing vegetation boundaries");
  const materialBoundary = buildVegetationMaterialBoundary(dem);
  const flowSampling = createVegetationFlowSampling(
    dem,
    options,
    materialBoundary,
  );
  // With GPU fields, seeds and traces read the shared two-pixel field cache:
  // its potential grid comes from one GPU pass (the grid the wash uses), and
  // the samplers still evaluate analytically near material boundaries, water
  // and their stop thresholds. Traces then cost a fraction of the analytic
  // sampler's, while strokes keep their style; single strokes can shift a
  // little, since interpolation nudges where each one stops and which later
  // ones fit. Without GPU fields (?mountainGpu=cpu) topology stays on the
  // analytic sampler, and the cache is attached after it for the overlay.
  const tracingCache = options.gpuFields
    ? buildTracingFlowCache(dem, options, flowSampling, materialBoundary, flowNoise, densityNoise, profiler)
    : undefined;
  reportProgress?.("Preparing vegetation distance fields");
  const waterDistanceStop = profiler?.begin("vegetation water distance");
  const waterDistance = buildVegetationWaterDistance(dem, profiler);
  waterDistanceStop?.();
  let flowGridCandidates = 0;
  let flowTraceAttempts = 0;
  let flowTracedPaths = 0;
  let flowCollisionRejects = 0;
  const borderStop = profiler?.begin("vegetation biome borders");
  const borderPaths: VegetationStrokePath[] = [];
  if (options.motifDensity > 0 && options.earthCliffs !== "town") {
    reportProgress?.("Tracing biome borders");
    // Stands cover their biome's edge, so the more open side draws a border
    // between two grass biomes.
    const standDensity = (biomeId: number): number => {
      const settings = rasterPropSettingsForBiome(options, biomeId);
      return settings.treeDensity + settings.shrubDensity;
    };
    for (const [index, border] of traceGrassBiomeBorders(dem, GRASS_GROUND_BIOME_IDS, standDensity).entries()) {
      const key = (Math.imul(index + 1, 0x2c1b3c6d) ^ Math.imul(border.biomeId, 0x297a2d39) ^ options.seed ^ 0x5bd1e995) | 0;
      const path: VegetationStrokePath = {
        key,
        biomeId: border.biomeId,
        width: 0.9,
        dashPhase: hash01(key, 59) * 19,
        points: border.points,
        border: true,
      };
      geometry.paths.push(path);
      borderPaths.push(path);
      // The grass lies on the +normal side of the path, where the SVGs draw
      // their tufts, so the marks grow into the grass.
      placeMotifsAlongPath(geometry, dem, path, options, border.biomeId);
    }
  }
  borderStop?.();
  if (options.density > 0) {
    const spacing = Math.max(
      7,
      17 / Math.sqrt(Math.max(0.08, options.density)) / options.patternScale,
    );
    const seedPoisson = new PoissonGrid(dem.width, dem.height, spacing * 0.72);
    const maximumFlowStrokeRadius = maximumRenderedFlowStrokeRadius(options);
    const pathPoisson = new PoissonGrid(
      dem.width,
      dem.height,
      maximumFlowStrokeRadius,
    );
    // Streamlines stop short of the inked borders and the tufts that rise
    // from them, about a quarter of a mark's size.
    const borderRadius = Math.max(
      maximumFlowStrokeRadius,
      0.25 * 14 * options.patternScale * options.motifSize,
    );
    const borderPoisson = new PoissonGrid(dem.width, dem.height, borderRadius);
    for (const path of borderPaths) {
      for (const point of path.points) {
        borderPoisson.add(point.x, point.y, borderRadius);
      }
    }
    const columns = Math.ceil(dem.width / spacing);
    const rows = Math.ceil(dem.height / spacing);
    const totalFlowCandidates = (rows + 1) * (columns + 1);
    reportProgress?.("Tracing vegetation patterns", 0, totalFlowCandidates);
    const maximumSteps = Math.max(
      5,
      Math.round((11 * options.strokeLength) / options.patternScale),
    );

    const flowSamplingStop = profiler?.begin("vegetation flow seed sampling");
    for (let row = 0; row <= rows; row++) {
      reportProgress?.(
        "Tracing vegetation patterns",
        row * (columns + 1),
        totalFlowCandidates,
      );
      for (let column = 0; column <= columns; column++) {
        flowGridCandidates++;
        const key =
          (Math.imul(column, 374761393) ^
            Math.imul(row, 668265263) ^
            options.seed) |
          0;
        const x = (column + 0.5 + (hash01(key, 41) - 0.5) * 0.74) * spacing;
        const y = (row + 0.5 + (hash01(key, 43) - 0.5) * 0.74) * spacing;
        if (x < 1 || y < 1 || x >= dem.width - 1 || y >= dem.height - 1)
          continue;
        // Sand desert and coastal dune beaches use the procedural dune renderer, not flow lines.
        if (isAnyDunePixel(options.desertDunes, biomeAt(dem, x, y))) continue;
        const suitability = sampleVegetationSuitabilityAt(
          dem,
          x,
          y,
          densityNoise,
          options,
          flowSampling,
        );
        const seedChance = hash01(key, 47);
        // The cheap tests come first: the edge weight below can only lower
        // this chance, and takes five potential samples.
        if (seedChance > Math.min(1, suitability * options.density * 0.94)) continue;
        const clearance = spacing * (0.62 + (1 - suitability) * 0.28);
        // PoissonGrid now treats values as physical radii. Halving the old
        // seed clearance preserves the intended density-based centre spacing.
        const seedRadius = clearance * 0.5;
        if (!seedPoisson.isClear(x, y, seedRadius)) continue;
        const edgeWeight = sampleVegetationFlowEdgeWeightAt(
          dem,
          flowNoise,
          x,
          y,
          options,
          flowSampling,
        );
        // Keep a small chance of an isolated mark, then strongly favour the
        // contour bands around each flow cell. This is what leaves the centres
        // legible instead of coating the entire biome with universal hatching.
        const edgePresence = Math.min(1, 0.08 + edgeWeight * 1.3);
        if (
          seedChance >
          Math.min(1, suitability * options.density * 0.94 * edgePresence)
        )
          continue;

        flowTraceAttempts++;
        const traceSeedState: VegetationTraceSeedState = {
          suitability,
          edgeWeight,
        };
        const traceStop = profiler?.begin("vegetation flow path tracing");
        const backward = traceHalfPath(
          dem,
          waterDistance,
          densityNoise,
          flowNoise,
          options,
          flowSampling,
          x,
          y,
          -1,
          maximumSteps,
          traceSeedState,
        ).reverse();
        const forward = traceHalfPath(
          dem,
          waterDistance,
          densityNoise,
          flowNoise,
          options,
          flowSampling,
          x,
          y,
          1,
          maximumSteps,
          traceSeedState,
        );
        const tracedPoints = [...backward, { x, y }, ...forward];
        traceStop?.();
        if (tracedPoints.length < 5) continue;
        flowTracedPaths++;
        const smoothingStop = profiler?.begin("vegetation path smoothing");
        const points = smoothVegetationPath(
          tracedPoints,
          dem,
          densityNoise,
          options,
          flowSampling,
        );
        smoothingStop?.();
        const pathWidth = 0.72 + hash01(key, 53) * 0.42;
        const lineRadius = Math.max(
          maximumFlowStrokeRadius,
          pathWidth * options.strokeThickness,
        );
        // Cut the streamline where it reaches an inked border; each piece
        // that stays clear is kept as its own streamline.
        const pieces: VegetationStrokePoint[][] = [[]];
        for (const point of points) {
          if (borderPoisson.isClear(point.x, point.y, lineRadius)) {
            pieces[pieces.length - 1].push(point);
          } else if (pieces[pieces.length - 1].length > 0) {
            pieces.push([]);
          }
        }
        let accepted = false;
        for (const [pieceIndex, piece] of pieces.entries()) {
          if (piece.length < 5) continue;
          // A traced streamline can curve toward an older one after its seed
          // passes. Check the sampled centreline with the actual ink radius;
          // pairwise radius sums give 2x thickness for equal-width lines.
          if (
            piece.some(
              (point) => !pathPoisson.isClear(point.x, point.y, lineRadius),
            )
          ) {
            flowCollisionRejects++;
            continue;
          }
          accepted = true;
          for (const point of piece) {
            pathPoisson.add(point.x, point.y, lineRadius);
          }
          const pieceKey = pieceIndex === 0
            ? key
            : (key ^ Math.imul(pieceIndex, 0x27d4eb2d)) | 0;
          const path: VegetationStrokePath = {
            key: pieceKey,
            biomeId: biomeAt(dem, x, y),
            width: pathWidth,
            dashPhase: hash01(pieceKey, 59) * 19,
            points: piece,
          };
          geometry.paths.push(path);
          const motifPlacementStop = profiler?.begin(
            "vegetation motif placement",
          );
          placeMotifsAlongPath(geometry, dem, path, options);
          motifPlacementStop?.();
        }
        if (accepted) seedPoisson.add(x, y, seedRadius);
      }
    }
    reportProgress?.("Tracing vegetation patterns", totalFlowCandidates, totalFlowCandidates);
    flowSamplingStop?.();
  }
  reportProgress?.("Caching vegetation fields");
  geometry.flowCache = createVegetationFlowCache(
    dem,
    options.coordinateOffsetX,
    options.coordinateOffsetY,
    materialBoundary,
  );
  // The potential depends on coordinates and the flow noise only, so the
  // overlay reuses the tracing grid. Its suitability is left to the overlay,
  // which samples a different DEM (without the grass ground).
  if (tracingCache) {
    geometry.flowCache.potential.set(tracingCache.potential);
    geometry.flowCache.potentialReady.set(tracingCache.potentialReady);
  }
  if (profiler) {
    profiler.recordMetric("vegetation flow grid candidates", flowGridCandidates, "count");
    profiler.recordMetric("vegetation flow trace attempts", flowTraceAttempts, "count");
    profiler.recordMetric("vegetation flow traced paths", flowTracedPaths, "count");
    profiler.recordMetric("vegetation flow collision rejects", flowCollisionRejects, "count");
    profiler.recordMetric("vegetation paths", geometry.paths.length, "count");
    profiler.recordMetric(
      "vegetation path points",
      geometry.paths.reduce((total, path) => total + path.points.length, 0),
      "count",
    );
    profiler.recordMetric(
      "vegetation path segments",
      geometry.paths.reduce(
        (total, path) => total + Math.max(0, path.points.length - 1),
        0,
      ),
      "count",
    );
    profiler.recordMetric("vegetation motifs", geometry.motifs.length, "count");
  }
}

function buildVegetationPropGeometry(
  geometry: VegetationGeometry,
  dem: MountainDEMData,
  options: ResolvedVegetationPatternOptions,
  profiler: MountainProfiler | undefined,
  reportProgress: VegetationPreparationReporter | undefined,
  rasterPropPlacements?: readonly VegetationRasterPropPlacement[],
  deferStands = false,
): void {
  const rasterPlacementStop = profiler?.begin(
    "vegetation raster prop placement",
  );
  reportProgress?.("Placing raster vegetation");
  if (rasterPropPlacements) {
    // Placed per biome elsewhere (in parallel) and joined in biome order.
    geometry.rasterProps = [...rasterPropPlacements];
  } else {
    placeRasterProps(geometry, dem, options, undefined, profiler, reportProgress);
  }
  rasterPlacementStop?.();
  const foothillPlacementStop = profiler?.begin(
    "vegetation mountain foothill placement",
  );
  const foothillPlacements = buildMountainFoothillPropPlacements(
    dem,
    options,
    profiler,
    reportProgress,
  );
  foothillPlacementStop?.();
  if (geometry.rasterProps) {
    // Foothill placement counts scale with export resolution. Appending with
    // spread syntax turns the whole placement list into call arguments and
    // can overflow the JavaScript argument stack on large exports.
    for (const placement of foothillPlacements) {
      geometry.rasterProps.push(placement);
    }
  }
  if (!deferStands) {
    const standStop = profiler?.begin("vegetation forest stand geometry");
    reportProgress?.("Building forest stands");
    buildPropStands(geometry, dem, options, profiler);
    standStop?.();
  }
  if (profiler) {
    profiler.recordMetric(
      "vegetation raster props",
      Math.max(0, (geometry.rasterProps?.length ?? 0) - foothillPlacements.length),
      "count",
    );
    profiler.recordMetric(
      "vegetation mountain foothill props",
      foothillPlacements.length,
      "count",
    );
  }
}

/** Joins the halves built by two `buildVegetationGeometry` parts. */
export function mergeVegetationGeometry(
  flow: VegetationGeometry,
  props: VegetationGeometry,
): VegetationGeometry {
  return { ...flow, rasterProps: props.rasterProps, stands: props.stands, cliffs: props.cliffs };
}

export function buildVegetationGeometry(
  dem: MountainDEMData,
  rawOptions?: VegetationPatternOptions,
  profiler?: MountainProfiler,
  onProgress?: VegetationPreparationReporter,
  part: VegetationLayerPart = "all",
  /** Placements from `placeRasterPropsInBiomes`, joined in biome order. */
  rasterPropPlacements?: readonly VegetationRasterPropPlacement[],
  /**
   * Leave the stand placements in `rasterProps` for finishPropStands, so
   * the caller can build the stands on several workers.
   */
  deferStands = false,
): VegetationGeometry {
  const reportProgress = createThrottledPreparationReporter(onProgress);
  const options = resolveVegetationPatternOptions(rawOptions);
  const geometry: VegetationGeometry = {
    width: dem.width,
    height: dem.height,
    paths: [],
    motifs: [],
    rasterProps: [],
  };
  if (part !== "props") buildVegetationFlowGeometry(geometry, dem, options, profiler, reportProgress);
  if (part !== "flow") {
    buildVegetationPropGeometry(geometry, dem, options, profiler, reportProgress, rasterPropPlacements, deferStands);
  }
  return geometry;
}

/** Raster props drawn as pen-and-ink stands instead of one by one. */
interface PropStandGroup {
  id: string;
  isMember: (asset: VegetationRasterPropAsset) => boolean;
  /** Tree shape a biome's stands of this group are drawn in. */
  forest: (biomeId: number) => ForestInkType;
  /** Plant size relative to a stand tree. */
  size: number;
  seedSalt: number;
  /**
   * Stand look from a biome's style: the body colour the wash and plant
   * fills are shaded from, and the profile's accent plants with their share.
   */
  style: (
    biome: ReturnType<typeof propStandStyleForBiome>,
    settings: ForestRenderSettings,
  ) => { body: string; accent?: { body: string; trunk: string; share: number } };
}

/**
 * Tree shape per mountain biome: conifers in the subalpine forest and on
 * the cold or high ground around it (tundra, montane meadows, rocky desert
 * juniper and pinyon), broadleaf trees in the woodland and along rivers,
 * floodplains and the lowland grass and steppe biomes.
 */
const CONIFER_BIOMES: ReadonlySet<number> = new Set([2, 3, 16, 20]);

/**
 * Line weight per kind of tree in the map's stands, as tuned in /forest-lab:
 * the front row boldest, the grass dots finest. The "Line thickness" setting
 * scales them all together.
 */
const STAND_LINE_WEIGHTS: ForestInkPens = {
  front: 1.43,
  second: 1.4,
  back: 1.34,
  nearEdge: 1.31,
  fill: 1.3,
  lone: 1.28,
  grass: 1.1,
};

export function standForestType(biomeId: number): ForestInkType {
  return CONIFER_BIOMES.has(biomeId) ? "conifer" : "deciduous";
}

/**
 * Every stand group shares one workflow (placement, stand mask, geometry,
 * painting); a new plant kind is a new row here plus its tree shape.
 */
const PROP_STAND_GROUPS: readonly PropStandGroup[] = [
  {
    id: "alpine-forest",
    isMember: (asset) => asset.outlineGroup === "alpine-forest",
    forest: standForestType,
    size: 1,
    seedSalt: 0,
    style: (biome) => ({ body: biome.tree }),
  },
  {
    id: "wetland-shrubs",
    isMember: (asset) => asset.outlineGroup === "wetland-forest" && asset.family === "shrub",
    forest: () => "shrub",
    size: 0.75,
    seedSalt: 0x5a1b7e,
    // A shrub stand's accent plants are the biome's trees.
    style: (biome, settings) => ({
      body: biome.shrub,
      accent: { body: biome.tree, trunk: settings.wetlandWoodColor, share: biome.shrubTreeShare },
    }),
  },
];

function propStandGroupStyle(
  group: PropStandGroup,
  options: Pick<ResolvedVegetationPatternOptions, "forestSettings" | "rasterPropBiomeSettings">,
  biomeId: number,
) {
  return group.style(
    propStandStyleForBiome(options.forestSettings, options.rasterPropBiomeSettings, biomeId),
    options.forestSettings,
  );
}

/** One wash colour field per biome share field and colour set. */
const propStandWashFields = new WeakMap<PropStandBiomeShares, ForestInkWashField>();

/** The group's wash colours mixed by the biome shares (NaN far from any plant). */
function propStandWashField(
  group: PropStandGroup,
  options: Pick<ResolvedVegetationPatternOptions, "forestSettings" | "rasterPropBiomeSettings">,
  biomeShares: PropStandBiomeShares,
): ForestInkWashField | undefined {
  const colors = biomeShares.biomeIds.map((biomeId) => propStandGroupStyle(group, options, biomeId).body);
  const key = JSON.stringify(colors);
  const cached = propStandWashFields.get(biomeShares);
  if (cached?.key === key) return cached;
  const rgbs = colors.map((color) => parseHexColor(color));
  if (rgbs.some((rgb) => !rgb)) return undefined;
  const { columns, rows, shares } = biomeShares;
  const count = rgbs.length;
  const rgb = new Float32Array(columns * rows * 3).fill(Number.NaN);
  for (let cell = 0; cell < columns * rows; cell++) {
    let total = 0;
    for (let biome = 0; biome < count; biome++) total += shares[cell * count + biome];
    if (total === 0) continue;
    for (let channel = 0; channel < 3; channel++) {
      let value = 0;
      for (let biome = 0; biome < count; biome++) value += shares[cell * count + biome] * rgbs[biome]![channel];
      rgb[cell * 3 + channel] = value;
    }
  }
  const field = { step: biomeShares.step, columns, rows, rgb, key };
  propStandWashFields.set(biomeShares, field);
  return field;
}

/**
 * Which biomes share a stand look, per stand group. Biomes styled alike
 * merge into one stand while differently styled ones are split, so this
 * belongs in the geometry cache key; the colours themselves only repaint.
 */
export function propStandColorPartition(options: VegetationPatternOptions | undefined): string {
  const resolved = {
    forestSettings: { ...DEFAULT_FOREST_RENDER_SETTINGS, ...options?.forestSettings },
    rasterPropBiomeSettings: options?.rasterPropBiomeSettings ?? {},
  };
  // Biomes without overrides look like id -1, or like 2 in the forest
  // biomes, or like the wetland, so only these ids can form further classes.
  const biomeIds = [...new Set([-1, 7, ...DEFAULT_TREE_BIOMES, ...Object.keys(resolved.rasterPropBiomeSettings).map(Number)])]
    .sort((a, b) => a - b);
  return PROP_STAND_GROUPS.map((group) => {
    const classes = new Map<string, number>();
    return biomeIds.map((biomeId) => {
      const key = JSON.stringify(propStandGroupStyle(group, resolved, biomeId));
      if (!classes.has(key)) classes.set(key, classes.size);
      return `${biomeId}:${classes.get(key)}`;
    }).join(",");
  }).join("|");
}

/**
 * Stand tree height in prop cells: the alpine tree's rendered height (1.65
 * cells) × 0.8, as tuned in /forest-lab. Every group's plants are sized from
 * it through their profile, so the one prop scale drives all biomes alike.
 */
const STAND_TREE_SIZE_CELLS = 1.65 * 0.8;

/** Width of a drawn forest tree, in pixels of a map 2048 pixels wide. */
export function forestMarkSize(cellSize = 16, scale = 1): number {
  return Math.max(4, cellSize * scale * STAND_TREE_SIZE_CELLS) / INK_WASH_TREE_SIZE_PER_MARK;
}

/**
 * Where each biome's plants grew, blurred over `blend` pixels: the colour
 * weights the stand wash grades by across biome borders. Undefined when the
 * plants all belong to one biome or `blend` is 0.
 */
export function buildPropStandBiomeShares(
  placements: readonly Pick<VegetationRasterPropPlacement, "x" | "y" | "biomeId">[],
  width: number,
  height: number,
  blend: number,
): PropStandBiomeShares | undefined {
  const biomeIds = [...new Set(placements.map((placement) => placement.biomeId))].sort((a, b) => a - b);
  if (!(blend > 0) || biomeIds.length < 2) return undefined;
  const step = Math.max(2, blend / 4);
  const columns = Math.ceil(width / step);
  const rows = Math.ceil(height / step);
  const cells = columns * rows;
  const count = biomeIds.length;
  const planes = biomeIds.map(() => new Float32Array(cells));
  for (const placement of placements) {
    const column = Math.max(0, Math.min(columns - 1, Math.floor(placement.x / step)));
    const row = Math.max(0, Math.min(rows - 1, Math.floor(placement.y / step)));
    planes[biomeIds.indexOf(placement.biomeId)][row * columns + column]++;
  }
  // Two box passes of half the blend width each spread a biome's plants
  // across the whole band.
  const radius = Math.max(1, Math.round(blend / 2 / step));
  const blurred = planes.map((plane) =>
    standBoxBlur(standBoxBlur(plane, columns, rows, radius), columns, rows, radius));
  const shares = new Float32Array(cells * count);
  for (let cell = 0; cell < cells; cell++) {
    let total = 0;
    for (let biome = 0; biome < count; biome++) total += blurred[biome][cell];
    if (total <= 1e-6) continue;
    for (let biome = 0; biome < count; biome++) shares[cell * count + biome] = blurred[biome][cell] / total;
  }
  return { step, columns, rows, biomeIds, shares };
}

/**
 * Plants join into stands with their neighbours: a plant with at least two
 * others within `joinTrees` stand trees belongs to a stand, the rest stay
 * lone trees. The stand area is the union of discs around its plants, so it
 * follows where plants actually grow (terrain, clearings, clustering) and
 * never fills open ground. Distances are in stand trees, not a group's plant
 * size, so shrubs and trees join alike. Plants placed as lone trees stay
 * lone and count as no stand plant's neighbour.
 */
export function formPropStandArea(
  placements: readonly Pick<VegetationRasterPropPlacement, "x" | "y" | "lone">[],
  width: number,
  height: number,
  standTreeSize: number,
  joinTrees: number,
): { forest: Float32Array; loneTrees: Array<{ x: number; y: number }> } {
  const join = standTreeSize * joinTrees;
  const centre = (placement: Pick<VegetationRasterPropPlacement, "x" | "y">) => ({ x: placement.x, y: placement.y - standTreeSize * 0.45 });
  const grid = new Map<number, number[]>();
  const columns = Math.ceil(width / join) + 3;
  const cellOf = (cx: number, cy: number) => (cy + 1) * columns + cx + 1;
  placements.forEach((placement, index) => {
    if (placement.lone) return;
    const { x, y } = centre(placement);
    const key = cellOf(Math.floor(x / join), Math.floor(y / join));
    const bucket = grid.get(key);
    if (bucket) bucket.push(index);
    else grid.set(key, [index]);
  });
  const inStand = placements.map((placement, index) => {
    if (placement.lone) return false;
    const { x, y } = centre(placement);
    const cx = Math.floor(x / join);
    const cy = Math.floor(y / join);
    let neighbours = 0;
    for (let oy = -1; oy <= 1; oy++) {
      for (let ox = -1; ox <= 1; ox++) {
        for (const other of grid.get(cellOf(cx + ox, cy + oy)) ?? []) {
          if (other === index) continue;
          const point = centre(placements[other]);
          if (Math.hypot(point.x - x, point.y - y) <= join) neighbours++;
          if (neighbours >= 2) return true;
        }
      }
    }
    return false;
  });
  // Discs reaching just past halfway to a neighbour, so joined plants meet.
  const radius = join * 0.55;
  const discs = new Float32Array(width * height);
  const loneTrees: Array<{ x: number; y: number }> = [];
  placements.forEach((placement, index) => {
    if (!inStand[index]) {
      loneTrees.push({ x: placement.x, y: placement.y });
      return;
    }
    const { x: px, y: py } = centre(placement);
    for (let y = Math.max(0, Math.floor(py - radius)); y <= Math.min(height - 1, Math.ceil(py + radius)); y++) {
      // The disc covers one unbroken run of each row.
      const room = radius * radius;
      const across = (y - py) ** 2;
      let from = Math.max(0, Math.floor(px - radius));
      let to = Math.min(width - 1, Math.ceil(px + radius));
      while (from <= to && (from - px) ** 2 + across > room) from++;
      while (to > from && (to - px) ** 2 + across > room) to--;
      for (let index = y * width + from; index <= y * width + to; index++) discs[index] = 1;
    }
  });
  // Soften the disc edges a little; the ink stands round them further.
  const softened = standBoxBlur(discs, width, height, Math.max(1, Math.round(radius * 0.3)));
  const forest = new Float32Array(width * height);
  for (let index = 0; index < forest.length; index++) {
    if (softened[index] > 0.35) forest[index] = smoothStep(0.35, 0.65, softened[index]);
  }
  return { forest, loneTrees };
}

/**
 * Largest gap, in stand trees, between plants that still join into one
 * stand (the "Stand joining" setting); 2.5 when unset.
 */
export function standJoinTrees(join: number): number {
  return Number.isFinite(join) ? Math.max(0.5, join) : 2.5;
}

/**
 * Dry-land ground for stands, 0..1 per DEM cell, by the same rules that keep
 * plants off it: no permanent snow or glacier, fading out on slopes too
 * steep for trees. Water is left to propStandGround.
 */
export function buildPropStandTerrain(
  dem: Pick<MountainDEMData, "width" | "height" | "biomeType"> &
    Partial<Pick<MountainDEMData, "slopeDeg" | "normalizedElevation" | "temperatureC">>,
): Float32Array {
  const terrain = new Float32Array(dem.width * dem.height);
  const { biomeType, normalizedElevation, temperatureC, slopeDeg } = dem;
  for (let index = 0; index < terrain.length; index++) {
    const biome = biomeType[index];
    const snow = biome === 0 || ((normalizedElevation?.[index] ?? 0) > 0.72 && (temperatureC?.[index] ?? 0) < -2);
    // Biome 8 is open ocean, whatever the water mask says.
    if (snow || biome === 8) continue;
    const slope = slopeDeg?.[index] ?? 0;
    terrain[index] = slope <= 36 ? 1 : 1 - smoothStep(36, 46, slope);
  }
  return terrain;
}

/**
 * Where a stand of `markSize` trees gives way to river silt, 0..1, from the
 * distance into the silt (`siltDepth`, in cells). The stand reaches in an
 * uneven way, from a fifth of a tree to a whole tree, so its edge along the
 * silt stays organic; past that the silt is open.
 */
export function propStandSiltClearing(
  siltDepth: Float32Array,
  width: number,
  height: number,
  markSize: number,
  noise: SimplexNoise,
): Float32Array {
  const clearing = new Float32Array(width * height);
  const soft = Math.max(0.75, markSize * 0.25);
  const scale = Math.max(4, markSize * 6);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      const depth = siltDepth[index];
      if (!(depth > 0)) continue;
      const reach = markSize * (0.2 + 0.8 * clamp01(0.5 + 0.5 * noise.noise2D(x / scale, y / scale)));
      clearing[index] = smoothStep(reach - soft, reach + soft, depth);
    }
  }
  return clearing;
}

/**
 * The ground a stand of `markSize` trees may cover: dry terrain, kept a
 * third of a tree back from any water so no crown overhangs a river or
 * a lake shore.
 */
export function propStandGround(terrain: Float32Array, waterDistance: Float32Array, markSize: number): Float32Array {
  const clearance = Math.max(1, markSize * 0.35);
  const ground = new Float32Array(terrain.length);
  for (let index = 0; index < ground.length; index++) {
    if (terrain[index] === 0) continue;
    ground[index] = terrain[index] * smoothStep(clearance * 0.5, clearance * 1.5, waterDistance[index] ?? Infinity);
  }
  return ground;
}

/**
 * Placements of every stand group become hand-drawn stands: plants
 * standing in company mark the stand area, isolated ones stay lone (L1),
 * and the stand renderer draws both instead of the per-prop art. Placement
 * itself (biomes, clearings, suitability, water clearance) is unchanged.
 */
/** Placements of one stand group and look, which form one stand. */
interface PropStandBucket {
  group: PropStandGroup;
  style: ReturnType<PropStandGroup["style"]>;
  forest: ForestInkType;
  biomeIds: number[];
  placements: VegetationRasterPropPlacement[];
}

/** Map-wide fields every stand is built from. */
export interface PropStandFields {
  light?: Float32Array;
  waterDistance: Float32Array;
  terrain: Float32Array;
  silt?: { depth: Float32Array; sparse: Float32Array; noise: SimplexNoise };
  /** Openings around houses, 0..1 (buildHouseClearings). */
  houses?: Float32Array;
}

/**
 * Splits placements into stands (one per group and look, in first-seen
 * order) and the props that stay single.
 */
function collectPropStandBuckets(
  rasterProps: readonly VegetationRasterPropPlacement[],
  options: ResolvedVegetationPatternOptions,
): { kept: VegetationRasterPropPlacement[]; buckets: PropStandBucket[] } {
  const assets = new Map(options.rasterPropAssets.map((asset) => [asset.key, asset]));
  // One stand per group and look: biomes styled alike share a stand, so it
  // runs across their borders; differently styled biomes get their own.
  const buckets = new Map<string, PropStandBucket>();
  const kept: VegetationRasterPropPlacement[] = [];
  for (const placement of rasterProps) {
    const asset = assets.get(placement.assetKey);
    const group = asset ? PROP_STAND_GROUPS.find((candidate) => candidate.isMember(asset)) : undefined;
    if (!group) {
      kept.push(placement);
      continue;
    }
    const style = propStandGroupStyle(group, options, placement.biomeId);
    // Biomes with different tree shapes never share a stand.
    const forest = group.forest(placement.biomeId);
    const key = `${group.id}|${forest}|${JSON.stringify(style)}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { group, style, forest, biomeIds: [], placements: [] };
      buckets.set(key, bucket);
    }
    if (!bucket.biomeIds.includes(placement.biomeId)) bucket.biomeIds.push(placement.biomeId);
    bucket.placements.push(placement);
  }
  return { kept, buckets: [...buckets.values()] };
}

/** Each stand's index within its group: the first keeps the group's seed, later ones vary it. */
function propStandBucketIndices(buckets: readonly PropStandBucket[]): number[] {
  const perGroup = new Map<string, number>();
  return buckets.map((bucket) => {
    const index = perGroup.get(bucket.group.id) ?? 0;
    perGroup.set(bucket.group.id, index + 1);
    return index;
  });
}

function buildPropStandFields(
  dem: PropStandTerrain,
  options: ResolvedVegetationPatternOptions,
  width: number,
  height: number,
  profiler?: MountainProfiler,
): PropStandFields {
  const fieldsStop = profiler?.begin("vegetation stand terrain fields");
  // Terrain light relative to flat ground (the same reference the map's
  // prop shading uses): 0.5 on flat ground, lower in shadow, higher when lit.
  let light: Float32Array | undefined;
  const { hillshade, slopeDeg, siltDepth } = dem;
  if (hillshade && hillshade.length === width * height) {
    let flatSum = 0;
    let flatCount = 0;
    for (let index = 0; index < hillshade.length; index++) {
      if ((slopeDeg?.[index] ?? 0) >= 3) continue;
      flatSum += hillshade[index];
      flatCount++;
    }
    const flat = Math.max(0.01, flatCount > 0 ? flatSum / flatCount : 0.7);
    light = new Float32Array(width * height);
    for (let index = 0; index < light.length; index++) {
      light[index] = Math.max(0, Math.min(1, 0.5 + 0.75 * (hillshade[index] - flat) / flat));
    }
  }

  // Where trees can stand at all: not on water, snow or cliffs. Stand areas are discs around plants, so they bridge rivers
  // and spill over lake shores; this cuts them back. Only water drawn on the
  // map counts: hidden drainage channels must not split a stand.
  const waterDistance = buildWetlandImageWaterDistance(dem);
  const terrain = buildPropStandTerrain(dem);
  // River silt is open land: stands stop at its edge (reaching a little way
  // in), while the few plants out on it stand as lone trees, thinned as
  // placement thins them.
  let silt: { depth: Float32Array; sparse: Float32Array; noise: SimplexNoise } | undefined;
  if (siltDepth?.length === width * height) {
    const sparse = new Float32Array(width * height);
    const inside = new Uint8Array(width * height);
    for (let index = 0; index < sparse.length; index++) {
      if (!(siltDepth[index] > 0)) continue;
      const cover = riverSiltCoverage(siltDepth[index], DEFAULT_SILT_LAYERS);
      sparse[index] = cover * SILT_PLANT_THINNING;
      inside[index] = cover >= 0.5 ? 1 : 0;
    }
    silt = { depth: buildDistanceField(inside, width, height), sparse, noise: new SimplexNoise(options.seed ^ 0x5117ed9e) };
  }
  const houses = options.houseClearings?.length ? buildHouseClearings(options.houseClearings, width, height) : undefined;
  fieldsStop?.();
  return { light, waterDistance, terrain, silt, houses };
}

/**
 * The fields every stand of this render needs. They depend on the DEM and the
 * seed alone, so a worker can build them before the placements are complete.
 */
export function preparePropStandFields(
  dem: PropStandTerrain,
  rawOptions: VegetationPatternOptions | undefined,
  profiler?: MountainProfiler,
): PropStandFields {
  return buildPropStandFields(dem, resolveVegetationPatternOptions(rawOptions), dem.width, dem.height, profiler);
}

/** One stand, without the group's biome shares (buildPropStands adds them). */
function buildPropStand(
  { group, style, forest: forestType, biomeIds, placements }: PropStandBucket,
  bucketIndex: number,
  { light, waterDistance, terrain, silt, houses }: PropStandFields,
  dem: PropStandTerrain,
  options: ResolvedVegetationPatternOptions,
  width: number,
  height: number,
  profiler?: MountainProfiler,
): VegetationPropStand {
  const settings = options.forestSettings;
  const cellSizes = placements.map((placement) => placement.cellSize).sort((a, b) => a - b);
  // The floor applies to the shared tree size, never to one group alone,
  // so small preview scales keep every group in proportion.
  const standTreeSize = Math.max(4, cellSizes[Math.floor(cellSizes.length / 2)] * STAND_TREE_SIZE_CELLS);
  // Prop scale alone sizes the drawn trees: marks keep the lab's ratio to
  // the stand tree (5.5 to 7.5).
  const markSize = standTreeSize * group.size / INK_WASH_TREE_SIZE_PER_MARK;
  const areaStop = profiler?.begin("vegetation stand area");
  const clearing = silt ? propStandSiltClearing(silt.depth, width, height, markSize, silt.noise) : undefined;
  // No plant stands in the opening around a house.
  const inOpening = (x: number, y: number) => houses !== undefined && sampleScalarField(houses, width, height, x, y) >= 0.5;
  const rooted = houses ? placements.filter(({ x, y }) => !inOpening(x, y)) : placements;
  // Plants out on the silt never join a stand.
  const standPlacements = clearing
    ? rooted.map((placement) => sampleScalarField(clearing, width, height, placement.x, placement.y) >= 0.5
      ? { ...placement, lone: true }
      : placement)
    : rooted;
  const { forest, loneTrees } = formPropStandArea(standPlacements, width, height, standTreeSize, standJoinTrees(settings.standJoin));
  areaStop?.();
  const groundStop = profiler?.begin("vegetation stand ground");
  const ground = propStandGround(terrain, waterDistance, markSize);
  groundStop?.();
  const inkStop = profiler?.begin("vegetation stand ink geometry");

  const inkGeometry = buildForestInkGeometry({
    width,
    height,
    forest,
    seed: ((options.seed ^ Math.imul(settings.seed, 2654435761)) ^ group.seedSalt ^
      Math.imul(bucketIndex, 0x9e3779b1)) >>> 0,
    settings: {
      type: forestType,
      markSize,
      density: settings.inkFillDensity,
      edgeRows: settings.inkEdgeRows,
      edgeDensity: settings.inkEdgeDensity,
      edgeDepth: settings.inkEdgeDepth,
      meadowTrees: settings.inkMeadowTrees,
      grass: settings.inkGrass,
    },
    slope: dem.slopeDeg,
    ground,
    clearing: houses && clearing ? houses.map((open, index) => Math.max(open, clearing[index])) : houses ?? clearing,
    sparse: silt?.sparse,
    light,
    lightStrength: settings.inkLight,
    loneTrees,
    // Trees among shrubs: the biome's share of shrub-stand plants drawn as trees.
    accentShare: style.accent?.share,
  });
  // The front row stands with its feet just out in the opening.
  if (houses) inkGeometry.marks = inkGeometry.marks.filter((mark) =>
    !inOpening(mark.x, mark.role === "front" || mark.role === "second" ? mark.y - mark.height * 0.28 : mark.y));
  const view = options.treesFromAbove;
  if (view) inkGeometry.marks = inkGeometry.marks.map((mark) => markFromAbove(mark, view, mark.x / width, mark.y / width));
  inkStop?.();
  let debug: ForestInkStandDebug | undefined;
  if (settings.showStandDebug) {
    const plants = new Float32Array(placements.length * 3);
    const lone = new Set(loneTrees.map((tree) => `${tree.x},${tree.y}`));
    placements.forEach((placement, index) => {
      plants[index * 3] = placement.x;
      plants[index * 3 + 1] = placement.y;
      plants[index * 3 + 2] = lone.has(`${placement.x},${placement.y}`) ? 1 : 0;
    });
    const share = (field: Float32Array) => {
      let count = 0;
      for (const value of field) if (value >= 0.5) count++;
      return `${(count / field.length * 100).toFixed(2)}%`;
    };
    debug = {
      plants,
      area: forest,
      label: `${group.id} · ${forestType} · biomes ${biomeIds.join(",")} · ${placements.length} plants, ` +
        `${loneTrees.length} lone · area ${share(forest)} → stand ${share(inkGeometry.mask)} · ` +
        `tree ${standTreeSize.toFixed(1)} px, mark ${markSize.toFixed(1)} px · ${inkGeometry.marks.length} marks`,
    };
  }
  return {
    group: group.id,
    biomeIds: biomeIds.sort((a, b) => a - b),
    forest: forestType,
    geometry: inkGeometry,
    debug,
  };
}

/** Width of a bush along the water, in widths of a forest tree. */
const SHORE_BUSH_SIZE = 0.62;

/** The low stands along the water of a town map, from their coverage (see shoreGrowth). */
function buildShoreStand(
  forest: Float32Array, markSize: number, dem: Pick<MountainDEMData, "width" | "height" | "slopeDeg">, options: ResolvedVegetationPatternOptions,
): ForestInkGeometry {
  const { forestSettings: settings, treesFromAbove: view } = options;
  const built = buildForestInkGeometry({
    width: dem.width, height: dem.height, forest, seed: (options.seed ^ 0x3c6ef372) >>> 0,
    settings: {
      type: "shrub", markSize, density: settings.inkFillDensity * 1.15, edgeRows: 0,
      edgeDensity: settings.inkEdgeDensity, edgeDepth: settings.inkEdgeDepth, meadowTrees: 0, grass: 0,
    },
    slope: dem.slopeDeg,
  });
  if (view) built.marks = built.marks.map((mark) => markFromAbove(mark, view, mark.x / dem.width, mark.y / dem.width));
  return built;
}

/**
 * Placements of every stand group become hand-drawn stands: plants
 * standing in company mark the stand area, isolated ones stay lone (L1),
 * and the stand renderer draws both instead of the per-prop art. Placement
 * itself (biomes, clearings, suitability, water clearance) is unchanged.
 * Stands in `prebuilt` (by bucket index, built elsewhere from the same
 * placements) are taken as they are.
 */
function buildPropStands(
  geometry: VegetationGeometry,
  dem: MountainDEMData,
  options: ResolvedVegetationPatternOptions,
  profiler?: MountainProfiler,
  prebuilt?: ReadonlyMap<number, VegetationPropStand>,
): void {
  const { kept, buckets } = collectPropStandBuckets(geometry.rasterProps ?? [], options);
  const addCliffs = () => {
    if (!options.earthCliffs) return;
    const cliffsStop = profiler?.begin("vegetation earth cliffs");
    const stands = geometry.stands ?? [];
    // Growth along the water takes after the woods around it, in low bushes.
    const model = stands.reduce<VegetationPropStand | undefined>((largest, stand) =>
      stand.group === "alpine-forest" && !(largest && largest.geometry.marks.length >= stand.geometry.marks.length) ? stand : largest, undefined);
    const markSize = (model?.geometry.markSize ?? 0) * SHORE_BUSH_SIZE;
    const woods = stands.map((stand) => stand.geometry);
    const built = options.earthCliffs === "town"
      ? buildTerrainCliffs(dem, woods, options.seed, options.treesFromAbove, Boolean(model), options.hillPen)
      : buildRegionCliffs(dem, woods, options.seed, options.earthCliffs);
    geometry.cliffs = built?.cliffs;
    // Last in the list lies underneath: the woods' own trees stand in front of it.
    if (model && built?.shoreStands) stands.push({ ...model, forest: "shrub", debug: undefined, geometry: buildShoreStand(built.shoreStands, markSize, dem, options) });
    // A lone tree in front of a cliff would only hide it.
    if (built) geometry.stands = stands.map((stand) => ({
      ...stand, geometry: { ...stand.geometry, marks: stand.geometry.marks.filter((mark) => !built.hides(mark)) },
    }));
    cliffsStop?.();
  };
  if (buckets.length === 0) {
    addCliffs();
    return;
  }
  geometry.rasterProps = kept;

  const { width, height } = geometry;
  const fields = buckets.every((_, index) => prebuilt?.has(index))
    ? undefined
    : buildPropStandFields(dem, options, width, height, profiler);
  const settings = options.forestSettings;
  // One colour blend per group, across all its stands, so the wash of two
  // biomes' stands grades the same way on both sides of their border.
  const sharesPerGroup = new Map<string, PropStandBiomeShares | undefined>();
  const sharesStop = profiler?.begin("vegetation stand biome shares");
  for (const group of new Set(buckets.map((bucket) => bucket.group))) {
    const groupPlacements = buckets
      .filter((bucket) => bucket.group === group)
      .flatMap((bucket) => bucket.placements);
    const cellSizes = groupPlacements.map((placement) => placement.cellSize).sort((a, b) => a - b);
    const treeSize = Math.max(4, cellSizes[Math.floor(cellSizes.length / 2)] * STAND_TREE_SIZE_CELLS);
    sharesPerGroup.set(group.id, buildPropStandBiomeShares(
      groupPlacements, width, height, Math.max(0, settings.biomeBlend) * treeSize));
  }
  sharesStop?.();
  const indices = propStandBucketIndices(buckets);
  geometry.stands = buckets.map((bucket, index) => ({
    ...(prebuilt?.get(index) ?? buildPropStand(bucket, indices[index], fields!, dem, options, width, height, profiler)),
    biomeShares: sharesPerGroup.get(bucket.group.id),
  }));
  addCliffs();
}

/**
 * The plant count of each stand the placements form, in bucket order (see
 * buildPropStandsForBuckets); a rough measure of each stand's work.
 */
export function propStandSizes(
  rasterProps: readonly VegetationRasterPropPlacement[],
  rawOptions?: VegetationPatternOptions,
): number[] {
  return collectPropStandBuckets(rasterProps, resolveVegetationPatternOptions(rawOptions))
    .buckets.map((bucket) => bucket.placements.length);
}

/**
 * Builds the stands at `bucketIndices` from the full placement list, exactly
 * as buildPropStands would, so they can be built on other workers. `prepared`
 * holds preparePropStandFields of the same DEM and options, if already built.
 */
export function buildPropStandsForBuckets(
  dem: PropStandTerrain,
  rawOptions: VegetationPatternOptions | undefined,
  rasterProps: readonly VegetationRasterPropPlacement[],
  bucketIndices: readonly number[],
  profiler?: MountainProfiler,
  prepared?: PropStandFields,
): VegetationPropStand[] {
  const options = resolveVegetationPatternOptions(rawOptions);
  const { buckets } = collectPropStandBuckets(rasterProps, options);
  if (bucketIndices.length === 0) return [];
  const fields = prepared ?? buildPropStandFields(dem, options, dem.width, dem.height, profiler);
  const indices = propStandBucketIndices(buckets);
  return bucketIndices.map((index) =>
    buildPropStand(buckets[index], indices[index], fields, dem, options, dem.width, dem.height, profiler));
}

/**
 * Turns the stand placements of a geometry built with `deferStands` into
 * stands, taking those in `prebuilt` (by bucket index) as they are.
 */
export function finishPropStands(
  geometry: VegetationGeometry,
  dem: MountainDEMData,
  rawOptions: VegetationPatternOptions | undefined,
  prebuilt: ReadonlyMap<number, VegetationPropStand>,
  profiler?: MountainProfiler,
): void {
  buildPropStands(geometry, dem, resolveVegetationPatternOptions(rawOptions), profiler, prebuilt);
}

function boundsIntersect(
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  width: number,
  height: number,
  margin: number,
): boolean {
  return (
    maxX >= -margin &&
    maxY >= -margin &&
    minX <= width + margin &&
    minY <= height + margin
  );
}

export interface AlpineForestTerrainSuitability {
  /** Fraction retained after applying slope and terrain shelter. */
  habitatWeight: number;
  /** Shelter score used to soften or strengthen existing forest clearings. */
  shelter: number;
}

const ALPINE_SHELTER_DIAGONAL = Math.cos(Math.PI / 4);
const ALPINE_SHELTER_DIRECTIONS = [
  [1, 0], [ALPINE_SHELTER_DIAGONAL, ALPINE_SHELTER_DIAGONAL], [0, 1],
  [-ALPINE_SHELTER_DIAGONAL, ALPINE_SHELTER_DIAGONAL], [-1, 0],
  [-ALPINE_SHELTER_DIAGONAL, -ALPINE_SHELTER_DIAGONAL], [0, -1],
  [ALPINE_SHELTER_DIAGONAL, -ALPINE_SHELTER_DIAGONAL],
] as const;
const ALPINE_SHELTER_RADII_METERS = [150, 450] as const;

/**
 * Estimate rootable, sheltered terrain from the DEM at the tree's ground
 * position. The two physical sampling scales distinguish small benches from
 * broader ridges and hollows without allocating another terrain raster.
 */
export function sampleAlpineForestTerrainSuitability(
  dem: VegetationPlacementTerrain,
  x: number,
  y: number,
): AlpineForestTerrainSuitability {
  if (x < 0 || y < 0 || x >= dem.width || y >= dem.height) {
    return { habitatWeight: 0, shelter: 0.5 };
  }
  const centerX = Math.max(0, Math.min(dem.width - 1, Math.round(x)));
  const centerY = Math.max(0, Math.min(dem.height - 1, Math.round(y)));
  const centerIndex = centerY * dem.width + centerX;
  const slope = dem.slopeDeg?.[centerIndex];
  const slopeWeight = slope === undefined || !Number.isFinite(slope)
    ? 1
    : 1 - smoothStep(20, 50, slope);
  if (slopeWeight <= 0) return { habitatWeight: 0, shelter: 0.5 };

  // Local climate is a small habitat modifier: rainfall supports root-zone
  // moisture, while local runoff distinguishes wetter climates without using
  // accumulated catchment flow that would pull trees toward channels.
  const precipitation = dem.precipitationMmYr?.[centerIndex];
  const runoff = dem.runoffDepthMmYr?.[centerIndex];
  const hasPrecipitation = precipitation !== undefined && Number.isFinite(precipitation);
  const hasRunoff = runoff !== undefined && Number.isFinite(runoff);
  const moistureSignalCount = Number(hasPrecipitation) + Number(hasRunoff);
  const moistureSignalSum =
    (hasPrecipitation ? clamp01((precipitation! - 350) / 1450) : 0) +
    (hasRunoff ? clamp01(runoff! / 1000) : 0);
  const moistureWeight = moistureSignalCount > 0
    ? 0.84 + 0.16 * moistureSignalSum / moistureSignalCount
    : 1;
  const baseHabitatWeight = slopeWeight * moistureWeight;

  const elevation = dem.elevation;
  const dxMeters = dem.dxMeters;
  const dyMeters = dem.dyMeters;
  if (
    !elevation || dxMeters === undefined || dyMeters === undefined ||
    !Number.isFinite(dxMeters) || !Number.isFinite(dyMeters) ||
    dxMeters <= 0 || dyMeters <= 0
  ) {
    return { habitatWeight: baseHabitatWeight, shelter: 0.5 };
  }

  const centerElevation = elevation[centerIndex];
  let exposure = 0;
  let hollow = 0;
  let measuredScales = 0;
  for (const radiusMeters of ALPINE_SHELTER_RADII_METERS) {
    let neighbourElevation = 0;
    let neighbourCount = 0;
    for (const [directionX, directionY] of ALPINE_SHELTER_DIRECTIONS) {
      const sampleX = x + directionX * radiusMeters / dxMeters;
      const sampleY = y + directionY * radiusMeters / dyMeters;
      if (
        sampleX < 0 || sampleY < 0 ||
        sampleX >= dem.width || sampleY >= dem.height ||
        isWaterAt(dem, sampleX, sampleY)
      ) continue;
      const sampleIndex =
        Math.max(0, Math.min(dem.height - 1, Math.round(sampleY))) * dem.width +
        Math.max(0, Math.min(dem.width - 1, Math.round(sampleX)));
      neighbourElevation += elevation[sampleIndex];
      neighbourCount++;
    }
    if (neighbourCount < 4) continue;
    const relativeRelief =
      (centerElevation - neighbourElevation / neighbourCount) / radiusMeters;
    exposure += smoothStep(0.015, 0.1, relativeRelief);
    hollow += smoothStep(0.015, 0.1, -relativeRelief);
    measuredScales++;
  }

  if (measuredScales === 0) {
    return { habitatWeight: baseHabitatWeight, shelter: 0.5 };
  }
  exposure /= measuredScales;
  hollow /= measuredScales;
  const shelter = clamp01(0.5 + (hollow - exposure) * 0.5);
  // Neutral slopes keep their density. Hollow shelter modestly improves
  // retention while clearly exposed crests lose most candidates.
  const terrainWeight = clamp01(1 - exposure * 0.72 + hollow * 0.12);
  return { habitatWeight: baseHabitatWeight * terrainWeight, shelter };
}

interface VegetationSpatialBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface VegetationBoundsIndex {
  query(bounds: VegetationSpatialBounds): number[];
}

interface VegetationGeometryTileIndex {
  paths: VegetationBoundsIndex;
  motifs: VegetationBoundsIndex;
  rasterProps: VegetationBoundsIndex;
  maxPathWidth: number;
  maxMotifSize: number;
  maxRasterSupport: number;
  assetsByKey: Map<string, VegetationRasterPropAsset>;
}

const VEGETATION_TILE_INDEX_CELL_SIZE = 128;
const EMPTY_VEGETATION_RASTER_ASSETS: readonly VegetationRasterPropAsset[] = [];
const vegetationGeometryTileIndexes = new WeakMap<
  VegetationGeometry,
  WeakMap<readonly VegetationRasterPropAsset[], VegetationGeometryTileIndex>
>();

/** Build an immutable uniform-grid lookup while retaining source-list indexes. */
function createVegetationBoundsIndex(
  count: number,
  width: number,
  height: number,
  boundsAt: (index: number) => VegetationSpatialBounds,
): VegetationBoundsIndex {
  const cellSize = VEGETATION_TILE_INDEX_CELL_SIZE;
  const columns = Math.max(1, Math.ceil(Math.max(1, width) / cellSize)) + 2;
  const rows = Math.max(1, Math.ceil(Math.max(1, height) / cellSize)) + 2;
  const buckets = new Map<number, number[]>();
  const overflow: number[] = [];
  const cellX = (x: number) => Math.max(0, Math.min(columns - 1, Math.floor(x / cellSize) + 1));
  const cellY = (y: number) => Math.max(0, Math.min(rows - 1, Math.floor(y / cellSize) + 1));

  for (let index = 0; index < count; index++) {
    const bounds = boundsAt(index);
    if (
      !Number.isFinite(bounds.minX) ||
      !Number.isFinite(bounds.minY) ||
      !Number.isFinite(bounds.maxX) ||
      !Number.isFinite(bounds.maxY)
    ) continue;
    const firstX = cellX(bounds.minX);
    const lastX = cellX(bounds.maxX);
    const firstY = cellY(bounds.minY);
    const lastY = cellY(bounds.maxY);
    if ((lastX - firstX + 1) * (lastY - firstY + 1) > 16) {
      overflow.push(index);
      continue;
    }
    for (let y = firstY; y <= lastY; y++) {
      for (let x = firstX; x <= lastX; x++) {
        const key = y * columns + x;
        let bucket = buckets.get(key);
        if (!bucket) buckets.set(key, bucket = []);
        bucket.push(index);
      }
    }
  }

  return {
    query(bounds): number[] {
      const firstX = cellX(bounds.minX);
      const lastX = cellX(bounds.maxX);
      const firstY = cellY(bounds.minY);
      const lastY = cellY(bounds.maxY);
      const matches = new Set<number>(overflow);
      for (let y = firstY; y <= lastY; y++) {
        for (let x = firstX; x <= lastX; x++) {
          for (const index of buckets.get(y * columns + x) ?? []) matches.add(index);
        }
      }
      return [...matches].sort((a, b) => a - b);
    },
  };
}

function pointBounds(x: number, y: number, radius = 0): VegetationSpatialBounds {
  return {
    minX: x - radius,
    minY: y - radius,
    maxX: x + radius,
    maxY: y + radius,
  };
}

function getVegetationGeometryTileIndex(
  geometry: VegetationGeometry,
  rasterPropAssets: readonly VegetationRasterPropAsset[],
): VegetationGeometryTileIndex {
  let assetIndexes = vegetationGeometryTileIndexes.get(geometry);
  if (!assetIndexes) {
    assetIndexes = new WeakMap();
    vegetationGeometryTileIndexes.set(geometry, assetIndexes);
  }
  const cached = assetIndexes.get(rasterPropAssets);
  if (cached) return cached;

  const assetsByKey = new Map<string, VegetationRasterPropAsset>();
  for (const asset of rasterPropAssets) {
    if (!assetsByKey.has(asset.key)) assetsByKey.set(asset.key, asset);
  }
  const pathBounds: VegetationSpatialBounds[] = [];
  let maxPathWidth = 0;
  for (const path of geometry.paths) {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const point of path.points) {
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
    }
    pathBounds.push({ minX, minY, maxX, maxY });
    maxPathWidth = Math.max(maxPathWidth, path.width);
  }
  let maxMotifSize = 0;
  for (const motif of geometry.motifs) maxMotifSize = Math.max(maxMotifSize, motif.size);
  let maxRasterSupport = 0;
  for (const prop of geometry.rasterProps ?? []) {
    const asset = assetsByKey.get(prop.assetKey);
    if (!asset) {
      maxRasterSupport = Math.max(maxRasterSupport, prop.cellSize * 2.5 * 2 + prop.cellSize * 3);
      continue;
    }
    const useRenderedEnvelope = isForestCanvasProp(asset);
    const widthCells = useRenderedEnvelope
      ? asset.renderWidthCells ?? asset.footprintWidthCells
      : asset.footprintWidthCells;
    const heightCells = useRenderedEnvelope
      ? asset.renderHeightCells ?? asset.footprintHeightCells
      : asset.footprintHeightCells;
    const width = Math.max(0.5, prop.cellSize * widthCells);
    const height = Math.max(0.5, prop.cellSize * heightCells);
    const anchorX = useRenderedEnvelope ? asset.renderAnchorX ?? asset.anchorX : asset.anchorX;
    const anchorY = useRenderedEnvelope ? asset.renderAnchorY ?? asset.anchorY : asset.anchorY;
    const extentX = width * Math.max(Math.abs(anchorX), Math.abs(1 - anchorX));
    const extentY = height * Math.max(Math.abs(anchorY), Math.abs(1 - anchorY));
    const brushSupport = useRenderedEnvelope ? Math.max(3, prop.cellSize * 3) : 3;
    maxRasterSupport = Math.max(
      maxRasterSupport,
      Math.hypot(extentX, extentY) + brushSupport,
    );
  }

  const index: VegetationGeometryTileIndex = {
    paths: createVegetationBoundsIndex(
      pathBounds.length,
      geometry.width,
      geometry.height,
      item => pathBounds[item],
    ),
    motifs: createVegetationBoundsIndex(
      geometry.motifs.length,
      geometry.width,
      geometry.height,
      item => pointBounds(geometry.motifs[item].x, geometry.motifs[item].y),
    ),
    rasterProps: createVegetationBoundsIndex(
      geometry.rasterProps?.length ?? 0,
      geometry.width,
      geometry.height,
      item => pointBounds(geometry.rasterProps![item].x, geometry.rasterProps![item].y),
    ),
    maxPathWidth,
    maxMotifSize,
    maxRasterSupport,
    assetsByKey,
  };
  assetIndexes.set(rasterPropAssets, index);
  return index;
}

export function mapVegetationGeometryToTile(
  geometry: VegetationGeometry,
  outputWidth: number,
  outputHeight: number,
  tileX: number,
  tileY: number,
  tileWidth: number,
  tileHeight: number,
  rasterPropAssets: readonly VegetationRasterPropAsset[] = EMPTY_VEGETATION_RASTER_ASSETS,
  /** Of the stand wash: cuts the stand masks to what the tile needs. */
  washSoftness?: number,
): VegetationGeometry {
  const scaleX = (outputWidth - 1) / Math.max(1, geometry.width - 1);
  const scaleY = (outputHeight - 1) / Math.max(1, geometry.height - 1);
  const scale = Math.min(scaleX, scaleY);
  const index = getVegetationGeometryTileIndex(geometry, rasterPropAssets);
  const canQuerySpatially = scaleX > 0 && scaleY > 0;
  const tileSourceBounds = canQuerySpatially
    ? {
        minX: tileX / scaleX,
        minY: tileY / scaleY,
        maxX: (tileX + tileWidth) / scaleX,
        maxY: (tileY + tileHeight) / scaleY,
      }
    : undefined;
  const queryIndex = (
    spatialIndex: VegetationBoundsIndex,
    margin: number,
    fallbackCount: number,
  ): number[] => tileSourceBounds
    ? spatialIndex.query({
        minX: tileSourceBounds.minX - margin,
        minY: tileSourceBounds.minY - margin,
        maxX: tileSourceBounds.maxX + margin,
        maxY: tileSourceBounds.maxY + margin,
      })
    : Array.from({ length: fallbackCount }, (_, item) => item);
  const minScale = Math.max(1e-9, Math.min(scaleX, scaleY));
  const pathIndexes = queryIndex(index.paths, index.maxPathWidth + 3 / minScale, geometry.paths.length);
  const motifIndexes = queryIndex(index.motifs, index.maxMotifSize, geometry.motifs.length);
  const rasterPropIndexes = queryIndex(
    index.rasterProps,
    index.maxRasterSupport + 3 / minScale,
    geometry.rasterProps?.length ?? 0,
  );
  const paths: VegetationStrokePath[] = [];
  for (const pathIndex of pathIndexes) {
    const path = geometry.paths[pathIndex];
    const points = path.points.map((point) => ({
      x: point.x * scaleX - tileX,
      y: point.y * scaleY - tileY,
    }));
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const point of points) {
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
    }
    if (
      boundsIntersect(
        minX,
        minY,
        maxX,
        maxY,
        tileWidth,
        tileHeight,
        path.width * scale + 3,
      )
    ) {
      paths.push({
        ...path,
        width: path.width * scale,
        dashPhase: path.dashPhase * scale,
        points,
      });
    }
  }
  const motifs = motifIndexes
    .map((index) => geometry.motifs[index])
    .map((motif) => ({
      ...motif,
      x: motif.x * scaleX - tileX,
      y: motif.y * scaleY - tileY,
      size: motif.size * scale,
    }))
    .filter((motif) =>
      boundsIntersect(
        motif.x,
        motif.y,
        motif.x,
        motif.y,
        tileWidth,
        tileHeight,
        motif.size,
      ),
    );
  const rasterProps = rasterPropIndexes
    .map((index) => geometry.rasterProps![index])
    .map((prop) => ({
      ...prop,
      x: prop.x * scaleX - tileX,
      y: prop.y * scaleY - tileY,
      cellSize: prop.cellSize * scale,
    }))
    .filter((prop) => {
      const asset = index.assetsByKey.get(prop.assetKey);
      const bounds = asset
        ? isForestCanvasProp(asset)
          ? rasterPropRenderBounds(prop, asset)
          : rasterPropFootprintBounds(prop, asset)
        : {
            minX: prop.x - prop.cellSize * 2.5,
            minY: prop.y - prop.cellSize * 2.5,
            maxX: prop.x + prop.cellSize * 2.5,
            maxY: prop.y + prop.cellSize * 2.5,
          };
      return boundsIntersect(
        bounds.minX,
        bounds.minY,
        bounds.maxX,
        bounds.maxY,
        tileWidth,
        tileHeight,
        asset && isForestCanvasProp(asset)
          ? Math.max(3, prop.cellSize * 3)
          : 3,
      );
    });
  return {
    width: tileWidth,
    height: tileHeight,
    paths,
    motifs,
    rasterProps,
    stands: geometry.stands?.map((stand) => ({
      group: stand.group,
      biomeIds: stand.biomeIds,
      forest: stand.forest,
      // The debug view draws the whole mask.
      geometry: mapForestInkGeometry(stand.geometry, scaleX, scaleY, tileX, tileY, tileWidth, tileHeight,
        stand.debug ? undefined : washSoftness),
      // In the stand geometry's own map pixels, like its mask.
      biomeShares: stand.biomeShares,
      debug: stand.debug,
    })),
    cliffs: geometry.cliffs && mapTerrainCliffs(geometry.cliffs, scaleX, scaleY, tileX, tileY),
  };
}

interface TransformedMotifPoint extends VegetationStrokePoint {
  pathDistance?: number;
}

interface CharcoalRunIntersection {
  run: CharcoalStrokeRun;
  segmentT0: number;
  segmentT1: number;
}

function charcoalRunIntersections(
  startDistance: number,
  endDistance: number,
  runs: readonly CharcoalStrokeRun[],
): CharcoalRunIntersection[] {
  const delta = endDistance - startDistance;
  if (Math.abs(delta) < 1e-6) {
    const run = findCharcoalStrokeRunAtDistance(runs, startDistance);
    return run ? [{ run, segmentT0: 0, segmentT1: 1 }] : [];
  }

  const minimum = Math.min(startDistance, endDistance);
  const maximum = Math.max(startDistance, endDistance);
  let low = 0;
  let high = runs.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (runs[middle].end <= minimum) low = middle + 1;
    else high = middle;
  }

  const intersections: CharcoalRunIntersection[] = [];
  for (let index = low; index < runs.length; index++) {
    const run = runs[index];
    if (run.start >= maximum) break;
    const overlapStart = Math.max(minimum, run.start);
    const overlapEnd = Math.min(maximum, run.end);
    if (overlapEnd <= overlapStart) continue;
    const firstT = (overlapStart - startDistance) / delta;
    const secondT = (overlapEnd - startDistance) / delta;
    intersections.push({
      run,
      segmentT0: Math.min(firstT, secondT),
      segmentT1: Math.max(firstT, secondT),
    });
  }
  return intersections;
}

function paintVectorCharcoalMotif(
  alpha: Uint8Array,
  clip: Uint8Array,
  width: number,
  height: number,
  motif: VegetationMotifPlacement,
  asset: VegetationMotifAsset,
  pathSampler: VegetationPathSampler | undefined,
  pathStrokeRuns: readonly CharcoalStrokeRun[] | undefined,
  options: ResolvedVegetationPatternOptions,
  thicknessScale = 1,
  flowStretch = true,
  batchedSegments?: BatchedInkSegment[],
  depthValue?: number,
  mirrorNormal = false,
): void {
  const vectorPaths = asset.vectorPaths;
  if (!vectorPaths || vectorPaths.length === 0) return;

  const normalSign = mirrorNormal ? -1 : 1;
  const curved =
    pathSampler !== undefined &&
    pathSampler.totalLength > 0 &&
    motif.pathT !== undefined;
  // Fit the SVG viewBox to the motif's nominal size on each local axis. The
  // flow assets use a 64x40 viewBox; using one width-based scale made every
  // curl only 62.5% as tall as intended.
  const flowScale =
    (motif.size / Math.max(1, asset.width)) *
    (curved || flowStretch ? Math.max(0.4, options.strokeLength) : 1);
  const normalScale = motif.size / Math.max(1, asset.height);
  const centreDistance = curved
    ? Math.max(
        0,
        Math.min(
          pathSampler.totalLength,
          motif.pathT! * pathSampler.totalLength,
        ),
      )
    : 0;
  const centrePathSample = curved
    ? sampleVegetationPathAtDistance(pathSampler, centreDistance)
    : undefined;
  const curveRotationOffset = centrePathSample
    ? motif.rotation - centrePathSample.rotation
    : 0;
  const coordinateStride =
    options.coordinateStride === 1 ? width : options.coordinateStride;
  const globalMotifX = Math.round(motif.x + options.coordinateOffsetX);
  const globalMotifY = Math.round(motif.y + options.coordinateOffsetY);
  const motifSeed =
    (Math.imul(globalMotifX, 374761393) ^
      Math.imul(globalMotifY, 668265263) ^
      (motif.pathKey ?? 0)) |
    0;
  // Water's interruption lengths are authored in output pixels. In tiled
  // export, patternScale carries the output upscale while
  // coordinatePatternScale retains the preview-authored value.
  const outputPixelScale = Math.max(
    0.25,
    options.patternScale / Math.max(0.5, options.coordinatePatternScale),
  );

  const transformPoint = (
    point: VegetationStrokePoint,
  ): TransformedMotifPoint => {
    const localX = (point.x - asset.width * 0.5) * flowScale;
    const localY = (asset.height * 0.5 - point.y) * normalScale * normalSign;
    if (curved && pathSampler) {
      const pathDistance = Math.max(
        0,
        Math.min(pathSampler.totalLength, centreDistance + localX),
      );
      const pathPoint = sampleVegetationPathAtDistance(
        pathSampler,
        pathDistance,
      );
      const rotation = pathPoint.rotation + curveRotationOffset;
      const normalX = -Math.sin(rotation);
      const normalY = Math.cos(rotation);
      return {
        x: pathPoint.x + normalX * localY,
        y: pathPoint.y + normalY * localY,
        pathDistance,
      };
    }
    const cos = Math.cos(motif.rotation);
    const sin = Math.sin(motif.rotation);
    return {
      x: motif.x + localX * cos - localY * sin,
      y: motif.y + localX * sin + localY * cos,
    };
  };

  for (let pathIndex = 0; pathIndex < vectorPaths.length; pathIndex++) {
    const vectorPath = vectorPaths[pathIndex];
    const points = vectorPath.points;
    const transformedPoints = points.map(transformPoint);
    const cumulativeLengths = new Array<number>(points.length).fill(0);
    for (let pointIndex = 1; pointIndex < points.length; pointIndex++) {
      const previous = transformedPoints[pointIndex - 1];
      const point = transformedPoints[pointIndex];
      cumulativeLengths[pointIndex] =
        cumulativeLengths[pointIndex - 1] +
        Math.hypot(point.x - previous.x, point.y - previous.y);
    }
    const vectorPathLength =
      cumulativeLengths[cumulativeLengths.length - 1] ?? 0;
    if (vectorPathLength <= 0) continue;
    const localInterruption = curved
      ? undefined
      : createCharcoalInterruptionPattern(
          motifSeed + pathIndex * 1009,
          outputPixelScale,
          { breakProbability: options.lineInterruptionProbability },
    );
    const radius = Math.max(
      0.28,
      vectorPath.strokeWidth *
        Math.min(flowScale, normalScale) *
        options.strokeThickness *
        1.6 *
        thicknessScale,
    );
    for (let pointIndex = 1; pointIndex < points.length; pointIndex++) {
      const start = transformedPoints[pointIndex - 1];
      const end = transformedPoints[pointIndex];
      const segmentDx = end.x - start.x;
      const segmentDy = end.y - start.y;
      const segmentLength = Math.hypot(segmentDx, segmentDy);
      if (segmentLength < 1e-4) continue;
      const segmentStart = cumulativeLengths[pointIndex - 1];
      const segmentEnd = cumulativeLengths[pointIndex];
      const segmentVectorLength = segmentEnd - segmentStart;
      const drawSegment = (
        segmentT0: number,
        segmentT1: number,
        run?: CharcoalStrokeRun,
      ): void => {
        const clippedLength =
          segmentLength * Math.abs(segmentT1 - segmentT0);
        // The line rasterizer already evaluates distance, taper, and pressure
        // continuously along a segment. Curved flow art keeps the finer
        // subdivision because its frame changes per sample; standalone
        // wetland/foothill SVGs can use a longer span without changing their
        // silhouette, cutting the number of tiny stroke records substantially.
        const steps = Math.max(1, Math.ceil(
          clippedLength / (curved ? 0.7 : 1.6),
        ));
        const stepT = (segmentT1 - segmentT0) / steps;
        for (let step = 0; step < steps; step++) {
          const localT0 = segmentT0 + stepT * step;
          const localT1 = localT0 + stepT;
          const x0 = start.x + segmentDx * localT0;
          const y0 = start.y + segmentDy * localT0;
          const x1 = start.x + segmentDx * localT1;
          const y1 = start.y + segmentDy * localT1;
          const sourceT0 =
            (segmentStart + segmentVectorLength * localT0) / vectorPathLength;
          const sourceT1 =
            (segmentStart + segmentVectorLength * localT1) / vectorPathLength;
          let runPressure = 1;

          if (
            run &&
            start.pathDistance !== undefined &&
            end.pathDistance !== undefined
          ) {
            const runLength = Math.max(1e-6, run.end - run.start);
            const pathDistance0 =
              start.pathDistance +
              (end.pathDistance - start.pathDistance) * localT0;
            const pathDistance1 =
              start.pathDistance +
              (end.pathDistance - start.pathDistance) * localT1;
            const runT = clamp01(
              ((pathDistance0 + pathDistance1) * 0.5 - run.start) / runLength,
            );
            // Keep the SVG subpath's own start/end pressure inside
            // paintInkSegment, then multiply it by the pressure of the parent
            // charcoal run. Both M-created gaps and random gaps therefore get
            // tapered ends without collapsing a long straight SVG segment.
            runPressure = charcoalStrokePressureAt(runT, true, true);
          }

          const segment: BatchedInkSegment = {
            x0,
            y0,
            x1,
            y1,
            radius: radius * runPressure,
            seed: motifSeed + pathIndex * 1009 + pointIndex * 17 + step * 131,
            smoothing: 1.2,
            strokeT0: sourceT0,
            strokeT1: sourceT1,
            taperStart: true,
            taperEnd: true,
            coordinateOffsetX: options.coordinateOffsetX,
            coordinateOffsetY: options.coordinateOffsetY,
            coordinateStride,
            // Flow motifs are charcoal geometry, not translucent stamps.
            // Overall intensity remains controlled by strokeOpacity below.
            opacity: curved ? 1 : motif.opacity,
            drySkipProbability: 0,
            clipStartCap: true,
            clipEndCap: true,
            depth: depthValue,
          };
          if (batchedSegments) batchedSegments.push(segment);
          else {
            paintInkSegment(
              alpha,
              clip,
              width,
              height,
              segment.x0,
              segment.y0,
              segment.x1,
              segment.y1,
              segment.radius,
              segment.seed,
              segment.smoothing,
              segment.strokeT0,
              segment.strokeT1,
              true,
              true,
              segment.coordinateOffsetX,
              segment.coordinateOffsetY,
              segment.coordinateStride,
              segment.opacity,
              0,
              true,
              true,
            );
          }
        }
      };

      if (
        curved &&
        pathStrokeRuns &&
        start.pathDistance !== undefined &&
        end.pathDistance !== undefined
      ) {
        for (const intersection of charcoalRunIntersections(
          start.pathDistance,
          end.pathDistance,
          pathStrokeRuns,
        )) {
          drawSegment(
            intersection.segmentT0,
            intersection.segmentT1,
            intersection.run,
          );
        }
      } else if (
        !localInterruption ||
        isCharcoalInkActiveAtDistance(
          (segmentStart + segmentEnd) * 0.5,
          localInterruption,
        )
      ) {
        drawSegment(0, 1);
      }
    }
  }
}

/**
 * Asymmetric arid marks keep their lee-side detail (such as a thin companion
 * line) on the +y side of the SVG, which lies along (sin r, -cos r) once the
 * mark is rotated by r. Streamline direction is arbitrary, so mirror the mark
 * whenever that side would face the sun; the detail then always sits on the
 * shadow side, (-sin az, cos az).
 */
export function aridMotifNeedsLeeMirror(
  rotation: number,
  sunAzimuthDeg: number,
): boolean {
  const azimuth = (sunAzimuthDeg * Math.PI) / 180;
  return Math.cos(rotation - azimuth) > 0;
}

/**
 * Paint one SVG motif as charcoal ink. Flow motifs are projected through the
 * parent path sampler; standalone props use the same pressure, taper, grain,
 * and thickness treatment without a path sampler.
 */
function paintCharcoalMotif(
  alpha: Uint8Array,
  clip: Uint8Array,
  width: number,
  height: number,
  motif: VegetationMotifPlacement,
  asset: VegetationMotifAsset,
  pathSampler: VegetationPathSampler | undefined,
  options: ResolvedVegetationPatternOptions,
  thicknessScale = 1,
  flowStretch = true,
): void {
  // Derive one uniform scale from the SVG's native dimensions. Stroke length
  // controls only how many fixed-size tiles occupy the flow span; it never
  // applies a second, horizontal-only stretch to the source artwork.
  const sourceMaxDimension = Math.max(1, asset.width, asset.height);
  const uniformScale = motif.size / sourceMaxDimension;
  const tileWidth = Math.max(1e-6, asset.width * uniformScale);
  const tileHeight = Math.max(1e-6, asset.height * uniformScale);
  const curved =
    pathSampler !== undefined &&
    pathSampler.totalLength > 0 &&
    motif.pathT !== undefined;
  const targetWidth =
    tileWidth *
    (curved || flowStretch ? Math.max(0.4, options.strokeLength) : 1);
  const centreDistance = curved
    ? Math.max(
        0,
        Math.min(
          pathSampler.totalLength,
          motif.pathT! * pathSampler.totalLength,
        ),
      )
    : 0;
  const centrePathSample = curved
    ? sampleVegetationPathAtDistance(pathSampler, centreDistance)
    : undefined;
  // Reuse the per-pixel path sample while rasterizing a curved bitmap motif.
  // The values are consumed immediately, so retaining one mutable record is
  // equivalent to the previous allocation-per-pixel behavior.
  const arcSample = curved
    ? ({ x: 0, y: 0, rotation: 0 } satisfies StrokeSample)
    : undefined;
  // Curved motifs can extend farther than their bitmap diagonal when the
  // parent path turns sharply. Include the full arc span in the search bound.
  const bound = Math.ceil(
    curved
      ? Math.hypot(targetWidth, tileHeight) * 0.7 + targetWidth * 0.24 + 2
      : Math.hypot(targetWidth, tileHeight) * 0.55 + 1,
  );
  const cos = Math.cos(motif.rotation);
  const sin = Math.sin(motif.rotation);
  const curveRotationOffset = centrePathSample
    ? motif.rotation - centrePathSample.rotation
    : 0;
  const coordinateStride =
    options.coordinateStride === 1 ? width : options.coordinateStride;
  const globalMotifX = Math.round(motif.x + options.coordinateOffsetX);
  const globalMotifY = Math.round(motif.y + options.coordinateOffsetY);
  const motifSeed =
    (Math.imul(globalMotifX, 374761393) ^
      Math.imul(globalMotifY, 668265263) ^
      (motif.pathKey ?? 0)) |
    0;
  const outputPixelScale = Math.max(
    0.25,
    options.patternScale / Math.max(0.5, options.coordinatePatternScale),
  );
  const interruption = createCharcoalInterruptionPattern(
    motifSeed,
    outputPixelScale,
    { breakProbability: options.lineInterruptionProbability },
  );
  const textureVariation = 0.6 / (1 + 0.75 * 0.8);

  // Standalone wetland/raster motifs use a fixed affine frame. Keep the
  // arithmetic and seeded sampling identical to the general loop, but move
  // the row-only rotation terms and global index base out of the inner pixel
  // loop. Curved flow motifs continue through the sampler below.
  if (!curved) {
    const minX = Math.max(0, Math.floor(motif.x - bound));
    const maxX = Math.min(width - 1, Math.ceil(motif.x + bound));
    const minY = Math.max(0, Math.floor(motif.y - bound));
    const maxY = Math.min(height - 1, Math.ceil(motif.y + bound));
    const halfTargetWidth = targetWidth * 0.5;
    for (let y = minY; y <= maxY; y++) {
      const rowOffset = y * width;
      const dy = y - motif.y;
      const rowLocalX = dy * sin;
      const rowLocalY = dy * cos;
      const globalRowBase =
        (y + options.coordinateOffsetY) * coordinateStride +
        options.coordinateOffsetX;
      for (let x = minX; x <= maxX; x++) {
        const index = rowOffset + x;
        if (clip[index] === 0) continue;
        const dx = x - motif.x;
        const localX = dx * cos + rowLocalX;
        const localY = -dx * sin + rowLocalY;
        if (localX < -halfTargetWidth || localX > halfTargetWidth) continue;
        const v = localY / tileHeight + 0.5;
        if (v < 0 || v > 1) continue;
        if (
          interruption &&
          !isCharcoalInkActiveAtDistance(
            localX + halfTargetWidth,
            interruption,
          )
        ) {
          continue;
        }
        const u = (((localX / tileWidth + 0.5) % 1) + 1) % 1;
        const sourceX = Math.max(
          0,
          Math.min(asset.width - 1, Math.round(u * (asset.width - 1))),
        );
        const sourceY = Math.max(
          0,
          Math.min(asset.height - 1, Math.round((1 - v) * (asset.height - 1))),
        );
        const sourceAlpha = sampleMotifSourceAlpha(
          asset,
          sourceX,
          sourceY,
          thicknessScale,
        );
        if (sourceAlpha <= 0) continue;
        const pressure = charcoalStrokePressureFast(u, true, true);
        const globalIndex = globalRowBase + x;
        const paperTooth =
          (hash01(globalIndex * 17 + motifSeed, 541) - 0.5) * 0.35 +
          (hash01(globalIndex * 31, 733) - 0.5) * 0.2;
        const localInk =
          1 -
          textureVariation * 0.35 +
          hash01(globalIndex, motifSeed + 1) * textureVariation +
          paperTooth * 0.3;
        const inkTexture = 0.78 + 0.22 * hash01(globalIndex, motifSeed + 991);
        const coverage = clamp01(
          sourceAlpha * motif.opacity * pressure * localInk * inkTexture,
        );
        alpha[index] = Math.max(alpha[index], Math.round(coverage * 255));
      }
    }
    return;
  }

  for (
    let y = Math.max(0, Math.floor(motif.y - bound));
    y <= Math.min(height - 1, Math.ceil(motif.y + bound));
    y++
  ) {
    for (
      let x = Math.max(0, Math.floor(motif.x - bound));
      x <= Math.min(width - 1, Math.ceil(motif.x + bound));
      x++
    ) {
      const index = y * width + x;
      if (clip[index] === 0) continue;
      const dx = x - motif.x;
      const dy = y - motif.y;
      let localX = dx * cos + dy * sin;
      let localY = -dx * sin + dy * cos;
      if (curved && centrePathSample && arcSample) {
        // Treat the SVG's local X axis as arc length along the streamline.
        // The Y axis remains perpendicular to that streamline at each arc
        // sample, which bends horizontal SVG strokes with the flow.
        const arcDistance = centreDistance + localX;
        sampleVegetationPathAtDistanceInto(pathSampler!, arcDistance, arcSample);
        const frameRotation = arcSample.rotation + curveRotationOffset;
        const frameCos = Math.cos(frameRotation);
        const frameSin = Math.sin(frameRotation);
        const normalX = -frameSin;
        const normalY = frameCos;
        const expectedX = arcSample.x + normalX * localY;
        const expectedY = arcSample.y + normalY * localY;
        // Inverse projection onto a curved strip is approximate. Rejecting
        // pixels far from the reconstructed point prevents a sharp turn from
        // smearing the motif outside its parent flow.
        if (Math.hypot(x - expectedX, y - expectedY) > 1.65) continue;
        localX = arcDistance - centreDistance;
        localY = (x - arcSample.x) * normalX + (y - arcSample.y) * normalY;
      }
      // Repeat the source SVG around the placement centre. The half-tile phase
      // keeps a complete tile centred on the sampled streamline, while the
      // target-width bounds allow fractional stroke lengths to crop cleanly.
      const u = (((localX / tileWidth + 0.5) % 1) + 1) % 1;
      const v = localY / tileHeight + 0.5;
      if (Math.abs(localX) > targetWidth * 0.5 || v < 0 || v > 1) continue;
      if (
        interruption &&
        !isCharcoalInkActiveAtDistance(localX + targetWidth * 0.5, interruption)
      ) {
        continue;
      }
      const sourceX = Math.max(
        0,
        Math.min(asset.width - 1, Math.round(u * (asset.width - 1))),
      );
      // Flow SVGs are authored with their local Y axis pointing upward,
      // while raster image rows increase downward. Mirror that axis when
      // sampling every flow-following motif so each SVG keeps its intended
      // orientation after it is aligned to a streamline.
      const sourceY = Math.max(
        0,
        Math.min(asset.height - 1, Math.round((1 - v) * (asset.height - 1))),
      );
      const sourceAlpha = sampleMotifSourceAlpha(
        asset,
        sourceX,
        sourceY,
        thicknessScale,
      );
      if (sourceAlpha <= 0) continue;

      // Apply the same brush pressure and paper-tooth treatment used by the
      // charcoal renderer to every SVG silhouette. Using the motif's local X
      // axis makes both straight and flow-bent artwork narrow at its exposed
      // ends without changing the underlying SVG shape.
      // The motif raster loop evaluates taper pressure once per candidate
      // pixel. Use the same deterministic LUT as segment rasterization; the
      // interpolation error is below 0.00002 and avoids a Math.pow call for
      // every pixel of every wetland prop.
      const pressure = charcoalStrokePressureFast(u, true, true);
      const globalIndex =
        (y + options.coordinateOffsetY) * coordinateStride +
        x +
        options.coordinateOffsetX;
      const paperTooth =
        (hash01(globalIndex * 17 + motifSeed, 541) - 0.5) * 0.35 +
        (hash01(globalIndex * 31, 733) - 0.5) * 0.2;
      const localInk =
        1 -
        textureVariation * 0.35 +
        hash01(globalIndex, motifSeed + 1) * textureVariation +
        paperTooth * 0.3;
      const inkTexture = 0.78 + 0.22 * hash01(globalIndex, motifSeed + 991);
      const coverage = clamp01(
        sourceAlpha * motif.opacity * pressure * localInk * inkTexture,
      );
      alpha[index] = Math.max(alpha[index], Math.round(coverage * 255));
    }
  }
}

/**
 * Adjust the stroke weight of a rasterized SVG without changing its overall
 * placement. The source SVGs are line art, so a small source-space dilation
 * produces a more useful thickness change than scaling the whole prop.
 */
function sampleMotifSourceAlpha(
  asset: VegetationMotifAsset,
  sourceX: number,
  sourceY: number,
  thicknessScale: number,
): number {
  const centreAlpha =
    asset.data[(sourceY * asset.width + sourceX) * 4 + 3] / 255;
  if (thicknessScale === 1) return centreAlpha;
  if (thicknessScale < 1) return centreAlpha * thicknessScale;

  const radius = Math.min(6, (thicknessScale - 1) * 2.2);
  const sampleRadius = Math.ceil(radius);
  let alpha = centreAlpha;
  for (let offsetY = -sampleRadius; offsetY <= sampleRadius; offsetY++) {
    for (let offsetX = -sampleRadius; offsetX <= sampleRadius; offsetX++) {
      if (offsetX * offsetX + offsetY * offsetY > radius * radius) continue;
      const x = Math.max(0, Math.min(asset.width - 1, sourceX + offsetX));
      const y = Math.max(0, Math.min(asset.height - 1, sourceY + offsetY));
      alpha = Math.max(alpha, asset.data[(y * asset.width + x) * 4 + 3] / 255);
    }
  }
  return alpha;
}

function sampleAlphaNearest(
  alpha: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
): number {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || iy < 0 || ix >= width || iy >= height) return 0;
  return alpha[iy * width + ix] / 255;
}

// These taps are shared by every motif-shadow pixel. Keeping them immutable
// avoids allocating a nested array for each sample while preserving the
// original order and weights.
const ALPHA_FOOTPRINT_OFFSETS = [
  [0, 0, 1],
  [1, 0, 0.78],
  [-1, 0, 0.78],
  [0, 1, 0.78],
  [0, -1, 0.78],
  [0.72, 0.72, 0.58],
  [-0.72, 0.72, 0.58],
  [0.72, -0.72, 0.58],
  [-0.72, -0.72, 0.58],
] as const;

const RASTER_PROP_SOFT_ALPHA_OFFSETS = [
  [0, 0, 1],
  [1, 0, 0.86],
  [-1, 0, 0.86],
  [0, 1, 0.86],
  [0, -1, 0.86],
  [0.7, 0.7, 0.64],
  [-0.7, 0.7, 0.64],
  [0.7, -0.7, 0.64],
  [-0.7, -0.7, 0.64],
] as const;

function sampleAlphaFootprint(
  alpha: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  radius: number,
): number {
  // A small max-filter gives the grain a halo around thin SVG strokes without
  // turning the shadow into a second, recognisable copy of the SVG.
  let strongest = 0;
  for (const [offsetX, offsetY, weight] of ALPHA_FOOTPRINT_OFFSETS) {
    strongest = Math.max(
      strongest,
      sampleAlphaNearest(
        alpha,
        width,
        height,
        x + offsetX * radius,
        y + offsetY * radius,
      ) * weight,
    );
  }
  return strongest;
}

export interface VegetationRasterPropShadowMetrics {
  offset: number;
  softness: number;
}

/** Resolve a raster prop's shadow size from authored map-cell height. The
 * divisor keeps the existing preview shadow controls in their familiar pixel
 * range at the default 16-pixel cell size while preserving physical ratios. */
export function rasterPropShadowMetrics(
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
  motifShadowDistance: number,
  motifShadowSoftness: number,
): VegetationRasterPropShadowMetrics {
  const cellScale = Math.max(0, placement.cellSize) / 16;
  const height = Math.max(0, asset.heightCells);
  return {
    offset: Math.max(0, motifShadowDistance) * cellScale * height,
    softness: Math.max(
      0,
      motifShadowSoftness * cellScale * Math.sqrt(height),
    ),
  };
}

// Raster prop shadows are temporarily disabled while the authored prop
// treatment is being calibrated. Keep the toggle local so regular vegetation
// motif shadows remain controlled by motifShadowStrength.
const RASTER_PROP_SHADOWS_ENABLED = false;

function sampleRasterPropAlphaAt(
  asset: VegetationRasterPropAsset,
  placement: VegetationRasterPropPlacement,
  x: number,
  y: number,
): number {
  const envelope = rasterPropRenderEnvelope(placement, asset);
  const dx = x - placement.x;
  const dy = y - placement.y;
  const cos = Math.cos(placement.rotation);
  const sin = Math.sin(placement.rotation);
  const localX = dx * cos + dy * sin;
  const localY = -dx * sin + dy * cos;
  const sourceX = Math.floor(
    ((localX / envelope.width + envelope.anchorX) * asset.width),
  );
  const sourceY = Math.floor(
    ((localY / envelope.height + envelope.anchorY) * asset.height),
  );
  if (
    sourceX < 0 ||
    sourceX >= asset.width ||
    sourceY < 0 ||
    sourceY >= asset.height
  ) {
    return 0;
  }
  return asset.data[(sourceY * asset.width + sourceX) * 4 + 3] / 255;
}

function sampleRasterPropSoftAlpha(
  asset: VegetationRasterPropAsset,
  placement: VegetationRasterPropPlacement,
  x: number,
  y: number,
  radius: number,
): number {
  if (radius <= 0.01) return sampleRasterPropAlphaAt(asset, placement, x, y);
  const offsets = RASTER_PROP_SOFT_ALPHA_OFFSETS;
  let strongest = 0;
  for (const [offsetX, offsetY, weight] of offsets) {
    strongest = Math.max(
      strongest,
      sampleRasterPropAlphaAt(
        asset,
        placement,
        x + offsetX * radius,
        y + offsetY * radius,
      ) * weight,
    );
  }
  return strongest;
}

function compositeRasterPropSourcePixel(
  pixels: Uint8ClampedArray,
  destinationIndex: number,
  asset: VegetationRasterPropAsset,
  sourceIndex: number,
  opacity: number,
): void {
  const sourceAlpha = (asset.data[sourceIndex + 3] / 255) * opacity;
  if (sourceAlpha <= 0) return;
  const inverseAlpha = 1 - sourceAlpha;
  pixels[destinationIndex] = Math.round(
    asset.data[sourceIndex] * sourceAlpha + pixels[destinationIndex] * inverseAlpha,
  );
  pixels[destinationIndex + 1] = Math.round(
    asset.data[sourceIndex + 1] * sourceAlpha + pixels[destinationIndex + 1] * inverseAlpha,
  );
  pixels[destinationIndex + 2] = Math.round(
    asset.data[sourceIndex + 2] * sourceAlpha + pixels[destinationIndex + 2] * inverseAlpha,
  );
  pixels[destinationIndex + 3] = Math.round(
    (sourceAlpha + pixels[destinationIndex + 3] / 255 * inverseAlpha) * 255,
  );
}

interface RasterPropOutlineCoverage {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
  alpha: Uint8Array;
  depth: number;
  visualDepth: number;
}

function createRasterPropOutlineCoverage(
  width: number,
  height: number,
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
  depth: number,
): RasterPropOutlineCoverage | undefined {
  const bounds = rasterPropRenderBounds(placement, asset);
  const minX = Math.max(0, Math.floor(bounds.minX) - 1);
  const maxX = Math.min(width - 1, Math.ceil(bounds.maxX) + 1);
  const minY = Math.max(0, Math.floor(bounds.minY) - 1);
  const maxY = Math.min(height - 1, Math.ceil(bounds.maxY) + 1);
  if (maxX < minX || maxY < minY) return undefined;
  const coverageWidth = maxX - minX + 1;
  const coverageHeight = maxY - minY + 1;
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: coverageWidth,
    height: coverageHeight,
    alpha: new Uint8Array(coverageWidth * coverageHeight),
    depth,
    visualDepth: bounds.maxY,
  };
}

function updateRasterPropOutlineCoverage(
  coverage: RasterPropOutlineCoverage,
  x: number,
  y: number,
  value: number,
): void {
  if (
    x < coverage.minX ||
    x > coverage.maxX ||
    y < coverage.minY ||
    y > coverage.maxY
  ) {
    return;
  }
  const index = (y - coverage.minY) * coverage.width + (x - coverage.minX);
  coverage.alpha[index] = Math.max(coverage.alpha[index], value);
}

/** Paint one outer contour around one transparent prop's local alpha. */
function paintRasterPropAlphaDilationOutline(
  target: Uint8Array,
  coverage: RasterPropOutlineCoverage,
  clip: Uint8Array,
  depth: Uint32Array,
  width: number,
  height: number,
  depthBuffer?: Float32Array,
  depthValue = 0,
): void {
  for (let localY = 0; localY < coverage.height; localY++) {
    const y = coverage.minY + localY;
    if (y < 0 || y >= height) continue;
    for (let localX = 0; localX < coverage.width; localX++) {
      const x = coverage.minX + localX;
      if (x < 0 || x >= width) continue;
      const index = y * width + x;
      const coverageIndex = localY * coverage.width + localX;
      if (
        clip[index] === 0 ||
        coverage.alpha[coverageIndex] > 0 ||
        depth[index] > coverage.depth
      ) {
        continue;
      }
      let strongest = 0;
      for (let offsetY = -1; offsetY <= 1; offsetY++) {
        const sampleY = localY + offsetY;
        if (sampleY < 0 || sampleY >= coverage.height) continue;
        for (let offsetX = -1; offsetX <= 1; offsetX++) {
          const sampleX = localX + offsetX;
          if (sampleX < 0 || sampleX >= coverage.width) continue;
          strongest = Math.max(
            strongest,
            coverage.alpha[sampleY * coverage.width + sampleX],
          );
        }
      }
      if (strongest > 0) {
        target[index] = Math.max(target[index], Math.round(strongest * 0.86));
        if (depthBuffer && Number.isFinite(depthValue)) {
          depthBuffer[index] = Math.max(depthBuffer[index], depthValue);
        }
      }
    }
  }
}

function rasterPropToVectorMotif(
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
): VegetationMotifPlacement {
  // Mountain SVGs use square viewBoxes and square authored footprints. Keep
  // the smallest footprint axis as the nominal motif size so a future
  // non-square grid prop still stays inside its placement envelope.
  const footprintWidth = placement.cellSize * asset.footprintWidthCells;
  const footprintHeight = placement.cellSize * asset.footprintHeightCells;
  return {
    x: placement.x,
    y: placement.y,
    rotation: placement.rotation,
    size: Math.min(footprintWidth, footprintHeight),
    opacity: placement.opacity,
    biomeId: placement.biomeId,
    assetKey: placement.assetKey,
  };
}

interface RasterPropVectorVariation {
  noise: SimplexNoise;
  noiseOffsetX: number;
  noiseOffsetY: number;
  displacementSource: number;
  scaleX: number;
  scaleY: number;
  lean: number;
}

function createRasterPropVectorVariation(
  placement: VegetationRasterPropPlacement,
  options: ResolvedVegetationPatternOptions,
): RasterPropVectorVariation {
  const placementSeed =
    (Math.imul(Math.round(placement.x), 374761393) ^
      Math.imul(Math.round(placement.y), 668265263) ^
      options.seed ^
      0x6d2b79f5) |
    0;
  return {
    noise: new SimplexNoise(placementSeed),
    noiseOffsetX: hash01(placementSeed, 701) * 100,
    noiseOffsetY: hash01(placementSeed, 709) * 100,
    // Keep the displacement in the same restrained range as the proposed
    // feTurbulence/feDisplacementMap treatment: broad, readable bends rather
    // than noisy pixel-level damage.
    displacementSource: 4 + hash01(placementSeed, 719) * 4,
    scaleX: 0.94 + hash01(placementSeed, 727) * 0.12,
    scaleY: 0.94 + hash01(placementSeed, 733) * 0.12,
    lean: (hash01(placementSeed, 739) - 0.5) * 0.07,
  };
}

function transformRasterPropVectorPoint(
  point: VegetationStrokePoint,
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
  envelope: { width: number; height: number; anchorX: number; anchorY: number },
  variation: RasterPropVectorVariation,
): VegetationStrokePoint {
  const noiseX = variation.noise.fbm(
    point.x * 0.025 + variation.noiseOffsetX,
    point.y * 0.025 + variation.noiseOffsetY,
    1,
    2,
    0.5,
  );
  const noiseY = variation.noise.fbm(
    point.x * 0.025 + variation.noiseOffsetX + 31.7,
    point.y * 0.025 + variation.noiseOffsetY - 17.3,
    1,
    2,
    0.5,
  );
  const sourceX = point.x + noiseX * variation.displacementSource;
  const sourceY = point.y + noiseY * variation.displacementSource;
  const localY =
    (sourceY / Math.max(1, asset.height) - envelope.anchorY) *
    envelope.height *
    variation.scaleY;
  const localX =
    (sourceX / Math.max(1, asset.width) - envelope.anchorX) *
      envelope.width *
      variation.scaleX +
    localY * variation.lean;
  const cos = Math.cos(placement.rotation);
  const sin = Math.sin(placement.rotation);
  return {
    x: placement.x + localX * cos - localY * sin,
    y: placement.y + localX * sin + localY * cos,
  };
}

function compositeRasterPropColor(
  pixels: Uint8ClampedArray,
  destinationIndex: number,
  color: readonly [number, number, number],
  opacity: number,
): void {
  const sourceAlpha = clamp01(opacity);
  if (sourceAlpha <= 0) return;
  const inverseAlpha = 1 - sourceAlpha;
  pixels[destinationIndex] = Math.round(
    color[0] * sourceAlpha + pixels[destinationIndex] * inverseAlpha,
  );
  pixels[destinationIndex + 1] = Math.round(
    color[1] * sourceAlpha + pixels[destinationIndex + 1] * inverseAlpha,
  );
  pixels[destinationIndex + 2] = Math.round(
    color[2] * sourceAlpha + pixels[destinationIndex + 2] * inverseAlpha,
  );
  pixels[destinationIndex + 3] = Math.round(
    (sourceAlpha + pixels[destinationIndex + 3] / 255 * inverseAlpha) * 255,
  );
}


function paintRasterPropVectorFill(
  pixels: Uint8ClampedArray,
  coverage: RasterPropOutlineCoverage | undefined,
  clip: Uint8Array,
  width: number,
  height: number,
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
  options: ResolvedVegetationPatternOptions,
  propDepth?: Uint32Array,
  propDepthValue = 0,
  depthBuffer?: Float32Array,
  depthValue = 0,
): boolean {
  const vectorPaths = asset.vectorPaths;
  if (!vectorPaths || vectorPaths.length === 0) return false;
  const envelope = rasterPropRenderEnvelope(placement, asset);
  const variation = createRasterPropVectorVariation(placement, options);
  let painted = false;
  for (const vectorPath of vectorPaths) {
    if (!vectorPath.closed || !vectorPath.fillColor || vectorPath.points.length < 3) {
      continue;
    }
    const points = vectorPath.points.map((point) =>
      transformRasterPropVectorPoint(point, placement, asset, envelope, variation),
    );
    const minY = Math.max(0, Math.floor(Math.min(...points.map((point) => point.y))));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(...points.map((point) => point.y))));
    for (let y = minY; y <= maxY; y++) {
      const scanY = y + 0.5;
      const intersections: number[] = [];
      for (let pointIndex = 0; pointIndex < points.length - 1; pointIndex++) {
        const start = points[pointIndex];
        const end = points[pointIndex + 1];
        if ((start.y > scanY) === (end.y > scanY)) continue;
        const fraction = (scanY - start.y) / (end.y - start.y);
        intersections.push(start.x + (end.x - start.x) * fraction);
      }
      intersections.sort((left, right) => left - right);
      for (let intersectionIndex = 0; intersectionIndex + 1 < intersections.length; intersectionIndex += 2) {
        const minX = Math.max(0, Math.ceil(intersections[intersectionIndex] - 0.5));
        const maxX = Math.min(width - 1, Math.floor(intersections[intersectionIndex + 1] - 0.5));
        for (let x = minX; x <= maxX; x++) {
          const pixelIndex = y * width + x;
          if (clip[pixelIndex] === 0) continue;
          compositeRasterPropColor(
            pixels,
            pixelIndex * 4,
            vectorPath.fillColor,
            placement.opacity,
          );
          if (propDepth && placement.opacity > 0) {
            propDepth[pixelIndex] = propDepthValue;
          }
          if (depthBuffer && placement.opacity > 0 && Number.isFinite(depthValue)) {
            depthBuffer[pixelIndex] = Math.max(depthBuffer[pixelIndex], depthValue);
          }
          if (coverage) {
            updateRasterPropOutlineCoverage(
              coverage,
              x,
              y,
              Math.round(clamp01(placement.opacity) * 255),
            );
          }
          painted = true;
        }
      }
    }
  }
  return painted;
}

/**
 * Paint the supplied tree's internal marks in source-image coordinates. The
 * legacy SVG motif path flips its y-axis for cartographic flow art; raster
 * props need the SVG top-left coordinate system so these lines stay aligned
 * with the transparent green fill. The closed silhouette is deliberately
 * omitted here: the forest outline is produced once from the union alpha pass.
 */
function paintRasterPropCharcoalPaths(
  width: number,
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
  options: ResolvedVegetationPatternOptions,
  segments: BatchedInkSegment[],
  depthValue?: number,
): void {
  const vectorPaths = asset.vectorPaths;
  if (!vectorPaths || vectorPaths.length === 0) return;
  const envelope = rasterPropRenderEnvelope(placement, asset);
  const variation = createRasterPropVectorVariation(placement, options);
  const sourceScale = Math.min(
    (envelope.width / Math.max(1, asset.width)) * variation.scaleX,
    (envelope.height / Math.max(1, asset.height)) * variation.scaleY,
  );
  const coordinateStride =
    options.coordinateStride === 1 ? width : options.coordinateStride;
  const motifSeed =
    (Math.imul(Math.round(placement.x), 374761393) ^
      Math.imul(Math.round(placement.y), 668265263) ^
      placement.assetKey.length) |
    0;
  const transformPoint = (point: VegetationStrokePoint): VegetationStrokePoint =>
    transformRasterPropVectorPoint(
      point,
      placement,
      asset,
      envelope,
      variation,
    );

  for (let pathIndex = 0; pathIndex < vectorPaths.length; pathIndex++) {
    const vectorPath = vectorPaths[pathIndex];
    // The closed first path is the filled silhouette. A single shared alpha
    // dilation around all tree fills avoids dark seams inside a stand.
    if (pathIndex === 0 && vectorPath.closed) continue;
    if (vectorPath.points.length < 2) continue;
    const points = vectorPath.points.map(transformPoint);
    const cumulativeLengths = new Array<number>(points.length).fill(0);
    for (let pointIndex = 1; pointIndex < points.length; pointIndex++) {
      const previous = points[pointIndex - 1];
      const point = points[pointIndex];
      cumulativeLengths[pointIndex] =
        cumulativeLengths[pointIndex - 1] +
        Math.hypot(point.x - previous.x, point.y - previous.y);
    }
    const pathLength = cumulativeLengths.at(-1) ?? 0;
    if (pathLength <= 1e-4) continue;
    const radius = Math.max(
      0.3,
      vectorPath.strokeWidth * sourceScale * options.strokeThickness * 1.08,
    );
    for (let pointIndex = 1; pointIndex < points.length; pointIndex++) {
      const start = points[pointIndex - 1];
      const end = points[pointIndex];
      if (Math.hypot(end.x - start.x, end.y - start.y) < 1e-4) continue;
      segments.push({
        x0: start.x,
        y0: start.y,
        x1: end.x,
        y1: end.y,
        radius,
        seed: motifSeed + pathIndex * 1009 + pointIndex * 17,
        smoothing: 1.2,
        strokeT0: cumulativeLengths[pointIndex - 1] / pathLength,
        strokeT1: cumulativeLengths[pointIndex] / pathLength,
        taperStart: true,
        taperEnd: true,
        coordinateOffsetX: options.coordinateOffsetX,
        coordinateOffsetY: options.coordinateOffsetY,
        coordinateStride,
        opacity: placement.opacity,
        drySkipProbability: 0,
        clipStartCap: true,
        clipEndCap: true,
        depth: depthValue,
      });
    }
  }
}

function paintRasterProp(
  pixels: Uint8ClampedArray,
  shadowAlpha: Uint8Array,
  clip: Uint8Array,
  width: number,
  height: number,
  placement: VegetationRasterPropPlacement,
  asset: VegetationRasterPropAsset,
  options: ResolvedVegetationPatternOptions,
  sunAzimuthDeg: number,
  outlineCoverage?: RasterPropOutlineCoverage,
  propDepth?: Uint32Array,
  propDepthValue = 0,
  depthBuffer?: Float32Array,
  depthValue = 0,
): void {
  if (asset.width <= 0 || asset.height <= 0) return;
  const bounds = rasterPropRenderBounds(placement, asset);
  const minX = Math.max(0, Math.floor(bounds.minX) - 1);
  const maxX = Math.min(width - 1, Math.ceil(bounds.maxX) + 1);
  const minY = Math.max(0, Math.floor(bounds.minY) - 1);
  const maxY = Math.min(height - 1, Math.ceil(bounds.maxY) + 1);
  const envelope = rasterPropRenderEnvelope(placement, asset);
  const cos = Math.cos(placement.rotation);
  const sin = Math.sin(placement.rotation);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const index = y * width + x;
      if (clip[index] === 0) continue;
      const dx = x + 0.5 - placement.x;
      const dy = y + 0.5 - placement.y;
      const localX = dx * cos + dy * sin;
      const localY = -dx * sin + dy * cos;
      const sourceX = Math.floor(
        ((localX / envelope.width + envelope.anchorX) * asset.width),
      );
      const sourceY = Math.floor(
        ((localY / envelope.height + envelope.anchorY) * asset.height),
      );
      if (
        sourceX < 0 ||
        sourceX >= asset.width ||
        sourceY < 0 ||
        sourceY >= asset.height
      ) continue;
      if (outlineCoverage) {
        updateRasterPropOutlineCoverage(
          outlineCoverage,
          x,
          y,
          Math.round(
            (asset.data[(sourceY * asset.width + sourceX) * 4 + 3] / 255) *
              placement.opacity *
              255,
          ),
        );
      }
      compositeRasterPropSourcePixel(
        pixels,
        index * 4,
        asset,
        (sourceY * asset.width + sourceX) * 4,
        placement.opacity,
      );
      if (propDepth && placement.opacity > 0 && asset.data[(sourceY * asset.width + sourceX) * 4 + 3] > 0) {
        propDepth[index] = propDepthValue;
      }
      if (depthBuffer && placement.opacity > 0 && asset.data[(sourceY * asset.width + sourceX) * 4 + 3] > 0 && Number.isFinite(depthValue)) {
        depthBuffer[index] = Math.max(depthBuffer[index], depthValue);
      }
    }
  }

  if (!RASTER_PROP_SHADOWS_ENABLED) return;

  const metrics = rasterPropShadowMetrics(
    placement,
    asset,
    options.motifShadowDistance,
    options.motifShadowSoftness,
  );
  if (metrics.offset <= 0) return;
  const azimuth = (sunAzimuthDeg * Math.PI) / 180;
  const shadowX = -Math.sin(azimuth);
  const shadowY = Math.cos(azimuth);
  const shadowBounds = {
    minX: bounds.minX + Math.min(0, shadowX * metrics.offset) - metrics.softness - 2,
    minY: bounds.minY + Math.min(0, shadowY * metrics.offset) - metrics.softness - 2,
    maxX: bounds.maxX + Math.max(0, shadowX * metrics.offset) + metrics.softness + 2,
    maxY: bounds.maxY + Math.max(0, shadowY * metrics.offset) + metrics.softness + 2,
  };
  const shadowMinX = Math.max(0, Math.floor(shadowBounds.minX));
  const shadowMaxX = Math.min(width - 1, Math.ceil(shadowBounds.maxX));
  const shadowMinY = Math.max(0, Math.floor(shadowBounds.minY));
  const shadowMaxY = Math.min(height - 1, Math.ceil(shadowBounds.maxY));
  for (let y = shadowMinY; y <= shadowMaxY; y++) {
    for (let x = shadowMinX; x <= shadowMaxX; x++) {
      const index = y * width + x;
      if (clip[index] === 0) continue;
      const sourceX = x - shadowX * metrics.offset;
      const sourceY = y - shadowY * metrics.offset;
      const footprint = sampleRasterPropSoftAlpha(
        asset,
        placement,
        sourceX,
        sourceY,
        metrics.softness,
      );
      if (footprint <= 0) continue;
      const grain = 0.72 +
        0.28 * hash01(
          Math.round(sourceX) * 374761393 ^ Math.round(sourceY) * 668265263,
          options.seed ^ asset.key.length ^ 0x78d4a2,
        );
      shadowAlpha[index] = Math.max(
        shadowAlpha[index],
        Math.round(footprint * grain * 255),
      );
    }
  }
}

/** Direction, length and grain size of the motifs' cast shadow, in pixels. */
function motifShadowGeometry(
  options: ResolvedVegetationPatternOptions,
  sunAzimuthDeg: number,
): { shadowX: number; shadowY: number; distance: number; grainRadius: number } {
  const azimuth = (sunAzimuthDeg * Math.PI) / 180;
  // Screen coordinates have Y down. A 315° northwest sun therefore casts
  // southeast (+X,+Y), matching the terrain hillshade convention.
  const shadowX = -Math.sin(azimuth);
  const shadowY = Math.cos(azimuth);
  const distance = options.motifShadowDistance * options.patternScale;
  const grainRadius = Math.max(
    0.65,
    Math.min(
      3.2,
      (0.45 + options.motifShadowSoftness * 0.7) * options.patternScale,
    ),
  );
  return { shadowX, shadowY, distance, grainRadius };
}

function motifShadowGlInput(
  dem: MountainDEMData,
  alpha: Uint8Array,
  clip: Uint8Array,
  options: ResolvedVegetationPatternOptions,
  sunAzimuthDeg: number,
): VegetationMotifShadowGlInput {
  const { shadowX, shadowY, distance, grainRadius } = motifShadowGeometry(options, sunAzimuthDeg);
  return {
    domain: vegetationFieldDomain(dem, options, createVegetationFlowSampling(dem, options)),
    grainSeed: options.seed + 3221,
    clip,
    alpha,
    shiftX: shadowX * distance,
    shiftY: shadowY * distance,
    grainRadius,
  };
}

function buildNoisyDirectionalShadowCoverage(
  dem: MountainDEMData,
  alpha: Uint8Array,
  clip: Uint8Array,
  width: number,
  height: number,
  options: ResolvedVegetationPatternOptions,
  sunAzimuthDeg: number,
  profiler?: MountainProfiler,
): Float32Array {
  if (options.motifShadowDistance <= 0) return new Float32Array(alpha.length);
  const { shadowX, shadowY, distance, grainRadius } = motifShadowGeometry(options, sunAzimuthDeg);
  const grainSampling = createVegetationFlowSampling(dem, options);
  if (options.gpuFields) {
    // The GPU skips the occupancy blocks: an empty block gives no footprint.
    const gpuStop = profiler?.begin("vegetation gpu motif shadow");
    const gpu = renderVegetationMotifShadowGl(motifShadowGlInput(dem, alpha, clip, options, sunAzimuthDeg));
    gpuStop?.();
    if (gpu) return gpu;
  }
  const shadow = new Float32Array(alpha.length);
  const grainNoise = new SimplexNoise(options.seed + 3221);
  const occupancyBlockSize = 32;
  const occupancyColumns = Math.ceil(width / occupancyBlockSize);
  const occupancyRows = Math.ceil(height / occupancyBlockSize);
  const occupiedBlocks = new Uint8Array(occupancyColumns * occupancyRows);
  for (let index = 0; index < alpha.length; index++) {
    if (alpha[index] === 0) continue;
    const x = index % width;
    const y = Math.floor(index / width);
    occupiedBlocks[
      Math.floor(y / occupancyBlockSize) * occupancyColumns
        + Math.floor(x / occupancyBlockSize)
    ] = 1;
  }
  // The displaced source is an affine translation of the output grid. Resolve
  // its coordinates and occupancy-block bounds once per axis; the old version
  // repeated four divisions/floors for every candidate shadow pixel.
  const sourceXByPixel = new Float64Array(width);
  const sourceXMinBlock = new Int32Array(width);
  const sourceXMaxBlock = new Int32Array(width);
  for (let x = 0; x < width; x++) {
    const sourceX = x - shadowX * distance;
    sourceXByPixel[x] = sourceX;
    sourceXMinBlock[x] = Math.max(
      0,
      Math.floor((sourceX - grainRadius) / occupancyBlockSize),
    );
    sourceXMaxBlock[x] = Math.min(
      occupancyColumns - 1,
      Math.floor((sourceX + grainRadius) / occupancyBlockSize),
    );
  }
  const sourceYByPixel = new Float64Array(height);
  const sourceYMinBlock = new Int32Array(height);
  const sourceYMaxBlock = new Int32Array(height);
  for (let y = 0; y < height; y++) {
    const sourceY = y - shadowY * distance;
    sourceYByPixel[y] = sourceY;
    sourceYMinBlock[y] = Math.max(
      0,
      Math.floor((sourceY - grainRadius) / occupancyBlockSize),
    );
    sourceYMaxBlock[y] = Math.min(
      occupancyRows - 1,
      Math.floor((sourceY + grainRadius) / occupancyBlockSize),
    );
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if (clip[index] === 0) continue;
      const sourceX = sourceXByPixel[x];
      const sourceY = sourceYByPixel[y];
      let occupied = false;
      for (
        let blockY = sourceYMinBlock[y];
        blockY <= sourceYMaxBlock[y] && !occupied;
        blockY++
      ) {
        for (
          let blockX = sourceXMinBlock[x];
          blockX <= sourceXMaxBlock[x];
          blockX++
        ) {
          if (occupiedBlocks[blockY * occupancyColumns + blockX]) {
            occupied = true;
            break;
          }
        }
      }
      if (!occupied) continue;
      const footprint = sampleAlphaFootprint(
        alpha,
        width,
        height,
        sourceX,
        sourceY,
        grainRadius,
      );
      if (footprint <= 0) continue;

      const grain =
        0.5 +
        sampleVegetationTextureGrainAt(
          // The shadow samples the same texture at its displaced source
          // position, keeping its grain coherent with the wash beneath it.
          dem,
          grainNoise,
          sourceX,
          sourceY,
          options,
          grainSampling,
        ) *
          0.5;
      // Keep the shadow visibly broken up. Strong source coverage gets a few
      // more grains, while the low-coverage halo remains a sparse border.
      const threshold = 0.46 - footprint * 0.12;
      if (grain <= threshold) continue;
      const grainCoverage = smoothStep(threshold, 0.94, grain);
      shadow[index] = footprint * grainCoverage * (0.3 + grain * 0.7);
    }
  }
  return shadow;
}

interface VegetationAxisLookup {
  lower: Int32Array;
  upper: Int32Array;
  weight: Float64Array;
}

function createVegetationAxisLookup(
  length: number,
  offset: number,
): VegetationAxisLookup {
  const lower = new Int32Array(length);
  const upper = new Int32Array(length);
  const weight = new Float64Array(length);
  for (let index = 0; index < length; index++) {
    const coordinate = Math.max(0, Math.min(length - 1, index + offset));
    const base = Math.floor(coordinate);
    lower[index] = base;
    upper[index] = Math.min(length - 1, base + 1);
    weight[index] = coordinate - base;
  }
  return { lower, upper, weight };
}

function sampleVegetationFieldLookup(
  field: ArrayLike<number>,
  width: number,
  xLookup: VegetationAxisLookup,
  yLookup: VegetationAxisLookup,
  x: number,
  y: number,
): number {
  const x0 = xLookup.lower[x];
  const x1 = xLookup.upper[x];
  const y0 = yLookup.lower[y];
  const y1 = yLookup.upper[y];
  const tx = xLookup.weight[x];
  const ty = yLookup.weight[y];
  const row0 = y0 * width;
  const row1 = y1 * width;
  const top = field[row0 + x0] * (1 - tx) + field[row0 + x1] * tx;
  const bottom = field[row1 + x0] * (1 - tx) + field[row1 + x1] * tx;
  return top * (1 - ty) + bottom * ty;
}

/** Direction, length and sideways spread of the wash's cast shadow, in pixels. */
function washShadowGeometry(options: ResolvedVegetationPatternOptions, sunAzimuthDeg: number): {
  shadowX: number;
  shadowY: number;
  distance: number;
  spread: number;
  perpendicularX: number;
  perpendicularY: number;
} {
  const azimuth = (sunAzimuthDeg * Math.PI) / 180;
  // A 315° northwest sun casts southeast (+X,+Y) in screen coordinates.
  const shadowX = -Math.sin(azimuth);
  const shadowY = Math.cos(azimuth);
  const distance =
    (options.washShadowDistance + options.washShadowGap) * options.patternScale;
  const spread = Math.max(
    0.75,
    (0.9 + options.washShadowDistance * 0.28) * options.patternScale,
  );
  const perpendicularX = -shadowY;
  const perpendicularY = shadowX;
  return { shadowX, shadowY, distance, spread, perpendicularX, perpendicularY };
}

function washShadowGlInput(
  dem: MountainDEMData,
  tone: Float32Array,
  clip: Uint8Array,
  options: ResolvedVegetationPatternOptions,
  sunAzimuthDeg: number,
): VegetationWashShadowGlInput {
  const { shadowX, shadowY, distance, spread, perpendicularX, perpendicularY } = washShadowGeometry(options, sunAzimuthDeg);
  const centreX = -shadowX * distance;
  const centreY = -shadowY * distance;
  return {
    domain: vegetationFieldDomain(dem, options, createVegetationFlowSampling(dem, options)),
    grainSeed: options.seed + 3221,
    clip,
    tone,
    minus: [centreX - perpendicularX * spread, centreY - perpendicularY * spread],
    centre: [centreX, centreY],
    plus: [centreX + perpendicularX * spread, centreY + perpendicularY * spread],
    shiftX: shadowX * distance,
    shiftY: shadowY * distance,
    washShadowGrain: options.washShadowGrain,
  };
}

/**
 * Cast a subtle, independent shadow from the neutral wash into a separate
 * down-sun receiver. The shadow is kept as its own alpha field so it does not
 * reshape or suppress any of the wash's dark, neutral, or light bands.
 */
function buildDirectionalWashShadowCoverage(
  dem: MountainDEMData,
  tone: Float32Array,
  clip: Uint8Array,
  width: number,
  height: number,
  options: ResolvedVegetationPatternOptions,
  sunAzimuthDeg: number,
  profiler?: MountainProfiler,
): Float32Array {
  if (options.washShadowDistance + options.washShadowGap <= 0) return new Float32Array(tone.length);

  const { shadowX, shadowY, distance, spread, perpendicularX, perpendicularY } = washShadowGeometry(options, sunAzimuthDeg);
  const grainSampling = createVegetationFlowSampling(dem, options);
  const receiverXOffset = -shadowX * distance;
  const receiverYOffset = -shadowY * distance;
  if (options.gpuFields) {
    const gpuStop = profiler?.begin("vegetation gpu wash shadow");
    const gpu = renderVegetationWashShadowGl(washShadowGlInput(dem, tone, clip, options, sunAzimuthDeg));
    gpuStop?.();
    if (gpu) return gpu;
  }
  const shadow = new Float32Array(tone.length);
  const grainNoise = new SimplexNoise(options.seed + 3221);
  // The three receiver taps are affine translations of the output grid.
  // Resolve their clamped bilinear indices once instead of repeating the
  // clamp/floor work for every tap in every output cell.
  const minusXLookup = createVegetationAxisLookup(
    width,
    receiverXOffset - perpendicularX * spread,
  );
  const centreXLookup = createVegetationAxisLookup(width, receiverXOffset);
  const plusXLookup = createVegetationAxisLookup(
    width,
    receiverXOffset + perpendicularX * spread,
  );
  const minusYLookup = createVegetationAxisLookup(
    height,
    receiverYOffset - perpendicularY * spread,
  );
  const centreYLookup = createVegetationAxisLookup(height, receiverYOffset);
  const plusYLookup = createVegetationAxisLookup(
    height,
    receiverYOffset + perpendicularY * spread,
  );

  const sampleNeutralWash = (
    xLookup: VegetationAxisLookup,
    yLookup: VegetationAxisLookup,
    x: number,
    y: number,
  ): number => {
    const value = sampleVegetationFieldLookup(
      tone,
      width,
      xLookup,
      yLookup,
      x,
      y,
    );
    // The middle stop is centred at 0.5. Keep this mask broad enough to
    // follow the wash, but remove the bright centre and dark outer stop from
    // the caster itself.
    return 1 - smoothStep(0.05, 0.2, Math.abs(value - 0.5));
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if (clip[index] === 0) continue;

      // Look back past the gap toward the neutral wash. Three laterally
      // spread taps form a receiver shape instead of copying a single light
      // gradient edge one-to-one.
      const receiverX = x - shadowX * distance;
      const receiverY = y - shadowY * distance;
      const band =
        sampleNeutralWash(
          minusXLookup,
          minusYLookup,
          x,
          y,
        ) *
          0.25 +
        sampleNeutralWash(centreXLookup, centreYLookup, x, y) * 0.5 +
        sampleNeutralWash(
          plusXLookup,
          plusYLookup,
          x,
          y,
        ) *
          0.25;
      if (band <= 0) continue;

      const grain =
        0.5 +
        sampleVegetationTextureGrainAt(
          dem,
          grainNoise,
          receiverX,
          receiverY,
          options,
          grainSampling,
        ) *
          0.5;
      // Keep the cast shape continuous, but let the shared grain break up its
      // density so it feels printed rather than like a smooth blurred copy.
      const noisyBand =
        band * (1 - options.washShadowGrain * (0.42 - grain * 0.42));
      shadow[index] = noisyBand * 0.8;
    }
  }
  return shadow;
}

function buildFlowGuideAlpha(
  paths: readonly VegetationStrokePath[],
  clip: Uint8Array,
  width: number,
  height: number,
  options: ResolvedVegetationPatternOptions,
): Uint8Array {
  const guides = new Uint8Array(width * height);
  if (!options.showFlowGuides) return guides;

  // Guides deliberately use the complete streamline rather than the dashed
  // fallback treatment. This makes the direction field easy to inspect while
  // keeping the normal motif layer visually unchanged when the toggle is off.
  const segments: BatchedInkSegment[] = [];
  for (const path of paths) {
    const radius = Math.max(0.65, path.width * 0.8);
    for (let index = 0; index < path.points.length - 1; index++) {
      const start = path.points[index];
      const end = path.points[index + 1];
      segments.push({
        x0: start.x,
        y0: start.y,
        x1: end.x,
        y1: end.y,
        radius,
        seed: path.key + index * 101,
        smoothing: 0.25,
        strokeT0: 0,
        strokeT1: 1,
        taperStart: false,
        taperEnd: false,
        coordinateOffsetX: options.coordinateOffsetX,
        coordinateOffsetY: options.coordinateOffsetY,
        coordinateStride: options.coordinateStride === 1 ? width : options.coordinateStride,
        opacity: 1,
      });
    }
  }
  paintInkSegmentsBatched(guides, clip, width, height, segments);
  return guides;
}

interface RasterPropLayers {
  rasterPropRGBA: Uint8ClampedArray;
  rasterPropCharcoalAlpha: Uint8Array;
  rasterPropShadowAlpha: Uint8Array;
  rasterPropStandShare?: Uint8Array;
  rasterPropStandCover?: Uint8Array;
  rasterPropStandWash?: Uint8ClampedArray;
}

/** Rounds every byte times `opacity`, through a table: the layers are tile-sized. */
function scaleBytes(values: Uint8Array, opacity: number): void {
  const scaled = Uint8Array.from({ length: 256 }, (_, value) => Math.round(value * opacity));
  for (let index = 0; index < values.length; index++) values[index] = scaled[values[index]];
}

/**
 * Paints raster props and forest stands. Independent of the flow ink and
 * wash layers, so a worker can render it without the streamline geometry.
 * With a composite `frame` the stands are joined in its layers, and prop
 * layers with nothing on them stay empty.
 */
function renderRasterPropLayers(
  dem: MountainDEMData,
  geometry: VegetationGeometry,
  options: ResolvedVegetationPatternOptions,
  sunAzimuthDeg: number,
  stageCache: VegetationOverlayStageCache | undefined,
  geometryKey: string,
  profiler: MountainProfiler | undefined,
  frame?: CompositeFrameGl,
): RasterPropLayers {
  const rasterPropKey = JSON.stringify([
    geometryKey,
    sunAzimuthDeg,
    options.motifShadowDistance,
    options.motifShadowSoftness,
    options.strokeThickness,
    options.strokeOpacity,
    options.lineInterruptionProbability,
    options.seed,
    options.coordinateOffsetX,
    options.coordinateOffsetY,
    options.coordinateStride,
    options.patternScale,
    options.coordinatePatternScale,
    options.rasterPropCellSize,
    options.rasterPropScale,
    options.forestRenderScale,
    forestRenderSettingsSignature(options.forestSettings),
    vegetationRasterPropAssetSignature(options.rasterPropAssets),
    (geometry.stands ?? []).map((stand) => stand.geometry.marks.length),
    (geometry.rasterProps ?? []).map((placement) => [
      placement.x,
      placement.y,
      placement.rotation,
      placement.cellSize,
      placement.opacity,
      placement.assetKey,
    ]),
  ]);
  let rasterPropRGBA =
    stageCache?.rasterPropKey === rasterPropKey && stageCache.rasterPropRGBA
      ? stageCache.rasterPropRGBA
      : undefined;
  let rasterPropShadowAlpha =
    stageCache?.rasterPropKey === rasterPropKey &&
    stageCache.rasterPropShadowAlpha
      ? stageCache.rasterPropShadowAlpha
      : undefined;
  let rasterPropCharcoalAlpha =
    stageCache?.rasterPropKey === rasterPropKey &&
    stageCache.rasterPropCharcoalAlpha
      ? stageCache.rasterPropCharcoalAlpha
      : undefined;
  let rasterPropStandShare =
    stageCache?.rasterPropKey === rasterPropKey
      ? stageCache.rasterPropStandShare
      : undefined;
  let rasterPropStandCover =
    stageCache?.rasterPropKey === rasterPropKey
      ? stageCache.rasterPropStandCover
      : undefined;
  let rasterPropStandWash =
    stageCache?.rasterPropKey === rasterPropKey
      ? stageCache.rasterPropStandWash
      : undefined;
  const rasterPropsCacheHit = Boolean(
    rasterPropRGBA && rasterPropShadowAlpha && rasterPropCharcoalAlpha,
  );
  profiler?.recordCache(
    "vegetation raster prop rasterization",
    rasterPropsCacheHit,
  );
  const rasterPropsStop = profiler?.begin(
    "vegetation raster prop rasterization",
  );
  if (!rasterPropRGBA || !rasterPropShadowAlpha || !rasterPropCharcoalAlpha) {
    // Placement already excludes water at ground level. Raised silhouettes
    // may overlap water and are composited above its fill and shoreline ink.
    const propPixels = frame && !geometry.rasterProps?.length ? 0 : dem.width * dem.height;
    const propClip = new Uint8Array(propPixels).fill(1);
    rasterPropRGBA = new Uint8ClampedArray(propPixels * 4);
    rasterPropCharcoalAlpha = new Uint8Array(propPixels);
    rasterPropShadowAlpha = new Uint8Array(propPixels);
    const rasterAssets = new Map(
      options.rasterPropAssets.map((asset) => [asset.key, asset]),
    );
    const rasterPaintingStop = profiler?.begin(
      "vegetation raster prop painting",
    );
    const rasterPropSegments: BatchedInkSegment[] = [];
    const outlineCoverages: RasterPropOutlineCoverage[] = [];
    const propDepth = new Uint32Array(propPixels);
    // Visual-bottom depth for every non-forest prop pixel. The forest canvas
    // fills a matching map so fills and charcoal edges can be interleaved by
    // the same back-to-front rule instead of painting all rocks beneath all
    // trees.
    const rasterPropDepth = new Float32Array(propPixels);
    rasterPropDepth.fill(Number.NEGATIVE_INFINITY);
    const rasterPropPlacements = [...(geometry.rasterProps ?? [])].sort(
      (first, second) => {
        const firstAsset = rasterAssets.get(first.assetKey);
        const secondAsset = rasterAssets.get(second.assetKey);
        const firstDepth = firstAsset
          ? rasterPropRenderBounds(first, firstAsset).maxY
          : first.y;
        const secondDepth = secondAsset
          ? rasterPropRenderBounds(second, secondAsset).maxY
          : second.y;
        // Raster compositing is back-to-front; larger visual-bottom Y is
        // painted later so the foreground prop covers background outlines.
        return firstDepth - secondDepth;
      },
    );
    for (const [placementIndex, placement] of rasterPropPlacements.entries()) {
      const asset = rasterAssets.get(placement.assetKey);
      if (!asset) continue;
      // Vector forest and wetland props are drawn once by the shared forest
      // canvas. Keeping them out of the legacy raster pass prevents doubled
      // charcoal and preserves the authored multi-colour fills.
      if (isForestCanvasProp(asset)) continue;
      const depth = placementIndex + 1;
      const visualDepth = rasterPropRenderBounds(placement, asset).maxY;
      const outlineCoverage =
        asset.outlineMode === "alpha-dilation" && asset.outlineGroup
          ? createRasterPropOutlineCoverage(
              dem.width,
              dem.height,
              placement,
              asset,
              depth,
            )
          : undefined;
      if (outlineCoverage) outlineCoverages.push(outlineCoverage);
      if (
        asset.vectorPaths &&
        asset.vectorPaths.length > 0 &&
        asset.paintVectorFills
      ) {
        const vectorFillPainted = paintRasterPropVectorFill(
          rasterPropRGBA,
          outlineCoverage,
          propClip,
          dem.width,
          dem.height,
          placement,
          asset,
           options,
           propDepth,
           depth,
           rasterPropDepth,
           visualDepth,
         );
        if (!vectorFillPainted && asset.data.length >= asset.width * asset.height * 4) {
          paintRasterProp(
            rasterPropRGBA,
            rasterPropShadowAlpha,
            propClip,
            dem.width,
            dem.height,
            placement,
            asset,
            options,
            sunAzimuthDeg,
            outlineCoverage,
            propDepth,
            depth,
            rasterPropDepth,
            visualDepth,
          );
        }
        paintRasterPropCharcoalPaths(
          dem.width,
          placement,
          asset,
          options,
          rasterPropSegments,
          visualDepth,
        );
      } else if (asset.vectorPaths && asset.vectorPaths.length > 0) {
        paintVectorCharcoalMotif(
          rasterPropCharcoalAlpha,
          propClip,
          dem.width,
          dem.height,
          rasterPropToVectorMotif(placement, asset),
          asset,
          undefined,
          undefined,
          options,
           1,
           false,
           rasterPropSegments,
           visualDepth,
         );
      } else {
        paintRasterProp(
          rasterPropRGBA,
          rasterPropShadowAlpha,
          propClip,
          dem.width,
          dem.height,
          placement,
          asset,
          options,
          sunAzimuthDeg,
           outlineCoverage,
           propDepth,
           depth,
           rasterPropDepth,
           visualDepth,
         );
      }
    }
    if (rasterPropSegments.length > 0) {
      paintInkSegmentsBatched(
        rasterPropCharcoalAlpha,
        propClip,
        dem.width,
        dem.height,
        rasterPropSegments,
        64,
        rasterPropDepth,
      );
    }
    rasterPropSegments.length = 0;
    rasterPaintingStop?.();
    for (const coverage of outlineCoverages) {
      paintRasterPropAlphaDilationOutline(
        rasterPropCharcoalAlpha,
        coverage,
        propClip,
        propDepth,
        dem.width,
        dem.height,
        rasterPropDepth,
        coverage.visualDepth,
      );
    }
    const forestStop = profiler?.begin("vegetation forest canvas layer");
    // A depth readback is only needed when a non-forest prop can compete with
    // a tree. Tree-only scenes keep the single canvas pass and its cheaper
    // memory footprint.
    const hasInterleavedProps = rasterPropPlacements.some((placement) => {
      const asset = rasterAssets.get(placement.assetKey);
      return !asset || !isForestCanvasProp(asset);
    });
    const forestDepth = hasInterleavedProps
      ? new Float32Array(dem.width * dem.height)
      : undefined;
    const forestPixels = renderForestCanvasLayer(
      dem.width,
      dem.height,
      geometry.rasterProps ?? [],
      options.rasterPropAssets,
      options.forestSettings,
      undefined,
      options.coordinateOffsetX,
      options.coordinateOffsetY,
      options.coordinateStride > 1 && options.coordinateSourceWidth > 1
        ? (options.coordinateSourceWidth - 1) / (options.coordinateStride - 1)
        : 1,
      options.coordinateHeight > 1 && options.coordinateSourceHeight > 1
        ? (options.coordinateSourceHeight - 1) / (options.coordinateHeight - 1)
        : 1,
      options.forestRenderScale,
      forestDepth,
      profiler,
    );
    if (forestPixels) {
      for (let pixel = 0; pixel < dem.width * dem.height; pixel++) {
        const offset = pixel * 4;
        const sourceAlpha = forestPixels[offset + 3] / 255;
        if (sourceAlpha <= 0) continue;
        const treeDepth = forestDepth?.[pixel] ?? Number.NEGATIVE_INFINITY;
        const propDepthAtPixel = rasterPropDepth[pixel];
        const hasTreeDepth = Number.isFinite(treeDepth);
        const hasPropDepth = Number.isFinite(propDepthAtPixel);
        // Canopy washes are background treatment and must remain behind a
        // rock outline/fill. A tree crown competes only where its depth map
        // contains a silhouette pixel.
        if (
          hasPropDepth &&
          (!hasTreeDepth || treeDepth < propDepthAtPixel)
        ) continue;
        if (hasTreeDepth && (!hasPropDepth || treeDepth >= propDepthAtPixel)) {
          // The tree canvas already contains its own charcoal. Fade a
          // background rock edge by the tree's coverage so translucent prop
          // pixels still reveal the correctly ordered ink underneath.
          rasterPropCharcoalAlpha[pixel] = Math.round(
            rasterPropCharcoalAlpha[pixel] * (1 - sourceAlpha),
          );
        }
        const destinationAlpha = rasterPropRGBA[offset + 3] / 255;
        const outputAlpha = sourceAlpha + destinationAlpha * (1 - sourceAlpha);
        if (outputAlpha <= 0) continue;
        for (let channel = 0; channel < 3; channel++) {
          rasterPropRGBA[offset + channel] = Math.round(
            (forestPixels[offset + channel] * sourceAlpha +
              rasterPropRGBA[offset + channel] * destinationAlpha * (1 - sourceAlpha)) /
              outputAlpha,
          );
        }
        rasterPropRGBA[offset + 3] = Math.round(outputAlpha * 255);
      }
    }
    forestStop?.();
    const allStands = geometry.stands ?? [];
    // The stand canvases stay GPU canvases (no willReadFrequently): every
    // stand is drawn on GPU scratch canvases and copied onto them, which on a
    // CPU canvas reads the full-size scratch back once per stand. Each is
    // read back once, after the last stand.
    // A composite frame keeps only its window, and nothing reads the stands
    // of a neighbouring pixel: draw them there alone.
    const standWindow = frame?.window ?? { x0: 0, y0: 0, x1: dem.width, y1: dem.height };
    const standCanvasWidth = standWindow.x1 - standWindow.x0;
    const standCanvasHeight = standWindow.y1 - standWindow.y0;
    const standsCanvas = (allStands.length > 0 || geometry.cliffs) && typeof OffscreenCanvas !== "undefined"
      ? new OffscreenCanvas(standCanvasWidth, standCanvasHeight).getContext("2d")
      : null;
    if (standsCanvas) {
      const standStop = profiler?.begin("vegetation forest stands");
      const settings = options.forestSettings;
      // Stand areas and crowns, for the compositor to show line-free ground under.
      const coverCanvas = settings.showStandDebug
        ? null
        : new OffscreenCanvas(standCanvasWidth, standCanvasHeight).getContext("2d");
      // The wash on its own, for the compositor to mix into the ground.
      const washCanvas = settings.showStandDebug
        ? null
        : new OffscreenCanvas(standCanvasWidth, standCanvasHeight).getContext("2d");
      // Every stand paints onto one canvas. A later stand goes underneath
      // the earlier ones, so stands are drawn last to first.
      for (let standIndex = allStands.length - 1; standIndex >= 0; standIndex--) {
        const stand = allStands[standIndex];
        const group = PROP_STAND_GROUPS.find((candidate) => candidate.id === stand.group);
        if (!group) continue;
        if (settings.showStandDebug && stand.debug) {
          // The debug view replaces the ink; the stand drawn first (the
          // bottom one) carries the white background.
          const debugCanvas = renderForestInkDebugCanvas(dem.width, dem.height, stand.geometry, stand.debug,
            standIndex, standIndex === allStands.length - 1);
          if (debugCanvas) standsCanvas.drawImage(debugCanvas, 0, 0);
          continue;
        }
        const colors = propStandGroupStyle(group, options, stand.biomeIds[0] ?? -1);
        // The wash under stands and crowns is the biome's foliage for this
        // group, graded toward the neighbouring biomes' near their borders.
        renderForestInkCanvas(dem.width, dem.height, stand.geometry, {
          inkColor: settings.outlineColor,
          inkWeight: settings.inkWeight,
          washColor: colors.body,
          washField: stand.biomeShares ? propStandWashField(group, options, stand.biomeShares) : undefined,
          washAlpha: settings.inkTint,
          washVariation: settings.inkWashVariation,
          washSoftness: settings.inkWashSoftness,
          lightStrength: settings.inkLight,
          charcoal: settings.inkCharcoal,
          interruptions: settings.inkInterruptions,
          thickness: STAND_LINE_WEIGHTS,
          gpu: options.gpuFields,
        }, standsCanvas, { cover: coverCanvas ?? undefined, wash: washCanvas ?? undefined, window: standWindow }, profiler);
      }
      if (geometry.cliffs && washCanvas && coverCanvas) renderTerrainCliffs(geometry.cliffs, washCanvas, coverCanvas, standWindow);
      standStop?.();
      if (frame && coverCanvas && washCanvas) {
        const joinStop = profiler?.begin("vegetation forest stand join on the GPU");
        const joined = joinStandLayersGl(frame, {
          stands: standsCanvas.canvas,
          wash: washCanvas.canvas,
          cover: coverCanvas.canvas,
          geometries: allStands.map((stand) => stand.geometry),
          props: rasterPropRGBA,
          dropFaintWash: Boolean(geometry.cliffs),
        });
        joinStop?.();
        if (!joined) throw new CompositeFrameError();
        // The frame's prop layer holds these pixels now.
        rasterPropRGBA = new Uint8ClampedArray(0);
      } else {
        const readbackStop = profiler?.begin("vegetation forest stand readback");
        const standPixels = standsCanvas.getImageData(0, 0, dem.width, dem.height).data;
        if (coverCanvas) {
          const coverPixels = coverCanvas.getImageData(0, 0, dem.width, dem.height).data;
          rasterPropStandCover = new Uint8Array(dem.width * dem.height);
          for (let pixel = 0; pixel < rasterPropStandCover.length; pixel++) {
            rasterPropStandCover[pixel] = coverPixels[pixel * 4 + 3];
          }
          // The whole stand area, not just the crowns, keeps lines out.
          for (const stand of allStands) {
            addForestStandArea(rasterPropStandCover, dem.width, dem.height, stand.geometry);
          }
        }
        if (washCanvas) {
          rasterPropStandWash = new Uint8ClampedArray(
            washCanvas.getImageData(0, 0, dem.width, dem.height).data.buffer,
          );
          if (geometry.cliffs) {
            for (let alpha = 3; alpha < rasterPropStandWash.length; alpha += 4) {
              if (rasterPropStandWash[alpha] <= FAINT_WASH_ALPHA) rasterPropStandWash[alpha] = 0;
            }
          }
        }
        readbackStop?.();
        rasterPropStandShare ??= new Uint8Array(dem.width * dem.height);
        // Stands are background: composite them beneath every other prop.
        for (let pixel = 0; pixel < dem.width * dem.height; pixel++) {
          const offset = pixel * 4;
          const standAlpha = standPixels[offset + 3] / 255;
          if (standAlpha <= 0) continue;
          const propAlpha = rasterPropRGBA[offset + 3] / 255;
          const outputAlpha = propAlpha + standAlpha * (1 - propAlpha);
          for (let channel = 0; channel < 3; channel++) {
            rasterPropRGBA[offset + channel] = Math.round(
              (rasterPropRGBA[offset + channel] * propAlpha +
                standPixels[offset + channel] * standAlpha * (1 - propAlpha)) /
                outputAlpha,
            );
          }
          rasterPropRGBA[offset + 3] = Math.round(outputAlpha * 255);
          // Share of the pixel that is stand paint.
          rasterPropStandShare[pixel] = Math.round(standAlpha * (1 - propAlpha) / outputAlpha * 255);
        }
      }
    }
    const rasterInkOpacityStop = profiler?.begin(
      "vegetation raster prop ink opacity",
    );
    // Match the forest canvas outlines: prop charcoal opacity alone.
    const rasterPropCharcoalOpacity = options.forestSettings.propCharcoalAlpha;
    if (rasterPropCharcoalOpacity < 1) scaleBytes(rasterPropCharcoalAlpha, rasterPropCharcoalOpacity);
    rasterInkOpacityStop?.();
    if (stageCache) {
      stageCache.rasterPropKey = rasterPropKey;
      stageCache.rasterPropRGBA = rasterPropRGBA;
      stageCache.rasterPropCharcoalAlpha = rasterPropCharcoalAlpha;
      stageCache.rasterPropShadowAlpha = rasterPropShadowAlpha;
      stageCache.rasterPropStandShare = rasterPropStandShare;
      stageCache.rasterPropStandCover = rasterPropStandCover;
      stageCache.rasterPropStandWash = rasterPropStandWash;
    }
  }
  rasterPropsStop?.();
  return {
    rasterPropRGBA, rasterPropCharcoalAlpha, rasterPropShadowAlpha,
    rasterPropStandShare, rasterPropStandCover, rasterPropStandWash,
  };
}

function emptyRasterPropLayers(): RasterPropLayers {
  return {
    rasterPropRGBA: new Uint8ClampedArray(0),
    rasterPropCharcoalAlpha: new Uint8Array(0),
    rasterPropShadowAlpha: new Uint8Array(0),
  };
}

/** Joins the halves rendered by two `renderVegetationOverlay` parts. */
export function mergeVegetationOverlay(
  flow: VegetationOverlay,
  props: VegetationOverlay,
): VegetationOverlay {
  return {
    ...flow,
    rasterPropRGBA: props.rasterPropRGBA,
    rasterPropCharcoalAlpha: props.rasterPropCharcoalAlpha,
    rasterPropShadowAlpha: props.rasterPropShadowAlpha,
    rasterPropStandShare: props.rasterPropStandShare,
    rasterPropStandCover: props.rasterPropStandCover,
    rasterPropStandWash: props.rasterPropStandWash,
  };
}

/**
 * The vegetation's raster layers.
 *
 * With a composite `frame` (no stage cache and no stand debug view then) the
 * wash, the shadows and the forest stands go straight into its GPU layers and
 * their arrays here stay empty. It throws CompositeFrameError when the GPU
 * fails: render again without the frame.
 */
export function renderVegetationOverlay(
  dem: MountainDEMData,
  geometry: VegetationGeometry,
  rawOptions?: VegetationPatternOptions,
  sunAzimuthDeg = 315,
  stageCache?: VegetationOverlayStageCache,
  geometryKey = "",
  profiler?: MountainProfiler,
  part: VegetationLayerPart = "all",
  frame?: CompositeFrameGl,
): VegetationOverlay {
  const options = resolveVegetationPatternOptions(rawOptions);
  if (part === "props") {
    // Only the prop layers are rendered; the flow layers come from the
    // matching "flow" part and are joined by mergeVegetationOverlay.
    return {
      width: dem.width,
      height: dem.height,
      alpha: new Uint8Array(0),
      backgroundTone: new Float32Array(0),
      backgroundNoise: new Float32Array(0),
      backgroundDryness: new Float32Array(0),
      wetlandDryness: new Float32Array(0),
      wetlandImagePropHabitat: new Float32Array(0),
      washShadowAlpha: new Uint8Array(0),
      shadowAlpha: new Uint8Array(0),
      flowGuideAlpha: new Uint8Array(0),
      ...renderRasterPropLayers(dem, geometry, options, sunAzimuthDeg, stageCache, geometryKey, profiler),
    };
  }
  const clipKey = `${dem.width}x${dem.height}`;
  const clipCacheHit = Boolean(stageCache?.clipKey === clipKey && stageCache.clip);
  profiler?.recordCache("vegetation land mask", clipCacheHit);
  const clipStop = profiler?.begin("vegetation land mask");
  const clip =
    clipCacheHit && stageCache?.clip
      ? stageCache.clip
      : createLandMask(dem);
  if (stageCache && stageCache.clipKey !== clipKey) {
    stageCache.clipKey = clipKey;
    stageCache.clip = clip;
  }
  clipStop?.();

  const inkKey = JSON.stringify([
    geometryKey,
    options.strokeThickness,
    options.strokeOpacity,
    options.drySkipProbability,
    options.lineInterruptionProbability,
    vegetationMotifAssetSignature(options.motifAssets),
    desertDuneSignature(options.desertDunes),
    // Arid marks are mirrored toward the shadow side, so the ink depends on
    // the sun only when such marks exist; other biomes keep their cache.
    options.motifAssets.some((asset) => asset.family === "arid")
      ? sunAzimuthDeg
      : null,
  ]);
  const cachedAlpha =
    stageCache?.inkKey === inkKey && stageCache.alpha
      ? stageCache.alpha
      : undefined;
  const alpha = cachedAlpha ?? new Uint8Array(dem.width * dem.height);
  const inkCacheHit = Boolean(cachedAlpha);
  profiler?.recordCache("vegetation ink", inkCacheHit);
  const inkStop = profiler?.begin("vegetation ink");
  if (!cachedAlpha) {

    const assets = new Map(
      options.motifAssets.map((asset) => [asset.key, asset]),
    );
    const pathSamplers = new Map<number, VegetationPathSampler>();
    const pathStrokeRuns = new Map<number, readonly CharcoalStrokeRun[]>();
    const outputPixelScale = Math.max(
      0.25,
      options.patternScale / Math.max(0.5, options.coordinatePatternScale),
    );
    const samplerStop = profiler?.begin("vegetation path sampler preparation");
    for (const path of geometry.paths) {
      const sampler = createVegetationPathSampler(path);
      pathSamplers.set(path.key, sampler);
      pathStrokeRuns.set(
        path.key,
        createCharcoalStrokeRuns(
          sampler.totalLength,
          (path.key ^ Math.imul(options.seed, 17)) | 0,
          outputPixelScale,
          { breakProbability: options.lineInterruptionProbability },
        ),
      );
    }
    samplerStop?.();

    // Paths are placement guides, not visible marks. They become ink only when SVG
    // assets failed to load, preserving the documented procedural fallback.
    if (assets.size === 0) {
      const fallbackStop = profiler?.begin(
        "vegetation fallback stroke rasterization",
      );
      for (const path of geometry.paths) {
        let travelled = path.dashPhase;
        const totalSegments = path.points.length - 1;
        for (let index = 0; index < totalSegments; index++) {
          const start = path.points[index];
          const end = path.points[index + 1];
          const length = Math.hypot(end.x - start.x, end.y - start.y);
          const cycle = 17 * options.patternScale;
          const draw = travelled % cycle < cycle * 0.78;
          if (draw) {
            paintInkSegment(
              alpha,
              clip,
              dem.width,
              dem.height,
              start.x,
              start.y,
              end.x,
              end.y,
              path.width * options.strokeThickness,
              path.key + index * 101,
              1.2,
              index / totalSegments,
              (index + 1) / totalSegments,
              true,
              true,
              options.coordinateOffsetX,
              options.coordinateOffsetY,
              options.coordinateStride === 1
                ? dem.width
                : options.coordinateStride,
              1,
              options.drySkipProbability,
            );
          }
          travelled += length;
        }
      }
      fallbackStop?.();
    }

    const motifStop = profiler?.begin(
      "vegetation flow motif rasterization",
    );
    const flowMotifSegments: BatchedInkSegment[] = [];
    for (const motif of geometry.motifs) {
      const asset = assets.get(motif.assetKey);
      if (asset) {
        const pathSampler =
          motif.pathKey === undefined
            ? undefined
            : pathSamplers.get(motif.pathKey);
        if (asset.vectorPaths && asset.vectorPaths.length > 0) {
          paintVectorCharcoalMotif(
            alpha,
            clip,
            dem.width,
            dem.height,
            motif,
            asset,
            pathSampler,
            motif.pathKey === undefined
              ? undefined
              : pathStrokeRuns.get(motif.pathKey),
            options,
            1,
            true,
            flowMotifSegments,
            undefined,
            asset.family === "arid" &&
              aridMotifNeedsLeeMirror(motif.rotation, sunAzimuthDeg),
          );
        } else {
          paintCharcoalMotif(
            alpha,
            clip,
            dem.width,
            dem.height,
            motif,
            asset,
            pathSampler,
            options,
          );
        }
      }
    }
    motifStop?.();
    paintInkSegmentsBatched(
      alpha,
      clip,
      dem.width,
      dem.height,
      flowMotifSegments,
    );
    const duneStop = profiler?.begin("vegetation desert dunes");
    if (options.desertDunes.enabled || options.desertDunes.coastalDunes) {
      const duneSampling = createVegetationFlowSampling(dem, options);
      const duneRaster = {
        sourceXByPixel: duneSampling.sourceXByPixel,
        sourceYByPixel: duneSampling.sourceYByPixel,
        sourcePerPixel:
          duneSampling.sourceXRange / duneSampling.outputXDenominator,
      };
      if (options.desertDunes.enabled) {
        paintDesertDunes(
          alpha,
          clip,
          dem,
          options.desertDunes,
          duneRaster,
          options.seed,
          options.strokeThickness,
          undefined,
          undefined,
          sunAzimuthDeg,
          outputPixelScale,
          DESERT_DUNE_BIOME_ID,
        );
      }
      if (options.desertDunes.coastalDunes) {
        paintDesertDunes(
          alpha,
          clip,
          dem,
          resolveCoastalDuneOptions(options.desertDunes),
          duneRaster,
          options.seed + 7919,
          options.strokeThickness * 0.78,
          undefined,
          undefined,
          sunAzimuthDeg,
          outputPixelScale,
          SANDY_BEACH_BIOME_ID,
        );
      }
    }
    duneStop?.();
    const inkOpacityStop = profiler?.begin("vegetation ink opacity");
    if (options.strokeOpacity < 1) scaleBytes(alpha, options.strokeOpacity);
    inkOpacityStop?.();
    if (stageCache) {
      stageCache.inkKey = inkKey;
      stageCache.alpha = alpha;
    }
  }
  inkStop?.();

  const backgroundKey = JSON.stringify([
    dem.width,
    dem.height,
    options.seed,
    options.patternScale,
    options.swirlStrength,
    options.coordinateOffsetX,
    options.coordinateOffsetY,
    options.coordinateStride,
    options.coordinateHeight,
    options.coordinateSourceWidth,
    options.coordinateSourceHeight,
    options.coordinatePatternScale,
    options.flowWashNoiseScale,
    options.wetlandDryDistanceStart,
    options.wetlandDryDistanceEnd,
    options.wetlandDryNoiseScale,
    options.wetlandDryNoiseStrength,
    options.wetlandImagePropDrynessBias,
    desertDuneSignature(options.desertDunes),
    // The dune wash is lit by the sun. Dunes are on by default, so key the
    // sun only when this map has dune cells; otherwise a sun edit would
    // rebuild a background it cannot affect.
    (options.desertDunes.enabled && dem.biomeType.includes(DESERT_DUNE_BIOME_ID)) ||
    (options.desertDunes.coastalDunes && dem.biomeType.includes(SANDY_BEACH_BIOME_ID))
      ? sunAzimuthDeg
      : null,
  ]);
  let background =
    stageCache?.backgroundKey === backgroundKey &&
    stageCache.background &&
    stageCache.backgroundWaterDistance === options.waterDistanceOverride
      ? stageCache.background
      : undefined;
  const backgroundCacheHit = Boolean(background);
  profiler?.recordCache("vegetation flow background", backgroundCacheHit);
  const backgroundStop = profiler?.begin("vegetation flow background");
  // Dunes paint over the wash on the CPU.
  const hasAnyDunes =
    (options.desertDunes.enabled && dem.biomeType.includes(DESERT_DUNE_BIOME_ID)) ||
    (options.desertDunes.coastalDunes && dem.biomeType.includes(SANDY_BEACH_BIOME_ID));
  const washFrame = hasAnyDunes ? undefined : frame;
  if (!background && washFrame) {
    background = drawFlowBackground(washFrame, dem, clip, options, profiler);
  }
  if (!background) {
    background = buildFlowBackgroundTone(
      dem,
      clip,
      options,
      profiler,
      geometry.flowCache,
    );
    if (options.desertDunes.enabled || options.desertDunes.coastalDunes) {
      // Sand desert and coastal dune beaches take their wash from the dunes:
      // lit windward slopes and shaded slip faces that line up with the dune ink.
      const duneSampling = createVegetationFlowSampling(dem, options);
      const duneRaster = {
        sourceXByPixel: duneSampling.sourceXByPixel,
        sourceYByPixel: duneSampling.sourceYByPixel,
        sourcePerPixel:
          duneSampling.sourceXRange / duneSampling.outputXDenominator,
      };
      if (options.desertDunes.enabled) {
        paintDesertDunes(
          undefined,
          clip,
          dem,
          options.desertDunes,
          duneRaster,
          options.seed,
          options.strokeThickness,
          background.tone,
          background.noise,
          sunAzimuthDeg,
          1,
          DESERT_DUNE_BIOME_ID,
        );
      }
      if (options.desertDunes.coastalDunes) {
        paintDesertDunes(
          undefined,
          clip,
          dem,
          resolveCoastalDuneOptions(options.desertDunes),
          duneRaster,
          options.seed + 7919,
          options.strokeThickness * 0.78,
          background.tone,
          background.noise,
          sunAzimuthDeg,
          1,
          SANDY_BEACH_BIOME_ID,
        );
      }
    }
    if (stageCache) {
      stageCache.backgroundKey = backgroundKey;
      stageCache.backgroundWaterDistance = options.waterDistanceOverride;
      stageCache.background = background;
    }
  }
  backgroundStop?.();
  if (!background) throw new Error("Vegetation background was not built");

  const washShadowCoverageKey = JSON.stringify([
    backgroundKey,
    sunAzimuthDeg,
    options.washShadowDistance,
    options.washShadowGap,
    options.washShadowGrain,
    options.patternScale,
    options.seed,
    options.coordinateOffsetX,
    options.coordinateOffsetY,
    options.coordinateStride,
    options.coordinateHeight,
    options.coordinateSourceWidth,
    options.coordinateSourceHeight,
    options.coordinatePatternScale,
  ]);
  const washShadowKey = JSON.stringify([
    washShadowCoverageKey,
    options.washShadowStrength,
  ]);
  let washShadowAlpha =
    stageCache?.washShadowKey === washShadowKey && stageCache.washShadowAlpha
      ? stageCache.washShadowAlpha
      : undefined;
  const washShadowCacheHit = Boolean(washShadowAlpha);
  profiler?.recordCache("vegetation wash shadow", washShadowCacheHit);
  const washShadowStop = profiler?.begin("vegetation wash shadow");
  if (!washShadowAlpha) {
    if (
      options.washShadowStrength <= 0 ||
      options.washShadowDistance + options.washShadowGap <= 0
    ) {
      washShadowAlpha = new Uint8Array(dem.width * dem.height);
    } else if (washFrame) {
      const input = washShadowGlInput(dem, background.tone, clip, options, sunAzimuthDeg);
      if (!renderVegetationWashShadowGl(input, vegetationFrameLayers(washFrame), options.washShadowStrength)) {
        throw new CompositeFrameError();
      }
      markFrameLayers(washFrame, "washShadow");
      washShadowAlpha = new Uint8Array(0);
    } else {
      let coverage =
        stageCache?.washShadowCoverageKey === washShadowCoverageKey &&
        stageCache.washShadowCoverage
          ? stageCache.washShadowCoverage
          : undefined;
      const coverageCacheHit = Boolean(coverage);
      profiler?.recordCache(
        "vegetation wash shadow coverage",
        coverageCacheHit,
      );
      const coverageStop = profiler?.begin(
        "vegetation wash shadow coverage",
      );
      if (!coverage) {
        coverage = buildDirectionalWashShadowCoverage(
          dem,
          background.tone,
          clip,
          dem.width,
          dem.height,
          options,
          sunAzimuthDeg,
          profiler,
        );
        if (stageCache) {
          stageCache.washShadowCoverageKey = washShadowCoverageKey;
          stageCache.washShadowCoverage = coverage;
        }
      }
      coverageStop?.();
      const alphaStop = profiler?.begin("vegetation wash shadow alpha");
      washShadowAlpha = new Uint8Array(coverage.length);
      for (let index = 0; index < coverage.length; index++) {
        washShadowAlpha[index] = Math.round(
          coverage[index] * options.washShadowStrength * 255,
        );
      }
      alphaStop?.();
    }
    if (stageCache) {
      stageCache.washShadowKey = washShadowKey;
      stageCache.washShadowAlpha = washShadowAlpha;
    }
  }
  washShadowStop?.();

  const shadowCoverageKey = JSON.stringify([
    inkKey,
    sunAzimuthDeg,
    options.patternScale,
    options.seed,
    options.motifShadowDistance,
    options.motifShadowSoftness,
    options.coordinateOffsetX,
    options.coordinateOffsetY,
    options.coordinateStride,
    options.coordinateHeight,
    options.coordinateSourceWidth,
    options.coordinateSourceHeight,
    options.coordinatePatternScale,
  ]);
  const shadowKey = JSON.stringify([
    shadowCoverageKey,
    options.motifShadowStrength,
  ]);
  let shadowAlpha =
    stageCache?.shadowKey === shadowKey && stageCache.shadowAlpha
      ? stageCache.shadowAlpha
      : undefined;
  const shadowCacheHit = Boolean(shadowAlpha);
  profiler?.recordCache("vegetation motif shadow", shadowCacheHit);
  const shadowStop = profiler?.begin("vegetation motif shadow");
  if (!shadowAlpha) {
    if (options.motifShadowStrength <= 0 || options.motifShadowDistance <= 0) {
      shadowAlpha = new Uint8Array(dem.width * dem.height);
    } else if (frame) {
      const input = motifShadowGlInput(dem, alpha, clip, options, sunAzimuthDeg);
      if (!renderVegetationMotifShadowGl(input, vegetationFrameLayers(frame), options.motifShadowStrength)) {
        throw new CompositeFrameError();
      }
      markFrameLayers(frame, "vegetationShadow");
      shadowAlpha = new Uint8Array(0);
    } else {
      let coverage =
        stageCache?.shadowCoverageKey === shadowCoverageKey &&
        stageCache.shadowCoverage
          ? stageCache.shadowCoverage
          : undefined;
      const coverageCacheHit = Boolean(coverage);
      profiler?.recordCache(
        "vegetation motif shadow coverage",
        coverageCacheHit,
      );
      const coverageStop = profiler?.begin(
        "vegetation motif shadow coverage",
      );
      if (!coverage) {
        coverage = buildNoisyDirectionalShadowCoverage(
          dem,
          alpha,
          clip,
          dem.width,
          dem.height,
          options,
          sunAzimuthDeg,
          profiler,
        );
        if (stageCache) {
          stageCache.shadowCoverageKey = shadowCoverageKey;
          stageCache.shadowCoverage = coverage;
        }
      }
      coverageStop?.();
      const alphaStop = profiler?.begin("vegetation motif shadow alpha");
      shadowAlpha = new Uint8Array(coverage.length);
      for (let index = 0; index < coverage.length; index++) {
        shadowAlpha[index] = Math.round(
          coverage[index] * options.motifShadowStrength * 255,
        );
      }
      alphaStop?.();
    }
    if (stageCache) {
      stageCache.shadowKey = shadowKey;
      stageCache.shadowAlpha = shadowAlpha;
    }
  }
  shadowStop?.();

  const propLayers = part === "flow"
    ? emptyRasterPropLayers()
    : renderRasterPropLayers(dem, geometry, options, sunAzimuthDeg, stageCache, geometryKey, profiler, frame);

  const guideKey = JSON.stringify([
    geometryKey,
    options.showFlowGuides,
    options.coordinateOffsetX,
    options.coordinateOffsetY,
    options.coordinateStride,
  ]);
  let flowGuideAlpha =
    stageCache?.guideKey === guideKey && stageCache.flowGuideAlpha
      ? stageCache.flowGuideAlpha
      : undefined;
  const guideCacheHit = Boolean(flowGuideAlpha);
  profiler?.recordCache("vegetation flow guides", guideCacheHit);
  const guideStop = profiler?.begin("vegetation flow guides");
  if (!flowGuideAlpha && frame && !options.showFlowGuides) flowGuideAlpha = new Uint8Array(0);
  if (!flowGuideAlpha) {
    flowGuideAlpha = buildFlowGuideAlpha(
      geometry.paths,
      clip,
      dem.width,
      dem.height,
      options,
    );
    if (stageCache) {
      stageCache.guideKey = guideKey;
      stageCache.flowGuideAlpha = flowGuideAlpha;
    }
  }
  guideStop?.();
  return {
    width: dem.width,
    height: dem.height,
    alpha,
    backgroundTone: background.tone,
    backgroundNoise: background.noise,
    backgroundDryness: background.dryness,
    wetlandDryness: background.wetlandDryness,
    wetlandImagePropHabitat: background.wetlandImagePropHabitat,
    washShadowAlpha,
    shadowAlpha,
    flowGuideAlpha,
    rasterPropRGBA: propLayers.rasterPropRGBA,
    rasterPropCharcoalAlpha: propLayers.rasterPropCharcoalAlpha,
    rasterPropShadowAlpha: propLayers.rasterPropShadowAlpha,
    rasterPropStandShare: propLayers.rasterPropStandShare,
    rasterPropStandCover: propLayers.rasterPropStandCover,
    rasterPropStandWash: propLayers.rasterPropStandWash,
  };
}
