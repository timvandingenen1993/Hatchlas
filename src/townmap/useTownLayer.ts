/** Keeps the drawn town in step with the analysed terrain, its water and its roads. */
import { useEffect, useMemo, useRef, useState } from "react";
import type { MountainDEMData } from "../terrain/mountainBaseDEM";
import type { RoutingWaterSurface } from "../structures/useStructuresEditor";
import type { GroundArtwork, RoadRenderPath } from "../structures/types";
import {
  repaintTown, TOWN_COLORS, usualTown,
  type TownColor, type TownLayout, type TownLayoutOptions, type TownLayoutRequest, type TownName,
} from "./townLayout";
import type { TownLayoutMessage } from "./townLayout.worker";
import { houseClearings, roadClearings, roadWidth, townMapKey, type TownMapSource } from "./townSite";
import type { Fades } from "./townRoads";
import { riversInMetres } from "./townRivers";

/** Terrain handed to the layout, around the town. */
const WINDOW_M = 4200;
const LAYOUT_DELAY_MS = 250;
/** Points, five metres apart, over which a road narrows to the lane it goes on as. */
const TAPER_STEPS = 8;

const optionsKey = (source: TownMapSource) => townMapKey(`hatchlas.townmap.${source.town.id}`);

/** How the laid-out town is painted and named; changing it needs no new layout. */
export interface TownLook {
  colors: Record<TownColor, string>;
  labels: boolean;
  nameScale: number;
  /** New names by the name the layout gave; an empty one is left off the map. */
  renames: Record<string, string>;
}

export interface TownOptions {
  layout: TownLayoutOptions;
  look: TownLook;
}

/** What each number in the layout may be set to. */
export const TOWN_LIMITS = {
  size: [0.4, 1.8], blockSize: [0.4, 3], streetWidth: [0.6, 2.5], districts: [0, 12],
  landmarks: [0, 3], piers: [0, 2.5], greenery: [0, 4], outskirts: [0, 1.25],
} as const satisfies Partial<Record<keyof TownLayoutOptions, readonly [number, number]>>;

export function defaultTownOptions({ kind, town }: TownMapSource): TownOptions {
  return {
    layout: { ...usualTown(kind), seed: town.seed, name: town.name },
    look: { colors: { ...TOWN_COLORS }, labels: true, nameScale: 1, renames: {} },
  };
}

function storedOptions(source: TownMapSource): TownOptions {
  const { layout, look } = defaultTownOptions(source);
  let stored: Partial<TownLayoutOptions> & Partial<TownLook> = {};
  try {
    stored = JSON.parse(window.localStorage.getItem(optionsKey(source)) ?? "{}") ?? {};
  } catch { /* Unreadable: the usual town. */ }
  const within = (value: unknown, low: number, high: number, usual: number) =>
    Number.isFinite(value) ? Math.max(low, Math.min(high, Number(value))) : usual;
  for (const name of Object.keys(TOWN_LIMITS) as (keyof typeof TOWN_LIMITS)[]) {
    const [low, high] = TOWN_LIMITS[name];
    layout[name] = within(stored[name], low, high, layout[name]);
  }
  layout.seed = within(stored.seed, 0, Number.MAX_SAFE_INTEGER, layout.seed);
  if (stored.style === "roofs" || stored.style === "blocks") layout.style = stored.style;
  if (typeof stored.walls === "boolean") layout.walls = stored.walls;
  if (typeof stored.keep === "boolean") layout.keep = stored.keep;
  look.labels = stored.labels !== false;
  look.nameScale = within(stored.nameScale, 0.4, 2.5, 1);
  for (const color of Object.keys(TOWN_COLORS) as TownColor[]) {
    const value = stored.colors?.[color];
    if (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)) look.colors[color] = value;
  }
  for (const [name, renamed] of Object.entries(stored.renames ?? {})) {
    if (typeof renamed === "string") look.renames[name] = renamed;
  }
  return { layout, look };
}

function layoutRequest(
  source: TownMapSource, options: TownLayoutOptions, dem: MountainDEMData,
  water: RoutingWaterSurface | null, roads: readonly RoadRenderPath[],
): TownLayoutRequest {
  const mapSizeM = source.km * 1000;
  const cellM = mapSizeM / dem.width;
  const columns = Math.min(dem.width, Math.ceil(WINDOW_M / cellM));
  const rows = Math.min(dem.height, Math.ceil(WINDOW_M / cellM));
  const x0 = Math.floor((dem.width - columns) / 2);
  const y0 = Math.floor((dem.height - rows) / 2);
  const elevation = new Float32Array(columns * rows);
  const mask = new Uint8Array(columns * rows);
  const drawn = water?.width === dem.width && water.height === dem.height ? water.visualWaterMask : dem.isRiverChannel;
  const lake = dem.lakeDepthM?.length === dem.width * dem.height ? dem.lakeDepthM : undefined;
  for (let y = 0, k = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++, k++) {
      const cell = (y + y0) * dem.width + x + x0;
      elevation[k] = dem.elevation[cell];
      mask[k] = dem.isOcean[cell] ? 1 : (lake && lake[cell] > 0) ? 3 : drawn[cell] ? 2 : 0;
    }
  }
  return {
    ...options,
    mapSizeM,
    centre: [mapSizeM / 2, mapSizeM / 2],
    terrain: { x0: (x0 + 0.5) * cellM, y0: (y0 + 0.5) * cellM, cellM, width: columns, height: rows, elevation, water: mask },
    rivers: riversInMetres(dem.riverCourses ?? [], mapSizeM, dem),
    roads: roads.map((road) => ({
      kind: road.kind,
      points: road.points.map(({ u, v }) => [u * mapSizeM, v * mapSizeM]),
    })),
  };
}

export interface TownLayer {
  source: TownMapSource;
  options: TownOptions;
  setLayout: (patch: Partial<TownLayoutOptions>) => void;
  setLook: (patch: Partial<TownLook>) => void;
  resetOptions: () => void;
  layout: TownLayout | null;
  /** The drawn town, for the renderer to lay on the terrain. */
  ground: GroundArtwork | undefined;
  /** The names to write, as the user wants them. */
  names: readonly TownName[];
  /** Every road and lane as the town leaves them, to draw in place of the routed ones they were made from. */
  roads: { routed: readonly RoadRenderPath[] | undefined; drawn: RoadRenderPath[] } | null;
  /** Openings in the woods around its houses and along its roads; the same object until the town is laid out anew. */
  clearings: ReturnType<typeof houseClearings> | undefined;
  /** True while the layout is older than the terrain, roads or options. */
  pending: boolean;
  error: string | null;
}

export function useTownLayer(source: TownMapSource | undefined, input: {
  dem: MountainDEMData | null;
  analysisRevision: number;
  water: RoutingWaterSurface | null;
  roads: readonly RoadRenderPath[] | undefined;
  /** Water and roads both belong to the current terrain. */
  ready: boolean;
}): TownLayer | null {
  const { dem, analysisRevision, water, roads, ready } = input;
  const [options, setAllOptions] = useState<TownOptions | null>(() => source ? storedOptions(source) : null);
  /** The newest layout, with the number of the request that made it. */
  const [made, setMade] = useState<{ id: number; layout: TownLayout; routed: readonly RoadRenderPath[] | undefined } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const requestRef = useRef(0);
  /** Everything a layout is made from; a new object whenever any of it changes. */
  const layoutOptions = options?.layout;
  const inputs = useMemo(() => source && layoutOptions && dem
    ? { source, options: layoutOptions, dem, analysisRevision, water, roads } : null,
  [source, layoutOptions, dem, analysisRevision, water, roads]);
  const askedRef = useRef<typeof inputs>(null);
  const [answered, setAnswered] = useState<typeof inputs>(null);

  useEffect(() => {
    if (!source || !options) return;
    try {
      window.localStorage.setItem(optionsKey(source), JSON.stringify({ ...options.layout, ...options.look }));
    } catch { /* Storage unavailable: the choices last for this visit. */ }
  }, [source, options]);

  useEffect(() => () => {
    workerRef.current?.terminate();
    workerRef.current = null;
  }, []);

  useEffect(() => {
    // Roads routed again to the same course need no new town.
    if (!inputs || !ready || askedRef.current === inputs) return;
    const timer = window.setTimeout(() => {
      const id = ++requestRef.current;
      askedRef.current = inputs;
      // A newer request replaces the one still running.
      workerRef.current?.terminate();
      const worker = new Worker(new URL("./townLayout.worker.ts", import.meta.url), { type: "module" });
      workerRef.current = worker;
      worker.onmessage = (event: MessageEvent<TownLayoutMessage>) => {
        if (event.data.id !== requestRef.current) return;
        worker.terminate();
        if (workerRef.current === worker) workerRef.current = null;
        if ("layout" in event.data) {
          setMade({ id: event.data.id, layout: event.data.layout, routed: inputs.roads });
          setError(null);
        } else setError(event.data.error);
        setAnswered(inputs);
      };
      const request = layoutRequest(inputs.source, inputs.options, inputs.dem, inputs.water, inputs.roads ?? []);
      worker.postMessage({ id, request }, [request.terrain.elevation.buffer, request.terrain.water.buffer]);
    }, LAYOUT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [inputs, ready]);

  const colors = options?.look.colors;
  const ground = useMemo((): GroundArtwork | undefined => source && made && colors
    ? {
        key: `${source.town.id}:${made.id}:${Object.values(colors).join()}`,
        mapWidthM: source.km * 1000, shapes: repaintTown(made.layout.shapes, colors), trees: made.layout.trees,
      }
    : undefined, [source, made, colors]);
  const drawnRoads = useMemo(() => {
    if (!source || !made) return null;
    const metres = source.km * 1000;
    const onMap = (points: readonly [number, number][]) => points.map(([x, y]) => ({ u: x / metres, v: y / metres }));
    const roads: RoadRenderPath[] = made.layout.roads.flatMap(({ source: index, kind, points }) => {
      const routed = made.routed?.[index];
      return points ? [{ kind, points: onMap(points), bridges: [] }] : routed ? [routed] : [];
    });
    const ends = roads.flatMap((road, way) => [road.points[0], road.points[road.points.length - 1]].map((p) => ({ p, way, width: roadWidth(road) })));
    /** A way that goes on from a wider one narrows step by step, and a loose end thins out. */
    const tapered = (road: RoadRenderPath, fades: Fades | undefined, way = -1): RoadRenderPath[] => {
      const width = roadWidth(road);
      const parts: RoadRenderPath[] = [];
      let { points } = road;
      for (const fade of fades ?? [false, false]) {
        const [tip] = points;
        const from = fade ? width * 0.25 : ends.find((end) => end.way !== way && end.width > width
          && Math.hypot(end.p.u - tip.u, end.p.v - tip.v) * metres < 5)?.width;
        const steps = from ? Math.min(TAPER_STEPS, points.length - 2) : 0;
        for (let i = 0; i < steps; i++) parts.push({ ...road, points: points.slice(i, i + 2), width: from! + (width - from!) * ((i + 1) / (steps + 1)) });
        points = points.slice(Math.max(0, steps)).reverse();
      }
      return parts.length > 0 ? [...parts, { ...road, points }] : [road];
    };
    const drawn = roads.flatMap((road, i) => tapered(road, made.layout.roads.length === roads.length ? made.layout.roads[i].fades : undefined, i));
    for (const { points, width, fades } of made.layout.lanes) {
      drawn.push(...tapered({ kind: "track", points: onMap(points), bridges: [], width: (width / metres) * 2048 }, fades));
    }
    return { routed: made.routed, drawn };
  }, [source, made]);
  const clearings = useMemo(() => source && made && drawnRoads ? [
    ...houseClearings(made.layout.houses, source.km),
    ...roadClearings(drawnRoads.drawn.map((road) => ({ points: road.points, width: roadWidth(road) })), source.km),
  ] : undefined, [source, made, drawnRoads]);
  const look = options?.look;
  const names = useMemo(() => (look?.labels && made ? made.layout.names : [])
    .map((name) => ({ ...name, text: (look?.renames[name.text] ?? name.text).trim(), size: name.size * (look?.nameScale ?? 1) }))
    .filter(({ text }) => text !== ""), [look, made]);

  if (!source || !options) return null;
  return {
    source,
    options,
    setLayout: (patch) => setAllOptions((previous) => previous && { ...previous, layout: { ...previous.layout, ...patch } }),
    setLook: (patch) => setAllOptions((previous) => previous && { ...previous, look: { ...previous.look, ...patch } }),
    resetOptions: () => setAllOptions(defaultTownOptions(source)),
    layout: made?.layout ?? null,
    ground,
    names,
    roads: drawnRoads,
    clearings,
    pending: !ready || answered !== inputs,
    error,
  };
}
