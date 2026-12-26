/**
 * Lays out a settlement on real terrain: its outline grows from the centre
 * over the easiest ground, region roads become its main streets and gates,
 * and the wards between them are split into blocks lined with houses.
 *
 * The result is a list of drawing steps in metres, so the preview and an
 * export of any size draw the same town.
 */
import type { GroundShape, GroundTree, RoadKind, SettlementKind } from "../structures/types";
import {
  centroid, clipPolygon, contours, createNoise, createRandom, densify, Field, insidePolygon, pathLength,
  polygonArea, signedDistance, simplify, simplifyRing, voronoiCells,
  type Contour, type Corner, type Point,
} from "./townGeometry";
import { castleGap, castleRadius, drawCastle, layoutCastle, type Castle } from "./townCastle";
import { drawLandmark, placeLandmarks, plotGap, type WardKind } from "./townLandmarks";
import { box, createPen, dot, GARDEN, GARDEN_INK, INK, line, SHADOW, STONE } from "./townPen";
import type { TownRiver } from "./townRivers";
import { joinRoads, leadToGates, offTheBank, rounded, type Fades, type TownGate, type TownRoad } from "./townRoads";
import { layoutVillage, type VillageLayoutResult } from "./townVillage";

export type TownBuildingStyle = "roofs" | "blocks";

export interface TownLayoutOptions {
  kind: SettlementKind;
  seed: number;
  name: string;
  style: TownBuildingStyle;
  /** Multiplier on the built-up area. */
  size: number;
  /** Multipliers on the ground a block covers and on the width of every street. */
  blockSize: number;
  streetWidth: number;
  walls: boolean;
  keep: boolean;
  /** How many districts get a name. */
  districts: number;
  /** Multipliers on what is built or grown: 0 is none, 1 is usual. */
  landmarks: number;
  piers: number;
  greenery: number;
  outskirts: number;
}

export interface TownLayoutRequest extends TownLayoutOptions {
  mapSizeM: number;
  centre: Point;
  /** Terrain around the town, one sample per `cellM`, first sample at (x0, y0). */
  terrain: {
    x0: number;
    y0: number;
    cellM: number;
    width: number;
    height: number;
    elevation: Float32Array;
    /** 0 land, 1 sea, 2 river, 3 lake. */
    water: Uint8Array;
  };
  roads: { kind: RoadKind; points: Point[] }[];
  rivers: TownRiver[];
}

/** A name on the map: centred on x, standing on y, all in metres. */
export interface TownName {
  text: string;
  x: number;
  y: number;
  size: number;
}

export interface TownLayout {
  /** Drawn on the ground, in this order. */
  shapes: GroundShape[];
  /** Drawn over the shapes. */
  trees: GroundTree[];
  /** Drawn upright over the finished map. */
  names: TownName[];
  /** Middle of every house that stands on its own, in metres. */
  houses: { x: number; y: number }[];
  /** The roads as they are drawn: joined where they ran side by side and led to the gates. `points` is null for one still on its routed course. */
  roads: { source: number; kind: RoadKind; points: Point[] | null; fades?: Fades }[];
  /** Lanes of an open settlement, widths in metres. */
  lanes: { points: Point[]; width: number; fades?: Fades }[];
  stats: { houses: number; blocks: number; gates: number; piers: number; bridges: number; areaHa: number };
}

/** A village has its piers within this distance of a house. */
const PIER_REACH_M = 48;

/** Built-up area and what a settlement of each kind has. */
const PLANS: Record<SettlementKind, { areaHa: number; blocks: boolean; wall: boolean; keep: number; wards: number }> = {
  hamlet: { areaHa: 7, blocks: false, wall: false, keep: 0, wards: 0 },
  village: { areaHa: 16, blocks: false, wall: false, keep: 0, wards: 0 },
  keep: { areaHa: 7, blocks: false, wall: false, keep: 1, wards: 0 },
  castle: { areaHa: 24, blocks: true, wall: true, keep: 1.35, wards: 0 },
  "walled-town": { areaHa: 58, blocks: true, wall: true, keep: 0.8, wards: 4 },
  city: { areaHa: 125, blocks: true, wall: true, keep: 1.1, wards: 7 },
};

/** Whether a settlement of this kind is built up in blocks, with districts and landmarks. */
export const hasTownBlocks = (kind: SettlementKind): boolean => PLANS[kind].blocks;

/** How a settlement of this kind is laid out unless told otherwise. */
export const usualTown = (kind: SettlementKind): Omit<TownLayoutOptions, "seed" | "name"> => ({
  kind, style: PLANS[kind].blocks ? "blocks" : "roofs", size: 1, blockSize: 1, streetWidth: 1,
  walls: PLANS[kind].wall, keep: PLANS[kind].keep > 0, districts: PLANS[kind].wards,
  landmarks: 1, piers: 1, greenery: 1, outskirts: 1,
});

const STREET = "#d5c49b";
const YARD = "#b3ad79";
/** Solid blocks: brick red that shifts a little from ward to ward. */
const WARDS: Record<WardKind, { blockM2: number; colors: readonly string[] }> = {
  docks: { blockM2: 1000, colors: ["#b0694a", "#a9613f"] },
  market: { blockM2: 1500, colors: ["#b65b43", "#ad533d"] },
  old: { blockM2: 2300, colors: ["#a9563f", "#b06049"] },
  craft: { blockM2: 3300, colors: ["#a35b45", "#ab634b"] },
  outer: { blockM2: 5000, colors: ["#b0674a", "#a45f46"] },
  noble: { blockM2: 7000, colors: ["#98493a", "#a05242"] },
};
const HOUSE = "#a85c45";
/** The colours a town can be repainted in, and what each stands for in the drawing. */
export const TOWN_COLORS = { blocks: "#a9563f", streets: STREET, stone: STONE, gardens: GARDEN } as const;
export type TownColor = keyof typeof TOWN_COLORS;
const PAINTED: Record<TownColor, ReadonlySet<string>> = {
  blocks: new Set([HOUSE, ...Object.values(WARDS).flatMap(({ colors }) => colors)]),
  streets: new Set([STREET, "#dfd1ad", "#d5c69f", "#ddd0ac"]),
  stone: new Set([STONE]),
  gardens: new Set([GARDEN, YARD]),
};

/** The same town in other colours; shades that differ a little between wards keep doing so. */
export function repaintTown(shapes: readonly GroundShape[], colors: Partial<Record<TownColor, string>>): readonly GroundShape[] {
  const repainted = new Map<string, string>();
  const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  for (const role of Object.keys(TOWN_COLORS) as TownColor[]) {
    const wanted = colors[role];
    if (!wanted || wanted === TOWN_COLORS[role]) continue;
    const usual = channels(TOWN_COLORS[role]);
    const shift = channels(wanted).map((value, i) => value - usual[i]);
    for (const color of PAINTED[role]) {
      repainted.set(color, `#${channels(color).map((value, i) =>
        Math.max(0, Math.min(255, value + shift[i])).toString(16).padStart(2, "0")).join("")}`);
    }
  }
  if (repainted.size === 0) return shapes;
  return shapes.map((shape) => ({
    ...shape,
    fill: shape.fill && (repainted.get(shape.fill) ?? shape.fill),
    stroke: shape.stroke && (repainted.get(shape.stroke) ?? shape.stroke),
  }));
}
const ROOFS: readonly (readonly [light: string, dark: string])[] = [
  ["#b9694a", "#8f4a34"], ["#a56f52", "#82543d"], ["#a07f5f", "#7b5e45"],
  ["#797c81", "#565a5f"], ["#b39470", "#8e7353"], ["#c07a55", "#985a3e"],
];
const ROAD_COLORS: Record<RoadKind, { width: number; deck: string }> = {
  highway: { width: 13, deck: "#e0b887" },
  road: { width: 10, deck: "#eadcbc" },
  track: { width: 6, deck: "#d8c79e" },
};
const WARD_NAMES = ["Lanternside", "Millgate", "Tanners' Row", "Fieldgate", "Oldwall", "Weavers' End", "Copper Ward",
  "Saltmarket", "Candle Ward", "Coopers' Yard", "Hearthside", "Ropewalk"];

const rings = (lines: readonly Contour[], minimum = 0): string => lines
  .filter((ring) => ring.points.length > minimum)
  .map((ring) => line(ring.points.filter((_, i) => i % 2 === 0 || i === ring.points.length - 1), ring.closed)).join("");

/** Cost distance from the centre, sampled coarsely: hills and water hold a town back. */
function growth(
  field: Field, elevation: Field, land: Field, river: Field, centre: Point, ways: readonly Point[][],
  compact: boolean, navigableBanks: readonly Point[][] = [],
): Field {
  const coarse = new Field(field.x0, field.y0, 10, Math.floor((field.width - 1) * field.step / 10) + 1,
    Math.floor((field.height - 1) * field.step / 10) + 1);
  const { width, height, step, x0, y0 } = coarse;
  const way = coarse.map(() => 150);
  for (const points of ways) way.stampLine(points, 0, 150);
  const navBank = coarse.map(() => 220);
  for (const bank of navigableBanks) navBank.stampLine(bank, 0, 220);
  const cost = coarse.map((x, y, k) => {
    const slope = Math.hypot(elevation.at(x + 8, y) - elevation.at(x - 8, y), elevation.at(x, y + 8) - elevation.at(x, y - 8)) / 16;
    const shore = land.at(x, y);
    // The outline runs out over the harbour, so the waterfront stays open.
    if (shore < 0) return shore > -160 ? (compact ? 0.81 : 0.9) : 4;
    const riverDepth = -river.at(x, y);
    // Keep the near bank open for quays/piers, but stop an unbridged wide river
    // from leaking a tiny walled sliver onto the opposite bank.
    const riverPenalty = riverDepth <= 0 ? 1 : way.data[k] < 24 ? 4.5 : riverDepth < 12 ? 5 : 18;
    if (compact) {
      // Walled towns temper road spikes and favor gentle waterfronts (sea or navigable river)
      // so curtain walls use water as a natural barrier instead of grazing parallel beside it.
      const roadCost = 0.66 + 0.45 * (way.data[k] / 150);
      const coastCost = shore < 220 ? 0.72 + 0.39 * (shore / 220) : 1.11;
      const riverFrontCost = navBank.data[k] < 180 ? 0.76 + 0.35 * (navBank.data[k] / 180) : 1.11;
      return riverPenalty * Math.min(roadCost, coastCost, riverFrontCost) + (slope / 0.175) ** 2;
    }
    // Open villages stretch organically along their roads.
    const coastPull = shore < 200 ? 0.42 + 0.58 * (shore / 200) : 1;
    const pull = Math.min(way.data[k] / 150, coastPull);
    return riverPenalty * (0.45 + 0.75 * pull) + (slope / 0.13) ** 2;
  });
  const time = coarse.data.fill(6000);
  const start = Math.round((centre[1] - y0) / step) * width + Math.round((centre[0] - x0) / step);
  time[start] = 0;
  // Buckets of 2 m; every step costs at least one of them.
  const buckets: number[][] = [[start]];
  const settled = new Uint8Array(time.length);
  for (let b = 0; b < buckets.length; b++) {
    for (const c of buckets[b] ?? []) {
      if (settled[c]) continue;
      settled[c] = 1;
      const x = c % width;
      const y = (c - x) / width;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const l = Math.hypot(dx, dy);
          const nx = x + dx;
          const ny = y + dy;
          if (l === 0 || l === 2 || l > 2.5 || nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const n = ny * width + nx;
          // Rounded as it is stored, or an equal time looks shorter and queues again.
          const t = Math.fround(time[c] + l * step * (cost.data[c] + cost.data[n]) / 2);
          if (t < time[n] && t < 6000) {
            time[n] = t;
            (buckets[Math.floor(t / 2)] ??= []).push(n);
          }
        }
      }
    }
  }
  return coarse.blurred(3).blurred(2);
}

/** Islands do not belong to the town: seen from it they are part of the sea. */
function keepOwnLand(land: Field, centre: Point): void {
  const { width, height, step, x0, y0, data } = land;
  let start = -1;
  let nearest = Infinity;
  for (let k = 0; k < data.length; k += 7) {
    if (data[k] < 20) continue;
    const d = Math.hypot(x0 + (k % width) * step - centre[0], y0 + Math.floor(k / width) * step - centre[1]);
    if (d < nearest) { nearest = d; start = k; }
  }
  if (start < 0) return;
  const own = new Uint8Array(data.length);
  const stack = [start];
  own[start] = 1;
  while (stack.length > 0) {
    const k = stack.pop()!;
    const x = k % width;
    for (const [n, open] of [[k - 1, x > 0], [k + 1, x < width - 1], [k - width, k >= width], [k + width, k + width < width * height]] as const) {
      if (!open || own[n] || data[n] <= 0) continue;
      own[n] = 1;
      stack.push(n);
    }
  }
  for (let k = 0; k < data.length; k++) if (!own[k] && data[k] > -1) data[k] = -1;
}

export function layoutTown(request: TownLayoutRequest): TownLayout {
  const { terrain, mapSizeM } = request;
  const usual = PLANS[request.kind];
  const plan = { ...usual, keep: request.keep ? usual.keep || 0.8 : 0 };
  const random = createRandom(request.seed);
  const noise = createNoise(request.seed & 0xffff);
  const fbm = (x: number, y: number, k: number) => 0.5 * noise(x, y, k) + 0.25 * noise(x * 2, y * 2, k + 9);
  const names: TownName[] = [];
  const shapes: GroundShape[] = [];
  const stats = { houses: 0, blocks: 0, gates: 0, piers: 0, bridges: 0, areaHa: 0 };
  const pen = createPen(shapes);
  const { stroke, fill, tower, wall, shape, roof } = pen;

  // ---- fields: positive = land, dry, inside the town ----
  const source = new Field(terrain.x0, terrain.y0, terrain.cellM, terrain.width, terrain.height);
  source.data.set(terrain.elevation);
  // Treat lakes (3) like ocean (1) for shorelines, docks, piers, quays and waterfront plans.
  const hasSea = terrain.water.includes(1);
  const hasLake = terrain.water.includes(3);
  const landSource = signedDistance(source, (k) => terrain.water[k] !== 1 && terrain.water[k] !== 3);
  const seaSource = hasSea && hasLake && plan.blocks
    ? signedDistance(source, (k) => terrain.water[k] !== 1)
    : null;
  const riverSource = signedDistance(source, (k) => terrain.water[k] !== 2);
  const step = 2;
  const frame = new Field(terrain.x0, terrain.y0, step,
    Math.floor((terrain.width - 1) * terrain.cellM / step), Math.floor((terrain.height - 1) * terrain.cellM / step));
  const land = frame.map((x, y) => landSource.at(x, y)).blurred(1);
  const sea = seaSource ? frame.map((x, y) => seaSource.at(x, y)).blurred(1) : hasSea ? land : null;
  const river = frame.map((x, y) => riverSource.at(x, y)).blurred(1);
  keepOwnLand(land, request.centre);
  const dry = frame.map((_x, _y, k) => Math.min(land.data[k], river.data[k]));
  const elevation = source.blurred(2);
  const slopeAt = (x: number, y: number) =>
    Math.hypot(elevation.at(x + 7, y) - elevation.at(x - 7, y), elevation.at(x, y + 7) - elevation.at(x, y - 7)) / 14;
  /** Local navigable width of a river across `n` (pointing into water); 0 if narrow or opening into sea. */
  const riverWidthAt = (x: number, y: number, n: Point): number => {
    let entered = false;
    let span = 0;
    let maxHalf = 0;
    for (let d = 2; d <= 140; d += 4) {
      const px = x + n[0] * d;
      const py = y + n[1] * d;
      if (land.at(px, py) <= 6) return 0;
      const depth = -river.at(px, py);
      if (depth <= 0) {
        if (entered) break;
        if (d > 8) return 0;
        continue;
      }
      entered = true;
      span += 4;
      if (depth > maxHalf) maxHalf = depth;
    }
    return Math.min(span, maxHalf * 2);
  };
  const bankInwardNormal = (points: readonly Point[], index: number, span: number, field: Field): Point => {
    const a = points[Math.max(0, index - span)];
    const b = points[Math.min(points.length - 1, index + span)];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    let n: Point = [-(b[1] - a[1]) / length, (b[0] - a[0]) / length];
    if (field.at(points[index][0] + n[0] * 10, points[index][1] + n[1] * 10) > 0) n = [-n[0], -n[1]];
    return n;
  };

  const goal = plan.areaHa * request.size * 1e4;
  let roads: TownRoad[] = joinRoads(request.roads.map((road, source) =>
    ({ kind: road.kind, points: densify(simplify(road.points, 1.2), 5), source, asRouted: true }))
    .filter(({ points }) => points.length > 1).map((road) => offTheBank(rounded(road), dry)));

  // The mark on the region map may sit in water, on a bank, or on a steep slope:
  // snap locally to the closest viable dry, gentle bench before growing the settlement.
  const minDryCentre = plan.blocks ? 45 : 30;
  const localMeanSlope = (p: Point, probeR: number): number => {
    let sum = slopeAt(...p);
    let count = 1;
    for (let a = 0; a < 8; a++) {
      const qx = p[0] + Math.cos((a / 8) * 6.283) * probeR;
      const qy = p[1] + Math.sin((a / 8) * 6.283) * probeR;
      if (dry.at(qx, qy) < 10) continue;
      sum += slopeAt(qx, qy);
      count++;
    }
    return sum / count;
  };
  let centre = request.centre;
  const probeR = plan.blocks ? 64 : 44;
  const origNearShore = land.at(...request.centre) < 220;
  if (dry.at(...centre) < minDryCentre || slopeAt(...centre) > 0.18 || localMeanSlope(centre, probeR) > 0.20) {
    const roadDist = (p: Point) => roads.reduce((best, r) => {
      for (let i = 0; i < r.points.length; i += 3) {
        const d = Math.hypot(r.points[i][0] - p[0], r.points[i][1] - p[1]);
        if (d < best) best = d;
      }
      return best;
    }, 300);
    const scoreSite = (p: Point, distOrig: number): number => {
      const dDry = dry.at(...p);
      if (dDry < 18) return Infinity;
      const s0 = slopeAt(...p);
      const sMean = localMeanSlope(p, probeR);
      const dryPenalty = dDry < minDryCentre ? ((minDryCentre - dDry) / 14) ** 2 * 3 : 0;
      const slopePenalty = (sMean / 0.13) ** 2 * 4.5 + (s0 / 0.16) ** 2 * 3.0;
      const distPenalty = distOrig / 210 + (distOrig / 450) ** 2 * 1.4;
      const roadPenalty = roads.length > 0 ? Math.min(260, roadDist(p)) / 240 : 0;
      const shorePenalty = origNearShore ? Math.abs(Math.min(260, land.at(...p)) - 75) / 170 : 0;
      return dryPenalty + slopePenalty + distPenalty + roadPenalty + shorePenalty;
    };
    let bestScore = scoreSite(centre, 0);
    let bestPoint = centre;
    const maxSnapR = Math.min(mapSizeM * 0.28, plan.blocks ? 500 : 460);
    for (let r = 16; r <= maxSnapR; r += 20) {
      const steps = Math.max(12, Math.round((2 * Math.PI * r) / 28));
      for (let a = 0; a < steps; a++) {
        const angle = (a / steps) * 6.283;
        const p: Point = [request.centre[0] + r * Math.cos(angle), request.centre[1] + r * Math.sin(angle)];
        if (p[0] < frame.x0 + 40 || p[1] < frame.y0 + 40
          || p[0] > frame.x0 + (frame.width - 1) * step - 40
          || p[1] > frame.y0 + (frame.height - 1) * step - 40) continue;
        const score = scoreSite(p, r);
        if (score < bestScore) { bestScore = score; bestPoint = p; }
      }
    }
    centre = bestPoint;
  }
  // A shore within reach gives the town a harbour street.
  let quay: Point | null = null;
  const radius = Math.sqrt(goal / Math.PI);
  let quayDistance = radius * 2.4 + 60;
  for (let y = 0; y < frame.height; y += 5) {
    for (let x = 0; x < frame.width; x += 5) {
      const p: Point = [frame.x0 + x * step, frame.y0 + y * step];
      const d = Math.hypot(p[0] - centre[0], p[1] - centre[1]);
      if (d < quayDistance && Math.abs(land.data[y * frame.width + x] - 14) < 6 && slopeAt(...p) < 0.36) {
        quay = p;
        quayDistance = d;
      }
    }
  }
  // Navigable riverbanks near town get a wide quay promenade, a wharf street and a landing yard.
  const navigableRiverRuns: Point[][] = [];
  let riverQuay: { p: Point; inland: Point; tangent: Point } | null = null;
  if (plan.blocks) {
    const scanReach = radius * 2.4 + 220;
    let bestRiverDist = radius * 1.5 + 80;
    for (const bank of contours(river, 2)) {
      let run: Point[] = [];
      for (let i = 0; i <= bank.points.length; i++) {
        const p = bank.points[i];
        let keep = false;
        let inward: Point | null = null;
        if (p && Math.hypot(p[0] - centre[0], p[1] - centre[1]) < scanReach && land.at(...p) > 12) {
          inward = bankInwardNormal(bank.points, i, 8, river);
          keep = riverWidthAt(p[0], p[1], inward) >= 22;
        }
        if (keep && p && inward) {
          run.push(p);
          if (!quay && i % 4 === 0) {
            const d = Math.hypot(p[0] - centre[0], p[1] - centre[1]);
            if (d < bestRiverDist) {
              const inland: Point = [-inward[0], -inward[1]];
              const landing: Point = [p[0] + inland[0] * 18, p[1] + inland[1] * 18];
              const sameSide = [0.2, 0.4, 0.6, 0.8, 1].every((t) =>
                river.at(centre[0] + (landing[0] - centre[0]) * t, centre[1] + (landing[1] - centre[1]) * t) > 0);
              if (sameSide) {
                bestRiverDist = d;
                riverQuay = { p, inland, tangent: [-inward[1], inward[0]] };
              }
            }
          }
          continue;
        }
        if (run.length > 10) navigableRiverRuns.push(run);
        run = [];
      }
    }
  }
  const wharfTarget: Point | null = quay
    ?? (riverQuay ? [riverQuay.p[0] + riverQuay.inland[0] * 18, riverQuay.p[1] + riverQuay.inland[1] * 18] : null);
  const harbourStreet: Point[] = wharfTarget ? densify([centre, wharfTarget], 14).map(([x, y], i, all): Point => {
    const sway = 22 * Math.sin((i / (all.length - 1)) * Math.PI);
    return [x + sway * noise(x / 170, y / 170, 51), y + sway * noise(x / 170, y / 170, 52)];
  }) : [];
  // A port sits at its harbour, not behind it: walled ports centre closer to the bay for a half-circle plan.
  const compact = plan.blocks && request.walls;
  const portReach = compact ? radius * 0.62 : radius * 0.8;
  if (quay && quayDistance > portReach && harbourStreet.length > 1) {
    centre = harbourStreet[Math.round((harbourStreet.length - 1) * (1 - portReach / quayDistance))];
  }
  const time = growth(frame, elevation, land, river, centre,
    [...roads.map((road) => road.points), ...(harbourStreet.length > 1 ? [harbourStreet] : [])],
    compact, navigableRiverRuns);
  let limit = 60;
  for (let low = 40, high = 5500, i = 0; i < 18; i++) {
    limit = (low + high) / 2;
    let area = 0;
    time.data.forEach((t, k) => {
      const x = time.x0 + (k % time.width) * time.step;
      const y = time.y0 + Math.floor(k / time.width) * time.step;
      if (t < limit && land.at(x, y) > 0) area += time.step * time.step;
    });
    if (area < goal) low = limit; else high = limit;
  }
  const grown = frame.map((x, y) => {
    const jitter = (compact ? 64 : 90) * fbm(x / 260, y / 260, 25);
    const shore = land.at(x, y);
    // Keep random indentations from pulling coastal walls back from the shore.
    const coastal = shore > -40 && shore < 110 && jitter < 0 ? 0.5 : 1;
    return limit - time.at(x, y) + jitter * coastal;
  });
  const outline = contours(grown, 0).filter((ring) => ring.closed)
    .sort((a, b) => polygonArea(b.points) - polygonArea(a.points))[0];
  let wallRing = outline ? simplifyRing(outline.points, 15) : [];
  const navigableBank = frame.map(() => 64);
  for (const run of navigableRiverRuns) navigableBank.stampLine(run, 0, 64);
  if (compact && wallRing.length > 4) {
    // Soften deep inward notches between gates while keeping organic wall character.
    let signedArea = 0;
    for (let i = 0; i < wallRing.length; i++) {
      const a = wallRing[i];
      const b = wallRing[(i + 1) % wallRing.length];
      signedArea += a[0] * b[1] - b[0] * a[1];
    }
    const orient = signedArea >= 0 ? 1 : -1;
    const smooth = wallRing.map((p): Point => [p[0], p[1]]);
    for (let pass = 0; pass < 4; pass++) {
      let moved = false;
      for (let i = 0; i < smooth.length; i++) {
        const prev = smooth[(i - 1 + smooth.length) % smooth.length];
        const curr = smooth[i];
        const next = smooth[(i + 1) % smooth.length];
        if (land.at(...curr) <= 0 || river.at(...curr) <= 2) continue;
        const cross = (curr[0] - prev[0]) * (next[1] - curr[1]) - (curr[1] - prev[1]) * (next[0] - curr[0]);
        if (cross * orient >= 0) continue;
        // Pull the concave corner outward onto the chord when intervening ground is buildable.
        const chordSafe = [0.25, 0.5, 0.75].every((t) => {
          const sx = prev[0] + (next[0] - prev[0]) * t;
          const sy = prev[1] + (next[1] - prev[1]) * t;
          return land.at(sx, sy) > -20 && river.at(sx, sy) > 2 && slopeAt(sx, sy) < 0.35;
        });
        if (!chordSafe) continue;
        const mid: Point = [(prev[0] + next[0]) / 2, (prev[1] + next[1]) / 2];
        smooth[i] = [curr[0] + (mid[0] - curr[0]) * 0.45, curr[1] + (mid[1] - curr[1]) * 0.45];
        moved = true;
      }
      if (!moved) break;
    }
    // Snap curtain-wall corners grazing parallel to a wide river or sea straight into
    // the water barrier, shortening the wall instead of building redundant masonry beside a moat.
    const snapped = densify([...smooth, smooth[0]], 26).slice(0, -1);
    const barrierSnapReach = 54;
    for (let i = 0; i < snapped.length; i++) {
      const [x, y] = snapped[i];
      const shoreDist = land.at(x, y);
      const riverDist = river.at(x, y);
      const navDist = navigableBank.at(x, y);
      if (slopeAt(x, y) >= 0.32) continue;
      if (riverDist > 2 && navDist < barrierSnapReach && shoreDist > 16) {
        const gx = river.at(x + 6, y) - river.at(x - 6, y);
        const gy = river.at(x, y + 6) - river.at(x, y - 6);
        const g = Math.hypot(gx, gy);
        if (g > 1e-3) {
          const push = Math.min(riverDist + 11, barrierSnapReach + 12);
          const candidate: Point = [x - (gx / g) * push, y - (gy / g) * push];
          if (river.at(...candidate) < -2 && land.at(...candidate) > 6) snapped[i] = candidate;
        }
      } else if (shoreDist > 2 && shoreDist < barrierSnapReach * 0.85 && riverDist > 16) {
        const gx = land.at(x + 6, y) - land.at(x - 6, y);
        const gy = land.at(x, y + 6) - land.at(x, y - 6);
        const g = Math.hypot(gx, gy);
        if (g > 1e-3) {
          const push = Math.min(shoreDist + 14, barrierSnapReach + 14);
          const candidate: Point = [x - (gx / g) * push, y - (gy / g) * push];
          if (land.at(...candidate) < -4) snapped[i] = candidate;
        }
      }
    }
    wallRing = simplifyRing(snapped, 14);
  }
  const cityInside = new Uint8Array(frame.data.length);
  frame.data.forEach((_, k) => {
    cityInside[k] = insidePolygon(wallRing, frame.x0 + (k % frame.width) * step, frame.y0 + Math.floor(k / frame.width) * step) ? 1 : 0;
  });
  // Drop tiny or unbridged dry-land enclaves across a river so they never get isolated walls or docks.
  if (plan.blocks && wallRing.length > 3) {
    const fw = frame.width;
    const fh = frame.height;
    const comp = new Int32Array(fw * fh).fill(-1);
    const compAreas: number[] = [];
    const stack: number[] = [];
    for (let k = 0; k < comp.length; k++) {
      if (!cityInside[k] || dry.data[k] <= 0 || comp[k] >= 0) continue;
      const id = compAreas.length;
      let cells = 0;
      comp[k] = id;
      stack.push(k);
      while (stack.length > 0) {
        const c = stack.pop()!;
        cells++;
        const cx = c % fw;
        const cy = (c - cx) / fw;
        if (cx > 0 && cityInside[c - 1] && dry.data[c - 1] > 0 && comp[c - 1] < 0) { comp[c - 1] = id; stack.push(c - 1); }
        if (cx + 1 < fw && cityInside[c + 1] && dry.data[c + 1] > 0 && comp[c + 1] < 0) { comp[c + 1] = id; stack.push(c + 1); }
        if (cy > 0 && cityInside[c - fw] && dry.data[c - fw] > 0 && comp[c - fw] < 0) { comp[c - fw] = id; stack.push(c - fw); }
        if (cy + 1 < fh && cityInside[c + fw] && dry.data[c + fw] > 0 && comp[c + fw] < 0) { comp[c + fw] = id; stack.push(c + fw); }
      }
      compAreas.push(cells * step * step);
    }
    if (compAreas.length > 1) {
      const ci = Math.max(0, Math.min(fw - 1, Math.round((centre[0] - frame.x0) / step)));
      const cj = Math.max(0, Math.min(fh - 1, Math.round((centre[1] - frame.y0) / step)));
      let mainComp = comp[cj * fw + ci];
      if (mainComp < 0) {
        mainComp = compAreas.reduce((best, area, id) => (area > compAreas[best] ? id : best), 0);
      }
      const roadLinked = new Set<number>([mainComp]);
      for (const road of roads) {
        const touched = new Set<number>();
        for (const p of road.points) {
          const rx = Math.round((p[0] - frame.x0) / step);
          const ry = Math.round((p[1] - frame.y0) / step);
          if (rx < 0 || ry < 0 || rx >= fw || ry >= fh) continue;
          const id = comp[ry * fw + rx];
          if (id >= 0) touched.add(id);
        }
        if (touched.has(mainComp)) for (const id of touched) roadLinked.add(id);
      }
      const minEnclaveArea = Math.max(2.5e4, goal * 0.08);
      const keepComp = compAreas.map((area, id) =>
        id === mainComp || (area >= minEnclaveArea && (roadLinked.has(id) || area >= goal * 0.16)));
      if (keepComp.some((kept) => !kept)) {
        // Clear dropped dry enclaves and any river/water pixels nearest to a dropped enclave.
        const keptMask = new Uint8Array(fw * fh);
        const dropMask = new Uint8Array(fw * fh);
        for (let k = 0; k < comp.length; k++) {
          const id = comp[k];
          if (id < 0) continue;
          if (keepComp[id]) keptMask[k] = 1;
          else { dropMask[k] = 1; cityInside[k] = 0; }
        }
        const toKept = signedDistance(frame, (k) => keptMask[k] === 1);
        const toDrop = signedDistance(frame, (k) => dropMask[k] === 1);
        for (let k = 0; k < cityInside.length; k++) {
          if (cityInside[k] && dry.data[k] <= 0 && toDrop.data[k] > toKept.data[k]) cityInside[k] = 0;
        }
        const prunedCity = signedDistance(frame, (k) => cityInside[k] === 1);
        const prunedOutline = contours(prunedCity, 0).filter((ring) => ring.closed)
          .sort((a, b) => polygonArea(b.points) - polygonArea(a.points))[0];
        if (prunedOutline) wallRing = simplifyRing(prunedOutline.points, 15);
      }
    }
  }
  const city = signedDistance(frame, (k) => cityInside[k] === 1);
  stats.areaHa = polygonArea(wallRing) / 1e4;
  const walled = request.walls && wallRing.length > 3;

  const warp = ([x, y]: Point): Point => [
    x + 26 * noise(x / 210, y / 210, 21) + 5 * noise(x / 45, y / 45, 23),
    y + 26 * noise(x / 210, y / 210, 22) + 5 * noise(x / 45, y / 45, 24),
  ];
  const warped = (a: Point, b: Point) => densify([a, b], 16).map(warp);
  /** A main street that bends like the lanes but keeps both its ends. */
  const warpedFrom = (a: Point, b: Point) => densify([a, b], 8).map((p, i, all): Point => {
    const pull = Math.min(1, (4 * Math.min(i, all.length - 1 - i)) / all.length);
    const q = warp(p);
    return [p[0] + (q[0] - p[0]) * pull, p[1] + (q[1] - p[1]) * pull];
  });

  // ---- main streets: the routed roads, through the gates and up to the centre ----
  let gates: TownGate[] = [];
  if (walled) ({ roads, gates } = leadToGates(roads, { wallRing, centre, site: request.centre, city, land, river, dry, elevation, slopeAt, street: warpedFrom }));
  const streets: { points: Point[]; width: number }[] = roads.map((road) => ({
    points: road.points, width: (road.kind === "highway" ? 17 : road.kind === "road" ? 15 : 10) * request.streetWidth,
  }));
  if (harbourStreet.length > 1 && plan.blocks) streets.push({ points: harbourStreet, width: 14 * request.streetWidth });
  // ---- castle on a commanding spot, plaza at the centre ----
  let castle: Castle | null = null;
  if (plan.keep > 0) {
    const reach = castleRadius(plan.keep);
    let best = -Infinity;
    let spot: Point | null = null;
    const spacing = 14;
    for (let y = frame.y0; y < frame.y0 + frame.height * step; y += spacing) {
      for (let x = frame.x0; x < frame.x0 + frame.width * step; x += spacing) {
        const inside = city.at(x, y);
        // A village lies at its castle's foot; a town has its castle within.
        if (inside < (walled ? reach * 0.3 : plan.blocks ? reach * 1.15 + 25 : -reach * 1.3)) continue;
        const away = Math.hypot(x - centre[0], y - centre[1]);
        if (away < reach + (plan.blocks ? 60 : 30) || dry.at(x, y) < reach * 1.2) continue;
        const roadGap = Math.min(...roads.map((road) =>
          road.points.reduce((d, p) => Math.min(d, Math.hypot(p[0] - x, p[1] - y)), 1e9)), 1e9);
        if (roadGap < reach * 1.2) continue;
        // In a walled town it closes the ring; either there or well inside, never just short of the wall.
        const site = !walled ? 0 : inside < reach * 0.8 ? 16 : inside < reach * 1.7 ? -8 : 0;
        const score = elevation.at(x, y) - slopeAt(x, y) * 60 - away * (plan.blocks ? 0.02 : 0.08) + site + (dry.at(x, y) < reach * 2 ? 5 : 0);
        if (score > best) { best = score; spot = [x, y]; }
      }
    }
    if (spot) castle = layoutCastle(spot, plan.keep, centre, random);
  }
  const fromCastle = castle ? (x: number, y: number) => castleGap(castle!, x, y) : () => 1e3;
  /** Open ground beside the castle: a little market at its gate, elsewhere houses lean on its wall or leave a lane. */
  const keepGap = castle ? (x: number, y: number) => {
    const gap = fromCastle(x, y);
    if (gap > 40) return gap;
    const { gate, out } = castle!;
    const lane = 3 + 6 * Math.max(0, Math.min(1, 0.35 + 2 * noise(x / 38, y / 38, 61)));
    return Math.min(gap - lane, Math.hypot(x - gate[0] - out[0] * 14, y - gate[1] - out[1] * 14) - 23);
  } : () => 1e3;
  if (castle && plan.blocks) {
    const { gate, out } = castle;
    streets.push({ points: warpedFrom([gate[0] + out[0] * 14, gate[1] + out[1] * 14], centre), width: 11 * request.streetWidth });
  }
  const mainStreets = streets.length;
  const square: Point = plan.blocks ? [Math.min(46, 20 + stats.areaHa * 0.3), Math.min(30, 14 + stats.areaHa * 0.18)] : [0, 0];
  const plazaGap = (x: number, y: number) => plan.blocks
    ? (Math.hypot((x - centre[0]) / square[0], (y - centre[1]) / square[1]) - 1) * square[1] : 1e3;
  /** Open riverside wharf plaza where the wharf street opens onto the docks. */
  const wharfGap = riverQuay && plan.blocks ? (x: number, y: number) => {
    const dx = x - riverQuay!.p[0];
    const dy = y - riverQuay!.p[1];
    const along = dx * riverQuay!.tangent[0] + dy * riverQuay!.tangent[1];
    const deep = dx * riverQuay!.inland[0] + dy * riverQuay!.inland[1];
    return (Math.hypot(along / 52, (deep - 16) / 18) - 1) * 18;
  } : () => 1e3;

  // ---- wards split into blocks ----
  const left = Math.min(...wallRing.map((p) => p[0])) - 60;
  const right = Math.max(...wallRing.map((p) => p[0])) + 60;
  const top = Math.min(...wallRing.map((p) => p[1])) - 60;
  const bottom = Math.max(...wallRing.map((p) => p[1])) + 60;
  let green: Point[] = [];
  const wardSeeds: Point[] = [];
  const wardKinds: WardKind[] = [];
  const wardAngles: number[] = [];
  /** What a part of town is: its place sets how tightly it is built. */
  const wardKind = (p: Point): WardKind => {
    const away = Math.hypot(p[0] - centre[0], p[1] - centre[1]) / radius;
    if (quay && land.at(...p) < 150 && Math.hypot(p[0] - quay[0], p[1] - quay[1]) < radius * 0.95) return "docks";
    if (!quay && river.at(...p) < 90 && river.at(...p) > 0) return "docks";
    if (away < 0.24) return "market";
    if (castle && Math.hypot(p[0] - castle.p[0], p[1] - castle.p[1]) < castle.radius + 90) return random() < 0.4 ? "noble" : "craft";
    if (away < 0.5) return "old";
    return away < 0.78 ? "craft" : random() < 0.3 ? "noble" : "outer";
  };
  if (plan.blocks) {
    let cuts = 0;
    const split = (polygon: Corner[], angle: number, target: number, depth = 0): void => {
      if (polygon.length < 3 || polygonArea(polygon.map((c) => c.p)) < target * (0.75 + random() * 0.7)) return;
      const axes: Point[] = [[Math.cos(angle), Math.sin(angle)], [-Math.sin(angle), Math.cos(angle)]];
      const extent = (u: Point) => {
        const values = polygon.map((c) => c.p[0] * u[0] + c.p[1] * u[1]);
        return [Math.min(...values), Math.max(...values)];
      };
      const spans = axes.map(extent).map(([low, high]) => high - low);
      const axis = axes[spans[0] > spans[1] * 1.15 ? 0 : 1];
      const turn = (random() - 0.5) * 0.18;
      const u: Point = [axis[0] * Math.cos(turn) - axis[1] * Math.sin(turn), axis[0] * Math.sin(turn) + axis[1] * Math.cos(turn)];
      const [low, high] = extent(u);
      const at = low + (high - low) * (0.4 + random() * 0.2);
      const tag = `cut${cuts++}`;
      const near = clipPolygon(polygon, u, at, tag);
      const i = near.findIndex((c) => c.tag === tag);
      if (i >= 0) streets.push({ points: warped(near[i].p, near[(i + 1) % near.length].p), width: ((depth === 0 ? 5.4 : depth === 1 ? 3.6 : 2.7) + random() * 0.8) * request.streetWidth });
      split(near, angle, target, depth + 1);
      split(clipPolygon(polygon, [-u[0], -u[1]], -at, tag), angle, target, depth + 1);
    };
    const spacing = 205;
    for (let y = top - 40, row = 0; y < bottom + 160; y += spacing * 0.95, row++) {
      for (let x = left - 40 + (row & 1) * spacing * 0.5; x < right + 160; x += spacing) {
        wardSeeds.push([x + (random() - 0.5) * 110, y + (random() - 0.5) * 110]);
      }
    }
    const box: Corner[] = ([[left - 200, top - 200], [right + 200, top - 200], [right + 200, bottom + 200], [left - 200, bottom + 200]] as Point[])
      .map((p) => ({ p, tag: -1 }));
    const cells = voronoiCells(wardSeeds, box);
    for (const seed of wardSeeds) wardKinds.push(wardKind(seed));
    // A park, in a town with room for one.
    const parkIndex = request.kind !== "city" || request.greenery === 0 ? -1 : wardSeeds
      .map((p, i) => ({ i, room: Math.min(city.at(...p), dry.at(...p)), away: Math.hypot(p[0] - centre[0], p[1] - centre[1]) }))
      .filter((p) => p.room > 90 && p.away > 200).sort((a, b) => b.away - a.away)[0]?.i ?? -1;
    cells.forEach((cell, i) => {
      let longest = 0;
      let angle = 0;
      cell.forEach((corner, k) => {
        const next = cell[(k + 1) % cell.length].p;
        const length = Math.hypot(next[0] - corner.p[0], next[1] - corner.p[1]);
        if (typeof corner.tag === "number" && corner.tag > i) streets.push({ points: warped(corner.p, next), width: 8 * request.streetWidth });
        if (length > longest) { longest = length; angle = Math.atan2(next[1] - corner.p[1], next[0] - corner.p[0]); }
      });
      wardAngles[i] = angle;
      if (i === parkIndex) green = cell.flatMap((corner, k) => warped(corner.p, cell[(k + 1) % cell.length].p).slice(0, -1));
      else split(cell, angle + (random() - 0.5) * 0.12, WARDS[wardKinds[i]].blockM2 * request.blockSize * (0.8 + random() * 0.5));
    });
  }

  const landmarks = plan.blocks ? placeLandmarks({
    random, wards: wardSeeds.map((p, i) => ({ p, kind: wardKinds[i], angle: wardAngles[i] })), kind: request.kind,
    amount: request.landmarks, centre, radius,
    room: (x, y) => green.length > 0 && insidePolygon(green, x, y) ? -1
      : Math.min(city.at(x, y) - 20, dry.at(x, y) - 18, keepGap(x, y) - 6, plazaGap(x, y) - 6, wharfGap(x, y) - 6),
    streets: streets.slice(0, mainStreets).flatMap((s) => s.points),
  }) : [];
  const plotGaps = frame.map(() => 40);
  for (const landmark of landmarks) {
    const span = Math.hypot(landmark.halfWidth, landmark.halfDepth) + 40;
    const [i0, j0] = [Math.floor((landmark.p[0] - span - frame.x0) / step), Math.floor((landmark.p[1] - span - frame.y0) / step)];
    const cells = Math.ceil((2 * span) / step);
    for (let j = Math.max(0, j0); j <= Math.min(frame.height - 1, j0 + cells); j++) {
      for (let i = Math.max(0, i0); i <= Math.min(frame.width - 1, i0 + cells); i++) {
        const k = j * frame.width + i;
        plotGaps.data[k] = Math.min(plotGaps.data[k], plotGap(landmark, frame.x0 + i * step, frame.y0 + j * step));
      }
    }
  }

  const reach = 40;
  const street = frame.map(() => reach);
  // Outside the town only the roads themselves are streets.
  const roadway = frame.map(() => reach);
  for (const s of plan.blocks ? streets.slice(0, roads.length) : streets) roadway.stampLine(s.points, s.width / 2, reach);
  streets.forEach((s, i) => {
    if (i < mainStreets) { street.stampLine(s.points, s.width / 2, reach); return; }
    // Lanes go round a landmark's plot, not over it.
    let run: Point[] = [];
    for (const p of [...densify(s.points, 4), null]) {
      if (p && plotGaps.at(...p) > 0) { run.push(p); continue; }
      if (run.length > 1) street.stampLine(run, s.width / 2, reach);
      run = [];
    }
  });
  const buildable = frame.map((x, y, k) => Math.min(
    street.data[k], city.data[k] - (walled ? 16 : 6), land.data[k] - 13, river.data[k] - 8,
    navigableBank.data[k] - 18, keepGap(x, y), plazaGap(x, y), wharfGap(x, y),
    (0.42 - slopeAt(x, y)) * 90,
  ));
  const block = frame.map((x, y, k) => Math.min(buildable.data[k], plotGaps.data[k] - 3.4) + 0.8 * noise(x / 9, y / 9, 31));

  // ---- ground, streets and blocks ----
  if (plan.blocks) {
    const ground = frame.map((_x, _y, k) => Math.min(city.data[k] - 1, dry.data[k] - 1));
    const inner = contours(ground, 0);
    fill(rings(inner, 20), STREET, { evenOdd: true, alpha: 0.94 });
    if (!walled) stroke(rings(inner, 20), "#7e6a45", 1.2, { alpha: 0.6 });
  }
  const blockRings = plan.blocks
    ? contours(block, 0).filter((ring) => ring.closed && ring.points.length > 12 && polygonArea(ring.points) > 190) : [];
  // Ward of every block: the nearest ward centre.
  const wardAt = (p: Point): WardKind => {
    let nearest = 0;
    wardSeeds.forEach((seed, i) => {
      if (Math.hypot(seed[0] - p[0], seed[1] - p[1]) < Math.hypot(wardSeeds[nearest][0] - p[0], wardSeeds[nearest][1] - p[1])) nearest = i;
    });
    return wardKinds[nearest];
  };
  // The park, and here and there a garden or green where a block could stand.
  const gardenShare: Record<WardKind, number> = { docks: 0, market: 0.02, old: 0.03, craft: 0.05, outer: 0.12, noble: 0.2 };
  const parks = blockRings.filter((ring) => {
    const middle = centroid(ring.points);
    return (green.length > 0 && insidePolygon(green, ...middle)) || random() < gardenShare[wardAt(middle)] * request.greenery;
  });
  const built = blockRings.filter((ring) => !parks.includes(ring));
  stats.blocks = built.length;

  // ---- houses ----
  const taken = new Uint8Array(Math.ceil(frame.width * step) * Math.ceil(frame.height * step));
  const takenWidth = Math.ceil(frame.width * step);
  const takenIndex = (x: number, y: number) => {
    const i = Math.floor(x - frame.x0);
    const j = Math.floor(y - frame.y0);
    return i < 0 || j < 0 || i >= takenWidth || j >= taken.length / takenWidth ? -1 : j * takenWidth + i;
  };
  const roofPaths = ROOFS.map(() => ["", ""]);
  let outlines = "";
  let ridges = "";
  let shadows = "";
  let tufts = "";
  /** Trees wanted at a place; `free` tells where their crown may reach. */
  const saplings: { x: number; y: number; r: number; free: (x: number, y: number) => boolean }[] = [];
  /** Open street: no block, landmark, castle or town wall. */
  const overStreet = (x: number, y: number) => block.at(x, y) < -1 && plotGaps.at(x, y) > 0 && keepGap(x, y) > 0 && city.at(x, y) > (walled ? 13 : 3);
  /** Within this green, or over a street beside it. */
  const within = (green: readonly Point[]) => (x: number, y: number) => insidePolygon(green, x, y) || overStreet(x, y);
  const unbuilt = (x: number, y: number) => { const k = takenIndex(x, y); return k < 0 || !taken[k]; };
  const claim = (corner: Point, u: Point, v: Point, w: number, d: number, free: (x: number, y: number) => boolean) => {
    const cells: number[] = [];
    for (let a = 0.5; a < w; a++) {
      for (let b = 0.5; b < d; b++) {
        const x = corner[0] + u[0] * a + v[0] * b;
        const y = corner[1] + u[1] * a + v[1] * b;
        const k = takenIndex(x, y);
        if (k < 0 || taken[k] || !free(x, y)) return false;
        cells.push(k);
      }
    }
    for (const k of cells) taken[k] = 1;
    return true;
  };
  const houses: TownLayout["houses"] = [];
  /** A gabled roof lit from the north-west, on ground no other house uses. */
  const house = (corner: Point, u: Point, v: Point, w: number, d: number, tone: number,
    free: (x: number, y: number) => boolean) => {
    if (!claim(corner, u, v, w, d, free)) return false;
    const q = (a: number, b: number): Point => [corner[0] + u[0] * a + v[0] * b, corner[1] + u[1] * a + v[1] * b];
    const [near, farW, farD] = [0.4, w - 0.4, d - 0.4];
    const outlinePoints = [q(near, near), q(farW, near), q(farW, farD), q(near, farD)];
    const along = w >= d * 0.9;
    const m1 = along ? q(near, d / 2) : q(w / 2, near);
    const m2 = along ? q(farW, d / 2) : q(w / 2, farD);
    const sideA = along ? [outlinePoints[0], outlinePoints[1], m2, m1] : [outlinePoints[0], m1, m2, outlinePoints[3]];
    const sideB = along ? [m1, m2, outlinePoints[2], outlinePoints[3]] : [m1, outlinePoints[1], outlinePoints[2], m2];
    const sun = (points: Point[]) => { const c = centroid(points); return c[0] + c[1] * 1.2; };
    const aLit = sun(sideA) < sun(sideB);
    roofPaths[tone][aLit ? 0 : 1] += line(sideA, true);
    roofPaths[tone][aLit ? 1 : 0] += line(sideB, true);
    outlines += line(outlinePoints, true);
    ridges += line([m1, m2]);
    shadows += line(outlinePoints.map(([x, y]) => [x + 2.4, y + 2.8]), true);
    stats.houses++;
    const [x, y] = q(w / 2, d / 2);
    houses.push({ x, y });
    return true;
  };
  const inBlock = (x: number, y: number) => block.at(x, y) > 0.3;

  const solid = request.style === "blocks";
  if (solid && plan.blocks) {
    // Houses stand wall to wall round their yards, so a block reads as one
    // piece: crisp corners, a shadow on the street, courts in the deep ones.
    const tones = new Map<string, string>();
    let edges = "";
    let shade = "";
    let courts = "";
    let specks = "";
    const court = contours(frame.map((x, y, k) => block.data[k] + 1.6 * noise(x / 26, y / 26, 71)), 17)
      .filter((ring) => ring.closed && polygonArea(ring.points) > 110);
    for (const ring of built) {
      const corners = simplifyRing(ring.points, 1.4);
      if (corners.length < 3) continue;
      const path = line(corners, true);
      const middle = centroid(corners);
      const { colors } = WARDS[wardAt(middle)];
      const color = colors[random() < 0.65 ? 0 : 1];
      tones.set(color, (tones.get(color) ?? "") + path);
      edges += path;
      shade += line(corners.map(([x, y]) => [x + 2.4, y + 3]), true);
      const area = polygonArea(corners);
      const spread = Math.sqrt(area);
      for (let i = 0; i < area / 210; i++) {
        const x = middle[0] + (random() - 0.5) * spread * 1.3;
        const y = middle[1] + (random() - 0.5) * spread * 1.3;
        const r = 0.5 + random() ** 2 * 1.5;
        if (block.at(x, y) > r + 1) specks += dot(x, y, r);
      }
    }
    // The edge of every block is a shade deeper than its middle.
    const rim = (level: number) => {
      const paths = contours(block, level).filter((ring) => ring.closed && ring.points.length > 8);
      return rings(paths.filter((ring) => !inPark(ring)));
    };
    const inPark = (ring: Contour) => {
      const middle = centroid(ring.points);
      return parks.some((park) => insidePolygon(park.points, ...middle));
    };
    for (const ring of court) {
      const middle = centroid(ring.points);
      if (random() < 0.7 && !inPark(ring)) {
        courts += line(simplifyRing(ring.points, 1.6), true);
        const area = polygonArea(ring.points);
        for (let i = 0; i < Math.min(4, area / 260); i++) {
          const p: Point = [middle[0] + (random() - 0.5) * Math.sqrt(area) * 0.5, middle[1] + (random() - 0.5) * Math.sqrt(area) * 0.5];
          if (block.at(...p) > 19) saplings.push({ x: p[0], y: p[1], r: 2.8 + random() * 1.6, free: (x, y) => insidePolygon(ring.points, x, y) });
        }
      }
    }
    fill(shade, SHADOW, { alpha: 0.3 });
    tones.forEach((path, color) => fill(path, color));
    fill(edges + rim(2.6), "#4d1f14", { alpha: 0.17, evenOdd: true });
    fill(edges + rim(5.6), "#4d1f14", { alpha: 0.11, evenOdd: true });
    fill(rim(9), "#ffcf9e", { alpha: 0.07, evenOdd: true });
    fill(specks, "#5a2215", { alpha: 0.3 });
    stroke(edges, INK, 1.35);
    fill(courts, YARD);
    stroke(courts, INK, 0.9);
  } else if (plan.blocks) {
    fill(rings(built), YARD, { evenOdd: true });
    // A larger hall or temple in most wards.
    for (const seed of wardSeeds) {
      const angle = random() * 3.14;
      const u: Point = [Math.cos(angle), Math.sin(angle)];
      const v: Point = [-u[1], u[0]];
      if (random() < 0.75) house([seed[0] - u[0] * 14 - v[0] * 7, seed[1] - u[1] * 14 - v[1] * 7], u, v, 28, 14, 3, inBlock);
    }
    for (const ring of built) {
      const corners = simplifyRing(ring.points, 3);
      const edges = corners.map((a, i) => {
        const b = corners[(i + 1) % corners.length];
        return { a, b, length: Math.hypot(b[0] - a[0], b[1] - a[1]) };
      }).filter((edge) => edge.length > 10).sort((p, q) => q.length - p.length);
      const tone = Math.floor(random() * ROOFS.length);
      for (const row of [0, 1]) {
        for (const { a, b, length } of edges) {
          const u: Point = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
          let v: Point = [-u[1], u[0]];
          const m: Point = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
          if (block.at(m[0] + v[0] * 6, m[1] + v[1] * 6) < block.at(m[0] - v[0] * 6, m[1] - v[1] * 6)) v = [-v[0], -v[1]];
          let t = 0.6;
          while (t < length - 7) {
            const w = Math.min(length - t, 8.5 + random() * 8.5);
            const setback = row ? 21 + random() * 5 : 1 + random();
            let done = false;
            for (const d of [13 + random() * 4, 11, 8.5]) {
              if (w <= 6.5 || (row === 1 && random() > 0.45)) continue;
              const corner: Point = [a[0] + u[0] * t + v[0] * setback, a[1] + u[1] * t + v[1] * setback];
              if (house(corner, u, v, w, d, random() < 0.55 ? tone : Math.floor(random() * ROOFS.length), inBlock)) { done = true; break; }
            }
            t += done ? w + (random() < 0.12 ? 4 : 0.4) : 3.5;
          }
        }
      }
      // Garden trees in the yards.
      for (let i = 0; i < 7; i++) {
        const p = ring.points[Math.floor(random() * ring.points.length)];
        const c = centroid(ring.points);
        const pull = 0.4 + random() * 0.5;
        const x = p[0] + (c[0] - p[0]) * pull;
        const y = p[1] + (c[1] - p[1]) * pull;
        const r = 3 + random() * 1.8;
        const probes = [[0, 0], [-r, 0], [r, 0], [0, -r], [0, r]];
        if (block.at(x, y) > 5 && probes.every(([dx, dy]) => { const k = takenIndex(x + dx, y + dy); return k >= 0 && !taken[k]; })) {
          saplings.push({ x, y, r, free: unbuilt });
        }
      }
    }
  }

  // Houses along open roads: morphology-driven layout for small settlements,
  // and ribbon suburbs outside a town's gates.
  let villageResult: VillageLayoutResult | null = null;
  if (!plan.blocks) {
    villageResult = layoutVillage({
      kind: request.kind,
      mapSizeM,
      centre,
      radius,
      frame,
      elevation,
      land,
      river,
      dry,
      city,
      slopeAt,
      roads,
      quay,
      castle,
      keepGap,
      streetWidth: request.streetWidth,
      outskirts: request.outskirts,
      landmarks: request.landmarks,
      greenery: request.greenery,
      random,
      noise,
      pen,
      house,
      unbuilt,
      saplings,
    });
    tufts += villageResult.fences;
    roads = villageResult.roads;
    for (const lane of villageResult.lanes) {
      streets.push({ points: lane.points, width: lane.width });
      roadway.stampLine(lane.points, lane.width / 2, reach);
    }
  } else {
    const openGround = (x: number, y: number) => dry.at(x, y) > 9 && roadway.at(x, y) > 1.5 && keepGap(x, y) > 0
      && slopeAt(x, y) < 0.4 && city.at(x, y) < (walled ? -12 : -3);
    const edgeFall = 220;
    streets.slice(0, roads.length).forEach((s) => {
      for (const side of [-1, 1]) {
        let t = 4 + random() * 8;
        let walked = 0;
        for (let i = 1; i < s.points.length; i++) {
          const a = s.points[i - 1];
          const b = s.points[i];
          const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
          while (t < walked + length) {
            const at = (t - walked) / length;
            const p: Point = [a[0] + (b[0] - a[0]) * at, a[1] + (b[1] - a[1]) * at];
            const depth = city.at(...p);
            const nearGate = depth < 0 ? Math.exp(Math.min(0, depth + 12) / 145) : 0;
            const chance = depth < 0 ? 0.96 * Math.exp(Math.min(0, depth + 12) / edgeFall) : 0;
            const u: Point = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
            const v: Point = [-u[1] * side, u[0] * side];
            const w = 9 + random() * 7;
            const d = 9 + random() * 4;
            if (random() < chance * request.outskirts) {
              const setback = s.width / 2 + 2.4 + random() * (2.2 + 3.6 * (1 - nearGate));
              const tone = random() < 0.5 ? 4 : Math.floor(random() * ROOFS.length);
              let corner: Point = [p[0] + v[0] * setback, p[1] + v[1] * setback];
              let placed = house(corner, u, v, w, d, tone, openGround);
              if (!placed) {
                corner = [p[0] + v[0] * (setback + 2.8), p[1] + v[1] * (setback + 2.8)];
                placed = house(corner, u, v, w, d, tone, openGround);
              }
              if (placed) {
                // Croft behind the house: a fence line and a tree or two.
                const plot = 24 + random() * 16;
                const back: Point = [corner[0] + v[0] * plot, corner[1] + v[1] * plot];
                if (openGround(...back)) {
                  tufts += line([[corner[0] - u[0] * 2, corner[1] - u[1] * 2], [back[0] - u[0] * 2, back[1] - u[1] * 2],
                    [back[0] + u[0] * (w + 3), back[1] + u[1] * (w + 3)]]);
                  if (random() < 0.7) saplings.push({ x: back[0] + u[0] * w * random(), y: back[1] - v[1] * 5, r: 3.2 + random() * 2, free: unbuilt });
                }
                const backChance = (0.35 + 0.45 * nearGate) * Math.min(1.25, request.outskirts);
                if (random() < backChance) {
                  const bw = 7.5 + random() * 4.5;
                  const bd = 6.5 + random() * 3.5;
                  const offset = d + 2 + random() * 4;
                  house([corner[0] + v[0] * offset, corner[1] + v[1] * offset], u, v, bw, bd,
                    random() < 0.5 ? 4 : Math.floor(random() * ROOFS.length), openGround);
                }
                if (nearGate > 0.45 && random() < 0.45 * nearGate * request.outskirts) {
                  const offset = d + 12 + random() * 6;
                  house([corner[0] + u[0] * (random() * 4) + v[0] * offset, corner[1] + u[1] * (random() * 4) + v[1] * offset],
                    v, [-u[0], -u[1]], 7 + random() * 3, 6 + random() * 2.5, 4, openGround);
                }
              }
            }
            t += w + 0.6 + random() * (1.8 + 6 * (1 - nearGate));
          }
          walked += length;
        }
      }
    });
    // Fishermen's cottages spilling out along gentle shoreline (sea or lake) outside coastal walls.
    if (quay && request.outskirts > 0) {
      for (const shore of contours(land, 28)) {
        let t = 6 + random() * 10;
        let walked = 0;
        for (let i = 1; i < shore.points.length; i++) {
          const a = shore.points[i - 1];
          const b = shore.points[i];
          const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
          while (t < walked + length) {
            const at = (t - walked) / length;
            const p: Point = [a[0] + (b[0] - a[0]) * at, a[1] + (b[1] - a[1]) * at];
            const depth = city.at(...p);
            const w = 8 + random() * 6;
            if (depth < -12 && depth > -240 && slopeAt(...p) < 0.3) {
              const chance = 0.82 * Math.exp((depth + 12) / 115) * request.outskirts;
              if (random() < chance) {
                const u: Point = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
                let v: Point = [-u[1], u[0]];
                if (land.at(p[0] + v[0] * 10, p[1] + v[1] * 10) < land.at(p[0] - v[0] * 10, p[1] - v[1] * 10)) v = [-v[0], -v[1]];
                const d = 7.5 + random() * 3.5;
                const tone = random() < 0.5 ? 4 : Math.floor(random() * ROOFS.length);
                const corner: Point = [p[0] + v[0] * (random() * 5), p[1] + v[1] * (random() * 5)];
                if (house(corner, u, v, w, d, tone, openGround) && depth > -100 && random() < 0.45 * request.outskirts) {
                  house([corner[0] + v[0] * (d + 2.5 + random() * 4), corner[1] + v[1] * (d + 2.5 + random() * 4)],
                    u, v, 7 + random() * 4, 6.5 + random() * 3, 4, openGround);
                }
              }
            }
            t += w + 1.5 + random() * 4.5;
          }
          walked += length;
        }
      }
    }
  }
  stroke(tufts, "#5a4d30", 0.8, { alpha: 0.7 });
  fill(shadows, SHADOW, { alpha: 0.33 });
  if (solid) {
    fill(outlines, HOUSE);
    stroke(outlines, INK, 1.2);
  } else {
    ROOFS.forEach(([light, dark], i) => {
      fill(roofPaths[i][0], light);
      fill(roofPaths[i][1], dark);
    });
    stroke(ridges, "#3a281b", 0.5, { alpha: 0.7 });
    stroke(outlines, INK, 0.95);
  }
  villageResult?.drawLandmarks();

  // ---- park ----
  fill(rings(parks), GARDEN);
  stroke(rings(parks), GARDEN_INK, 1.3);
  for (const ring of parks) {
    const middle = centroid(ring.points);
    if (green.length > 0 && insidePolygon(green, ...middle)) continue;
    const spread = Math.sqrt(polygonArea(ring.points));
    for (let i = 0; i < spread / 5; i++) {
      const p: Point = [middle[0] + (random() - 0.5) * spread * 1.1, middle[1] + (random() - 0.5) * spread * 1.1];
      if (block.at(...p) > 5 && insidePolygon(ring.points, ...p)) saplings.push({ x: p[0], y: p[1], r: 3.4 + random() * 2.6, free: within(ring.points) });
    }
  }
  for (let i = 0; i < 90 && green.length > 0; i++) {
    const c = centroid(green);
    const a = random() * 6.283;
    const r = 110 * Math.sqrt(random());
    const p: Point = [c[0] + Math.cos(a) * r, c[1] + Math.sin(a) * r];
    if (block.at(...p) > 7 && insidePolygon(green, ...p)) saplings.push({ x: p[0], y: p[1], r: 4 + random() * 3, free: within(green) });
  }

  // ---- quaysides (ocean and navigable riverfronts) ----
  if (plan.blocks) {
    // Dressed stone along the ocean waterfront.
    let quayside = "";
    for (const shore of contours(land, 2)) {
      let run: Point[] = [];
      for (const p of [...shore.points, null]) {
        if (p && city.at(...p) > 14 && river.at(...p) > 12) { run.push(p); continue; }
        if (run.length > 12) quayside += line(simplify(run, 0.8));
        run = [];
      }
    }
    // Dressed stone embankment along navigable riverfronts inside the town.
    let riverQuayStone = "";
    for (const bank of navigableRiverRuns) {
      let run: Point[] = [];
      for (const p of [...bank, null]) {
        if (p && city.at(...p) > 4) { run.push(p); continue; }
        if (run.length > 10) riverQuayStone += line(simplify(run, 0.8));
        run = [];
      }
    }
    stroke(quayside, INK, 6.4, { cap: "butt" });
    stroke(quayside, STONE, 3.8, { cap: "butt" });
    stroke(riverQuayStone, INK, 5.6, { cap: "butt" });
    stroke(riverQuayStone, STONE, 3.4, { cap: "butt" });
  }

  // ---- bridges (placed before piers so river piers stay clear of crossings) ----
  const bridges: Point[] = [];
  const bridge = (points: Point[], width: number, deck: string, longest: number) => {
    let run: Point[] = [];
    const finish = () => {
      // A road that only skirts the bank is no crossing.
      const depth = run.reduce((most, p) => Math.max(most, -river.at(...p)), 0);
      if (run.length > 1 && depth > 1 && pathLength(run) < Math.min(longest, depth * 4.5 + 30)) {
        // The deck reaches a little onto both banks.
        const [first, last] = [run[0], run[run.length - 1]];
        const share = 6 / Math.max(6, Math.hypot(last[0] - first[0], last[1] - first[1]));
        const a: Point = [first[0] - (last[0] - first[0]) * share, first[1] - (last[1] - first[1]) * share];
        const b: Point = [last[0] + (last[0] - first[0]) * share, last[1] + (last[1] - first[1]) * share];
        const m: Point = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (length > 6 && bridges.every((p) => Math.hypot(p[0] - m[0], p[1] - m[1]) > 45)) {
          bridges.push(m);
          const n: Point = [-(b[1] - a[1]) / length, (b[0] - a[0]) / length];
          const deckLine = line([a, b]);
          stroke(line([[a[0] + 3, a[1] + 4], [b[0] + 3, b[1] + 4]]), SHADOW, width + 6, { cap: "butt", alpha: 0.3 });
          stroke(deckLine, INK, width + 6, { cap: "butt" });
          stroke(deckLine, "#eee2c4", width + 4, { cap: "butt" });
          stroke(deckLine, deck, width - 1, { cap: "butt" });
          // Piers standing in the water.
          let piers = "";
          for (let t = 16; t < length - 8; t += 16) {
            const p: Point = [a[0] + ((b[0] - a[0]) * t) / length, a[1] + ((b[1] - a[1]) * t) / length];
            for (const side of [-1, 1]) {
              piers += line([[p[0] + n[0] * side * (width / 2 + 2), p[1] + n[1] * side * (width / 2 + 2)],
                [p[0] + n[0] * side * (width / 2 + 6), p[1] + n[1] * side * (width / 2 + 6)]]);
            }
          }
          stroke(piers, INK, 4, { cap: "butt" });
          stats.bridges++;
        }
      }
      run = [];
    };
    for (const p of densify(points, 3)) {
      const inWindow = p[0] > frame.x0 && p[1] > frame.y0 && p[0] < frame.x0 + (frame.width - 1) * step && p[1] < frame.y0 + (frame.height - 1) * step;
      if (inWindow && river.at(...p) < 0.5) run.push(p); else finish();
    }
    finish();
  };
  for (const road of roads) bridge(road.points, ROAD_COLORS[road.kind].width, ROAD_COLORS[road.kind].deck, 260);
  if (plan.blocks) {
    for (const s of streets.slice(roads.length)) {
      if (s.width > 10 && bridges.length < 6 && city.at(...s.points[0]) > 15 && city.at(...s.points[s.points.length - 1]) > 15) {
        bridge(s.points, 7, STREET, 60);
      }
    }
  }

  // ---- piers (ocean harbours, lakeshores, and navigable riverfronts) ----
  /** Whether boats can be carried ashore here: the bank rises gently behind the water, on the side away from `n`. */
  const gentleBank = (x: number, y: number, n: Point) => [14, 26].every((d) =>
    elevation.at(x - n[0] * d, y - n[1] * d) - elevation.at(x, y) < d * 0.4);
  /** Metres to the nearest house with neighbours; a lone farm needs no pier. */
  const inHamlet = houses.filter((h) => houses.filter((other) => Math.hypot(other.x - h.x, other.y - h.y) < 70).length > 2);
  const toHouse = (x: number, y: number) => inHamlet.reduce((least, h) => Math.min(least, Math.hypot(h.x - x, h.y - y)), Infinity);
  /**
   * The points of a bank where a pier may be tried, in order. A town lines its
   * whole waterfront; a village has its piers in front of its houses, the
   * nearest first.
   */
  const pierPlaces = (banks: Contour[], margin: number): { points: Point[]; i: number }[] => {
    const places = banks.flatMap(({ points }) => points.slice(margin, -margin).map((_, k) => ({ points, i: k + margin })));
    if (plan.blocks) return places;
    return places.map((place) => ({ ...place, away: toHouse(...place.points[place.i]) }))
      .filter(({ away }) => away < PIER_REACH_M).sort((a, b) => a.away - b.away);
  };
  const pierRoots: Point[] = [];
  let lastTip: Point = [-1e4, -1e4];
  const harbour = plan.blocks ? 22 : -40;
  const maxOpenPiers = plan.blocks
    ? Infinity
    : Math.max(request.piers > 0 ? 1 : 0, Math.round((request.kind === "village" ? 4 : 2) * request.piers));
  const pierSpacing = (plan.blocks ? 58 : 90) / Math.max(0.01, request.piers);
  const pierScale = plan.blocks ? 1 : 0.6;
  for (const { points, i } of request.piers > 0 ? pierPlaces(contours(land, 0), 20) : []) {
    if (stats.piers >= maxOpenPiers) break;
    const [x, y] = points[i];
    if (city.at(x, y) < harbour || pierRoots.some((p) => Math.hypot(x - p[0], y - p[1]) < pierSpacing) || river.at(x, y) < 28) continue;
    const a = points[i - 20];
    const b = points[i + 20];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    let n: Point = [-(b[1] - a[1]) / length, (b[0] - a[0]) / length];
    if (land.at(x + n[0] * 14, y + n[1] * 14) > 0) n = [-n[0], -n[1]];
    if (!gentleBank(x, y, n)) continue;
    const out = (40 + random() * 34) * pierScale;
    const tip: Point = [x + n[0] * out, y + n[1] * out];
    if (land.at(...tip) > -22 * pierScale || Math.hypot(tip[0] - lastTip[0], tip[1] - lastTip[1]) < 40 * pierScale) continue;
    pierRoots.push([x, y]);
    lastTip = tip;
    const head = 14 * pierScale;
    const path = line([[x - n[0] * 7, y - n[1] * 7], tip]) + (stats.piers % 2 ? ""
      : line([[tip[0] - n[1] * head, tip[1] + n[0] * head], [tip[0] + n[1] * head, tip[1] - n[0] * head]]));
    stroke(path, INK, 7.5 * pierScale + 1, { cap: "square" });
    stroke(path, "#a98457", 5.2 * pierScale + 0.6, { cap: "square" });
    stats.piers++;
  }
  const riverRoots: Point[] = [];
  let lastRiverTip: Point = [-1e4, -1e4];
  const riverHarbour = plan.blocks ? 6 : -40;
  const riverPierSpacing = (plan.blocks ? 64 : 92) / Math.max(0.01, request.piers);
  let nextRiverGap = riverPierSpacing * (0.75 + random() * 0.45);
  let riverPierCount = 0;
  for (const { points, i } of request.piers > 0 ? pierPlaces(contours(river, 0), 6) : []) {
    if (stats.piers >= maxOpenPiers) break;
    const [x, y] = points[i];
    if (city.at(x, y) < riverHarbour || land.at(x, y) < 28
      || riverRoots.some((p) => Math.hypot(x - p[0], y - p[1]) < nextRiverGap)) continue;
    if (bridges.some((b) => Math.hypot(x - b[0], y - b[1]) < 36)) continue;
    const n = bankInwardNormal(points, i, 12, river);
    if (!gentleBank(x, y, n)) continue;
    const t: Point = [-n[1], n[0]];
    if (plan.blocks && (city.at(x + t[0] * 16, y + t[1] * 16) < 2 || city.at(x - t[0] * 16, y - t[1] * 16) < 2)) continue;
    const channelWidth = riverWidthAt(x, y, n);
    if (channelWidth < (plan.blocks ? 24 : 22)) continue;
    const nearLanding = riverQuay ? Math.hypot(x - riverQuay.p[0], y - riverQuay.p[1]) < 95 : false;
    const out = Math.min(channelWidth * 0.25, ((nearLanding ? 14 : 11) + random() * 9) * pierScale);
    const tip: Point = [x + n[0] * out, y + n[1] * out];
    if (river.at(...tip) > -2.5 || land.at(...tip) < 14
      || Math.hypot(tip[0] - lastRiverTip[0], tip[1] - lastRiverTip[1]) < 26 * pierScale) continue;
    if (bridges.some((b) => Math.hypot(tip[0] - b[0], tip[1] - b[1]) < 32)) continue;
    // Mix symmetric T-wharves, one-sided L-landings and short straight jetties for an organic riverfront.
    const head = ((nearLanding ? 12 : 9) + random() * 7) * pierScale;
    const hA: Point = [tip[0] - t[0] * head, tip[1] - t[1] * head];
    const hB: Point = [tip[0] + t[0] * head, tip[1] + t[1] * head];
    const aWet = river.at(...hA) < -1.5 && land.at(...hA) > 12;
    const bWet = river.at(...hB) < -1.5 && land.at(...hB) > 12;
    let headPath = "";
    const kind = riverPierCount % 4;
    if ((kind === 0 || (nearLanding && kind === 2)) && aWet && bWet) {
      headPath = line([hA, hB]);
    } else if (kind === 1 && (aWet || bWet)) {
      headPath = line([tip, (random() < 0.5 && aWet) || !bWet ? hA : hB]);
    }
    riverRoots.push([x, y]);
    lastRiverTip = tip;
    nextRiverGap = riverPierSpacing * ((nearLanding ? 0.65 : 0.8) + random() * 0.55);
    const path = line([[x - n[0] * 5, y - n[1] * 5], tip]) + headPath;
    stroke(path, INK, 6.2 * pierScale + 1, { cap: "square" });
    stroke(path, "#a98457", 4.1 * pierScale + 0.6, { cap: "square" });
    riverPierCount++;
    stats.piers++;
  }

  // ---- walls, gates and castle ----
  if (walled) {
    const ring = densify([...wallRing, wallRing[0]], 7).slice(0, -1);
    const stands = (p: Point) => land.at(...p) >= 10 && river.at(...p) >= 4 && fromCastle(...p) > -16;
    const start = Math.max(0, ring.findIndex((p) => !stands(p)));
    let run: Point[] = [];
    for (let i = 0; i <= ring.length; i++) {
      const p = ring[(start + i) % ring.length];
      if (stands(p)) { run.push(p); if (i < ring.length) continue; }
      if (run.length > 4) wall(run, 78, 9.5);
      run = [];
    }
    const gate: Point[] = [[-2, -1], [-0.8, -1], [-0.8, -0.5], [0.8, -0.5], [0.8, -1], [2, -1], [2, 1], [0.8, 1], [0.8, 0.5],
      [-0.8, 0.5], [-0.8, 1], [-2, 1]];
    for (const { p, angle } of gates) {
      if (fromCastle(...p) < 6) continue;
      shape(p[0], p[1], 11, angle, gate);
      stats.gates++;
    }
  }

  if (castle) drawCastle(castle, pen, random, (p) => plan.blocks && city.at(...p) < 4 && dry.at(...p) > 20);
  if (plan.blocks) {
    // Hall and well on the square.
    const [x, y] = centre;
    shape(x - square[0] * 0.35, y - square[1] * 0.2, square[0] / 88, 0.08, box(26, 13), "#797c81");
    tower(x - square[0] * 0.35 - (square[0] / 88) * 26, y - square[1] * 0.2, 6);
    tower(x + square[0] * 0.45, y + square[1] * 0.25, 3.6);
  }

  // ---- landmarks ----
  if (landmarks.length > 0) {
    const plots = contours(frame.map((_x, _y, k) => Math.min(-plotGaps.data[k], buildable.data[k])), 1)
      .filter((ring) => ring.closed && polygonArea(ring.points) > 120);
    const isPaved = (ring: Contour) => {
      const middle = centroid(ring.points);
      return landmarks.some((landmark) => landmark.paved && plotGap(landmark, ...middle) < 0);
    };
    const gardens = plots.filter((ring) => !isPaved(ring));
    fill(rings(gardens), GARDEN);
    stroke(rings(gardens), GARDEN_INK, 1.1);
    stroke(rings(plots.filter(isPaved)), "#7e6a45", 0.9, { alpha: 0.6 });
  }
  for (const landmark of landmarks) {
    drawLandmark(landmark, pen, random, (x, y, r, free) => {
      if (buildable.at(x, y) > r) saplings.push({ x, y, r, free: (px, py) => free(px, py) && (plotGap(landmark, px, py) < 0 || overStreet(px, py)) });
    });
  }

  // ---- lighthouse on the most exposed sea headland near the harbour ----
  if (quay && plan.blocks && sea && sea.at(...quay) < 40) {
    let best = -Infinity;
    let point: Point | null = null;
    for (const shore of contours(sea, 13)) {
      for (let i = 0; i < shore.points.length; i += 6) {
        const p = shore.points[i];
        const away = Math.hypot(p[0] - quay[0], p[1] - quay[1]);
        if (city.at(...p) > -25 || away < 120 || away > radius * 1.5 + 150) continue;
        let open = 0;
        for (let a = 0; a < 16; a++) if (sea.at(p[0] + 95 * Math.cos(a * 0.3927), p[1] + 95 * Math.sin(a * 0.3927)) < 0) open++;
        const score = open - away / 260;
        if (open >= 8 && score > best) { best = score; point = p; }
      }
    }
    if (point) {
      roof(point[0] + 9, point[1] + 5, 0.5, 6, 3.6, "tile");
      tower(point[0], point[1], 7.5);
      fill(dot(point[0], point[1], 3.6), "#c8563c");
      stroke(dot(point[0], point[1], 3.6), INK, 1);
    }
  }

  // ---- trees seen from above, as wide as their place allows, never across a roof ----
  const trees: GroundTree[] = [];
  for (const { x, y, r, free } of saplings) {
    for (const share of [1, 0.8, 0.62]) {
      const reach = r * share;
      const fits = Array.from({ length: 8 }, (_, i) => i * Math.PI / 4)
        .every((a) => free(x + reach * Math.cos(a), y + reach * Math.sin(a)));
      if (!fits) continue;
      trees.push({ x, y, width: 2 * reach });
      break;
    }
  }

  // ---- names ----
  {
    const titleSize = Math.max(mapSizeM * 0.026, Math.min(mapSizeM * 0.034, Math.sqrt(stats.areaHa) * mapSizeM * 0.004));
    const titleWidth = request.name.length * titleSize * 0.66;
    let bestScore = -Infinity;
    let title: Point = [centre[0], top - titleSize];
    for (let ring = 1; ring < 5; ring++) {
      for (let a = 0; a < 24; a++) {
        const angle = (a / 24) * 6.283;
        const x = (left + right) / 2 + Math.cos(angle) * ((right - left) / 2 + titleWidth * 0.36 + ring * 34 - 60);
        const y = (top + bottom) / 2 + Math.sin(angle) * ((bottom - top) / 2 + titleSize * 0.4 + ring * 34 - 60);
        if (x - titleWidth / 2 < 40 || x + titleWidth / 2 > mapSizeM - 40 || y - titleSize < 40 || y > mapSizeM - 40) continue;
        let clash = 0;
        for (let i = 0; i <= 12; i++) {
          for (let j = 0; j <= 3; j++) {
            const px = x + (i / 12 - 0.5) * titleWidth;
            const py = y - (j / 3) * titleSize * 0.8;
            if (city.at(px, py) > -18 || fromCastle(px, py) < 24) clash += 3;
            const k = takenIndex(px, py);
            if (k >= 0 && taken[k]) clash += 2;
            if (roadway.at(px, py) < 0) clash += 1;
            // Straddling the shore reads worse than lying on either side of it.
            if (Math.abs(land.at(px, py)) < 12) clash += 0.6;
          }
        }
        const score = -clash - ring * 1.4 - Math.abs(Math.cos(angle)) * 1.5 + (land.at(x, y) < -40 ? 2 : 0);
        if (score > bestScore) { bestScore = score; title = [x, y]; }
      }
    }
    names.push({ text: request.name, x: title[0], y: title[1], size: titleSize });

    const small = mapSizeM * 0.0098;
    const wardNames = [...WARD_NAMES].sort(() => random() - 0.5);
    const spots = wardSeeds.map((p): { p: Point; name: string; order: number } => {
      const name = land.at(...p) < 130 && land.at(...p) > 0 ? "Quayside" : river.at(...p) < 90 ? "Riverside"
        : Math.hypot(p[0] - centre[0], p[1] - centre[1]) < 130 ? "Market Ward" : "";
      return { p, name, order: name ? 0 : 1 + random() };
    }).filter(({ p }) => city.at(...p) > 45 && dry.at(...p) > 25 && keepGap(...p) > 30
      && !(green.length > 0 && insidePolygon(green, ...p))).sort((a, b) => a.order - b.order);
    const used: Point[] = [];
    if (castle) {
      // On the castle's country side, clear of the houses.
      const [ox, oy] = castle.out;
      const reach = castle.radius * 1.12 + small * (0.9 + 2.6 * Math.abs(ox));
      used.push([castle.p[0] - ox * reach, castle.p[1] - oy * reach + small * 0.35]);
    }
    if (castle && plan.blocks) names.push({ text: "The Keep", x: used[0][0], y: used[0][1], size: small });
    const given = new Set<string>();
    for (const spot of spots) {
      if (given.size >= request.districts) break;
      if (used.some((p) => Math.hypot(p[0] - spot.p[0], (p[1] - spot.p[1]) * 1.6) < small * 8)) continue;
      const name = spot.name && !given.has(spot.name) ? spot.name : wardNames.find((n) => !given.has(n));
      if (!name) break;
      given.add(name);
      used.push(spot.p);
      // Below a landmark on the same spot, not across it.
      const wide = name.length * small * 0.32;
      const covered = landmarks.filter(({ p, halfWidth, halfDepth }) =>
        Math.abs(p[0] - spot.p[0]) < halfWidth + wide && Math.abs(p[1] - spot.p[1]) < halfDepth + small * 0.7);
      const y = Math.max(spot.p[1] + small * 0.3, ...covered.map(({ p, halfDepth }) => p[1] + halfDepth + small * 0.95));
      names.push({ text: name, x: spot.p[0], y, size: small });
    }
  }
  return {
    shapes, trees, names, houses, stats,
    roads: roads.map(({ source, kind, points, asRouted, fades }) => ({ source, kind, points: asRouted && !fades ? null : points, fades })),
    lanes: (villageResult?.lanes ?? []).map(({ points, width, fades }) => ({ points, width, fades })),
  };
}
