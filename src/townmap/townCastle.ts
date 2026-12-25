/**
 * The castle of a town. Like most real ones it stands at the edge of the
 * town and is part of its defences: the town wall runs into its curtain, its
 * gate opens on a small market with a street to the main square, and houses
 * crowd against it everywhere else.
 */
import { clipPolygon, densify, insidePolygon, segmentDistance, type Point } from "./townGeometry";
import { box, dot, GARDEN, GARDEN_INK, INK, line, STONE, type TownPen } from "./townPen";

export interface Castle {
  p: Point;
  /** 1 is a curtain about 78 m from the middle. */
  scale: number;
  radius: number;
  /** Corners of the curtain; the gate stands in the edge from the last to the first. */
  curtain: Point[];
  gate: Point;
  /** Unit vector from the castle through its gate. */
  out: Point;
}

export const castleRadius = (scale: number): number => 78 * scale;

export function layoutCastle(p: Point, scale: number, toward: Point, random: () => number): Castle {
  const radius = castleRadius(scale);
  const away = Math.hypot(toward[0] - p[0], toward[1] - p[1]) || 1;
  const out: Point = [(toward[0] - p[0]) / away, (toward[1] - p[1]) / away];
  const side: Point = [-out[1], out[0]];
  const count = scale < 0.9 ? 6 : 7 + Math.floor(random() * 2);
  const curtain = Array.from({ length: count }, (_, i): Point => {
    const byGate = i === 0 || i === count - 1;
    const a = ((i + 0.5) / count) * 2 * Math.PI + (byGate ? 0 : (random() - 0.5) * 0.3);
    const r = radius * (byGate ? 1 : 0.88 + random() * 0.26);
    const forward = r * 0.94 * Math.cos(a);
    const across = r * 1.08 * Math.sin(a);
    return [p[0] + out[0] * forward + side[0] * across, p[1] + out[1] * forward + side[1] * across];
  });
  const last = curtain[count - 1];
  return { p, scale, radius, curtain, out, gate: [(curtain[0][0] + last[0]) / 2, (curtain[0][1] + last[1]) / 2] };
}

/** Distance to the curtain, negative inside; only roughly right far away. */
export function castleGap({ p, radius, curtain }: Castle, x: number, y: number): number {
  const rough = Math.hypot(x - p[0], y - p[1]) - radius * 1.25;
  if (rough > 60) return rough;
  let gap = Infinity;
  curtain.forEach((a, i) => { gap = Math.min(gap, segmentDistance(x, y, a, curtain[(i + 1) % curtain.length])); });
  return insidePolygon(curtain, x, y) ? -gap : gap;
}

export function drawCastle(castle: Castle, pen: TownPen, random: () => number, outsideTown: (p: Point) => boolean): void {
  const { p, scale: s, radius, curtain, gate, out } = castle;
  const side: Point = [-out[1], out[0]];
  const facing = Math.atan2(out[1], out[0]);
  /** A place in the castle: forward is toward the gate. */
  const at = (forward: number, across: number): Point =>
    [p[0] + out[0] * forward + side[0] * across, p[1] + out[1] * forward + side[1] * across];

  // A dry ditch where the castle looks out over the country.
  let ditch: Point[] = [];
  let ditches = "";
  for (const q of [...densify([...curtain, curtain[0]], 5), null]) {
    if (q && outsideTown(q)) { ditch.push(q); continue; }
    if (ditch.length > 4) ditches += line(ditch);
    ditch = [];
  }
  pen.stroke(ditches, "#6f6a42", 33, { cap: "butt", alpha: 0.35 });
  pen.stroke(ditches, "#8f8a58", 27, { cap: "butt", alpha: 0.75 });

  pen.fill(line(curtain, true), "#cbbd96");

  /** The side of the bailey its chapel stands on. */
  const hand = random() < 0.5 ? -1 : 1;
  const chapel = at(radius * 0.42, hand * radius * 0.42);
  const bed = at(radius * 0.4, -hand * radius * 0.4);

  // Larger castles part the outer bailey from the inner ward.
  const parted = s >= 1;
  const cut = radius * 0.08;
  if (parted) {
    const inner = clipPolygon(curtain.map((q) => ({ p: q, tag: "" })), out, p[0] * out[0] + p[1] * out[1] + cut, "cross");
    const i = inner.findIndex((corner) => corner.tag === "cross");
    if (i >= 0) {
      pen.fill(line(inner.map((corner) => corner.p), true), "#d6c9a5");
      const cross = line([inner[i].p, inner[(i + 1) % inner.length].p]);
      pen.stroke(cross, INK, 5.8, { cap: "butt" });
      pen.stroke(cross, "#d3c4a3", 3.2, { cap: "butt" });
      for (const across of [-6, 6]) pen.tower(...at(cut, across * s), 5 * s);
    }
  }

  // The curtain, with a tower on every corner and on long stretches.
  const ring = [...curtain, curtain[0]];
  pen.stroke(line(ring.map(([x, y]) => [x + 2.2, y + 3.2])), "#2b2115", 7.5, { alpha: 0.28 });
  pen.stroke(line(ring), INK, 7.5);
  pen.stroke(line(ring), "#d3c4a3", 4.9);

  // The keep, on the side away from the town.
  const keepPlan = Math.floor(random() * 3);
  const keep = at(-radius * (parted ? 0.4 : 0.34), (random() - 0.5) * radius * 0.3);
  const keepReach = (keepPlan === 2 ? 27 : 20) * s;

  // The great hall beside the keep, and a kitchen garden by the gate.
  const beside = keep[0] * side[0] + keep[1] * side[1] > p[0] * side[0] + p[1] * side[1] ? -1 : 1;
  const hall = at(-radius * (parted ? 0.3 : 0.12), beside * radius * 0.5);
  pen.roof(...hall, facing, 14 * s, 6 * s, "slate");
  pen.roof(hall[0] + side[0] * beside * 8 * s, hall[1] + side[1] * beside * 8 * s, facing, 5 * s, 3.4 * s, "tile");
  if (parted) {
    const row = (f: number, a: number): Point => [bed[0] + (out[0] * f + side[0] * a) * s, bed[1] + (out[1] * f + side[1] * a) * s];
    const garden = line([row(-9, -13), row(9, -13), row(9, 13), row(-9, 13)], true);
    pen.fill(garden, GARDEN);
    pen.stroke(garden, GARDEN_INK, 1.1);
    pen.stroke([-8, -4, 0, 4, 8].map((a) => line([row(-7, a), row(7, a)])).join(""), GARDEN_INK, 1.2, { alpha: 0.7 });
  }

  // Stables, stores and lodgings: built against the inside of the curtain.
  const tints = ["tile", "slate", "straw", "tile"] as const;
  curtain.slice(0, -1).forEach((a, i) => {
    const b = curtain[i + 1];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const u: Point = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
    let n: Point = [-u[1], u[0]];
    if ((p[0] - a[0]) * n[0] + (p[1] - a[1]) * n[1] < 0) n = [-n[0], -n[1]];
    let from = 11;
    while (from < length - 22) {
      const w = Math.min((length - 11 - from) / 2, (8 + random() * 9) * Math.max(0.85, s));
      const d = (4 + random() * 1.6) * Math.max(0.85, s);
      const [t, inward] = [from + w, d + 4.5];
      const q: Point = [a[0] + u[0] * t + n[0] * inward, a[1] + u[1] * t + n[1] * inward];
      const clear = Math.hypot(q[0] - keep[0], q[1] - keep[1]) > keepReach + w * 0.8
        && Math.hypot(q[0] - hall[0], q[1] - hall[1]) > 15 * s + w * 0.6
        && (!parted || [chapel, bed].every((yard) => Math.hypot(q[0] - yard[0], q[1] - yard[1]) > 13 * s + w * 0.6));
      const offWall = !parted || Math.abs((q[0] - p[0]) * out[0] + (q[1] - p[1]) * out[1] - cut) > w * Math.abs(u[0] * out[0] + u[1] * out[1]) + 7;
      if (w > 6 && clear && offWall && random() < 0.8) {
        pen.roof(q[0], q[1], Math.atan2(u[1], u[0]), w, d, tints[Math.floor(random() * tints.length)]);
      }
      from += w * 2 + 3 + random() * 16;
    }
  });
  curtain.forEach((a, i) => {
    pen.tower(a[0], a[1], 7.4 * Math.max(0.85, s));
    const b = curtain[(i + 1) % curtain.length];
    if (i < curtain.length - 1 && Math.hypot(b[0] - a[0], b[1] - a[1]) > 78) pen.tower((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, 6);
  });

  // The gatehouse: a passage between two towers.
  const wide = 9 * Math.max(0.85, s);
  const along = facing + Math.PI / 2;
  pen.shape(gate[0], gate[1], 1, along, box(wide, 6.5));
  pen.stroke(line([[gate[0] - out[0] * 6.5, gate[1] - out[1] * 6.5], [gate[0] + out[0] * 6.5, gate[1] + out[1] * 6.5]]), "#8d7a58", 5, { cap: "butt" });
  for (const across of [-wide, wide]) {
    pen.tower(gate[0] + side[0] * across + out[0] * 3, gate[1] + side[1] * across + out[1] * 3, 6.4 * Math.max(0.85, s));
  }

  // A chapel and a well in the bailey.
  if (parted) {
    pen.roof(...chapel, facing + Math.PI / 2, 8.5 * s, 4 * s, "slate");
    pen.spire(chapel[0] + side[0] * 9 * s, chapel[1] + side[1] * 9 * s, facing, 4.6 * s, "slate");
  }
  pen.tower(...at(radius * 0.3, 0), 2.8);

  const [kx, ky] = keep;
  const turn = facing + (random() - 0.5) * 0.3;
  const corners = (w: number, h: number): Point[] => box(w, h).map(([u, v]) =>
    [kx + s * (u * Math.cos(turn) - v * Math.sin(turn)), ky + s * (u * Math.sin(turn) + v * Math.cos(turn))]);
  if (keepPlan === 0) {
    // A square great tower with corner turrets.
    pen.shape(kx, ky, s, turn, box(18, 15), "#d3c4a3");
    pen.roof(kx, ky, turn, 12 * s, 9 * s, "lead");
    for (const [x, y] of corners(18, 15)) pen.tower(x, y, 5.6 * s);
  } else if (keepPlan === 1) {
    // A round one with a stair building at its foot.
    pen.shape(kx + out[0] * 17 * s, ky + out[1] * 17 * s, s, turn, box(7, 6), "#d3c4a3");
    pen.fill(dot(kx + 3, ky + 4.5, 18.5 * s), "#2b2115", { alpha: 0.32 });
    pen.fill(dot(kx, ky, 18 * s), STONE);
    pen.stroke(dot(kx, ky, 18 * s), INK, 1.8);
    pen.spire(kx, ky, turn, 13 * s, "slate", 12);
  } else {
    // A ring of stone on its old mound.
    pen.fill(dot(kx, ky, 27 * s), GARDEN);
    pen.stroke(dot(kx, ky, 27 * s), GARDEN_INK, 1.2);
    let hachures = "";
    for (let i = 0; i < 40; i++) {
      const a = (i / 40) * 2 * Math.PI;
      const long = (22 + random() * 3) * s;
      hachures += line([[kx + Math.cos(a) * 18 * s, ky + Math.sin(a) * 18 * s], [kx + Math.cos(a) * long, ky + Math.sin(a) * long]]);
    }
    pen.stroke(hachures, GARDEN_INK, 1);
    const shell = Array.from({ length: 9 }, (_, i): Point =>
      [kx + 16 * s * Math.cos((i / 9) * 6.2832), ky + 16 * s * Math.sin((i / 9) * 6.2832)]);
    pen.fill(line(shell, true), "#cbbd96");
    pen.stroke(line(shell, true), INK, 6.4);
    pen.stroke(line(shell, true), "#e4d8bd", 3.8);
    pen.roof(kx - side[0] * 5 * s, ky - side[1] * 5 * s, turn, 8 * s, 4 * s, "slate");
    pen.tower(kx + side[0] * 14 * s, ky + side[1] * 14 * s, 5.4 * s);
  }
}
