/**
 * Town map page (/?town=<id>): which town is shown, the size of its map and the
 * studio settings a map of this scale starts from.
 *
 * The page runs the normal studio on terrain refined around one town of the
 * region map. It keeps its own settings and structures in browser storage, so
 * nothing done here changes the region map.
 */
import type { HillPen } from "../rendering/hillPenwork";
import type { HeightmapRaster, RiverCourse } from "../terrain/mountainBaseDEM";
import type { MapPoint, MapStructures, RoadKind, RoutingSettings, SettlementKind, Town } from "../structures/types";
import { settlementOfIcon } from "../structures/types";
import type { RoadLeg } from "./townTerrain";

export const townMapUrl = (townId: string): string => `/?town=${encodeURIComponent(townId)}`;

/** Id or name of the town whose map is open, else null. */
export const OPEN_TOWN = typeof window === "undefined" ? null
  : new URLSearchParams(window.location?.search ?? "").get("town");
export const TOWN_MAP_OPEN = OPEN_TOWN !== null;

/** Browser storage key for this page: the town map page never shares keys with the region map. */
export const townMapKey = (key: string, version = 2): string => (TOWN_MAP_OPEN ? `${key}:town-lab:${version}` : key);

export const REGION_SETTINGS_STORAGE_KEY = "fantasy-map-builder:mountain-detail-settings:v1";

/** Icon of the mapped town itself: its place is taken by the drawn buildings. */
export const TOWN_MAP_ICON_ID = "townmap:site";

/** What the studio needs to show one town map. */
export interface TownMapSource {
  raster: HeightmapRaster;
  sourceName: string;
  km: number;
  rivers: RiverCourse[];
  /** Preserved region lakes in metres of depth, at `raster` resolution. */
  lakeDepthM?: { width: number; height: number; data: Float32Array };
  town: Town;
  kind: SettlementKind;
  /** The town lies among mountains: they keep the rock, colours and linework they have on the region map. */
  mountains: boolean;
  /** Every town of the region map, to switch between. */
  towns: readonly Pick<Town, "id" | "name">[];
}

/** Map width per settlement, scaled to each settlement's footprint so cottages and streets stay readable. */
export const TOWN_MAP_KM: Record<SettlementKind, number> = {
  hamlet: 0.95,
  village: 1.35,
  keep: 1.15,
  castle: 2.2,
  "walled-town": 3.0,
  city: 4.2,
};

/** How far a port may lie from its mark on the region map, and its middle from the shore. */
export const TOWN_HARBOUR: Record<SettlementKind, { reachM: number; gapM: number }> = {
  hamlet: { reachM: 500, gapM: 90 },
  village: { reachM: 800, gapM: 130 },
  keep: { reachM: 500, gapM: 150 },
  castle: { reachM: 700, gapM: 260 },
  "walled-town": { reachM: 1300, gapM: 250 },
  city: { reachM: 1700, gapM: 360 },
};

/** Roads a few kilometres long bend with the ground instead of climbing in sharp legs. */
export const TOWN_ROUTING: RoutingSettings = {
  maxGradePct: 30,
  slopeAvoidance: 1.2,
  ridgeAvoidance: 0.65,
  bridgeReluctanceKm: 0.25,
  allowFords: false,
  // Trees are placed after the roads: a road that dodged them would lay the whole town out twice.
  forestAvoidance: 0,
  maxBridgeLengthM: 260,
  typicalBridgeLengthM: 90,
  straightness: 0.35,
  minLegLengthM: 90,
  shareCorridors: true,
};

export function townKind(town: Pick<Town, "iconId">): SettlementKind {
  return settlementOfIcon(town.iconId)?.kind ?? "village";
}

/** Width of a field at the usual parcel size, and that size (see farmlandParcelScale). */
const FIELD_M = 95;
const FIELD_PARCEL_SCALE = 2.8;
/** Times the parcel size at which fields keep their true width: the renderer measures them on the map, not on the ground. */
export const townFieldScale = (km: number): number => FIELD_M / (17.5 * FIELD_PARCEL_SCALE * ((km * 1000) / 2048));

/**
 * Studio settings for a map a few kilometres wide, over the region's own look.
 * Pens are finer and denser than on the region map: a low hill has to carry
 * its own ridge line and hatching, and small streams are worth drawing.
 */
const TOWN_SETTINGS = {
  // Hills this close are already large on the map; more height would bend the town over them.
  fullTerrainCameraHeightExaggeration: 0.7,
  oceanElevationM: 0,
  riverThresholdKm2: 1.5,
  waterStageScale: 1,
  siltReachM: 160,
  mountainLineworkScale: 1.6,
  mountainFoothillDetailMultiplier: 3,
  mountainHatchDensity: 1.2,
  mountainHatchThickness: 0.24,
  mountainRidgeThickness: 0.14,
  mountainRidgeDensity: 1,
  // Ground marks follow the slopes instead of swirling on their own.
  vegetationDensity: 1.05,
  vegetationPatternScale: 1.25,
  vegetationSwirlStrength: 0.12,
  vegetationTerrainFollowing: 0.95,
  biomeEdgeNoiseScaleM: 90,
  wetlandElevationThresholdM: 8,
  vegetationCoastalDuneSpacingKm: 0.08,
  farmlandMaxElevation: 0.65,
  farmlandMaxSlopeDeg: 13,
  farmlandOceanSetback: 0.3,
  // Fields sit close to their true rural scale around the settlement.
  farmlandParcelScale: FIELD_PARCEL_SCALE,
  farmlandReach: 2.1,
  // Woods stay whole between the fields; clearing them per pixel would cut trees apart.
  farmlandClearForests: false,
  // Times the true size of a forest tree (see FOREST_TREE_M).
  vegetationRasterPropScale: 1,
  vegetationRasterPropStandSize: 0.4,
  // Shores and currents as bold as on the region map.
  waterOutlineThickness: 1.2,
  waterFlowThickness: 0.8,
  // Long swells: short ones look shrunken beside houses and trees of this size.
  deepOceanWaveLength: 10,
  deepOceanStrokeThickness: 1.6,
};

/** Coastal foam relative to the region map: lace seen from this close has larger holes. */
export const TOWN_FOAM_SCALE = 2.2;
/** And it is a little whiter, to show on the wide pale shallows. */
export const TOWN_FOAM_STRENGTH = 1.32;

/** Land that rises this high, in metres above the sea, makes a town map one of the mountains. */
const MOUNTAIN_TOP_M = 600;
export const amongMountains = (elevation: Float32Array): boolean => elevation.some((metres) => metres > MOUNTAIN_TOP_M);

/** Share of the height range where the bare rock of the mountains begins; hills below it keep the colour of their ground. */
const TOWN_ROCK_FROM = 0.58;

/** How the high ground of a map is drawn: a town in the lowlands has no mountains, and its hills are drawn with sharper pens of their own (see hillPenwork). */
export function mountainLook(townMap: Pick<TownMapSource, "mountains"> | undefined) {
  if (!townMap) return { mountainBrushedRidges: "strokes" } as const;
  if (townMap.mountains) return { mountainBrushedRidges: "dabs", mountainRockPaintSteep: true } as const;
  return {
    mountainBrushedRidges: "none", mountainRockPaintFrom: TOWN_ROCK_FROM,
    mountainLineworkOpacity: 0, mountainHatchOpacity: 0, mountainHatchHorizontalOpacity: 0, mountainHatchVerticalOpacity: 0,
  } as const;
}

/** The studio's mountain linework as the pens of a town map: the settings above count as 1x. */
export function townHillPen(settings: {
  hatchColor: string; contourOpacity: number; downhillOpacity: number; density: number; thickness: number;
  ridgeColor: string; ridgeOpacity: number; ridgeThickness: number;
}): HillPen {
  return {
    ...settings,
    density: settings.density / TOWN_SETTINGS.mountainHatchDensity,
    thickness: settings.thickness / TOWN_SETTINGS.mountainHatchThickness,
    ridgeThickness: settings.ridgeThickness / TOWN_SETTINGS.mountainRidgeThickness,
  };
}

/** Meadow and beach, whose colours the slopes of a town map take on. */
const MEADOW = 20;
const BEACH = 11;
/** Bare rock, rocky shore and coastal cliff: how much sand and how much of their own colour shows through the grass. */
const SLOPE_GROUND = { 1: [0.12, 0.34], 13: [0.3, 0.06], 14: [0.16, 0.12] } as const;

/**
 * Ground colours for a town map. The analysis calls any steep ground near the
 * sea rock or cliff, which fits region cells of 70 m; from this close those are
 * whole hillsides, and they take the colours of the ground around them.
 */
export function townGroundColors(colors: Record<number, string>): Record<number, string> {
  const rgb = (biome: number) => [1, 3, 5].map((i) => parseInt((colors[biome] ?? "").slice(i, i + 2), 16));
  const [meadow, beach] = [rgb(MEADOW), rgb(BEACH)];
  const result = { ...colors };
  for (const [biome, [sand, own]] of Object.entries(SLOPE_GROUND)) {
    const rock = rgb(Number(biome));
    const mixed = meadow.map((value, i) => Math.round(value * (1 - sand - own) + beach[i] * sand + rock[i] * own));
    if (mixed.every(Number.isFinite)) result[Number(biome)] = `#${mixed.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
  }
  return result;
}

/** Fields run on at this strength where a patch of other ground would tear a hole in them. */
export const TOWN_FIELD_SHOW_THROUGH = 0.8;

/**
 * Crown of a full-grown forest tree. Trees are drawn two to two and a half
 * times as tall as wide, so this also stands them at a true 24 to 31 m.
 */
export const FOREST_TREE_M = 12;

/** Woods give way to the houses and fields of an open settlement; town walls need no clearing. */
const CLEARING_M: Partial<Record<SettlementKind, number>> = { hamlet: 210, village: 340, keep: 260 };

export function forestClearing({ kind, km }: Pick<TownMapSource, "kind" | "km">): { u: number; v: number; radius: number } | undefined {
  const metres = CLEARING_M[kind];
  return metres ? { u: 0.5, v: 0.5, radius: metres / (km * 1000) } : undefined;
}

/** Woods open up this far around a house: its yard, and room for the crowns of the trees behind. */
const HOUSE_CLEARING_M = 24;

export function houseClearings(houses: readonly { x: number; y: number }[], km: number): { u: number; v: number; radius: number }[] {
  const metres = km * 1000;
  return houses.map(({ x, y }) => ({ u: x / metres, v: y / metres, radius: HOUSE_CLEARING_M / metres }));
}

/** Usual width of each kind of road on a town map, in 2048ths of it. */
const ROAD_WIDTH = { highway: 10, road: 7, track: 4.5 } as const;
/** A road through a wood keeps this much open ground on both sides, a little more here and less there. */
const VERGE_M = [2.5, 6];

/** A lane cut through the woods along each road, wide enough that the trees on both sides stand as an edge of their own. */
export function roadClearings(roads: readonly { points: readonly MapPoint[]; width: number }[], km: number): { u: number; v: number; radius: number }[] {
  const metres = km * 1000;
  const spacing = 5 / metres;
  const clearings: { u: number; v: number; radius: number }[] = [];
  for (const { points, width } of roads) {
    let ahead = 0;
    for (let i = 1; i < points.length; i++) {
      const [a, b] = [points[i - 1], points[i]];
      const length = Math.hypot(b.u - a.u, b.v - a.v);
      for (; ahead <= length; ahead += spacing) {
        const t = length > 0 ? ahead / length : 0;
        const u = a.u + (b.u - a.u) * t;
        const v = a.v + (b.v - a.v) * t;
        if (u < 0 || v < 0 || u > 1 || v > 1) continue;
        const sway = 0.5 + 0.25 * Math.sin((u * metres) / 17 + 1.3) + 0.25 * Math.sin((v * metres) / 23 + (u * metres) / 41);
        clearings.push({ u, v, radius: width / 2048 / 2 + (VERGE_M[0] + (VERGE_M[1] - VERGE_M[0]) * sway) / metres });
      }
      ahead -= length;
    }
  }
  return clearings;
}

export const roadWidth = (road: { kind: RoadKind; width?: number }): number => road.width ?? ROAD_WIDTH[road.kind];

/** Built-up reach of each settlement: up to here trees are drawn from above, like its roofs. */
const TOWN_REACH_M: Record<SettlementKind, number> = {
  hamlet: 190, village: 300, keep: 240, castle: 360, "walled-town": 540, city: 830,
};

/** Trees stand up again step by step over the country around the town. */
export function treesFromAbove({ kind, km }: Pick<TownMapSource, "kind" | "km">): { u: number; v: number; inner: number; outer: number } {
  const inner = TOWN_REACH_M[kind];
  const fade = Math.min(420, km * 140);
  return { u: 0.5, v: 0.5, inner: inner / (km * 1000), outer: (inner * 1.45 + fade) / (km * 1000) };
}

/** The preset the studio starts from and resets to. */
export function startSettings(regionSettings: string): string {
  if (!TOWN_MAP_OPEN) return regionSettings;
  return JSON.stringify({ ...(JSON.parse(regionSettings) as object), ...TOWN_SETTINGS });
}

export interface RegionScale { minElevM: number; maxElevM: number; domainWidthKm: number; oceanElevationM: number }

/** A region map narrower than this many town maps has no land around the town to draw. */
const MIN_REGION_TOWN_MAPS = 2;
export const hasRoomForTownMap = (town: Pick<Town, "iconId">, domainWidthKm: number): boolean =>
  domainWidthKm >= TOWN_MAP_KM[townKind(town)] * MIN_REGION_TOWN_MAPS;

/** Width and heights the region map is shown at: the user's own, else the preset's. */
export function regionScale(regionSettings: string): RegionScale {
  const preset = JSON.parse(regionSettings) as RegionScale;
  let saved: Partial<RegionScale> = {};
  try {
    saved = JSON.parse(window.localStorage.getItem(REGION_SETTINGS_STORAGE_KEY) ?? "{}") as Partial<RegionScale>;
  } catch { /* Unreadable settings: the preset's scale applies. */ }
  const pick = (key: keyof RegionScale) => (Number.isFinite(saved[key]) ? Number(saved[key]) : preset[key]);
  return {
    minElevM: pick("minElevM"), maxElevM: pick("maxElevM"),
    domainWidthKm: pick("domainWidthKm"), oceanElevationM: pick("oceanElevationM"),
  };
}

/** Height at which the region look turns from green hills to bare mountain. */
const GREEN_CEILING_M = 950;

/**
 * Colours and forests follow height relative to the highest ground on the map,
 * so without a ceiling a 200 m hill beside a harbour would be painted as an alp.
 */
export function withHeightCeiling(raster: HeightmapRaster): HeightmapRaster {
  const { metadata } = raster;
  if (!metadata || metadata.maxElevationM >= GREEN_CEILING_M) return raster;
  const share = (metadata.maxElevationM - metadata.minElevationM) / (GREEN_CEILING_M - metadata.minElevationM);
  return {
    ...raster,
    rawLuminance: raster.rawLuminance.map((value) => value * share),
    metadata: { ...metadata, maxElevationM: GREEN_CEILING_M },
  };
}

function distanceToLeg(p: MapPoint, a: MapPoint, b: MapPoint): number {
  const du = b.u - a.u;
  const dv = b.v - a.v;
  const t = Math.max(0, Math.min(1, ((p.u - a.u) * du + (p.v - a.v) * dv) / (du * du + dv * dv || 1)));
  return Math.hypot(p.u - a.u - t * du, p.v - a.v - t * dv);
}

/** Region roads that serve the town, as one leg per direction they leave in. */
export function roadLegs(structures: MapStructures, town: Town, domainWidthKm: number): RoadLeg[] {
  // Roads end at the town's symbol, which covers a minimum share of any map.
  const near = Math.max(0.008, Math.min(0.06, 2.2 / domainWidthKm));
  const passing = near * 1.9;
  const legs: RoadLeg[] = [];
  const add = (name: string, kind: RoadKind, to: MapPoint | undefined) => {
    if (to) legs.push({ name, kind, to: { u: to.u, v: to.v } });
  };
  for (const road of structures.roads) {
    if (!road.visible || road.waypoints.length < 2) continue;
    const away = road.waypoints.map((point) => Math.hypot(point.u - town.u, point.v - town.v) > near);
    const stop = away.indexOf(false);
    if (stop >= 0) {
      add(road.name, road.kind, road.waypoints.slice(0, stop).reverse()[0]);
      add(road.name, road.kind, road.waypoints.find((_, i) => i > stop && away[i]));
      continue;
    }
    for (let i = 1; i < road.waypoints.length; i++) {
      if (distanceToLeg(town, road.waypoints[i - 1], road.waypoints[i]) > passing) continue;
      add(road.name, road.kind, road.waypoints[i - 1]);
      add(road.name, road.kind, road.waypoints[i]);
      break;
    }
  }
  if (legs.length > 0) return legs;
  // No road on the region map: tracks to the two nearest settlements.
  return structures.towns
    .filter((other) => other.id !== town.id)
    .map((other) => ({ other, distance: Math.hypot(other.u - town.u, other.v - town.v) }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 2)
    .map(({ other }) => ({ name: `${other.name} Track`, kind: "track", to: { u: other.u, v: other.v } }));
}
