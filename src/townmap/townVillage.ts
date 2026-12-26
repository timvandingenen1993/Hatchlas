/**
 * Morphology-driven layout for small open settlements (hamlets, villages, and
 * keeps): picks a settlement plan from local terrain, water, and roads
 * (lakeshore/coastal, village green, crossroads/bridgehead, linear valley, or
 * nucleated cluster), routes clean slope-aware lanes with T/Y junctions,
 * places rural focal landmarks (chapel, watermill, inn, boathouse, pond/well),
 * and builds farmstead compounds (cottage, outbuilding, croft fence, trees).
 */
import type { SettlementKind } from "../structures/types";
import {
  centroid, densify, Field, insidePolygon, simplify, type Point,
} from "./townGeometry";
import type { Castle } from "./townCastle";
import { distanceToLines, endOnLanes, type Fades, goOnWith, JOIN_M, joinWay, nearestOnLines, routeVillageLane, smoothLane, type TownRoad, withoutNubs } from "./townRoads";
import { GARDEN, GARDEN_INK, INK, line, SHADOW, STONE, type RoofTint, type TownPen } from "./townPen";

export type VillageMorphology = "lakeshore" | "green" | "crossroads" | "linear" | "nucleated";

export interface VillageSapling {
  x: number;
  y: number;
  r: number;
  free: (x: number, y: number) => boolean;
}

export interface VillageLayoutInput {
  kind: SettlementKind;
  mapSizeM: number;
  centre: Point;
  radius: number;
  frame: Field;
  elevation: Field;
  land: Field;
  river: Field;
  dry: Field;
  city: Field;
  slopeAt: (x: number, y: number) => number;
  roads: TownRoad[];
  quay: Point | null;
  castle: Castle | null;
  keepGap: (x: number, y: number) => number;
  streetWidth: number;
  outskirts: number;
  landmarks: number;
  greenery: number;
  random: () => number;
  noise: (x: number, y: number, k: number) => number;
  pen: TownPen;
  house: (
    corner: Point,
    u: Point,
    v: Point,
    w: number,
    d: number,
    tone: number,
    free: (x: number, y: number) => boolean,
  ) => boolean;
  unbuilt: (x: number, y: number) => boolean;
  saplings: VillageSapling[];
}

export interface VillageLayoutResult {
  morphology: VillageMorphology;
  /** Generated village lanes & tracks (excluding the input region roads); the road renderer draws them. */
  lanes: { points: Point[]; width: number; minor?: boolean; toYard?: boolean; fades?: Fades }[];
  /** The roads, each ending on a lane, at a house or thinning out. */
  roads: TownRoad[];
  /** Croft fence SVG path segments drawn beneath roofs. */
  fences: string;
  /** Draw focal rural landmarks above fences and cottage roofs. */
  drawLandmarks: () => void;
}

const LANE_EDGE = "#84704b";
const APRON_FILL = "#ddd0ac";
const POND_WATER = "#82b4c9";
const POND_EDGE = "#385b6d";

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** Local terrain flatness & buildable area around a point. */
function localFlatness(
  p: Point,
  radiusM: number,
  dry: Field,
  slopeAt: (x: number, y: number) => number,
): { meanSlope: number; gentleShare: number; dryShare: number } {
  let dryCount = 0;
  let gentleCount = 0;
  let slopeSum = 0;
  let total = 0;
  const step = Math.max(12, radiusM / 3);
  for (let dy = -radiusM; dy <= radiusM; dy += step) {
    for (let dx = -radiusM; dx <= radiusM; dx += step) {
      if (dx * dx + dy * dy > radiusM * radiusM) continue;
      total++;
      const x = p[0] + dx;
      const y = p[1] + dy;
      if (dry.at(x, y) < 10) continue;
      dryCount++;
      const s = slopeAt(x, y);
      slopeSum += s;
      if (s < 0.22) gentleCount++;
    }
  }
  return {
    meanSlope: dryCount > 0 ? slopeSum / dryCount : 1,
    gentleShare: dryCount > 0 ? gentleCount / dryCount : 0,
    dryShare: total > 0 ? dryCount / total : 0,
  };
}

/** Find a dominant road tangent near `centre`, or fall back to contour direction. */
function primaryAxis(
  centre: Point,
  roads: readonly { points: Point[] }[],
  elevation: Field,
): Point {
  const hit = nearestOnLines(centre, roads.map((r) => r.points));
  if (hit && hit.dist < 160) return hit.tangent;
  const gx = elevation.at(centre[0] + 18, centre[1]) - elevation.at(centre[0] - 18, centre[1]);
  const gy = elevation.at(centre[0], centre[1] + 18) - elevation.at(centre[0], centre[1] - 18);
  const g = Math.hypot(gx, gy);
  if (g > 0.2) return [-gy / g, gx / g];
  return [1, 0];
}

/** Count distinct outbound road directions leaving within `reach` of `centre`. */
function countRoadArms(centre: Point, roads: readonly { points: Point[] }[], reach: number): number {
  const angles: number[] = [];
  for (const road of roads) {
    const pts = road.points;
    let entered = false;
    for (let i = 0; i < pts.length; i++) {
      if (Math.hypot(pts[i][0] - centre[0], pts[i][1] - centre[1]) < reach * 0.45) {
        entered = true;
        break;
      }
    }
    if (!entered) continue;
    for (const i of [0, pts.length - 1]) {
      const p = pts[i];
      if (Math.hypot(p[0] - centre[0], p[1] - centre[1]) < reach * 0.55) continue;
      // Walk from centre-side outward to sample the bearing at `reach`.
      const step = i === 0 ? 1 : -1;
      let sample = p;
      for (let k = i === 0 ? pts.length - 1 : 0; k !== i; k -= step) {
        if (Math.hypot(pts[k][0] - centre[0], pts[k][1] - centre[1]) >= reach * 0.7) {
          sample = pts[k];
          break;
        }
      }
      const a = Math.atan2(sample[1] - centre[1], sample[0] - centre[0]);
      if (angles.every((other) => {
        const diff = Math.abs(a - other);
        return Math.min(diff, 2 * Math.PI - diff) > 0.55;
      })) angles.push(a);
    }
  }
  return angles.length;
}

/** Select the settlement morphology from local water, road topology, and terrain flatness. */
function chooseMorphology(input: VillageLayoutInput): VillageMorphology {
  const { kind, centre, radius, quay, castle, roads, dry, river, slopeAt, random } = input;
  if (castle && kind === "keep") return "nucleated";

  const quayDist = quay ? Math.hypot(quay[0] - centre[0], quay[1] - centre[1]) : Infinity;
  if (quay && quayDist < radius * 1.15) return "lakeshore";

  const arms = countRoadArms(centre, roads, Math.max(120, radius * 0.85));
  const riverNear = river.at(...centre) < radius * 0.7;
  const flat = localFlatness(centre, Math.min(130, radius * 0.65), dry, slopeAt);

  if (arms >= 3) return "crossroads";
  if (riverNear && arms >= 2 && random() < 0.65) return "crossroads";

  if (kind === "village" && flat.gentleShare >= 0.6 && flat.meanSlope < 0.16 && flat.dryShare >= 0.72) {
    return random() < 0.62 ? "green" : arms >= 2 ? "linear" : "nucleated";
  }

  if (flat.gentleShare < 0.52 || flat.meanSlope >= 0.18) {
    return arms >= 1 ? "linear" : "nucleated";
  }

  if (kind === "hamlet") {
    if (arms >= 2 && random() < 0.55) return "linear";
    return "nucleated";
  }

  return arms >= 2 ? "linear" : "nucleated";
}

/** Draw a rural landmark scaled to village/hamlet proportions. */
function drawVillageLandmark(
  type: "chapel" | "mill" | "inn" | "boathouse",
  p: Point,
  angle: number,
  pen: TownPen,
  random: () => number,
  saplings: VillageSapling[],
  unbuilt: (x: number, y: number) => boolean,
): void {
  const at = (u: number, v: number): Point => [
    p[0] + u * Math.cos(angle) - v * Math.sin(angle),
    p[1] + u * Math.sin(angle) + v * Math.cos(angle),
  ];
  const roof = (u: number, v: number, w: number, d: number, tint: RoofTint) =>
    pen.roof(...at(u, v), angle, w, d, tint);

  if (type === "chapel") {
    // Small hedged churchyard around a stone nave, chancel, and west bell tower.
    const yard = [at(-15, -10.5), at(15, -10.5), at(15, 10.5), at(-15, 10.5)];
    pen.fill(line(yard, true), GARDEN, { alpha: 0.88 });
    pen.stroke(line(yard, true), GARDEN_INK, 1.1);
    const tint: RoofTint = random() < 0.55 ? "slate" : "tile";
    roof(7.5, 0, 3.6, 2.5, tint);
    roof(-0.5, 0, 6.2, 3.6, tint);
    pen.spire(...at(-8.5, 0), angle, 3.6, tint, 4);
    for (const [u, v] of [[10, -7], [10, 7], [-11, 7]] as const) {
      const [tx, ty] = at(u, v);
      saplings.push({ x: tx, y: ty, r: 2.5 + random() * 1.1, free: unbuilt });
    }
  } else if (type === "mill") {
    // Stone & timber watermill with a dark wooden wheel projecting into the river.
    const wheel = [at(-2, 5.2), at(2.4, 5.2), at(2.4, 8.2), at(-2, 8.2)];
    pen.fill(line(wheel, true), "#6b5035");
    pen.stroke(line(wheel, true), INK, 1.0);
    roof(0, 0, 6.8, 4.2, "tile");
    roof(-7.2, -1.8, 3.2, 2.4, "straw");
  } else if (type === "inn") {
    // L-shaped coaching inn / village hall with a small courtyard.
    roof(0, -2.5, 7.6, 3.6, "tile");
    roof(5.4, 2.8, 3.2, 4.4, "tile");
    const [wx, wy] = at(-5, 4.5);
    pen.tower(wx, wy, 1.8);
  } else {
    // Timber boathouse / fish-store facing the shore.
    roof(0, 0, 6.8, 3.2, "straw");
    roof(-7.5, 0.5, 2.6, 2.2, "slate");
  }
}

/** Build an organic lens or rounded oval polygon for a village green. */
function makeGreenPolygon(
  centre: Point,
  axis: Point,
  halfLen: number,
  halfWid: number,
  noise: (x: number, y: number, k: number) => number,
  triangular: boolean,
): Point[] {
  const perp: Point = [-axis[1], axis[0]];
  const pts: Point[] = [];
  const count = 24;
  for (let i = 0; i < count; i++) {
    const a = (i / count) * Math.PI * 2;
    let u = Math.cos(a) * halfLen;
    let v = Math.sin(a) * halfWid;
    if (triangular) {
      // Gently pinch one end into a classic medieval triangular village green.
      const pinch = 0.65 + 0.55 * (0.5 + 0.5 * Math.cos(a));
      v *= pinch;
    } else {
      // Eye/lens narrowing softly at both ends (Angerdorf).
      v *= 0.72 + 0.28 * Math.sin(a) * Math.sin(a);
    }
    const px = centre[0] + axis[0] * u + perp[0] * v;
    const py = centre[1] + axis[1] * u + perp[1] * v;
    const wobble = 1 + 0.08 * noise(px / 40, py / 40, 141);
    pts.push([centre[0] + (px - centre[0]) * wobble, centre[1] + (py - centre[1]) * wobble]);
  }
  return pts;
}

/**
 * Lay out a small settlement: choose morphology, route clean lanes, draw
 * village greens / aprons / focal landmarks, and populate cottages & farmsteads.
 */
export function layoutVillage(input: VillageLayoutInput): VillageLayoutResult {
  const {
    kind, mapSizeM, centre, radius, elevation, land, river, dry, city, slopeAt, quay, castle,
    keepGap, streetWidth, outskirts, landmarks, greenery, random, noise, pen, house, unbuilt, saplings,
  } = input;
  let { roads } = input;

  // Keep village lanes strictly narrower than the routed main road (which renders at ~5 px on the 2048 reference frame).
  const pxM = mapSizeM / 2048;
  const mainLaneW = Math.min(4.0, Math.max(2.2, pxM * 3.8)) * streetWidth;
  const minorLaneW = Math.min(3.0, Math.max(1.7, pxM * 2.8)) * streetWidth;

  const morphology = chooseMorphology(input);
  const axis = primaryAxis(centre, roads, elevation);
  const perp: Point = [-axis[1], axis[0]];
  const roadLines = roads.map((r) => r.points);
  const lanes: VillageLayoutResult["lanes"] = [];
  const allWays = (): (readonly Point[])[] => [...roadLines, ...lanes.map((l) => l.points)];

  // Track reserved focal zones (village green, chapel, mill, inn, strand) so houses face them without overlapping.
  const reservedZones: { p: Point; r: number }[] = [];
  const clearOfReserved = (x: number, y: number, pad = 0) =>
    reservedZones.every((z) => Math.hypot(x - z.p[0], y - z.p[1]) > z.r + pad);

  let greenPoly: Point[] | null = null;
  let strandSpot: Point | null = null;
  let strandInland: Point = [0, -1];
  let strandTangent: Point = [1, 0];
  let focalCenter: Point = centre;

  // ---- 1. Morphology-specific focal space & lane skeleton ----
  if (morphology === "green") {
    // Place an Angerdorf / triangular green on the gentlest spot close to `centre`.
    let bestSpot = centre;
    let bestScore = -Infinity;
    for (let r = 0; r <= 75; r += 15) {
      const steps = r === 0 ? 1 : 12;
      for (let i = 0; i < steps; i++) {
        const a = (i / steps) * Math.PI * 2;
        const p: Point = [centre[0] + Math.cos(a) * r, centre[1] + Math.sin(a) * r];
        if (dry.at(...p) < 42 || keepGap(...p) < 28) continue;
        // Beside the road, not across it.
        const toRoad = distanceToLines(p, roadLines);
        if (toRoad < 22) continue;
        const s = slopeAt(...p);
        if (s > 0.18) continue;
        const score = -s * 80 - r * 0.18 - Math.min(60, toRoad - 22) * 0.5;
        if (score > bestScore) { bestScore = score; bestSpot = p; }
      }
    }
    focalCenter = bestSpot;
    const halfLen = (24 + random() * 12) * clamp(radius / 220, 0.75, 1.25);
    const halfWid = (14 + random() * 6) * clamp(radius / 220, 0.75, 1.25);
    greenPoly = makeGreenPolygon(bestSpot, axis, halfLen, halfWid, noise, random() < 0.35);
    reservedZones.push({ p: bestSpot, r: Math.max(halfLen, halfWid) + 4 });

    // Green perimeter loop road hugging the green, connected into the main road if nearby.
    const loopPts = greenPoly.map((p): Point => {
      const dx = p[0] - bestSpot[0];
      const dy = p[1] - bestSpot[1];
      const len = Math.hypot(dx, dy) || 1;
      return [p[0] + (dx / len) * 4.5, p[1] + (dy / len) * 4.5];
    });
    const closedLoop = densify([...loopPts, loopPts[0]], 5);
    const nearRoad = nearestOnLines(bestSpot, roadLines);
    if (roadLines.length === 0) {
      lanes.push({ points: closedLoop, width: mainLaneW });
    } else if (nearRoad && nearRoad.dist <= halfWid + 12) {
      lanes.push({ points: closedLoop, width: mainLaneW });
    } else if (nearRoad && nearRoad.dist < 180) {
      const onLoop = nearestOnLines(nearRoad.point, [closedLoop]);
      const link = onLoop ? routeVillageLane(onLoop.point, nearRoad.point, {
        elevation, dry, slopeAt, keepGap, existing: [], allowParallel: true,
        forbidden: (x, y) => insidePolygon(greenPoly!, x, y),
      }) : null;
      if (link) {
        lanes.push({ points: closedLoop, width: mainLaneW });
        lanes.push({ points: link, width: mainLaneW });
      }
    }
  } else if (morphology === "lakeshore" && quay) {
    // Trace a gentle shorefront lane ~26-34 m inland from the lake/sea shore!
    // Find a flat shoreline stretch near `quay`.
    const gx = land.at(quay[0] + 8, quay[1]) - land.at(quay[0] - 8, quay[1]);
    const gy = land.at(quay[0], quay[1] + 8) - land.at(quay[0], quay[1] - 8);
    const gLen = Math.hypot(gx, gy) || 1;
    strandInland = [gx / gLen, gy / gLen];
    strandTangent = [-strandInland[1], strandInland[0]];
    strandSpot = [quay[0] + strandInland[0] * 14, quay[1] + strandInland[1] * 14];
    focalCenter = [quay[0] + strandInland[0] * 32, quay[1] + strandInland[1] * 32];

    const traceShoreArm = (dir: 1 | -1, maxSteps: number): Point[] => {
      const arm: Point[] = [];
      let cur: Point = [focalCenter[0], focalCenter[1]];
      let tangent: Point = [strandTangent[0] * dir, strandTangent[1] * dir];
      for (let k = 0; k < maxSteps; k++) {
        const next: Point = [cur[0] + tangent[0] * 14, cur[1] + tangent[1] * 14];
        // Pull gently toward ideal shore distance (26..34 m inland).
        const lx = land.at(next[0] + 6, next[1]) - land.at(next[0] - 6, next[1]);
        const ly = land.at(next[0], next[1] + 6) - land.at(next[0], next[1] - 6);
        const lg = Math.hypot(lx, ly) || 1;
        const inland: Point = [lx / lg, ly / lg];
        const curLand = land.at(...next);
        const pull = clamp(30 - curLand, -10, 10) * 0.7;
        const adj: Point = [next[0] + inland[0] * pull, next[1] + inland[1] * pull];
        if (dry.at(...adj) < 12 || river.at(...adj) < 12 || slopeAt(...adj) > 0.34 || keepGap(...adj) < 4) break;
        if (Math.hypot(adj[0] - centre[0], adj[1] - centre[1]) > radius * 1.35) break;
        arm.push(adj);
        const newTan: Point = [-inland[1] * dir, inland[0] * dir];
        tangent = [tangent[0] * 0.35 + newTan[0] * 0.65, tangent[1] * 0.35 + newTan[1] * 0.65];
        const tLen = Math.hypot(tangent[0], tangent[1]) || 1;
        tangent = [tangent[0] / tLen, tangent[1] / tLen];
        cur = adj;
      }
      return arm;
    };
    const maxArmSteps = kind === "hamlet" ? 5 : 9;
    const armA = traceShoreArm(-1, maxArmSteps).reverse();
    const armB = traceShoreArm(1, maxArmSteps);
    const shoreLine = [...armA, focalCenter, ...armB];
    const shoreSmoothed = shoreLine.length >= 4 && dry.at(...focalCenter) > 10
      ? densify(smoothLane(simplify(shoreLine, 3), 2), 5)
      : null;
    if (shoreSmoothed) {
      if (roadLines.length === 0) {
        lanes.push({ points: shoreSmoothed, width: mainLaneW });
      } else {
        // Always ensure the shorefront lane is connected to the main road (never leave a floating road).
        let bestIdx = 0;
        let bestHit: ReturnType<typeof nearestOnLines> = null;
        for (let i = 0; i < shoreSmoothed.length; i++) {
          const hit = nearestOnLines(shoreSmoothed[i], roadLines);
          if (hit && (!bestHit || hit.dist < bestHit.dist)) {
            bestHit = hit;
            bestIdx = i;
          }
        }
        if (bestHit && bestHit.dist <= 16) {
          shoreSmoothed[bestIdx] = bestHit.point;
          lanes.push({ points: shoreSmoothed, width: mainLaneW });
        } else if (bestHit && bestHit.dist < 280) {
          const approach = routeVillageLane(shoreSmoothed[bestIdx], bestHit.point, {
            elevation, dry, slopeAt, keepGap, existing: [], allowParallel: true,
          });
          if (approach) {
            lanes.push({ points: shoreSmoothed, width: mainLaneW });
            lanes.push({ points: approach, width: mainLaneW });
          }
        }
      }
    }
    // The landing yard has a way of its own when the shore lane found none.
    const yardEnd: Point = [strandSpot[0] + strandInland[0] * 9, strandSpot[1] + strandInland[1] * 9];
    if (distanceToLines(yardEnd, allWays()) > 18) {
      const nearRoad = nearestOnLines(yardEnd, allWays());
      const way = nearRoad && nearRoad.dist < 220 ? routeVillageLane(yardEnd, nearRoad.point, {
        elevation, dry, slopeAt, keepGap, existing: [], allowParallel: true,
      }) : null;
      if (way) lanes.push({ points: way, width: mainLaneW, toYard: true });
      else if (roadLines.length > 0) strandSpot = null;
    }
    if (strandSpot) reservedZones.push({ p: strandSpot, r: 16 });
  } else if (castle) {
    // Keep-foot village: clean lane from keep gate down to the main road.
    const gateApproach: Point = [castle.gate[0] + castle.out[0] * 14, castle.gate[1] + castle.out[1] * 14];
    focalCenter = gateApproach;
    const nearRoad = nearestOnLines(gateApproach, roadLines);
    if (nearRoad && nearRoad.dist > 14) {
      const link = routeVillageLane(gateApproach, nearRoad.point, {
        elevation, dry, slopeAt, keepGap, existing: [], allowParallel: true,
      });
      if (link) lanes.push({ points: link, width: mainLaneW });
    }
  } else if (morphology === "crossroads") {
    // Crossroads apron + 1-2 graceful chord/bypass lanes connecting road arms.
    const nearRoad = nearestOnLines(centre, roadLines);
    if (nearRoad && nearRoad.dist < 60) focalCenter = nearRoad.point;
    reservedZones.push({ p: focalCenter, r: kind === "village" ? 15 : 11 });
  }

  // ---- 2. Secondary branching & looping lanes toward high-suitability pockets ----
  // Inspired by Emilien et al. (2012): find genuinely gentle buildable pockets
  // first, then connect them to the road/lane skeleton with clean T/Y junctions.
  const targetLanes = kind === "village"
    ? (morphology === "linear" ? 2 : 3)
    : kind === "hamlet" ? 1 : 1;

  const pocketCandidates: { p: Point; score: number }[] = [];
  const scanR = radius * 0.92;
  const scanStep = 24;
  for (let dy = -scanR; dy <= scanR; dy += scanStep) {
    for (let dx = -scanR; dx <= scanR; dx += scanStep) {
      const dCentre = Math.hypot(dx, dy);
      if (dCentre < 42 || dCentre > scanR) continue;
      const p: Point = [focalCenter[0] + dx, focalCenter[1] + dy];
      if (dry.at(...p) < 22 || city.at(...p) < -18 || keepGap(...p) < 18) continue;
      if (greenPoly && insidePolygon(greenPoly, ...p)) continue;
      const s = slopeAt(...p);
      if (s > 0.24) continue;
      const dWay = distanceToLines(p, allWays());
      if (dWay < 68 || dWay > 155) continue;
      // Check local buildable patch around the candidate pocket.
      const flat = localFlatness(p, 32, dry, slopeAt);
      if (flat.gentleShare < 0.55) continue;
      const shoreBonus = quay && land.at(...p) < 90 ? 18 : 0;
      const score = flat.gentleShare * 40 - flat.meanSlope * 110 - dCentre * 0.08 + shoreBonus + random() * 8;
      pocketCandidates.push({ p, score });
    }
  }
  pocketCandidates.sort((a, b) => b.score - a.score);

  const usedPockets: Point[] = [];
  const greenForbid = greenPoly ? (x: number, y: number) => insidePolygon(greenPoly!, x, y) : undefined;
  let addedLanes = 0;

  // For crossroads villages, first try 1 chord lane linking two different road arms cleanly.
  if (morphology === "crossroads" && roads.length >= 2 && kind === "village") {
    const sampleArm = (rIdx: number, side: number): Point | null => {
      const pts = roads[rIdx].points;
      let best: Point | null = null;
      let bestErr = Infinity;
      for (const p of pts) {
        const d = Math.hypot(p[0] - focalCenter[0], p[1] - focalCenter[1]);
        const err = Math.abs(d - 88);
        if (err < bestErr && err < 26 && dry.at(...p) > 16 && slopeAt(...p) < 0.26) {
          const sign = (p[0] - focalCenter[0]) * axis[0] + (p[1] - focalCenter[1]) * axis[1];
          if (side === 0 || Math.sign(sign) === side) { bestErr = err; best = p; }
        }
      }
      return best;
    };
    const pA = sampleArm(0, 1);
    const pB = sampleArm(1, 0);
    if (pA && pB && Math.hypot(pA[0] - pB[0], pA[1] - pB[1]) > 65) {
      const chord = routeVillageLane(pA, pB, {
        elevation, dry, slopeAt, keepGap, existing: allWays(), forbidden: greenForbid,
      });
      if (chord) {
        lanes.push({ points: chord, width: mainLaneW });
        addedLanes++;
      }
    }
  }

  for (const cand of pocketCandidates) {
    if (addedLanes >= targetLanes) break;
    if (usedPockets.some((u) => Math.hypot(u[0] - cand.p[0], u[1] - cand.p[1]) < 78)) continue;
    const ways = allWays();
    const anchor = nearestOnLines(cand.p, ways);
    if (!anchor || anchor.dist < 62 || anchor.dist > 155) continue;

    // Require a clean near-orthogonal launch angle (avoid acute slivers along the main road).
    const toCand: Point = [cand.p[0] - anchor.point[0], cand.p[1] - anchor.point[1]];
    const toLen = Math.hypot(toCand[0], toCand[1]) || 1;
    const cosAngle = Math.abs((toCand[0] * anchor.tangent[0] + toCand[1] * anchor.tangent[1]) / toLen);
    if (cosAngle > 0.62) continue;

    const lanePts = routeVillageLane(anchor.point, cand.p, {
      elevation, dry, slopeAt, keepGap, existing: ways, forbidden: greenForbid,
    });
    if (!lanePts) continue;

    // If a second road/lane lies close past the pocket, loop gently into it instead of stopping short.
    let finalPts = lanePts;
    const otherWays = ways.filter((_, idx) => idx !== anchor.lineIndex);
    const loopTarget = nearestOnLines(cand.p, otherWays);
    if (loopTarget && loopTarget.dist > 22 && loopTarget.dist < 95) {
      const closing = routeVillageLane(cand.p, loopTarget.point, {
        elevation, dry, slopeAt, keepGap, existing: [...ways, lanePts], forbidden: greenForbid, allowParallel: true,
      });
      if (closing) finalPts = goOnWith(lanePts, closing);
    }

    usedPockets.push(cand.p);
    lanes.push({ points: finalPts, width: addedLanes === 0 ? mainLaneW : minorLaneW, minor: addedLanes > 0 });
    addedLanes++;
  }

  // Lanes that run beside a road or another lane become one with it.
  const laneNet: typeof lanes = [];
  for (const lane of lanes) {
    const ways = [...roadLines, ...laneNet.map(({ points }) => points)];
    const joined = joinWay(lane.points, ways, JOIN_M, roadLines);
    for (const points of joined.length === 0 && lane.toYard ? [lane.points] : joined) laneNet.push({ ...lane, points: densify(points, 5) });
  }
  lanes.splice(0, lanes.length, ...withoutNubs(laneNet, roadLines));

  /** Whether a way stops at `end` with nothing there: no other way, no castle gate and not the edge of the map. */
  const looseEnd = (end: Point, own: readonly Point[], others: readonly (readonly Point[])[]): boolean =>
    Math.min(end[0], end[1], mapSizeM - end[0], mapSizeM - end[1]) > 25
    && !(strandSpot && Math.hypot(end[0] - strandSpot[0], end[1] - strandSpot[1]) < 24)
    && !(castle && Math.hypot(end[0] - castle.gate[0], end[1] - castle.gate[1]) < 40)
    && Math.hypot(own[0][0] - own[own.length - 1][0], own[0][1] - own[own.length - 1][1]) > 6
    && distanceToLines(end, others) > 7;
  roads = endOnLanes(roads, lanes.map(({ points }) => points),
    (end, own) => looseEnd(end, own, roadLines.filter((points) => points !== own)));
  roadLines.splice(0, roadLines.length, ...roads.map(({ points }) => points));

  /** A yard or green beside the roads: it stops at their edge. */
  const besideWays = (polygon: Point[]): Point[] => {
    const middle = centroid(polygon);
    const roadEdge = (p: Point) => Math.min(distanceToLines(p, roadLines) - mainLaneW * 0.9 - 1.2,
      distanceToLines(p, lanes.map(({ points }) => points)) - mainLaneW * 0.5 - 1.2);
    if (roadEdge(middle) < 5) return polygon;
    return densify([...polygon, polygon[0]], 3).slice(0, -1).map((p): Point => {
      let reached = middle;
      for (let t = 0.05; t < 1.001; t += 0.05) {
        const q: Point = [middle[0] + (p[0] - middle[0]) * t, middle[1] + (p[1] - middle[1]) * t];
        if (roadEdge(q) < 0) break;
        reached = q;
      }
      return reached;
    });
  };

  // ---- 3. Draw ground surfaces: village green, crossroads/strand aprons ----
  if (greenPoly) greenPoly = besideWays(greenPoly);
  if (greenPoly) {
    const greenPath = line(greenPoly, true);
    pen.fill(greenPath, GARDEN, { alpha: 0.92 });
    pen.stroke(greenPath, GARDEN_INK, 1.35);
    // Pond or well on the village green.
    const [gx, gy] = centroid(greenPoly);
    if (random() < 0.65 && greenery > 0) {
      const pr = 5.5 + random() * 3.5;
      const pond: Point[] = Array.from({ length: 14 }, (_, i) => {
        const a = (i / 14) * Math.PI * 2;
        const rr = pr * (0.85 + 0.25 * noise(Math.cos(a) * 2 + gx / 30, Math.sin(a) * 2 + gy / 30, 151));
        return [gx + axis[0] * Math.cos(a) * rr * 1.25 - axis[1] * Math.sin(a) * rr * 0.8,
          gy + axis[1] * Math.cos(a) * rr * 1.25 + axis[0] * Math.sin(a) * rr * 0.8];
      });
      pen.fill(line(pond, true), POND_WATER, { alpha: 0.9 });
      pen.stroke(line(pond, true), POND_EDGE, 1.0);
    } else {
      pen.tower(gx, gy, 2.4);
    }
    // Shade trees dotted loosely around the green's edge.
    const treeCount = Math.round((4 + random() * 4) * Math.min(2, greenery));
    for (let i = 0; i < treeCount; i++) {
      const v = greenPoly[Math.floor((i / Math.max(1, treeCount)) * greenPoly.length)];
      const tx = gx + (v[0] - gx) * (0.58 + random() * 0.22);
      const ty = gy + (v[1] - gy) * (0.58 + random() * 0.22);
      if (Math.hypot(tx - gx, ty - gy) > 10) {
        saplings.push({ x: tx, y: ty, r: 2.8 + random() * 1.8, free: (x, y) => insidePolygon(greenPoly!, x, y) });
      }
    }
  } else if (morphology === "crossroads") {
    // Packed earth where the roads meet: its rim stops at each of them.
    const ar = (kind === "village" ? 13 : 9.5) * streetWidth;
    const ways = allWays();
    const rim = Array.from({ length: 49 }, (_, i): Point => {
      const a = (i / 48) * Math.PI * 2;
      const wide = ar * (0.86 + 0.22 * noise(Math.cos(a) * 1.4 + focalCenter[0] / 40, Math.sin(a) * 1.4 + focalCenter[1] / 40, 152));
      return [focalCenter[0] + Math.cos(a) * wide, focalCenter[1] + Math.sin(a) * wide];
    });
    pen.fill(line(rim, true), APRON_FILL);
    let run: Point[] = [];
    for (const p of [...rim, null]) {
      if (p && distanceToLines(p, ways) > mainLaneW * 0.95) { run.push(p); continue; }
      if (run.length > 1) pen.stroke(line(run), LANE_EDGE, 1.0, { alpha: 0.8 });
      run = [];
    }
    pen.tower(focalCenter[0] + axis[0] * 3, focalCenter[1] + axis[1] * 3, 2.0);
  } else if (morphology === "lakeshore" && strandSpot) {
    // Sandy/cobbled landing yard at the lakeshore / cove.
    const strandPoly = besideWays(Array.from({ length: 32 }, (_, i): Point => {
      const a = (i / 32) * Math.PI * 2;
      const along = Math.cos(a) * (kind === "village" ? 26 : 18);
      const deep = Math.sin(a) * 10;
      return [
        strandSpot![0] + strandTangent[0] * along + strandInland[0] * deep,
        strandSpot![1] + strandTangent[1] * along + strandInland[1] * deep,
      ];
    }));
    pen.fill(line(strandPoly, true), APRON_FILL, { alpha: 0.85 });
    pen.stroke(line(strandPoly, true), LANE_EDGE, 0.9, { alpha: 0.5 });
  }

  // ---- 4. Build roadway clearance field for houses & landmarks ----
  const reach = 36;
  const roadway = input.frame.map(() => reach);
  for (const road of roads) {
    const rw = (road.kind === "highway" ? 15 : road.kind === "road" ? 12 : 8.5) * streetWidth;
    roadway.stampLine(road.points, rw / 2, reach);
  }
  for (const lane of lanes) roadway.stampLine(lane.points, lane.width / 2, reach);

  // ---- 5. Village Landmarks (chapel, watermill, inn, boathouse) ----
  const landmarkSpots: { type: "chapel" | "mill" | "inn" | "boathouse"; p: Point; angle: number; r: number }[] = [];
  if (landmarks > 0) {
    const canPlaceLandmark = (p: Point, r: number, maxSlope = 0.24) =>
      dry.at(...p) > r + 4 && roadway.at(...p) > r * 0.65 && keepGap(...p) > r + 4
      && slopeAt(...p) < maxSlope && clearOfReserved(p[0], p[1], r * 0.65)
      && (!greenPoly || !insidePolygon(greenPoly, ...p));

    // A. Watermill on a riverbank close to the village.
    if (river.at(...focalCenter) < radius * 1.15) {
      let bestMill: { p: Point; angle: number; score: number } | null = null;
      for (let dy = -radius; dy <= radius; dy += 14) {
        for (let dx = -radius; dx <= radius; dx += 14) {
          const p: Point = [focalCenter[0] + dx, focalCenter[1] + dy];
          const rv = river.at(...p);
          if (rv < 6 || rv > 12 || land.at(...p) < 18) continue;
          if (roadway.at(...p) < 5 || keepGap(...p) < 12 || slopeAt(...p) > 0.26) continue;
          const dist = Math.hypot(dx, dy);
          const nearRoad = distanceToLines(p, allWays());
          const score = -dist * 0.4 - Math.min(nearRoad, 120) * 0.5 - slopeAt(...p) * 40;
          if (!bestMill || score > bestMill.score) {
            const gx = river.at(p[0] + 6, p[1]) - river.at(p[0] - 6, p[1]);
            const gy = river.at(p[0], p[1] + 6) - river.at(p[0], p[1] - 6);
            // Align wheel side (+v) into the river (-gradient of river distance).
            const angle = Math.atan2(-gy, -gx) - Math.PI / 2;
            bestMill = { p, angle, score };
          }
        }
      }
      if (bestMill) {
        landmarkSpots.push({ type: "mill", p: bestMill.p, angle: bestMill.angle, r: 13 });
        reservedZones.push({ p: bestMill.p, r: 14 });
      }
    }

    // B. Boathouse / landing hall for lakeshore or coastal settlements.
    if (morphology === "lakeshore" && strandSpot) {
      const bp: Point = [
        strandSpot[0] + strandTangent[0] * (random() < 0.5 ? 20 : -20) + strandInland[0] * 6,
        strandSpot[1] + strandTangent[1] * (random() < 0.5 ? 20 : -20) + strandInland[1] * 6,
      ];
      if (dry.at(...bp) > 9 && slopeAt(...bp) < 0.28 && keepGap(...bp) > 10) {
        const angle = Math.atan2(strandTangent[1], strandTangent[0]);
        landmarkSpots.push({ type: "boathouse", p: bp, angle, r: 12 });
        reservedZones.push({ p: bp, r: 13 });
      }
    }

    // C. Parish chapel / small village church (villages, plus ~45% of hamlets).
    if (kind === "village" || (kind === "hamlet" && random() < 0.45 && landmarks >= 0.8)) {
      let bestChapel: { p: Point; score: number } | null = null;
      for (let r = 28; r <= Math.min(135, radius * 0.72); r += 16) {
        for (let i = 0; i < 16; i++) {
          const a = (i / 16) * Math.PI * 2;
          const p: Point = [focalCenter[0] + Math.cos(a) * r, focalCenter[1] + Math.sin(a) * r];
          if (!canPlaceLandmark(p, 15, 0.22)) continue;
          const nearWay = distanceToLines(p, allWays());
          if (nearWay < 14 || nearWay > 55) continue;
          // Churches prefer a gentle rise overlooking the village green or road.
          const rise = elevation.at(...p) - elevation.at(...focalCenter);
          const score = clamp(rise, -4, 8) * 1.4 - Math.abs(r - 58) * 0.25 - slopeAt(...p) * 50 - nearWay * 0.2;
          if (!bestChapel || score > bestChapel.score) bestChapel = { p, score };
        }
      }
      if (bestChapel) {
        // Traditional rough east-west orientation.
        const angle = (random() - 0.5) * 0.35;
        landmarkSpots.push({ type: "chapel", p: bestChapel.p, angle, r: 17 });
        reservedZones.push({ p: bestChapel.p, r: 19 });
      }
    }

    // D. Village inn / hall near crossroads or green for villages.
    if (kind === "village" && landmarks >= 0.8) {
      let bestInn: { p: Point; angle: number; score: number } | null = null;
      for (let r = 18; r <= 78; r += 12) {
        for (let i = 0; i < 16; i++) {
          const a = (i / 16) * Math.PI * 2;
          const p: Point = [focalCenter[0] + Math.cos(a) * r, focalCenter[1] + Math.sin(a) * r];
          if (!canPlaceLandmark(p, 11, 0.24)) continue;
          const hit = nearestOnLines(p, allWays());
          if (!hit || hit.dist < 10 || hit.dist > 28) continue;
          const score = -r * 0.45 - Math.abs(hit.dist - 15) * 0.6 - slopeAt(...p) * 45;
          if (!bestInn || score > bestInn.score) {
            bestInn = { p, angle: Math.atan2(hit.tangent[1], hit.tangent[0]), score };
          }
        }
      }
      if (bestInn) {
        landmarkSpots.push({ type: "inn", p: bestInn.p, angle: bestInn.angle, r: 13 });
        reservedZones.push({ p: bestInn.p, r: 14 });
      }
    }
  }

  // ---- 6. Cottages, farmstead compounds, crofts, and gardens ----
  let fences = "";
  const buildableAt = (maxSlope: number) => (x: number, y: number): boolean =>
    dry.at(x, y) > 8 && roadway.at(x, y) > 1.4 && keepGap(x, y) > 1
    && slopeAt(x, y) < maxSlope && clearOfReserved(x, y, 2)
    && (!greenPoly || !insidePolygon(greenPoly, x, y));

  const openGentle = buildableAt(0.32);
  const openTerraced = buildableAt(0.42);
  const cottageTone = () => {
    // Rural palettes favor warm thatch, timber brown, and rustic tile/slate.
    const r = random();
    return r < 0.34 ? 4 : r < 0.56 ? 2 : r < 0.76 ? 1 : r < 0.9 ? 0 : 3;
  };

  /** Place a cottage + optional perpendicular barn/shed + fenced croft + orchard tree. */
  const placeFarmstead = (
    p: Point,
    u: Point,
    v: Point,
    setback: number,
    coreWeight: number,
    free: (x: number, y: number) => boolean,
  ): number => {
    // Smaller, more authentic rural footprints than urban townhouses.
    const w = 7.4 + random() * 4.8;
    const d = 5.4 + random() * 2.8;
    const jitter = (random() - 0.5) * 1.8;
    const corner: Point = [p[0] + v[0] * (setback + jitter), p[1] + v[1] * (setback + jitter)];
    const tone = cottageTone();
    if (!house(corner, u, v, w, d, tone, free)) return 0;

    // Croft / garden enclosure stretching behind the cottage.
    const plotDepth = (15 + random() * 14) * (1.15 - 0.35 * coreWeight);
    const padSide = 1.6 + random() * 1.4;
    const f0: Point = [corner[0] - u[0] * padSide + v[0] * (d * 0.4), corner[1] - u[1] * padSide + v[1] * (d * 0.4)];
    const f1: Point = [corner[0] - u[0] * padSide + v[0] * plotDepth, corner[1] - u[1] * padSide + v[1] * plotDepth];
    const f2: Point = [corner[0] + u[0] * (w + padSide) + v[0] * plotDepth, corner[1] + u[1] * (w + padSide) + v[1] * plotDepth];
    const f3: Point = [corner[0] + u[0] * (w + padSide) + v[0] * (d * 0.4), corner[1] + u[1] * (w + padSide) + v[1] * (d * 0.4)];
    if (dry.at(...f1) > 8 && dry.at(...f2) > 8 && slopeAt(...f1) < 0.38 && slopeAt(...f2) < 0.38
      && roadway.at(...f1) > 1.5 && roadway.at(...f2) > 1.5) {
      fences += line([f0, f1, f2, f3]);
      if (greenery > 0 && random() < 0.65 * Math.min(1.5, greenery)) {
        const tx = f1[0] + (f2[0] - f1[0]) * (0.2 + random() * 0.6) - v[0] * (3 + random() * 4);
        const ty = f1[1] + (f2[1] - f1[1]) * (0.2 + random() * 0.6) - v[1] * (3 + random() * 4);
        saplings.push({ x: tx, y: ty, r: 2.4 + random() * 1.6, free: unbuilt });
      }
    }

    // Secondary outbuilding (barn, shed, or L-wing) tucked behind or perpendicular in the yard.
    const barnChance = (0.34 + 0.22 * (1 - coreWeight)) * (coreWeight > 0.2 ? 1 : Math.min(1.2, outskirts));
    if (random() < barnChance) {
      const bw = 4.8 + random() * 3.4;
      const bd = 4.0 + random() * 2.2;
      const offset = d + 2.2 + random() * 4.5;
      const perpBarn = random() < 0.55;
      if (perpBarn) {
        const sideShift = random() < 0.5 ? 0.5 : Math.max(0.5, w - bd - 0.5);
        house(
          [corner[0] + u[0] * sideShift + v[0] * offset, corner[1] + u[1] * sideShift + v[1] * offset],
          v, [-u[0], -u[1]], bw, bd, random() < 0.65 ? 4 : tone, free,
        );
      } else {
        house(
          [corner[0] + u[0] * (random() * 2.5) + v[0] * offset, corner[1] + u[1] * (random() * 2.5) + v[1] * offset],
          u, v, bw, bd, random() < 0.65 ? 4 : tone, free,
        );
      }
    }
    return w;
  };

  let placedCount = 0;

  // 6A. Walk every village lane and main road with a radial density gradient from `focalCenter`.
  const allStreets: { points: Point[]; width: number; isLane: boolean }[] = [
    ...lanes.map((l) => ({ points: l.points, width: l.width, isLane: true })),
    ...roads.map((r) => ({
      points: r.points,
      width: (r.kind === "highway" ? 15 : r.kind === "road" ? 12 : 8.5) * streetWidth,
      isLane: false,
    })),
  ];

  // Whoever lives furthest out has the lane run up to the door; with no room for a house there it thins out.
  for (const way of [...roads, ...lanes]) {
    const { points } = way;
    const others = allWays().filter((other) => other !== points);
    const fades = [false, true].map((last): boolean => {
      const end = points[last ? points.length - 1 : 0];
      if (!looseEnd(end, points, others)) return false;
      const before = points[last ? Math.max(0, points.length - 4) : Math.min(points.length - 1, 3)];
      const heading = Math.atan2(end[1] - before[1], end[0] - before[0]);
      for (const setback of [3.2, 6]) {
        for (const turn of [0, 0.35, -0.35, 0.7, -0.7]) {
          const v: Point = [Math.cos(heading + turn), Math.sin(heading + turn)];
          const u: Point = [-v[1], v[0]];
          if (placeFarmstead([end[0] - u[0] * 4.8, end[1] - u[1] * 4.8], u, v, setback, 0.5, openGentle) > 0) { placedCount++; return false; }
        }
      }
      return true;
    });
    if (fades.includes(true)) way.fades = fades as Fades;
  }

  for (const s of allStreets) {
    for (const side of [-1, 1] as const) {
      let t = 5 + random() * 7;
      let walked = 0;
      for (let i = 1; i < s.points.length; i++) {
        const a = s.points[i - 1];
        const b = s.points[i];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        const u: Point = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
        const v: Point = [-u[1] * side, u[0] * side];
        while (t < walked + len) {
          const at = (t - walked) / len;
          const p: Point = [a[0] + (b[0] - a[0]) * at, a[1] + (b[1] - a[1]) * at];
          const distCore = Math.hypot(p[0] - focalCenter[0], p[1] - focalCenter[1]);
          const depth = city.at(...p);
          const isHamlet = kind === "hamlet" || kind === "keep";
          const coreScale = isHamlet ? 0.58 : 0.72;
          const coreWeight = Math.exp(-((distCore / Math.max(70, radius * coreScale)) ** 2));
          const inVillage = depth > -8 || distCore < radius * (isHamlet ? 0.72 : 0.9);
          const edgeFall = isHamlet ? 36 : 68;
          const baseDensity = isHamlet ? (s.isLane ? 0.64 : 0.56) : (s.isLane ? 0.8 : 0.72);
          const chance = inVillage
            ? baseDensity * (0.42 + 0.58 * coreWeight)
            : (isHamlet ? 0.32 : 0.5) * Math.exp(Math.min(0, depth + 8) / edgeFall) * outskirts;

          let advance = 10;
          if (random() < chance) {
            const setback = s.width / 2 + 2.2 + (1 - coreWeight) * 3.5 + random() * 2.4;
            const placedW = placeFarmstead(p, u, v, setback, coreWeight, openGentle);
            if (placedW > 0) {
              placedCount++;
              advance = placedW;
            }
          }
          // Tighter spacing near the village core, more breathing room toward the outskirts.
          const gapBase = isHamlet ? 5.0 : 3.0;
          const gap = (s.isLane ? gapBase : gapBase + 1.0) + (1 - coreWeight) * 10.5 + random() * (5 + (1 - coreWeight) * 8);
          t += advance + gap;
        }
        walked += len;
      }
    }
  }

  // 6B. Scattered outlying farmsteads on gentle pockets near the village clearing.
  const farmCount = Math.round((kind === "village" ? 4 : 2) * clamp(outskirts, 0, 1.25));
  const farmCenters: Point[] = [];
  for (let attempt = 0; attempt < 90 && farmCenters.length < farmCount; attempt++) {
    const a = random() * Math.PI * 2;
    const dist = radius * (0.52 + random() * 0.65);
    const p: Point = [focalCenter[0] + Math.cos(a) * dist, focalCenter[1] + Math.sin(a) * dist];
    if (!openGentle(...p) || slopeAt(...p) > 0.2) continue;
    if (distanceToLines(p, allWays()) < 26) continue;
    if (farmCenters.some((f) => Math.hypot(f[0] - p[0], f[1] - p[1]) < 52)) continue;
    const hit = nearestOnLines(p, allWays());
    const u: Point = hit ? hit.tangent : axis;
    const v: Point = [-u[1], u[0]];
    if (placeFarmstead(p, u, v, 0, 0.15, openGentle) > 0) {
      farmCenters.push(p);
      placedCount++;
    }
  }

  // 6C. Guaranteed fallback on steep alpine terrain: find the gentlest dry shelves so a village is never empty.
  if (placedCount < (kind === "village" ? 6 : 3)) {
    const shelves: { p: Point; slope: number; dist: number }[] = [];
    for (let dy = -radius; dy <= radius; dy += 12) {
      for (let dx = -radius; dx <= radius; dx += 12) {
        const p: Point = [focalCenter[0] + dx, focalCenter[1] + dy];
        if (!openTerraced(...p)) continue;
        shelves.push({ p, slope: slopeAt(...p), dist: Math.hypot(dx, dy) });
      }
    }
    shelves.sort((a, b) => (a.slope * 260 + a.dist * 0.4) - (b.slope * 260 + b.dist * 0.4));
    for (const shelf of shelves) {
      if (placedCount >= (kind === "village" ? 10 : 5)) break;
      const hit = nearestOnLines(shelf.p, allWays());
      const u: Point = hit ? hit.tangent : axis;
      const v: Point = [-u[1], u[0]];
      if (placeFarmstead(shelf.p, u, v, 0, 0.5, openTerraced) > 0) placedCount++;
    }
  }

  const drawLandmarks = () => {
    for (const lm of landmarkSpots) {
      drawVillageLandmark(lm.type, lm.p, lm.angle, pen, random, saplings, unbuilt);
    }
  };

  // Subtle drop shadow + stone rim under keep-foot / lakeside landing if present.
  void SHADOW;
  void STONE;
  void perp;

  return { morphology, lanes, roads, fences, drawLandmarks };
}
