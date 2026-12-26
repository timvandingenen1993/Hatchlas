/**
 * State and interaction for the Structures tab: roads, towns, their
 * persistence, off-thread road routing, and pointer editing on the map.
 *
 * Pointer handlers work in client pixels through a projector supplied by the
 * studio, so hit radii stay constant on screen at any zoom and in the tilted
 * terrain camera.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MountainDEMData } from "../terrain/mountainBaseDEM";
import { TOWN_HARBOUR } from "../townmap/townSite";
import { snapPointOnRegionDem } from "../townmap/townTerrain";
import { generatePOIName } from "../utils/fantasyNames";
import { poiCategoryForSettlement, sampleRegionDemEnvironment } from "../utils/siteNameEnvironment";
import {
  BUILTIN_ICONS,
  DEFAULT_TOWN_ICON_ID,
  deleteUploadedIcon,
  loadIconImage,
  loadUploadedIcons,
  saveUploadedIcon,
  townIconUrl,
} from "./iconStore";
import { rasterizeTownStamp, TOWN_REFERENCE_FRAME_WIDTH, type TownStampRaster } from "./townStamp";
import type { RoadRoutingRequest, RoadRoutingResponse } from "./roadRouting.worker";
import type { VegetationCoverGrid } from "./roadRouting";
import {
  heightmapStructureKey,
  loadStoredStructures,
  saveStoredStructures,
  STRUCTURES_STORAGE_KEY,
  type StoredStructures,
} from "./structureStore";
import { withDefaultRegionStructures } from "./defaultStructures";
import {
  createStructureId,
  DEFAULT_TOWN_SIZE,
  type IconAsset,
  type MapPoint,
  type MapStructures,
  type Road,
  type RoadRoute,
  type RoadStyle,
  type RoutingSettings,
  settlementOfIcon,
  type StructureRenderOptions,
  type Town,
  type TownStyle,
  type Waypoint,
} from "./types";

/** Each road's last route; `route` is missing when routing it failed. */
type RoutedRoads = Record<string, { route?: RoadRoute; signature: string }>;

/** "select" only picks and drags existing structures; it never creates. */
export type StructureTool = "road" | "town" | "select";

export interface StructureSelection {
  kind: "road" | "town";
  id: string;
  waypointId?: string;
}

export interface ScreenProjector {
  /** Client-pixel position of a map point. */
  project(point: MapPoint): { x: number; y: number };
  /** Map point under a client-pixel position, or null off the terrain. */
  unproject(clientX: number, clientY: number): MapPoint | null;
  /** Client pixels per pixel of the 2048px reference frame. */
  referenceScale: number;
}

export interface SnapTarget {
  kind: "town" | "waypoint" | "road" | "site" | "insert";
  point: MapPoint;
  label: string;
  targetId: string;
  waypointId?: string;
}

export interface PointerModifiers {
  altKey?: boolean;
  shiftKey?: boolean;
}

interface DragState {
  kind: "waypoint" | "town";
  roadId?: string;
  id: string;
}

const HANDLE_HIT_PX = 10;
const LINE_HIT_PX = 9;
const SNAP_HIT_PX = 14;
const SAVE_DELAY_MS = 400;

/** Closest interpolated point on a road's routed polyline within `hitPx` screen pixels, or null. */
export function findPointOnRoadLine(
  route: RoadRoute | undefined,
  clientX: number,
  clientY: number,
  projector: ScreenProjector,
  hitPx = LINE_HIT_PX,
): MapPoint | null {
  const pts = route?.points;
  if (!pts || pts.length < 2) return null;
  let bestDist = hitPx;
  let bestPoint: MapPoint | null = null;
  let previous = projector.project(pts[0]);
  for (let index = 1; index < pts.length; index++) {
    const next = projector.project(pts[index]);
    const { distance, t } = closestPointOnSegment(clientX, clientY, previous.x, previous.y, next.x, next.y);
    if (distance <= bestDist) {
      bestDist = distance;
      const a = pts[index - 1];
      const b = pts[index];
      bestPoint = { u: a.u + (b.u - a.u) * t, v: a.v + (b.v - a.v) * t };
    }
    previous = next;
  }
  return bestPoint;
}

function closestPointOnSegment(
  px: number, py: number, ax: number, ay: number, bx: number, by: number,
): { distance: number; t: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared)) : 0;
  return { distance: Math.hypot(px - (ax + dx * t), py - (ay + dy * t)), t };
}

function distanceToSegment(
  px: number, py: number, ax: number, ay: number, bx: number, by: number,
): number {
  return closestPointOnSegment(px, py, ax, ay, bx, by).distance;
}

/**
 * Finds the best snap target under the pointer in screen pixels:
 * towns first, then shared road waypoints/junctions, then the closest point on
 * any visible road's routed polyline (for clean T/Y junctions).
 */
export function findSnapTarget(
  structures: MapStructures,
  routes: Readonly<Record<string, RoadRoute>>,
  clientX: number,
  clientY: number,
  projector: ScreenProjector,
  exclude: { roadId?: string; waypointId?: string } = {},
): SnapTarget | null {
  let bestTown: { target: SnapTarget; distance: number } | null = null;
  for (const town of structures.towns) {
    const screen = projector.project(town);
    const distance = Math.hypot(screen.x - clientX, screen.y - clientY);
    const radius = Math.max(SNAP_HIT_PX, town.size * projector.referenceScale * 0.55);
    if (distance <= radius && (!bestTown || distance < bestTown.distance)) {
      bestTown = {
        target: { kind: "town", point: { u: town.u, v: town.v }, label: town.name, targetId: town.id },
        distance,
      };
    }
  }
  if (bestTown) return bestTown.target;

  let bestWaypoint: { target: SnapTarget; distance: number } | null = null;
  for (const road of structures.roads) {
    if (!road.visible) continue;
    for (const waypoint of road.waypoints) {
      if (exclude.waypointId && waypoint.id === exclude.waypointId) continue;
      if (exclude.roadId && road.id === exclude.roadId && !exclude.waypointId) continue;
      const screen = projector.project(waypoint);
      const distance = Math.hypot(screen.x - clientX, screen.y - clientY);
      if (distance <= SNAP_HIT_PX && (!bestWaypoint || distance < bestWaypoint.distance)) {
        bestWaypoint = {
          target: {
            kind: "waypoint",
            point: { u: waypoint.u, v: waypoint.v },
            label: `${road.name} junction`,
            targetId: road.id,
            waypointId: waypoint.id,
          },
          distance,
        };
      }
    }
  }
  if (bestWaypoint) return bestWaypoint.target;

  let bestRoad: { target: SnapTarget; distance: number } | null = null;
  for (const road of structures.roads) {
    if (!road.visible) continue;
    if (exclude.roadId && road.id === exclude.roadId) continue;
    const route = routes[road.id];
    const pts = route?.points;
    if (!pts || pts.length < 2) continue;
    let previous = projector.project(pts[0]);
    for (let index = 1; index < pts.length; index++) {
      const next = projector.project(pts[index]);
      const { distance, t } = closestPointOnSegment(clientX, clientY, previous.x, previous.y, next.x, next.y);
      if (distance <= SNAP_HIT_PX && (!bestRoad || distance < bestRoad.distance)) {
        const a = pts[index - 1];
        const b = pts[index];
        bestRoad = {
          target: {
            kind: "road",
            point: { u: a.u + (b.u - a.u) * t, v: a.v + (b.v - a.v) * t },
            label: road.name,
            targetId: road.id,
          },
          distance,
        };
      }
      previous = next;
    }
  }
  return bestRoad?.target ?? null;
}

const ROAD_TIER_RANK: Record<Road["kind"], number> = {
  highway: 0,
  road: 1,
  track: 2,
};

function routeSignature(
  road: Road,
  routing: RoutingSettings,
  terrainRevision: number,
  corridorKey = "",
): string {
  return JSON.stringify([terrainRevision, road.kind, road.waypoints.map((point) => [point.u, point.v]), routing, corridorKey]);
}

/** Numbers every terrain sent to the router, so a route names the one it was made on. */
let lastTerrainRevision = 0;

const EMPTY_STRUCTURES: MapStructures = { roads: [], towns: [] };

/** Visible water surface published by the preview worker. */
export interface RoutingWaterSurface {
  width: number;
  height: number;
  visualWaterMask: Uint8Array;
  wetlandPoolMask: Uint8Array;
}

/**
 * Inland water the renderer draws: routed channels above the river threshold,
 * braided gravel channels and, from the preview's water snapshot, wetland
 * pools. Ocean is excluded here; the router blocks it separately.
 */
function crossableWaterMask(
  dem: MountainDEMData,
  riverThresholdKm2: number,
  water: RoutingWaterSurface | null | undefined,
): Uint8Array {
  const mask = new Uint8Array(dem.width * dem.height);
  if (water && water.width === dem.width && water.height === dem.height) {
    for (let index = 0; index < mask.length; index++) {
      if (water.visualWaterMask[index] === 1 && dem.isOcean[index] !== 1) mask[index] = 1;
    }
    return mask;
  }
  const threshold = Math.max(0.001, riverThresholdKm2);
  for (let index = 0; index < mask.length; index++) {
    if (dem.biomeType[index] === 6) {
      mask[index] = 1;
      continue;
    }
    if (dem.isRiverChannel[index] !== 1) continue;
    const area = dem.rainfallWeightedAreaKm2?.[index] ?? dem.drainageAreaKm2[index] ?? 0;
    if (area >= threshold) mask[index] = 1;
  }
  return mask;
}

export interface StructuresEditorOptions {
  dem: MountainDEMData | null;
  analysisRevision: number;
  heightmapSourceName: string;
  riverThresholdKm2: number;
  /** Visible water from the preview; without it routing uses DEM channels only. */
  waterSurface?: RoutingWaterSurface | null;
  /** Placed forest and shrub stands from the preview, for forest avoidance. */
  vegetationCover?: VegetationCoverGrid | null;
}

export function useStructuresEditor({
  dem,
  analysisRevision,
  heightmapSourceName,
  riverThresholdKm2,
  waterSurface,
  vegetationCover,
}: StructuresEditorOptions) {
  const [initialStored] = useState(() => withDefaultRegionStructures(loadStoredStructures()));
  // Every heightmap keeps its own structures; switching sources swaps them.
  const [maps, setMaps] = useState<Record<string, MapStructures>>(initialStored.maps);
  const [routing, setRouting] = useState<RoutingSettings>(initialStored.routing);
  const [roadStyle, setRoadStyle] = useState<RoadStyle>(initialStored.roadStyle);
  const [townStyle, setTownStyle] = useState<TownStyle>(initialStored.townStyle);
  const mapKey = heightmapStructureKey(heightmapSourceName);
  const structures = maps[mapKey] ?? EMPTY_STRUCTURES;
  const setStructures = useCallback((update: (previous: MapStructures) => MapStructures) => {
    setMaps((previous) => ({ ...previous, [mapKey]: update(previous[mapKey] ?? EMPTY_STRUCTURES) }));
  }, [mapKey]);
  const [selection, setSelection] = useState<StructureSelection | null>(null);
  const [routes, setRoutes] = useState<RoutedRoads>({});
  // The routes the map draws: `routes` once every road is up to date.
  const [drawnRoutes, setDrawnRoutes] = useState<RoutedRoads>(routes);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [uploadedIcons, setUploadedIcons] = useState<IconAsset[]>([]);
  const [dragging, setDragging] = useState<DragState | null>(null);
  const [snapPreview, setSnapPreview] = useState<SnapTarget | null>(null);
  const [hoverPoint, setHoverPoint] = useState<MapPoint | null>(null);
  const [branchPreview, setBranchPreview] = useState(false);
  // The terrain revision the worker has ready.
  const [terrainRevision, setTerrainRevision] = useState(-1);

  const skipPersistRef = useRef(false);
  const persistTimerRef = useRef<number | null>(null);

  // Debounced persistence; empty maps are dropped from storage.
  // A reload inside the debounce window would otherwise drop the last edit, so
  // pending changes are also written when the page is hidden or closed.
  useEffect(() => {
    if (skipPersistRef.current) return;
    let pending = true;
    const persist = () => {
      if (!pending || skipPersistRef.current) return;
      pending = false;
      persistTimerRef.current = null;
      const stored: StoredStructures = { version: 1, maps: {}, routing, roadStyle, townStyle };
      for (const [key, value] of Object.entries(maps)) {
        if (value.roads.length > 0 || value.towns.length > 0) stored.maps[key] = value;
      }
      setStorageError(saveStoredStructures(stored));
    };
    const timer = window.setTimeout(persist, SAVE_DELAY_MS);
    persistTimerRef.current = timer;
    window.addEventListener("pagehide", persist);
    return () => {
      pending = false;
      window.clearTimeout(timer);
      if (persistTimerRef.current === timer) persistTimerRef.current = null;
      window.removeEventListener("pagehide", persist);
    };
  }, [maps, routing, roadStyle, townStyle]);

  /** Clears saved structures and suppresses further saves until reload. */
  const clearStoredStructures = useCallback(() => {
    skipPersistRef.current = true;
    if (persistTimerRef.current !== null) {
      window.clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    try {
      window.localStorage.removeItem(STRUCTURES_STORAGE_KEY);
    } catch {
      // Ignore storage errors when resetting.
    }
  }, []);

  // Icon library.
  useEffect(() => {
    let cancelled = false;
    loadUploadedIcons()
      .then((icons) => { if (!cancelled) setUploadedIcons(icons); })
      .catch(() => { if (!cancelled) setStorageError("Could not read uploaded town icons."); });
    return () => { cancelled = true; };
  }, []);
  const icons = useMemo(() => [...BUILTIN_ICONS, ...uploadedIcons], [uploadedIcons]);

  const uploadIcon = useCallback(async (file: File): Promise<IconAsset | null> => {
    try {
      const icon = await saveUploadedIcon(file);
      setUploadedIcons((previous) => [...previous, icon]);
      return icon;
    } catch (error) {
      setStorageError(error instanceof Error ? error.message : "Could not store the icon.");
      return null;
    }
  }, []);

  const removeIcon = useCallback(async (id: string) => {
    try {
      await deleteUploadedIcon(id);
      setUploadedIcons((previous) => {
        const removed = previous.find((icon) => icon.id === id);
        if (removed) URL.revokeObjectURL(removed.url);
        return previous.filter((icon) => icon.id !== id);
      });
      setMaps((previous) => Object.fromEntries(Object.entries(previous).map(([key, value]) => [key, {
        ...value,
        towns: value.towns.map((town) => town.iconId === id ? { ...town, iconId: DEFAULT_TOWN_ICON_ID } : town),
      }])));
    } catch {
      setStorageError("Could not delete the icon.");
    }
  }, []);

  // Routing worker.
  const workerRef = useRef<Worker | null>(null);
  const requestIdRef = useRef(0);
  // The worker routes one road at a time, so a new terrain never waits behind
  // a queue of roads for the old one.
  const inFlightRef = useRef<{ requestId: number; roadId: string; signature: string } | null>(null);
  useEffect(() => {
    const worker = new Worker(new URL("./roadRouting.worker.ts", import.meta.url), { type: "module" });
    workerRef.current = worker;
    worker.onmessage = (event: MessageEvent<RoadRoutingResponse>) => {
      const response = event.data;
      if (response.type === "terrainReady") {
        setTerrainRevision(response.revision);
        return;
      }
      const request = inFlightRef.current;
      if (!request || request.requestId !== response.requestId) return;
      inFlightRef.current = null;
      if (response.type === "error") console.warn("Road routing failed:", response.message);
      const route = response.type === "route" ? response.route : undefined;
      setRoutes((previous) => ({
        ...previous,
        [request.roadId]: { route: route ?? previous[request.roadId]?.route, signature: request.signature },
      }));
    };
    return () => {
      worker.terminate();
      workerRef.current = null;
    };
  }, []);

  // Water and forest stands arrive after the terrain analysis. Each gives the
  // terrain a new revision, which re-routes every road.
  const terrainInput = useMemo(() => ({
    revision: ++lastTerrainRevision, analysisRevision, dem, riverThresholdKm2, waterSurface, vegetationCover,
  }), [dem, analysisRevision, riverThresholdKm2, waterSurface, vegetationCover]);

  useEffect(() => {
    const worker = workerRef.current;
    const { revision, dem, riverThresholdKm2, waterSurface, vegetationCover } = terrainInput;
    if (!worker || !dem) return;
    const message: RoadRoutingRequest = {
      type: "setTerrain",
      revision,
      dem: {
        width: dem.width,
        height: dem.height,
        dxMeters: dem.dxMeters,
        dyMeters: dem.dyMeters,
        elevation: dem.elevation,
        isRiverChannel: crossableWaterMask(dem, riverThresholdKm2, waterSurface),
        strahlerOrder: dem.strahlerOrder,
        isOcean: dem.isOcean,
        biomeType: dem.biomeType,
        lakeDepthM: dem.lakeDepthM,
        wetlandPoolMask: waterSurface?.width === dem.width && waterSurface.height === dem.height
          ? waterSurface.wetlandPoolMask
          : dem.wetlandPoolMask,
        vegetationCover,
      },
    };
    worker.postMessage(message);
    inFlightRef.current = null;
  }, [terrainInput]);

  // Route roads in hierarchical order (highways -> roads -> tracks) so that
  // when `shareCorridors` is on, lower-tier roads see the finished higher-tier
  // corridors and merge naturally onto shared arteries and bridges (Galin 2011).
  const orderedForRouting = useMemo(() => [...structures.roads].sort(
    (a, b) => ROAD_TIER_RANK[a.kind] - ROAD_TIER_RANK[b.kind],
  ), [structures.roads]);

  // A route is current when it was computed for this terrain, these waypoints,
  // these settings, and (when sharing corridors) the higher-tier routes.
  const routingPlan = useMemo(() => {
    const signatures = new Map<string, string>();
    const corridorKeyByRoad = new Map<string, string>();
    const corridorRoadIdsByRoad = new Map<string, string[]>();
    const priorByTier: { id: string; rank: number; sig: string }[] = [];
    for (const road of orderedForRouting) {
      if (road.waypoints.length < 2) continue;
      const rank = ROAD_TIER_RANK[road.kind];
      const upstream = routing.shareCorridors && road.visible
        ? priorByTier.filter((other) => other.rank <= rank)
        : [];
      const corridorKey = upstream.map((other) => `${other.id}:${other.sig}`).join("|");
      const signature = routeSignature(road, routing, terrainInput.revision, corridorKey);
      signatures.set(road.id, signature);
      corridorKeyByRoad.set(road.id, corridorKey);
      corridorRoadIdsByRoad.set(road.id, upstream.map((other) => other.id));
      if (road.visible) priorByTier.push({ id: road.id, rank, sig: signature });
    }
    return { signatures, corridorKeyByRoad, corridorRoadIdsByRoad };
  }, [orderedForRouting, routing, terrainInput]);

  const { signatures, corridorKeyByRoad, corridorRoadIdsByRoad } = routingPlan;

  const routingRoadIds = useMemo(() => {
    const pending = new Set<string>();
    for (const [roadId, signature] of signatures) {
      if (routes[roadId]?.signature !== signature) pending.add(roadId);
    }
    return pending as ReadonlySet<string>;
  }, [signatures, routes]);

  useEffect(() => {
    const worker = workerRef.current;
    if (!worker || terrainRevision !== terrainInput.revision || inFlightRef.current) return;
    for (const road of orderedForRouting) {
      const signature = signatures.get(road.id);
      if (!signature || !routingRoadIds.has(road.id) || dragging?.roadId === road.id) continue;
      const upstreamIds = corridorRoadIdsByRoad.get(road.id) ?? [];
      // Wait for higher-tier corridor roads to finish routing first.
      if (upstreamIds.some((id) => routingRoadIds.has(id))) continue;
      const corridors = upstreamIds
        .map((id) => routes[id]?.route)
        .filter((route): route is RoadRoute => Boolean(route && route.points.length >= 2))
        .map(({ points, bridges }) => ({ points, bridges }));
      const requestId = ++requestIdRef.current;
      inFlightRef.current = { requestId, roadId: road.id, signature };
      const message: RoadRoutingRequest = {
        type: "route",
        requestId,
        revision: terrainRevision,
        roadId: road.id,
        kind: road.kind,
        waypoints: road.waypoints.map(({ u, v }) => ({ u, v })),
        settings: routing,
        corridors: corridors.length > 0 ? corridors : undefined,
        corridorKey: corridorKeyByRoad.get(road.id) || undefined,
      };
      worker.postMessage(message);
      return;
    }
  }, [orderedForRouting, signatures, corridorKeyByRoad, corridorRoadIdsByRoad, routingRoadIds, routes, routing, terrainRevision, terrainInput, dragging]);

  // Draw a set of new routes at once: every change restarts the preview render.
  useEffect(() => {
    if (routingRoadIds.size === 0) setDrawnRoutes(routes);
  }, [routingRoadIds, routes]);
  const roadsPending = routingRoadIds.size > 0 || drawnRoutes !== routes;

  // The last route stays on the map while a road is being re-routed.
  const liveRoutes = useMemo(() => {
    const result: Record<string, RoadRoute> = {};
    for (const roadId of signatures.keys()) {
      const route = routes[roadId]?.route;
      if (route) result[roadId] = route;
    }
    return result;
  }, [signatures, routes]);

  // Only route results, road styles, and settlement locations/sizes change the
  // rendered map, so dragging a waypoint or renaming a town does not restart
  // the preview render on every mouse move.
  const roadStyleKey = JSON.stringify(structures.roads.map((road) =>
    [road.id, road.visible, road.kind]));
  const townFarmKey = JSON.stringify(structures.towns.map((town) =>
    [town.u, town.v, town.size]));
  // Kept as text, so routes that come out the same do not either.
  const renderKey = useMemo(() => {
    const styles = JSON.parse(roadStyleKey) as
      [string, boolean, Road["kind"]][];
    const roads = styles
      .flatMap(([id, visible, kind]) => {
        const route = visible ? drawnRoutes[id]?.route : undefined;
        return route ? [{ points: route.points, bridges: route.bridges, kind }] : [];
      });
    const towns = (JSON.parse(townFarmKey) as [number, number, number][])
      .map(([u, v, size]) => ({ u, v, size }));
    return roads.length > 0 || towns.length > 0
      ? JSON.stringify({ roads, style: roadStyle, towns })
      : "";
  }, [roadStyleKey, townFarmKey, drawnRoutes, roadStyle]);
  const renderOptions = useMemo(
    () => renderKey ? JSON.parse(renderKey) as StructureRenderOptions : undefined,
    [renderKey],
  );

  /** Towns pre-rendered for an export whose long edge is `longEdge` pixels. */
  const buildTownStamps = useCallback(async (longEdge: number): Promise<TownStampRaster[]> => {
    const scale = longEdge / TOWN_REFERENCE_FRAME_WIDTH;
    const stamps: TownStampRaster[] = [];
    for (const town of structures.towns) {
      const image = townStyle.symbol === "icon"
        ? await loadIconImage(townIconUrl(town, icons)).catch(() => null)
        : null;
      const stamp = rasterizeTownStamp(town, image, scale, townStyle);
      if (stamp) stamps.push(stamp);
    }
    return stamps;
  }, [structures.towns, icons, townStyle]);

  // Mutations.
  const updateRoad = useCallback((id: string, patch: Partial<Road>) => {
    setStructures((previous) => ({
      ...previous,
      roads: previous.roads.map((road) => road.id === id ? { ...road, ...patch } : road),
    }));
  }, [setStructures]);

  const updateTown = useCallback((id: string, patch: Partial<Town>) => {
    setStructures((previous) => ({
      ...previous,
      towns: previous.towns.map((town) => town.id === id ? { ...town, ...patch } : town),
    }));
  }, [setStructures]);

  const deleteRoad = useCallback((id: string) => {
    setStructures((previous) => ({ ...previous, roads: previous.roads.filter((road) => road.id !== id) }));
    setSelection((previous) => previous?.id === id ? null : previous);
  }, [setStructures]);

  const deleteTown = useCallback((id: string) => {
    setStructures((previous) => ({ ...previous, towns: previous.towns.filter((town) => town.id !== id) }));
    setSelection((previous) => previous?.id === id ? null : previous);
  }, [setStructures]);

  const createRoad = useCallback((firstPoint?: MapPoint, kind: Road["kind"] = "road"): Road => {
    const road: Road = {
      id: createStructureId("road"),
      name: `Road ${structures.roads.length + 1}`,
      kind,
      waypoints: firstPoint ? [{ id: createStructureId("wp"), u: firstPoint.u, v: firstPoint.v }] : [],
      visible: true,
    };
    setStructures((previous) => ({ ...previous, roads: [...previous.roads, road] }));
    setSelection({ kind: "road", id: road.id, waypointId: road.waypoints[0]?.id });
    return road;
  }, [structures.roads.length, setStructures]);

  /** Starts a new branch road snapped right at the currently selected waypoint (or road end). */
  const branchFromSelectedRoad = useCallback((): Road | null => {
    if (selection?.kind !== "road") return null;
    const host = structures.roads.find((road) => road.id === selection.id);
    if (!host || host.waypoints.length === 0) return null;
    const anchor = (selection.waypointId
      ? host.waypoints.find((wp) => wp.id === selection.waypointId)
      : undefined) ?? host.waypoints[host.waypoints.length - 1];
    const branchKind: Road["kind"] = host.kind === "highway" ? "road" : host.kind;
    return createRoad({ u: anchor.u, v: anchor.v }, branchKind);
  }, [selection, structures.roads, createRoad]);

  const snapSiteForTown = useCallback((
    point: MapPoint,
    iconId: string,
    modifiers: PointerModifiers,
  ): { point: MapPoint; snap: SnapTarget | null } => {
    if (modifiers.altKey || !dem || dem.domainWidthKm < 6) return { point, snap: null };
    const kind = settlementOfIcon(iconId)?.kind ?? "village";
    const { reachM, gapM } = TOWN_HARBOUR[kind];
    const result = snapPointOnRegionDem(dem, point, reachM, gapM);
    if (!result.shifted && result.waterKind === "none") return { point, snap: null };
    const label = result.waterKind === "lake"
      ? "Lakeside site"
      : result.waterKind === "ocean"
        ? "Coastal site"
        : result.waterKind === "river"
          ? "Riverside site"
          : "Viable site";
    return {
      point: result.point,
      snap: { kind: "site", point: result.point, label, targetId: "site" },
    };
  }, [dem]);

  const generateSiteTownName = useCallback((
    point: MapPoint,
    iconId: string,
    seed: number,
    excludeTownId?: string,
  ): string => {
    const existingNames = structures.towns
      .filter((town) => town.id !== excludeTownId)
      .map((town) => town.name);
    const env = sampleRegionDemEnvironment(dem, point, {
      riverThresholdKm2,
      waterSurface,
      vegetationCover,
      existingNames,
    });
    const category = poiCategoryForSettlement(settlementOfIcon(iconId)?.kind, env);
    return generatePOIName(category, seed, env);
  }, [dem, riverThresholdKm2, waterSurface, vegetationCover, structures.towns]);

  const createTown = useCallback((point: MapPoint): Town => {
    const seed = Math.floor(Math.random() * 1e9);
    const town: Town = {
      id: createStructureId("town"),
      name: generateSiteTownName(point, DEFAULT_TOWN_ICON_ID, seed),
      u: point.u,
      v: point.v,
      iconId: DEFAULT_TOWN_ICON_ID,
      seed,
      size: settlementOfIcon(DEFAULT_TOWN_ICON_ID)?.defaultSize ?? DEFAULT_TOWN_SIZE,
      labelPosition: "below",
      showLabel: true,
    };
    setStructures((previous) => ({ ...previous, towns: [...previous.towns, town] }));
    setSelection({ kind: "town", id: town.id });
    return town;
  }, [generateSiteTownName, setStructures]);

  const randomizeTownName = useCallback((id: string) => {
    const target = structures.towns.find((town) => town.id === id);
    if (!target) return;
    const seed = Math.floor(Math.random() * 1e9);
    const name = generateSiteTownName(target, target.iconId, seed, target.id);
    updateTown(id, { name });
  }, [structures.towns, generateSiteTownName, updateTown]);

  const removeSelectedWaypoint = useCallback((): boolean => {
    if (selection?.kind !== "road" || !selection.waypointId) return false;
    const { id, waypointId } = selection;
    setStructures((previous) => ({
      ...previous,
      roads: previous.roads.map((road) => road.id === id
        ? { ...road, waypoints: road.waypoints.filter((point) => point.id !== waypointId) }
        : road),
    }));
    setSelection({ kind: "road", id });
    return true;
  }, [selection, setStructures]);

  // Pointer editing.
  const nearestRouteIndex = (route: RoadRoute, point: MapPoint): number => {
    let best = 0;
    let bestDistance = Infinity;
    route.points.forEach((candidate, index) => {
      const distance = (candidate.u - point.u) ** 2 + (candidate.v - point.v) ** 2;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = index;
      }
    });
    return best;
  };

  const pointerDown = useCallback((
    tool: StructureTool,
    clientX: number,
    clientY: number,
    projector: ScreenProjector,
    modifiers: PointerModifiers = {},
  ): boolean => {
    const point = projector.unproject(clientX, clientY);
    const selectedRoadId = selection?.kind === "road" ? selection.id : null;
    const selectedRoad = selectedRoadId
      ? structures.roads.find((road) => road.id === selectedRoadId)
      : undefined;
    const orderedRoads = [...structures.roads].sort((a, b) =>
      (a.id === selectedRoadId ? -1 : 0) - (b.id === selectedRoadId ? -1 : 0));

    // Nearest town whose icon is under the pointer.
    const hitTown = (): Town | null => {
      let hit: Town | null = null;
      let hitDistance = Infinity;
      for (const town of structures.towns) {
        const screen = projector.project(town);
        const distance = Math.hypot(screen.x - clientX, screen.y - clientY);
        const radius = Math.max(HANDLE_HIT_PX + 2, town.size * projector.referenceScale * 0.55);
        if (distance <= radius && distance < hitDistance) {
          hit = town;
          hitDistance = distance;
        }
      }
      return hit;
    };
    // Waypoint handle under the pointer, the selected road first.
    const hitWaypoint = (onlyRoadId?: string): { road: Road; waypoint: Waypoint } | null => {
      for (const road of orderedRoads) {
        if (!road.visible) continue;
        if (onlyRoadId && road.id !== onlyRoadId) continue;
        for (const waypoint of road.waypoints) {
          const screen = projector.project(waypoint);
          if (Math.hypot(screen.x - clientX, screen.y - clientY) <= HANDLE_HIT_PX) return { road, waypoint };
        }
      }
      return null;
    };
    const hitRoadLine = (onlyRoadId?: string): Road | null => {
      for (const road of orderedRoads) {
        if (onlyRoadId && road.id !== onlyRoadId) continue;
        const route = liveRoutes[road.id];
        if (!road.visible || !route) continue;
        let previous = projector.project(route.points[0]);
        for (let index = 1; index < route.points.length; index++) {
          const next = projector.project(route.points[index]);
          if (distanceToSegment(clientX, clientY, previous.x, previous.y, next.x, next.y) <= LINE_HIT_PX) return road;
          previous = next;
        }
      }
      return null;
    };
    const grabTown = (town: Town) => {
      setSelection({ kind: "town", id: town.id });
      setDragging({ kind: "town", id: town.id });
    };
    const grabWaypoint = ({ road, waypoint }: { road: Road; waypoint: Waypoint }) => {
      setSelection({ kind: "road", id: road.id, waypointId: waypoint.id });
      setDragging({ kind: "waypoint", roadId: road.id, id: waypoint.id });
    };

    if (tool === "select") {
      const town = hitTown();
      if (town) {
        grabTown(town);
        return true;
      }
      const handle = hitWaypoint();
      if (handle) {
        grabWaypoint(handle);
        return true;
      }
      const road = hitRoadLine();
      if (road) {
        setSelection({ kind: "road", id: road.id });
        return true;
      }
      setSelection(null);
      return false;
    }

    if (tool === "town") {
      const town = hitTown();
      if (town) {
        grabTown(town);
        return true;
      }
      if (!point) return false;
      const { point: placed, snap } = snapSiteForTown(point, DEFAULT_TOWN_ICON_ID, modifiers);
      const created = createTown(placed);
      setSnapPreview(snap);
      setHoverPoint(point);
      setDragging({ kind: "town", id: created.id });
      return true;
    }

    // Road tool:
    // 1. Shift+click on any road, waypoint, or town starts a brand-new branch road right there (Y/T junction).
    if (modifiers.shiftKey) {
      const branchSnap = modifiers.altKey
        ? null
        : findSnapTarget(structures, liveRoutes, clientX, clientY, projector);
      const startPt = branchSnap?.point ?? point;
      if (!startPt) return false;
      const hostRoad = branchSnap && branchSnap.kind !== "town"
        ? structures.roads.find((road) => road.id === branchSnap.targetId)
        : undefined;
      const branchKind: Road["kind"] = hostRoad?.kind === "highway" ? "road" : hostRoad?.kind ?? "road";
      const created = createRoad(startPt, branchKind);
      setSnapPreview(branchSnap);
      if (created.waypoints[0]) setDragging({ kind: "waypoint", roadId: created.id, id: created.waypoints[0].id });
      return true;
    }

    // 2. When a road is selected, clicking its own waypoint drags it and clicking its own line inserts a steering point.
    if (selectedRoad) {
      const ownHandle = hitWaypoint(selectedRoad.id);
      if (ownHandle) {
        grabWaypoint(ownHandle);
        return true;
      }
      const ownLinePoint = findPointOnRoadLine(liveRoutes[selectedRoad.id], clientX, clientY, projector);
      if (ownLinePoint && liveRoutes[selectedRoad.id]) {
        const route = liveRoutes[selectedRoad.id];
        const clickedIndex = nearestRouteIndex(route, ownLinePoint);
        const waypointIndices = selectedRoad.waypoints.map((waypoint) => nearestRouteIndex(route, waypoint));
        let insertAt = selectedRoad.waypoints.length - 1;
        for (let index = 0; index + 1 < waypointIndices.length; index++) {
          if (clickedIndex >= waypointIndices[index] && clickedIndex <= waypointIndices[index + 1]) {
            insertAt = index + 1;
            break;
          }
        }
        const waypoint: Waypoint = { id: createStructureId("wp"), u: ownLinePoint.u, v: ownLinePoint.v };
        updateRoad(selectedRoad.id, {
          waypoints: [...selectedRoad.waypoints.slice(0, insertAt), waypoint, ...selectedRoad.waypoints.slice(insertAt)],
        });
        setSnapPreview(null);
        grabWaypoint({ road: selectedRoad, waypoint });
        return true;
      }
      // Extending the selected road: snap onto another road, junction waypoint, or town to form clean T/Y junctions.
      const snap = modifiers.altKey
        ? null
        : findSnapTarget(structures, liveRoutes, clientX, clientY, projector, { roadId: selectedRoad.id });
      const targetPoint = snap?.point ?? point;
      if (!targetPoint) return false;
      const waypoint: Waypoint = { id: createStructureId("wp"), u: targetPoint.u, v: targetPoint.v };
      updateRoad(selectedRoad.id, { waypoints: [...selectedRoad.waypoints, waypoint] });
      setSnapPreview(snap);
      grabWaypoint({ road: selectedRoad, waypoint });
      return true;
    }

    // 3. No road selected: clicking a town starts a road snapped to it; clicking a handle/road selects or drags it.
    const townHit = modifiers.altKey ? null : hitTown();
    if (townHit) {
      const road = createRoad({ u: townHit.u, v: townHit.v });
      setDragging({ kind: "waypoint", roadId: road.id, id: road.waypoints[0].id });
      return true;
    }
    const handle = hitWaypoint();
    if (handle) {
      grabWaypoint(handle);
      return true;
    }
    const lineRoad = hitRoadLine();
    if (lineRoad) {
      setSelection({ kind: "road", id: lineRoad.id });
      return true;
    }
    if (!point) return false;
    const road = createRoad(point);
    setDragging({ kind: "waypoint", roadId: road.id, id: road.waypoints[0].id });
    return true;
  }, [structures, selection, liveRoutes, createRoad, createTown, updateRoad, snapSiteForTown]);

  const pointerHover = useCallback((
    tool: StructureTool,
    clientX: number,
    clientY: number,
    projector: ScreenProjector,
    modifiers: PointerModifiers = {},
  ): void => {
    if (tool === "town") {
      const point = projector.unproject(clientX, clientY);
      setBranchPreview((prev) => (prev ? false : prev));
      if (!point) {
        setSnapPreview((prev) => (prev ? null : prev));
        setHoverPoint((prev) => (prev ? null : prev));
        return;
      }
      // Don't show site snap when hovering directly over an existing town handle.
      const overTown = structures.towns.some((town) => {
        const screen = projector.project(town);
        const radius = Math.max(HANDLE_HIT_PX, town.size * projector.referenceScale * 0.5);
        return Math.hypot(screen.x - clientX, screen.y - clientY) <= radius;
      });
      if (overTown) {
        setSnapPreview((prev) => (prev ? null : prev));
        setHoverPoint((prev) => (prev ? null : prev));
        return;
      }
      const { snap } = snapSiteForTown(point, DEFAULT_TOWN_ICON_ID, modifiers);
      setSnapPreview(snap);
      setHoverPoint(point);
      return;
    }
    if (tool !== "road") {
      setSnapPreview((prev) => (prev ? null : prev));
      setHoverPoint((prev) => (prev ? null : prev));
      setBranchPreview((prev) => (prev ? false : prev));
      return;
    }
    const point = projector.unproject(clientX, clientY);
    const selectedRoadId = selection?.kind === "road" ? selection.id : null;
    if (selectedRoadId && !modifiers.shiftKey) {
      const selectedRoad = structures.roads.find((road) => road.id === selectedRoadId && road.visible);
      if (selectedRoad) {
        // Hovering an existing handle of the selected road drags it; don't show the end-of-road extension line.
        const overOwnHandle = selectedRoad.waypoints.some((wp) => {
          const screen = projector.project(wp);
          return Math.hypot(screen.x - clientX, screen.y - clientY) <= HANDLE_HIT_PX;
        });
        if (overOwnHandle) {
          setSnapPreview((prev) => (prev ? null : prev));
          setHoverPoint((prev) => (prev ? null : prev));
          setBranchPreview((prev) => (prev ? false : prev));
          return;
        }
        // Hovering the selected road's own line inserts a mid-road steering point instead of extending from the end.
        const insertPoint = findPointOnRoadLine(liveRoutes[selectedRoad.id], clientX, clientY, projector);
        if (insertPoint) {
          setSnapPreview({ kind: "insert", point: insertPoint, label: "Insert point", targetId: selectedRoad.id });
          setHoverPoint(null);
          setBranchPreview((prev) => (prev ? false : prev));
          return;
        }
      }
    }
    const exclude = modifiers.shiftKey ? {} : selectedRoadId ? { roadId: selectedRoadId } : {};
    const snap = modifiers.altKey
      ? null
      : findSnapTarget(structures, liveRoutes, clientX, clientY, projector, exclude);
    setSnapPreview(snap);
    setHoverPoint(snap?.point ?? point);
    setBranchPreview(Boolean(modifiers.shiftKey && snap));
  }, [structures, selection, liveRoutes, snapSiteForTown]);

  const clearHover = useCallback(() => {
    setSnapPreview(null);
    setHoverPoint(null);
    setBranchPreview(false);
  }, []);

  const pointerMove = useCallback((
    clientX: number,
    clientY: number,
    projector: ScreenProjector,
    modifiers: PointerModifiers = {},
  ): boolean => {
    if (!dragging) return false;
    const point = projector.unproject(clientX, clientY);
    if (!point) return true;
    if (dragging.kind === "town") {
      const draggedTown = structures.towns.find((town) => town.id === dragging.id);
      const { point: target, snap } = snapSiteForTown(point, draggedTown?.iconId ?? DEFAULT_TOWN_ICON_ID, modifiers);
      setSnapPreview(snap);
      setHoverPoint(point);
      updateTown(dragging.id, { u: target.u, v: target.v });
    } else if (dragging.roadId) {
      const roadId = dragging.roadId;
      const snap = modifiers.altKey
        ? null
        : findSnapTarget(structures, liveRoutes, clientX, clientY, projector, { roadId, waypointId: dragging.id });
      const target = snap?.point ?? point;
      setSnapPreview(snap);
      setHoverPoint(target);
      setStructures((previous) => ({
        ...previous,
        roads: previous.roads.map((road) => road.id === roadId
          ? {
              ...road,
              waypoints: road.waypoints.map((waypoint) =>
                waypoint.id === dragging.id ? { ...waypoint, u: target.u, v: target.v } : waypoint),
            }
          : road),
      }));
    }
    return true;
  }, [dragging, structures, liveRoutes, updateTown, setStructures, snapSiteForTown]);

  const pointerUp = useCallback((): boolean => {
    if (!dragging) return false;
    setDragging(null);
    setSnapPreview(null);
    return true;
  }, [dragging]);

  /** Keyboard editing; returns true when the key was used. */
  const keyDown = useCallback((key: string): boolean => {
    if (key === "Delete" || key === "Backspace") {
      if (removeSelectedWaypoint()) return true;
      if (selection?.kind === "town") {
        deleteTown(selection.id);
        return true;
      }
      return false;
    }
    if (key === "Escape" || key === "Enter") {
      if (!selection) return false;
      setSelection(null);
      return true;
    }
    return false;
  }, [removeSelectedWaypoint, selection, deleteTown]);

  return {
    structures,
    routes: liveRoutes,
    routingRoadIds,
    /** True until `renderOptions` holds every road's route on the current terrain. */
    roadsPending,
    routing,
    setRouting,
    roadStyle,
    setRoadStyle,
    townStyle,
    setTownStyle,
    selection,
    setSelection,
    dragging: dragging !== null,
    draggingRoadId: dragging?.roadId ?? null,
    snapPreview,
    hoverPoint,
    branchPreview,
    icons,
    uploadIcon,
    removeIcon,
    storageError,
    clearStorageError: () => setStorageError(null),
    clearStoredStructures,
    renderOptions,
    buildTownStamps,
    createRoad,
    branchFromSelectedRoad,
    updateRoad,
    deleteRoad,
    updateTown,
    randomizeTownName,
    deleteTown,
    pointerDown,
    pointerHover,
    clearHover,
    pointerMove,
    pointerUp,
    keyDown,
  };
}

export type StructuresEditor = ReturnType<typeof useStructuresEditor>;
