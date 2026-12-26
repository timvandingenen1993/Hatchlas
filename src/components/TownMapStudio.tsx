/**
 * Town map page (/?town=<id>). Refines the region terrain around one town,
 * then hands it to the normal studio, which draws the town into the map.
 */
import { useEffect, useState } from "react";
import { MountainDetailStudio } from "./MountainDetailStudio";
import type { MountainPreviewBackendStatus } from "../rendering/mountainPreviewTypes";
import regionSettingsText from "../../currentSettings?raw";
import defaultHeightmapUrl from "../assets/default-region-dem.tif?url";
import { heightmapFromElevations, loadHeightmapImage, type HeightmapRaster } from "../terrain/mountainBaseDEM";
import { calibrateBundledMountainHeightmap } from "../terrain/mountainHeightmapCalibration";
import { DEFAULT_HEIGHTMAP_SOURCE_NAME, withDefaultRegionStructures } from "../structures/defaultStructures";
import {
  heightmapStructureKey, loadStoredStructures, REGION_STRUCTURES_STORAGE_KEY, saveStoredStructures, STRUCTURES_STORAGE_KEY, type StoredStructures,
} from "../structures/structureStore";
import { createStructureId, roadKindStyle, type MapStructures, type Road, type Town } from "../structures/types";
import { loadStoredRegion } from "../townmap/regionStore";
import {
  amongMountains, OPEN_TOWN, regionScale, type RegionScale, roadLegs, TOWN_HARBOUR, TOWN_MAP_ICON_ID, TOWN_MAP_KM, TOWN_ROUTING, townKind, townMapKey, withHeightCeiling, type TownMapSource,
} from "../townmap/townSite";
import type { RoadLeg, TownTerrain, TownTerrainRequest } from "../townmap/townTerrain";
import type { TownTerrainMessage } from "../townmap/townTerrain.worker";

const TERRAIN_SIZE = 2048;

/** The region map a town lies on. */
interface Region {
  sourceName: string;
  raster: HeightmapRaster;
  scale: RegionScale;
  structures: MapStructures;
}

function findTown({ towns }: MapStructures): Town | undefined {
  const wanted = OPEN_TOWN ?? "";
  return towns.find(({ id, name }) => id === wanted || name.toLowerCase() === wanted.toLowerCase());
}

/** The region map this page was opened from, else the bundled one; both with the user's own edits. */
async function loadRegion(): Promise<Region> {
  const { maps } = withDefaultRegionStructures(loadStoredStructures(undefined, REGION_STRUCTURES_STORAGE_KEY));
  const kept = await loadStoredRegion();
  const structures = kept && maps[heightmapStructureKey(kept.sourceName)];
  if (kept && structures && findTown(structures)) return { ...kept, structures };
  const raster = await loadHeightmapImage(defaultHeightmapUrl);
  return {
    sourceName: DEFAULT_HEIGHTMAP_SOURCE_NAME,
    raster: { ...raster, rawLuminance: calibrateBundledMountainHeightmap(raster.rawLuminance) },
    // The bundled map carries no scale of its own: use the one the region map is shown at.
    scale: regionScale(regionSettingsText),
    structures: maps[DEFAULT_HEIGHTMAP_SOURCE_NAME] ?? { roads: [], towns: [] },
  };
}

/** What a town's roads were laid out from: they start again once this changes on the region map. */
function roadOrigin(region: Region, town: Town, km: number, legs: readonly RoadLeg[]): string {
  const directions = legs.map(({ name, kind, to }) =>
    [name, kind, Math.round(Math.atan2(to.v - town.v, to.u - town.u) / (Math.PI / 12))]);
  return JSON.stringify([5, region.sourceName, km, town.u.toFixed(4), town.v.toFixed(4), directions]);
}

/** This page's saved structures; the first visit starts from the region map's styles. */
function townStructures(): StoredStructures {
  if (window.localStorage.getItem(STRUCTURES_STORAGE_KEY) !== null) {
    // Routing settings are not edited on town maps, so always keep them in step with TOWN_ROUTING.
    return { ...loadStoredStructures(), routing: { ...TOWN_ROUTING } };
  }
  const region = window.localStorage.getItem(REGION_STRUCTURES_STORAGE_KEY) === null
    ? withDefaultRegionStructures(loadStoredStructures())
    : loadStoredStructures(undefined, REGION_STRUCTURES_STORAGE_KEY);
  // Closer to true width: a region map draws its roads as thin lines.
  const byKind = Object.fromEntries((["track", "road", "highway"] as const).map((kind) => {
    // A region track is a dotted hairline; from close by it is a narrow road.
    const pen = roadKindStyle(region.roadStyle, kind === "track" ? "road" : kind);
    const width = pen.width * (kind === "track" ? 1.3 : 2);
    return [kind, { ...pen, width, dashLength: pen.dashLength * 1.5, dashSpacing: pen.dashSpacing * 1.5 }];
  }));
  return { ...region, maps: {}, routing: { ...TOWN_ROUTING }, roadStyle: { ...region.roadStyle, byKind } };
}

function refine(request: TownTerrainRequest, worker: Worker, onProgress: (share: number) => void): Promise<TownTerrain> {
  return new Promise((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<TownTerrainMessage>) => {
      const message = event.data;
      if (message.type === "progress") onProgress(message.share);
      else if (message.type === "terrain") resolve(message.terrain);
      else reject(new Error(message.message));
    };
    worker.onerror = (event) => reject(new Error(event.message || "The terrain worker stopped"));
    worker.postMessage(request, [request.region.elevation.buffer, request.region.ocean.buffer]);
  });
}

async function buildTownMap(town: Town, region: Region, worker: Worker,
  onProgress: (share: number) => void): Promise<TownMapSource> {
  const kind = townKind(town);
  const km = TOWN_MAP_KM[kind];
  const { raster, scale: { minElevM, maxElevM, domainWidthKm, oceanElevationM } } = region;
  // Metres above the region's sea; what the region map shows as sea is sea here too.
  const elevation = raster.rawLuminance.map((value) => minElevM + value * (maxElevM - minElevM) - oceanElevationM);
  const ocean = Uint8Array.from(elevation, (metres, i) => (raster.oceanMask?.[i] || metres <= 0 ? 1 : 0));
  const legs = roadLegs(region.structures, town, domainWidthKm);
  const terrain = await refine({
    region: {
      elevation,
      ocean,
      width: raster.width,
      height: raster.height,
      cellM: (domainWidthKm * 1000) / raster.width,
    },
    centre: { u: town.u, v: town.v },
    km,
    size: TERRAIN_SIZE,
    legs,
    harbour: TOWN_HARBOUR[kind],
  }, worker, onProgress);

  const sourceName = `${town.name} town map`;
  // The town's own roads start from the region's; later edits here are kept.
  const stored = townStructures();
  const originKey = townMapKey(`hatchlas.townmap.origin.${town.id}`);
  const origin = roadOrigin(region, town, km, legs);
  const knownOrigin = window.localStorage.getItem(originKey);
  if (!stored.maps[sourceName] || (knownOrigin !== null && knownOrigin !== origin)) {
    const roads = terrain.roads.map((road): Road => {
      // Only its ends: a stop in between is a spot the coarse course cannot place well.
      const stops = [0, road.points.length - 1];
      return {
        id: createStructureId("road"),
        name: road.name,
        kind: road.kind,
        visible: true,
        waypoints: stops.map((i) => ({ id: createStructureId("wp"), ...road.points[i] })),
      };
    });
    // Its size sets how far the fields reach around the houses.
    const reach = { hamlet: 120, village: 155, keep: 125, castle: 140, "walled-town": 150, city: 170 }[kind];
    stored.maps[sourceName] = {
      roads,
      towns: [{ ...town, u: 0.5, v: 0.5, iconId: TOWN_MAP_ICON_ID, size: reach, showLabel: false }],
    };
    saveStoredStructures(stored);
  }
  try {
    window.localStorage.setItem(originKey, origin);
  } catch { /* Storage unavailable: nothing is kept between visits. */ }
  return {
    raster: withHeightCeiling(
      heightmapFromElevations(terrain.elevation, terrain.size, terrain.size, { widthKm: km, heightKm: km }),
    ),
    sourceName,
    km,
    rivers: terrain.rivers,
    lakeDepthM: terrain.lakeDepthM ? { width: terrain.size, height: terrain.size, data: terrain.lakeDepthM } : undefined,
    town,
    kind,
    mountains: amongMountains(terrain.elevation),
    towns: region.structures.towns.map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export function TownMapStudio(props: {
  isExportOpen: boolean;
  onCloseExport: () => void;
  onMountainBackendStatusChange: (status: { backend: MountainPreviewBackendStatus; reason?: string }) => void;
}) {
  const [townName, setTownName] = useState("the town");
  const [source, setSource] = useState<TownMapSource | null>(null);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const worker = new Worker(new URL("../townmap/townTerrain.worker.ts", import.meta.url), { type: "module" });
    loadRegion()
      .then((region) => {
        const town = findTown(region.structures);
        if (!town) throw new Error("this town is not on the region map.");
        if (!cancelled) setTownName(town.name || "the town");
        return buildTownMap(town, region, worker, (share) => { if (!cancelled) setProgress(share); });
      })
      .then((result) => { if (!cancelled) setSource(result); })
      .catch((reason: unknown) => { if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason)); })
      .finally(() => worker.terminate());
    return () => {
      cancelled = true;
      worker.terminate();
    };
  }, []);

  if (source) return <MountainDetailStudio {...props} townMap={source} />;
  return <div className="flex flex-1 flex-col items-center justify-center gap-2 text-[13px] text-slate-300" role="status">
    {error ? `The town map could not be made: ${error}`
      : `Shaping the land around ${townName}… ${Math.round(progress * 100)}%`}
  </div>;
}
