/**
 * Makes one clean network of the roads of a town map: ways that would run side
 * by side join, and every road into a walled town arrives at a gatehouse.
 */
import type { RoadKind } from "../structures/types";
import { densify, type Field, pathLength, segmentDistance, simplify, type Point } from "./townGeometry";

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** Chaikin corner-cutting for natural hand-drawn rural lanes, keeping endpoints fixed. */
export function smoothLane(points: readonly Point[], passes = 2): Point[] {
  let pts: Point[] = points.map(([x, y]) => [x, y]);
  for (let pass = 0; pass < passes && pts.length >= 3; pass++) {
    const next: Point[] = [pts[0]];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if (i > 0) next.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25]);
      if (i < pts.length - 2) next.push([a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
    }
    next.push(pts[pts.length - 1]);
    pts = next;
  }
  return pts;
}

/** Distance from point p to the nearest segment in a list of polylines. */
export function distanceToLines(p: Point, lines: readonly (readonly Point[])[]): number {
  let best = Infinity;
  for (const pts of lines) {
    for (let i = 1; i < pts.length; i++) {
      const d = segmentDistance(p[0], p[1], pts[i - 1], pts[i]);
      if (d < best) best = d;
    }
  }
  return best;
}

/** Nearest point on any polyline in `lines`, along with its unit tangent. */
export function nearestOnLines(
  p: Point,
  lines: readonly (readonly Point[])[],
): { point: Point; tangent: Point; dist: number; lineIndex: number } | null {
  let bestDist = Infinity;
  let bestPoint: Point = [0, 0];
  let bestTangent: Point = [1, 0];
  let bestIndex = -1;
  for (let li = 0; li < lines.length; li++) {
    const pts = lines[li];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len2 = dx * dx + dy * dy || 1;
      const t = clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2, 0, 1);
      const qx = a[0] + dx * t;
      const qy = a[1] + dy * t;
      const d = Math.hypot(p[0] - qx, p[1] - qy);
      if (d < bestDist) {
        bestDist = d;
        bestPoint = [qx, qy];
        const len = Math.sqrt(len2);
        bestTangent = [dx / len, dy / len];
        bestIndex = li;
      }
    }
  }
  return bestIndex >= 0 ? { point: bestPoint, tangent: bestTangent, dist: bestDist, lineIndex: bestIndex } : null;
}

/** Lightweight binary min-heap for local 2D A* village lane routing. */
class Heap {
  private keys: number[] = [];
  private vals: number[] = [];
  get size() { return this.keys.length; }
  push(k: number, v: number) {
    let i = this.keys.length;
    this.keys.push(k);
    this.vals.push(v);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= k) break;
      this.keys[i] = this.keys[p];
      this.vals[i] = this.vals[p];
      i = p;
    }
    this.keys[i] = k;
    this.vals[i] = v;
  }
  pop(): number {
    const out = this.vals[0];
    const k = this.keys.pop()!;
    const v = this.vals.pop()!;
    const n = this.keys.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        let c = i * 2 + 1;
        if (c >= n) break;
        if (c + 1 < n && this.keys[c + 1] < this.keys[c]) c++;
        if (this.keys[c] >= k) break;
        this.keys[i] = this.keys[c];
        this.vals[i] = this.vals[c];
        i = c;
      }
      this.keys[i] = k;
      this.vals[i] = v;
    }
    return out;
  }
}

const DIRS: readonly [number, number, number][] = [
  [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
  [1, 1, Math.SQRT2], [-1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, -1, Math.SQRT2],
];

/**
 * Route a clean, slope-aware village lane between `start` and `goal` using
 * anisotropic least-cost A* on a 6 m local grid, repelling nearby parallel
 * roads/lanes so tracks never stack like contour noodles.
 */
export function routeVillageLane(
  start: Point,
  goal: Point,
  ctx: {
    elevation: Field;
    dry: Field;
    slopeAt: (x: number, y: number) => number;
    keepGap: (x: number, y: number) => number;
    existing: readonly (readonly Point[])[];
    forbidden?: (x: number, y: number) => boolean;
    preferShore?: { land: Field; targetM: number };
    maxLengthM?: number;
    /** Allow required connectors (shore/green -> main road) without parallel-hug rejection. */
    allowParallel?: boolean;
  },
): Point[] | null {
  const step = 6;
  const direct = Math.hypot(goal[0] - start[0], goal[1] - start[1]);
  if (direct < 18) return null;
  const pad = Math.min(180, Math.max(84, direct * 0.55));
  const x0 = Math.min(start[0], goal[0]) - pad;
  const y0 = Math.min(start[1], goal[1]) - pad;
  const w = Math.max(8, Math.ceil((Math.max(start[0], goal[0]) + pad - x0) / step) + 1);
  const h = Math.max(8, Math.ceil((Math.max(start[1], goal[1]) + pad - y0) / step) + 1);
  if (w * h > 22000) return null;

  const toCell = (p: Point): [number, number] => [
    clamp(Math.round((p[0] - x0) / step), 0, w - 1),
    clamp(Math.round((p[1] - y0) / step), 0, h - 1),
  ];
  const [sx, sy] = toCell(start);
  const [gx, gy] = toCell(goal);
  const sIdx = sy * w + sx;
  const gIdx = gy * w + gx;
  if (sIdx === gIdx) return null;

  const cellCost = new Float32Array(w * h);
  const zGrid = new Float32Array(w * h);
  for (let y = 0, k = 0; y < h; y++) {
    const py = y0 + y * step;
    for (let x = 0; x < w; x++, k++) {
      const px = x0 + x * step;
      zGrid[k] = ctx.elevation.at(px, py);
      if (k === sIdx || k === gIdx) {
        cellCost[k] = 1;
        continue;
      }
      const dDry = ctx.dry.at(px, py);
      if (dDry < 8 || ctx.keepGap(px, py) < 2 || ctx.forbidden?.(px, py)) {
        cellCost[k] = Infinity;
        continue;
      }
      const s = ctx.slopeAt(px, py);
      if (s > 0.38) {
        cellCost[k] = Infinity;
        continue;
      }
      let cost = 1 + (s / 0.14) ** 2 * 3.2;
      if (dDry < 14) cost += (14 - dDry) * 0.35;
      // Repel existing lanes except near the junction ends so parallel tracks never bunch up.
      const endDist = Math.min(Math.hypot(px - start[0], py - start[1]), Math.hypot(px - goal[0], py - goal[1]));
      if (endDist > 22 && ctx.existing.length > 0) {
        const dLine = distanceToLines([px, py], ctx.existing);
        if (dLine < 46) cost += ((46 - dLine) / 46) ** 2 * 28;
      }
      if (ctx.preferShore) {
        const shoreErr = Math.abs(ctx.preferShore.land.at(px, py) - ctx.preferShore.targetM);
        cost += Math.min(6, (shoreErr / 26) ** 2 * 2.2);
      }
      cellCost[k] = cost;
    }
  }

  const gScore = new Float32Array(w * h).fill(Infinity);
  const parent = new Int32Array(w * h).fill(-1);
  const closed = new Uint8Array(w * h);
  const heap = new Heap();
  gScore[sIdx] = 0;
  heap.push(Math.hypot(gx - sx, gy - sy) * step, sIdx);

  while (heap.size > 0) {
    const cur = heap.pop();
    if (closed[cur]) continue;
    closed[cur] = 1;
    if (cur === gIdx) break;
    const cx = cur % w;
    const cy = (cur - cx) / w;
    for (const [dx, dy, len] of DIRS) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const nIdx = ny * w + nx;
      if (closed[nIdx] || !Number.isFinite(cellCost[nIdx])) continue;
      const distM = len * step;
      const grade = Math.abs(zGrid[nIdx] - zGrid[cur]) / distM;
      if (grade > 0.34) continue;
      const move = distM * (0.5 * (cellCost[cur] + cellCost[nIdx]) + (grade / 0.11) ** 2 * 4.0);
      const nextG = gScore[cur] + move;
      if (nextG < gScore[nIdx]) {
        gScore[nIdx] = nextG;
        parent[nIdx] = cur;
        heap.push(nextG + Math.hypot(gx - nx, gy - ny) * step, nIdx);
      }
    }
  }
  if (!closed[gIdx]) return null;

  const raw: Point[] = [];
  for (let c = gIdx; c >= 0; c = parent[c]) {
    raw.push([x0 + (c % w) * step, y0 + Math.floor(c / w) * step]);
  }
  raw.reverse();
  raw[0] = start;
  raw[raw.length - 1] = goal;
  const cleaned = smoothLane(simplify(raw, 3.2), 2);
  const totalLen = pathLength(cleaned);
  if (totalLen < 22 || totalLen > (ctx.maxLengthM ?? direct * 2.2 + 90)) return null;
  const dense = densify(cleaned, 5);
  // Reject lanes that mostly hug parallel to an existing road/lane (prevents double-road loops).
  if (!ctx.allowParallel && ctx.existing.length > 0) {
    let midCount = 0;
    let tooClose = 0;
    for (const p of dense) {
      const endDist = Math.min(Math.hypot(p[0] - start[0], p[1] - start[1]), Math.hypot(p[0] - goal[0], p[1] - goal[1]));
      if (endDist <= 24) continue;
      midCount++;
      if (distanceToLines(p, ctx.existing) < 38) tooClose++;
    }
    if (midCount > 0 && tooClose / midCount > 0.3) return null;
  }
  return dense;
}

export interface TownRoad {
  kind: RoadKind;
  points: Point[];
  /** The road of the request this is, or is a part of. */
  source: number;
  /** Its course is still exactly the routed one. */
  asRouted: boolean;
  fades?: Fades;
}

/** Cuts the short ends of lanes that stick out past another lane, so the two meet in a clean bend or junction. */
export function withoutNubs<Lane extends { points: Point[] }>(lanes: readonly Lane[], roads: readonly (readonly Point[])[]): Lane[] {
  const result = [...lanes];
  result.forEach((lane, index) => {
    const others = result.filter((_, i) => i !== index).map(({ points }) => points);
    let { points } = lane;
    if (others.length === 0 || Math.hypot(points[0][0] - points[points.length - 1][0], points[0][1] - points[points.length - 1][1]) < 6) return;
    for (let side = 0; side < 2; side++) {
      points = points.slice().reverse();
      let gone = 0;
      for (let i = points.length - 1; i > 4 && gone < NUB_M; i--) {
        if (distanceToLines(points[i], others) < 2.6) {
          if (gone > 1) points = [...points.slice(0, i), nearestOnLines(points[i], others)!.point];
          break;
        }
        gone += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
      }
    }
    result[index] = { ...lane, points };
  });
  // Two that now only meet each other, end to end, are one lane with one bend.
  const tips = ({ points }: Lane) => [points[0], points[points.length - 1]];
  const closed = (lane: Lane) => Math.hypot(tips(lane)[0][0] - tips(lane)[1][0], tips(lane)[0][1] - tips(lane)[1][1]) < 6;
  for (let i = 0; i < result.length; i++) {
    for (let j = result.length - 1; j > i; j--) {
      if (closed(result[i]) || closed(result[j])) continue;
      for (const [a, b] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
        const [p, q] = [tips(result[i])[a], tips(result[j])[b]];
        if (Math.hypot(p[0] - q[0], p[1] - q[1]) > JOIN_M || Math.min(result[i].points.length, result[j].points.length) < 10) continue;
        const rest = [...roads, ...result.filter((_, k) => k !== i && k !== j).map(({ points }) => points)];
        if (distanceToLines(p, rest) < JOIN_M) continue;
        const first = a === 1 ? result[i].points : result[i].points.slice().reverse();
        const second = b === 0 ? result[j].points : result[j].points.slice().reverse();
        const line = [...first.slice(0, -4), ...second.slice(4)];
        result[i] = { ...result[i], points: densify(smoothLane(simplify(line, 1.5), 2), 5) };
        result.splice(j, 1);
        break;
      }
    }
  }
  return result;
}

/** Whether a way thins out at its start and at its end, where it stops in the open. */
export type Fades = [boolean, boolean];

/** An overshoot past a lane shorter than this is cut off; a road that stops this close to one is led into it. */
const OVERSHOOT_M = 70;
const SHORT_OF_M = 42;
const JUST_PAST_M = 18;
/** Longest end of a lane that is cut off where it sticks out past another. */
const NUB_M = 24;

/**
 * Settles the loose ends of the roads into a village: one that runs a little
 * past a lane, or stops just before it, ends on that lane. `loose` tells which
 * ends are neither on the map's edge nor at another way.
 */
export function endOnLanes(roads: readonly TownRoad[], lanes: readonly (readonly Point[])[], loose: (end: Point, own: readonly Point[]) => boolean): TownRoad[] {
  return roads.map((road) => {
    let { points } = road;
    for (let side = 0; side < 2; side++) {
      points = points.slice().reverse();
      const end = points[points.length - 1];
      if (lanes.length === 0 || points.length < 8 || !loose(end, road.points)) continue;
      let gone = 0;
      let cut = -1;
      for (let i = points.length - 1; i > 4 && gone < OVERSHOOT_M; i--) {
        if (distanceToLines(points[i], lanes) < 3.5) { cut = i; break; }
        gone += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
      }
      // A lane that lies ahead is where the road was going, unless it has only just passed another.
      const ahead = cut > 0 ? lanes.filter((lane) => distanceToLines(points[cut], [lane]) >= 3.5) : lanes;
      if ((cut < 0 || gone > JUST_PAST_M) && distanceToLines(end, ahead) < SHORT_OF_M) points = leadInto(points, ahead, []);
      else if (cut > 0) points = [...points.slice(0, cut), nearestOnLines(points[cut], lanes)!.point];
    }
    // Reversed twice: it runs its own way again.
    return points.length === road.points.length && points.every((p, i) => p[0] === road.points[i][0] && p[1] === road.points[i][1])
      ? road : { ...road, points: densify(points, 5), asRouted: false };
  });
}

export interface TownGate {
  p: Point;
  /** Direction of the wall it stands in. */
  angle: number;
}

/** Ways closer together than this are drawn as one. */
export const JOIN_M = 15;

/** Ends a way as the continuation of another that stops at `stop`, coming from `inner`. */
function goOnFrom(run: readonly Point[], stop: Point, inner: Point): Point[] {
  let last = run.length - 1;
  while (last > 5 && Math.hypot(run[last][0] - stop[0], run[last][1] - stop[1]) < 45) last--;
  const p = run[last];
  const before = run[Math.max(0, last - 4)];
  const pull = Math.hypot(stop[0] - p[0], stop[1] - p[1]) * 0.62;
  const reach = (from: Point, to: Point): Point => {
    const long = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1;
    return [((to[0] - from[0]) / long) * pull, ((to[1] - from[1]) / long) * pull];
  };
  const [out, on] = [reach(before, p), reach(inner, stop)];
  const steps = Math.max(4, Math.round(pull / 2));
  return [...run.slice(0, last + 1), ...Array.from({ length: steps }, (_, i): Point => {
    const t = (i + 1) / steps;
    const [a, b, c, d] = [(1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3];
    return [0, 1].map((k) => a * p[k] + b * (p[k] + out[k]) + c * (stop[k] + on[k]) + d * stop[k]) as Point;
  })];
}

/** Bends the end of a way into the nearest of `ways`: square on, or forward along it when it comes in at a slant. */
function leadInto(run: readonly Point[], ways: readonly (readonly Point[])[], roads: readonly (readonly Point[])[]): Point[] {
  const p = run[run.length - 1];
  const before = run[Math.max(0, run.length - 5)];
  const hit = nearestOnLines(p, ways);
  if (!hit) return [...run];
  const long = Math.hypot(p[0] - before[0], p[1] - before[1]) || 1;
  const heading: Point = [(p[0] - before[0]) / long, (p[1] - before[1]) / long];
  const along = heading[0] * hit.tangent[0] + heading[1] * hit.tangent[1];
  const forward = Math.sign(along) * hit.dist * 0.9 * clamp(Math.abs(along) * 1.6 - 0.4, 0, 1);
  const end = nearestOnLines([hit.point[0] + hit.tangent[0] * forward, hit.point[1] + hit.tangent[1] * forward], ways)!.point;
  // Close to where a road stops, the two go on as one, in one easy bend.
  for (const way of roads) {
    for (const [stop, inner] of [[way[0], way[Math.min(4, way.length - 1)]], [way[way.length - 1], way[Math.max(0, way.length - 5)]]]) {
      if (Math.hypot(stop[0] - end[0], stop[1] - end[1]) < JOIN_M * 1.8) return goOnFrom(run, stop, inner);
    }
  }
  const pull = Math.hypot(end[0] - p[0], end[1] - p[1]) * 0.5;
  const bend: Point = [p[0] + heading[0] * pull, p[1] + heading[1] * pull];
  const result = [...run];
  for (let i = 1; i <= 6; i++) {
    const t = i / 6;
    result.push([
      (1 - t) ** 2 * p[0] + 2 * t * (1 - t) * bend[0] + t * t * end[0],
      (1 - t) ** 2 * p[1] + 2 * t * (1 - t) * bend[1] + t * t * end[1],
    ]);
  }
  return result;
}

/**
 * The parts of a way that do not run beside one of `ways`, each led into it
 * where it was cut. A way that only crosses another, or keeps clear of all, is
 * returned as it is. Where one of `roads` stops close by, the way goes on from it.
 */
export function joinWay(way: Point[], ways: readonly (readonly Point[])[], gap = JOIN_M, roads: readonly (readonly Point[])[] = []): Point[][] {
  if (ways.length === 0 || way.length < 2) return [way];
  const points = densify(way, 4);
  const near = points.map((p) => distanceToLines(p, ways));
  const last = points.length - 1;
  const spans: [number, number][] = [];
  for (let i = 0; i <= last; i++) {
    if (near[i] <= gap) continue;
    const start = i;
    while (i < last && near[i + 1] > gap) i++;
    const previous = spans[spans.length - 1];
    // Crossed at a clear angle: no reason to cut.
    if (previous && pathLength(points.slice(previous[1], start + 1)) < gap * 3.2) previous[1] = i;
    else spans.push([start, i]);
  }
  if (spans.length === 1 && spans[0][0] === 0 && spans[0][1] === last) return [way];
  const closed = Math.hypot(points[0][0] - points[last][0], points[0][1] - points[last][1]) < 1;
  let runs = spans.map(([from, to]) => ({ points: points.slice(from, to + 1), cutStart: from > 0, cutEnd: to < last }));
  if (closed && runs.length > 1 && !runs[0].cutStart && !runs[runs.length - 1].cutEnd) {
    const tail = runs.pop()!;
    runs = [{ points: [...tail.points, ...runs[0].points.slice(1)], cutStart: true, cutEnd: runs[0].cutEnd }, ...runs.slice(1)];
  }
  return runs.filter((run) => {
    const away = run.points.reduce((most, p) => Math.max(most, distanceToLines(p, ways)), 0);
    return pathLength(run.points) > gap * 1.6 && away > gap * 1.7;
  }).map((run) => {
    let result = run.points;
    if (run.cutEnd) result = leadInto(result, ways, roads);
    if (run.cutStart) result = leadInto(result.slice().reverse(), ways, roads).reverse();
    return result;
  });
}

/** Two lanes that meet end to end as one. Where the second starts back along the first, that stretch is left out. */
export function goOnWith(first: readonly Point[], second: readonly Point[]): Point[] {
  const out = densify(first, 4);
  const back = densify(second, 4);
  let turn = out.length - 1;
  while (turn > 1 && distanceToLines(out[turn], [back]) < JOIN_M * 0.7) turn--;
  if (turn >= out.length - 3) return [...first.slice(0, -1), ...second];
  const gap = back.map((p) => Math.hypot(p[0] - out[turn][0], p[1] - out[turn][1]));
  const on = Math.min(back.length - 1, gap.indexOf(Math.min(...gap)) + 3);
  return densify(smoothLane(simplify([...out.slice(0, Math.max(1, turn - 2)), ...back.slice(on)], 2), 2), 5);
}

/** Roads keep this far from the water, measured from their middle; region roads often run right on the bank. */
const BANK_M: Record<RoadKind, number> = { highway: 24, road: 18, track: 14 };

/** Rounds the corners the router leaves in a road; its ends stay. Points lie five metres apart. */
export function rounded(road: TownRoad): TownRoad {
  let line = road.points;
  const last = line.length - 1;
  for (let pass = 0; pass < 3; pass++) {
    line = line.map((_, i): Point => {
      const span = Math.min(5, i, last - i);
      let [x, y] = [0, 0];
      for (let k = -span; k <= span; k++) { x += line[i + k][0]; y += line[i + k][1]; }
      return [x / (2 * span + 1), y / (2 * span + 1)];
    });
  }
  return { ...road, points: line, asRouted: false };
}

/** Moves a road that runs along a bank back onto the land beside it; where it crosses the water it stays. */
export function offTheBank(road: TownRoad, dry: Field): TownRoad {
  const { points } = road;
  const room = Math.min(BANK_M[road.kind], 6 + pathLength(points) * 0.02);
  // Distance along the road to the nearest crossing: the way onto a bridge stays straight.
  const toCrossing: number[] = points.map((p) => (dry.at(...p) < -3 ? 0 : 1e4));
  for (let i = 1; i < points.length; i++) toCrossing[i] = Math.min(toCrossing[i], toCrossing[i - 1] + 5);
  for (let i = points.length - 2; i >= 0; i--) toCrossing[i] = Math.min(toCrossing[i], toCrossing[i + 1] + 5);
  let moved = false;
  const shifts = points.map((p, i): Point => {
    if (toCrossing[i] < 35) return [0, 0];
    let [x, y] = p;
    for (let step = 0; step < 14 && dry.at(x, y) < room; step++) {
      const gx = dry.at(x + 6, y) - dry.at(x - 6, y);
      const gy = dry.at(x, y + 6) - dry.at(x, y - 6);
      const g = Math.hypot(gx, gy);
      if (g < 1) break;
      x += (gx / g) * 3;
      y += (gy / g) * 3;
    }
    if (x !== p[0] || y !== p[1]) moved = true;
    return [x - p[0], y - p[1]];
  });
  if (!moved) return road;
  // The shift comes and goes slowly, so the road bends away from the water instead of stepping aside.
  const eased = [0, 1].map((axis) => {
    let line = shifts.map((shift) => shift[axis]);
    for (let pass = 0; pass < 3; pass++) {
      line = line.map((_, i) => {
        let sum = 0;
        for (let k = -5; k <= 5; k++) sum += line[clamp(i + k, 0, line.length - 1)];
        return sum / 11;
      });
    }
    return line;
  });
  const result = points.map((p, i): Point => {
    // It still leaves the map where it did.
    const keep = clamp((toCrossing[i] - 10) / 40, 0, 1) * clamp(Math.min(i, points.length - 1 - i) / 20, 0, 1);
    return [p[0] + eased[0][i] * keep, p[1] + eased[1][i] * keep];
  });
  return { ...road, points: densify(result, 5), asRouted: false };
}

const ORDER: Record<RoadKind, number> = { highway: 0, road: 1, track: 2 };

/** All roads as one network: the smaller road gives way to the larger. */
export function joinRoads(roads: readonly TownRoad[], gap = JOIN_M): TownRoad[] {
  const joined: TownRoad[] = [];
  for (const road of [...roads].sort((a, b) => ORDER[a.kind] - ORDER[b.kind])) {
    for (const points of joinWay(road.points, joined.map((other) => other.points), gap)) {
      joined.push(points === road.points ? road : { ...road, points: densify(points, 5), asRouted: false });
    }
  }
  return joined.sort((a, b) => a.source - b.source);
}

export interface GateGround {
  /** Where the region's roads were routed to; the town around it may have found its middle elsewhere. */
  site: Point;
  wallRing: readonly Point[];
  centre: Point;
  /** Inside the walls, on land, off the rivers and dry: positive distances. */
  city: Field;
  land: Field;
  river: Field;
  dry: Field;
  elevation: Field;
  slopeAt: (x: number, y: number) => number;
  /** A main street with a natural bend that keeps both its ends. */
  street: (from: Point, to: Point) => Point[];
}

/** A gatehouse keeps this far from the water; a wall there ends at the bank and has no room for one. */
const GATE_DRY_M = [42, 26];
/** Gatehouses stand at least this far apart; roads closer than that share one. */
const GATES_APART_M = 90;
/** How far before the wall a road leaves its course for the gate, tried in turn. */
const APPROACH_M = [260, 420, 150];

/**
 * Leads every road into a walled town through a gatehouse. A road that would
 * reach the wall where it ends at a river or the sea turns off before it and
 * comes in at the nearest good place in the wall; one that arrives over a
 * bridge has its gatehouse at the bridge head.
 */
export function leadToGates(roads: readonly TownRoad[], ground: GateGround): { roads: TownRoad[]; gates: TownGate[] } {
  const { wallRing, centre, site, city, land, river, dry, elevation, slopeAt, street } = ground;
  const gates: (TownGate & { out: Point })[] = [];
  const outward = (p: Point): Point => {
    const gx = city.at(p[0] + 9, p[1]) - city.at(p[0] - 9, p[1]);
    const gy = city.at(p[0], p[1] + 9) - city.at(p[0], p[1] - 9);
    const g = Math.hypot(gx, gy) || 1;
    return [-gx / g, -gy / g];
  };
  const ring = densify([...wallRing, wallRing[0]], 7).slice(0, -1);
  const gateRoom = (p: Point, clear: number): boolean => {
    const out = outward(p);
    return river.at(...p) >= clear && land.at(...p) >= clear
      && [14, 28, 42].every((d) => dry.at(p[0] + out[0] * d, p[1] + out[1] * d) > 16 && slopeAt(p[0] + out[0] * d, p[1] + out[1] * d) < 0.34);
  };

  /** A road's course from outside, up to and through its gate; null leaves it as it was. */
  const arrive = (course: Point[]): { points: Point[]; moved: boolean } | null => {
    let cross = course.findIndex((p) => city.at(...p) > 0);
    // One that stops just short of the wall was meant to go in.
    if (cross < 0) {
      if (city.at(...course[course.length - 1]) < -260) return null;
      cross = course.length - 1;
    }
    if (cross < 3) return null;
    const at = course[cross];
    const before = course[Math.max(0, cross - 5)];
    const long = Math.hypot(at[0] - before[0], at[1] - before[1]) || 1;
    const out = outward(at);
    const square = -((at[0] - before[0]) * out[0] + (at[1] - before[1]) * out[1]) / long;
    const apart = (p: Point) => gates.every((gate) => Math.hypot(gate.p[0] - p[0], gate.p[1] - p[1]) >= GATES_APART_M);
    if (city.at(...at) > -8 && square > 0.62 && gateRoom(at, GATE_DRY_M[1]) && apart(at)) {
      gates.push({ p: at, angle: Math.atan2(out[0], -out[1]), out });
      return { points: course.slice(0, cross + 1), moved: false };
    }
    const outside = course.slice(0, cross + 1);
    const bridged = outside.slice(-24).some((p) => river.at(...p) < -4);
    if (!bridged) {
      for (const clear of GATE_DRY_M) {
        const places = [
          ...ring.filter((p) => apart(p) && gateRoom(p, clear)).map((p) => ({ p, out: outward(p), known: false })),
          ...gates.map((gate) => ({ p: gate.p, out: gate.out, known: true })),
        ].map((place) => {
          const from = outside[Math.max(0, outside.length - 1 - Math.round(APPROACH_M[0] / 5))];
          const away = Math.hypot(from[0] - place.p[0], from[1] - place.p[1]) || 1;
          const facing = ((from[0] - place.p[0]) * place.out[0] + (from[1] - place.p[1]) * place.out[1]) / away;
          return { ...place, score: Math.hypot(at[0] - place.p[0], at[1] - place.p[1]) + away * 0.5
            + (1 - facing) * 90 + slopeAt(...place.p) * 160 + (place.known ? 70 : 0) };
        }).sort((a, b) => a.score - b.score);
        // Neighbouring places on the wall share their way in: try some that lie apart.
        const tried: Point[] = [];
        for (const place of places) {
          if (tried.length >= 4) break;
          if (tried.some((p) => Math.hypot(p[0] - place.p[0], p[1] - place.p[1]) < 45)) continue;
          tried.push(place.p);
          const door: Point = [place.p[0] + place.out[0] * 34, place.p[1] + place.out[1] * 34];
          for (const reach of APPROACH_M) {
            const leave = Math.max(0, outside.length - 1 - Math.round(reach / 5));
            if (dry.at(...outside[leave]) < 9) continue;
            const way = routeVillageLane(outside[leave], door, {
              elevation, dry, slopeAt, keepGap: () => 1e3, existing: [], allowParallel: true,
              forbidden: (x, y) => city.at(x, y) > -20, maxLengthM: reach * 3 + 500,
            });
            if (!way) continue;
            const kept = outside.slice(0, leave);
            // One line from the old course through the new to the gate, without a corner where they meet.
            const turn = Math.max(0, kept.length - 12);
            const bent = smoothLane(simplify([...kept.slice(turn), ...way], 2.5), 3);
            if (!place.known) gates.push({ p: place.p, angle: Math.atan2(place.out[0], -place.out[1]), out: place.out });
            return { points: densify([...kept.slice(0, turn), ...bent, place.p], 5), moved: true };
          }
        }
      }
    }
    // No other way in: the gatehouse stands where the road first has firm ground within the town.
    const head = course.findIndex((p, i) => i >= cross - 6 && river.at(...p) > 11 && land.at(...p) > 11 && city.at(...p) > -4);
    if (head < 1 || !apart(course[head])) return null;
    const last = course[head - 1];
    gates.push({
      p: course[head], out: outward(course[head]),
      angle: Math.atan2(course[head][1] - last[1], course[head][0] - last[0]) + Math.PI / 2,
    });
    return { points: course.slice(0, head + 1), moved: false };
  };

  /** The walls may stand beside the spot the roads were routed to: what would stick out on its far side is left off. */
  const fromTheTown = (road: TownRoad): TownRoad => {
    const [first] = road.points;
    const enters = road.points.findIndex((p) => city.at(...p) > 0);
    if (enters < 1 || Math.hypot(first[0] - site[0], first[1] - site[1]) > 30) return road;
    return { ...road, points: road.points.slice(enters), asRouted: false };
  };

  const order = roads.map(fromTheTown).sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
  const result = order.map((road): TownRoad => {
    const { points } = road;
    const fromStart = city.at(...points[0]) < -40 ? arrive(points) : null;
    const comesOut = city.at(...points[points.length - 1]) < -40 && points.some((p) => city.at(...p) > 0);
    const fromEnd = comesOut ? arrive(points.slice().reverse()) : null;
    const startsInside = city.at(...points[0]) >= -40;
    if (!fromStart?.moved && !fromEnd?.moved) return road;
    const inward = fromStart ?? (startsInside ? null : { points: points.slice(0, Math.max(1, points.findIndex((p) => city.at(...p) > 0))) });
    const outwardEnd = fromEnd ?? null;
    const course: Point[] = [];
    if (inward) course.push(...inward.points, ...street(inward.points[inward.points.length - 1], centre).slice(1));
    if (outwardEnd) {
      const way = outwardEnd.points;
      if (course.length === 0) course.push(centre);
      course.push(...street(centre, way[way.length - 1]).slice(1), ...way.slice().reverse().slice(1));
    }
    return { ...road, points: densify(course, 5), asRouted: false };
  });
  return { roads: result.sort((a, b) => a.source - b.source), gates };
}
