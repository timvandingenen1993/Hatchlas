/**
 * Samples local terrain and climate signals from either a regional
 * `MountainDEMData` or a generated world grid (`MapData`) to produce a
 * `NameEnvironment` for environment-driven settlement and POI naming.
 */
import { BiomeType } from '../core/biomes';
import type { MapPoint, SettlementKind } from '../structures/types';
import type { VegetationCoverGrid } from '../structures/roadRouting';
import type { RoutingWaterSurface } from '../structures/useStructuresEditor';
import type { MountainDEMData } from '../terrain/mountainBaseDEM';
import type { POICategory } from '../types/map';
import type { NameClimate, NameEnvironment, TerrainKind } from './fantasyNames';

export interface WorldGridEnvironmentSource {
  width: number;
  height: number;
  seaLevel: number;
  elevation: Float32Array;
  temperature: Float32Array;
  riverFlux: Float32Array;
  biomes?: Uint8Array;
  riverThreshold?: number;
}

/** Maps a placed settlement icon kind to its corresponding POI naming category. */
export function poiCategoryForSettlement(
  kind: SettlementKind | undefined,
  env?: NameEnvironment,
): POICategory {
  switch (kind) {
    case 'city':
      return env?.terrains?.[0] === 'coastal' ? 'port' : 'capital';
    case 'castle':
    case 'keep':
      return 'castle';
    case 'walled-town':
      return env?.terrains?.[0] === 'coastal' ? 'port' : 'town';
    case 'hamlet':
    case 'village':
      return 'village';
    default:
      return 'town';
  }
}

/**
 * Inspects a neighborhood around `point` on a regional DEM (plus optional
 * preview water surface and vegetation cover) and returns ranked terrain cues.
 */
export function sampleRegionDemEnvironment(
  dem: MountainDEMData | null,
  point: MapPoint,
  options: {
    riverThresholdKm2?: number;
    waterSurface?: RoutingWaterSurface | null;
    vegetationCover?: VegetationCoverGrid | null;
    existingNames?: readonly string[];
  } = {},
): NameEnvironment {
  const { riverThresholdKm2 = 4, waterSurface, vegetationCover, existingNames } = options;
  if (!dem || dem.width <= 0 || dem.height <= 0) {
    return existingNames ? { existingNames } : {};
  }

  const cx = Math.max(0, Math.min(dem.width - 1, Math.round(point.u * (dem.width - 1))));
  const cy = Math.max(0, Math.min(dem.height - 1, Math.round(point.v * (dem.height - 1))));
  const centerIdx = cy * dem.width + cx;

  const cellM = Math.max(1, (dem.dxMeters + dem.dyMeters) * 0.5);
  const searchRadiusCells = Math.max(2, Math.min(18, Math.round(1400 / cellM)));
  const riverThresh = Math.max(0.5, riverThresholdKm2);

  let oceanHits = 0;
  let riverMouthHits = 0;
  let lakeHits = 0;
  let riverHits = 0;
  let wetlandHits = 0;
  let sampleCount = 0;

  const hasWaterMask = Boolean(
    waterSurface && waterSurface.width === dem.width && waterSurface.height === dem.height,
  );

  for (let dy = -searchRadiusCells; dy <= searchRadiusCells; dy++) {
    const ny = cy + dy;
    if (ny < 0 || ny >= dem.height) continue;
    for (let dx = -searchRadiusCells; dx <= searchRadiusCells; dx++) {
      if (dx * dx + dy * dy > searchRadiusCells * searchRadiusCells) continue;
      const nx = cx + dx;
      if (nx < 0 || nx >= dem.width) continue;
      const idx = ny * dem.width + nx;
      sampleCount++;

      if (dem.isOcean[idx] === 1) oceanHits++;
      if (dem.riverMouthMask?.[idx] === 1) riverMouthHits++;
      if (dem.lakeDepthM && dem.lakeDepthM[idx] > 0.05) lakeHits++;
      if (hasWaterMask && waterSurface!.wetlandPoolMask[idx] === 1) wetlandHits++;

      if (dem.isRiverChannel[idx] === 1) {
        const area = dem.rainfallWeightedAreaKm2?.[idx] ?? dem.drainageAreaKm2[idx] ?? 0;
        if (area >= riverThresh || dem.strahlerOrder[idx] >= 2) {
          riverHits++;
        }
      }
    }
  }

  // Sample vegetation cover density around the site if available
  let vegDensity = 0;
  if (vegetationCover && vegetationCover.width > 0 && vegetationCover.height > 0) {
    const vx = Math.max(0, Math.min(vegetationCover.width - 1, Math.round(point.u * (vegetationCover.width - 1))));
    const vy = Math.max(0, Math.min(vegetationCover.height - 1, Math.round(point.v * (vegetationCover.height - 1))));
    let vegSum = 0;
    let vegCells = 0;
    for (let dy = -2; dy <= 2; dy++) {
      const ny = vy + dy;
      if (ny < 0 || ny >= vegetationCover.height) continue;
      for (let dx = -2; dx <= 2; dx++) {
        const nx = vx + dx;
        if (nx < 0 || nx >= vegetationCover.width) continue;
        vegSum += vegetationCover.data[ny * vegetationCover.width + nx];
        vegCells++;
      }
    }
    vegDensity = vegCells > 0 ? vegSum / (vegCells * 255) : 0;
  }

  const elev = dem.elevation[centerIdx];
  const normElev = dem.normalizedElevation[centerIdx];
  const slope = dem.slopeDeg[centerIdx];
  const tpi = dem.tpi[centerIdx];
  const temp = dem.temperatureC[centerIdx];
  const precip = dem.precipitationMmYr[centerIdx];
  const had = dem.heightAboveDrainageM?.[centerIdx] ?? Infinity;

  const terrains: TerrainKind[] = [];
  const pushUnique = (t: TerrainKind) => {
    if (!terrains.includes(t)) terrains.push(t);
  };

  // Water & shoreline features are the strongest naming anchors historically
  if (oceanHits > 0 || riverMouthHits > 0) pushUnique('coastal');
  if (lakeHits > 0) pushUnique('lake');
  if (wetlandHits > Math.max(1, sampleCount * 0.04)) pushUnique('marsh');
  if (riverHits > 0 || (Number.isFinite(had) && had < 6 && slope < 10)) pushUnique('river');

  // Topographic relief & landform cues
  if (normElev > 0.62 || elev > 700 || slope > 16 || tpi > 16) {
    pushUnique('highland');
  } else if (tpi < -10) {
    pushUnique('valley');
  }

  // Ecological & climatic cover cues
  if (vegDensity >= 0.28) {
    pushUnique('forest');
  }
  if (precip > 0 && precip < 360) {
    pushUnique('arid');
  } else if (temp < 4 && (normElev > 0.4 || slope > 8)) {
    pushUnique('heath');
  }

  if (terrains.length === 0) {
    terrains.push(slope < 6 ? 'plains' : 'heath');
  }

  const climate: NameClimate = temp < 4 ? 'cold' : temp > 18 ? 'warm' : 'temperate';
  return { terrains, climate, existingNames };
}

/**
 * Inspects a cell and its immediate neighborhood on a flat world-generation grid
 * to produce a `NameEnvironment` for `worldGenerator.ts` and `Viewport.tsx`.
 */
export function sampleWorldGridEnvironment(
  grid: WorldGridEnvironmentSource,
  x: number,
  y: number,
  existingNames?: readonly string[],
): NameEnvironment {
  const { width, height, seaLevel, elevation, temperature, riverFlux, biomes, riverThreshold = 40 } = grid;
  const cx = Math.max(0, Math.min(width - 1, Math.round(x)));
  const cy = Math.max(0, Math.min(height - 1, Math.round(y)));
  const centerIdx = cy * width + cx;

  let nearCoast = false;
  let maxFlux = riverFlux[centerIdx] ?? 0;

  for (let dy = -3; dy <= 3; dy++) {
    const ny = cy + dy;
    if (ny < 0 || ny >= height) continue;
    for (let dx = -3; dx <= 3; dx++) {
      const nx = cx + dx;
      if (nx < 0 || nx >= width) continue;
      const idx = ny * width + nx;
      if (elevation[idx] <= seaLevel) nearCoast = true;
      if (Math.abs(dx) <= 2 && Math.abs(dy) <= 2 && riverFlux[idx] > maxFlux) {
        maxFlux = riverFlux[idx];
      }
    }
  }

  const terrains: TerrainKind[] = [];
  const pushUnique = (t: TerrainKind) => {
    if (!terrains.includes(t)) terrains.push(t);
  };

  if (nearCoast) pushUnique('coastal');
  if (maxFlux >= riverThreshold * 0.6) pushUnique('river');

  const biome = biomes?.[centerIdx];
  const elev = elevation[centerIdx];
  const relElev = (elev - seaLevel) / Math.max(0.01, 1 - seaLevel);

  if (biome === BiomeType.MANGROVE_SWAMP) {
    pushUnique('marsh');
  } else if (
    biome === BiomeType.ALPINE_PEAKS
    || biome === BiomeType.CRYSTAL_CRAGS
    || biome === BiomeType.VOLCANIC_WASTELAND
    || relElev > 0.55
  ) {
    pushUnique('highland');
  } else if (
    biome === BiomeType.TAIGA
    || biome === BiomeType.TEMPERATE_RAINFOREST
    || biome === BiomeType.TEMPERATE_DECIDUOUS
    || biome === BiomeType.TROPICAL_RAINFOREST
    || biome === BiomeType.TROPICAL_SEASONAL
    || biome === BiomeType.ENCHANTED_GROVE
  ) {
    pushUnique('forest');
  } else if (
    biome === BiomeType.HOT_DESERT
    || biome === BiomeType.COLD_DESERT
    || biome === BiomeType.SAVANNA
  ) {
    pushUnique('arid');
  } else if (
    biome === BiomeType.TUNDRA
    || biome === BiomeType.GLACIER
    || biome === BiomeType.SHRUBLAND
  ) {
    pushUnique('heath');
  } else if (biome === BiomeType.GRASSLAND) {
    pushUnique('plains');
  }

  if (terrains.length === 0) {
    terrains.push(relElev > 0.45 ? 'highland' : 'plains');
  }

  const temp = temperature[centerIdx] ?? 12;
  const climate: NameClimate = temp < 3 ? 'cold' : temp > 20 ? 'warm' : 'temperate';
  return { terrains, climate, existingNames };
}
