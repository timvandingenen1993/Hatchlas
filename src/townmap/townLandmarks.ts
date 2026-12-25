/**
 * Buildings a visitor would steer by, each on a plot of its own. Every kind
 * comes in several plans and sizes, and a town uses them in turn, so two of a
 * kind rarely look the same.
 */
import type { SettlementKind } from "../structures/types";
import { type Point } from "./townGeometry";
import type { RoofTint, TownPen } from "./townPen";

export type WardKind = "docks" | "market" | "old" | "craft" | "outer" | "noble";
export type LandmarkType = "minster" | "abbey" | "guildhall" | "church" | "manor" | "granary" | "barracks";
export interface Landmark {
  p: Point;
  type: LandmarkType;
  /** Which of the type's plans it follows. */
  variant: number;
  size: number;
  /** Mirrored plan. */
  flip: 1 | -1;
  angle: number;
  halfWidth: number;
  halfDepth: number;
  /** Stands on paving instead of in a garden. */
  paved: boolean;
}

interface LandmarkPlan {
  wards: readonly WardKind[];
  city: number;
  town: number;
  /** Ground it needs at size 1. */
  halfWidth: number;
  halfDepth: number;
  variants: number;
  /** Smallest and largest size. */
  sizes: readonly [number, number];
}

/** In the order they choose their ground. */
const PLANS: Record<LandmarkType, LandmarkPlan> = {
  minster: { wards: [], city: 1, town: 1, halfWidth: 46, halfDepth: 30, variants: 2, sizes: [0.95, 1.1] },
  abbey: { wards: ["craft", "outer", "noble"], city: 2, town: 1, halfWidth: 35, halfDepth: 33, variants: 3, sizes: [0.85, 1.1] },
  guildhall: { wards: ["market", "old"], city: 3, town: 1, halfWidth: 23, halfDepth: 15, variants: 3, sizes: [0.85, 1.15] },
  church: { wards: ["old", "market", "craft", "docks", "outer", "noble"], city: 7, town: 2, halfWidth: 25, halfDepth: 16, variants: 6, sizes: [0.7, 1.1] },
  manor: { wards: ["noble", "outer"], city: 6, town: 2, halfWidth: 29, halfDepth: 24, variants: 5, sizes: [0.75, 1.2] },
  granary: { wards: ["craft", "docks", "outer"], city: 2, town: 1, halfWidth: 20, halfDepth: 16, variants: 2, sizes: [0.9, 1.15] },
  barracks: { wards: ["craft", "outer"], city: 2, town: 1, halfWidth: 20, halfDepth: 17, variants: 2, sizes: [0.9, 1.15] },
};

/** Distance to a landmark's plot, negative on it. */
export function plotGap({ p, angle, halfWidth, halfDepth }: Landmark, x: number, y: number): number {
  const dx = x - p[0];
  const dy = y - p[1];
  const a = Math.abs(dx * Math.cos(angle) + dy * Math.sin(angle)) - halfWidth;
  const b = Math.abs(dy * Math.cos(angle) - dx * Math.sin(angle)) - halfDepth;
  return a > 0 && b > 0 ? Math.hypot(a, b) : Math.max(a, b);
}

export function placeLandmarks(input: {
  random: () => number;
  /** `angle` is the way the ward's streets run. */
  wards: readonly { p: Point; kind: WardKind; angle: number }[];
  kind: SettlementKind;
  /** Multiplier on how many there are. */
  amount: number;
  centre: Point;
  /** Rough radius of the town. */
  radius: number;
  /** Free ground around a point, before the lanes are laid. */
  room: (x: number, y: number) => number;
  /** Main streets, which no plot may block. */
  streets: readonly Point[];
}): Landmark[] {
  const { random, wards, room, centre, radius } = input;
  const placed: Landmark[] = [];
  const isCity = input.kind === "city";
  for (const type of Object.keys(PLANS) as LandmarkType[]) {
    const plan = PLANS[type];
    let wanted = Math.round((isCity ? plan.city : plan.town) * input.amount);
    const first = Math.floor(random() * plan.variants);
    let spots = wards.filter((ward) => plan.wards.includes(ward.kind)).map((ward) => ({ ...ward, order: random() }));
    if (type === "minster") {
      // The great church stands a short walk from the square.
      wanted = Math.min(wanted, 1);
      spots = [];
      for (let y = -0.6; y <= 0.6; y += 0.05) {
        for (let x = -0.6; x <= 0.6; x += 0.05) {
          spots.push({ p: [centre[0] + x * radius, centre[1] + y * radius], kind: "old", angle: 0, order: Math.abs(Math.hypot(x, y) - 0.27) + random() * 0.05 });
        }
      }
    }
    spots.sort((a, b) => a.order - b.order);
    let made = 0;
    for (const spot of spots) {
      if (made >= wanted) break;
      const holy = type === "minster" || type === "church" || type === "abbey";
      const size = (plan.sizes[0] + random() * (plan.sizes[1] - plan.sizes[0])) * (type === "minster" && !isCity ? 0.72 : 1);
      const landmark: Landmark = {
        p: spot.p, type, variant: (first + made) % plan.variants, size, flip: random() < 0.5 ? 1 : -1,
        // Churches look east; everything else follows its streets.
        angle: holy ? (random() - 0.5) * 0.55 : spot.angle + Math.floor(random() * 4) * (Math.PI / 2),
        halfWidth: plan.halfWidth * size, halfDepth: plan.halfDepth * size,
        paved: type === "granary" || type === "barracks" || type === "guildhall"
          || (type === "church" && (spot.kind === "docks" || spot.kind === "market" || random() < 0.35)),
      };
      const reach = Math.max(landmark.halfWidth, landmark.halfDepth);
      if (room(...spot.p) < reach * (type === "minster" ? 0.8 : 0.6)) continue;
      if (placed.some((other) => Math.hypot(other.p[0] - spot.p[0], other.p[1] - spot.p[1])
        < reach + Math.max(other.halfWidth, other.halfDepth) + (other.type === type ? 70 : 35))) continue;
      if (input.streets.some((q) => plotGap(landmark, ...q) < 9)) continue;
      placed.push(landmark);
      made++;
    }
  }
  return placed;
}

/** Draws one landmark; `tree` plants one in its garden, whose crown stays where `free` is true. */
export function drawLandmark(
  landmark: Landmark, pen: TownPen, random: () => number,
  tree: (x: number, y: number, r: number, free: (x: number, y: number) => boolean) => void,
): void {
  const { p, type, variant, size: s, flip, angle } = landmark;
  const at = (u: number, v: number): Point => [
    p[0] + s * (u * Math.cos(angle) - v * flip * Math.sin(angle)), p[1] + s * (u * Math.sin(angle) + v * flip * Math.cos(angle)),
  ];
  const roof = (u: number, v: number, w: number, d: number, tint: RoofTint) => pen.roof(...at(u, v), angle, w * s, d * s, tint);
  /** Radius to the middle of a side, as a square tower is measured. */
  const spire = (u: number, v: number, r: number, tint: RoofTint, sides = 4) =>
    pen.spire(...at(u, v), angle, (r * s) / Math.cos(Math.PI / sides), tint, sides);
  const tower = (u: number, v: number, r: number) => pen.tower(...at(u, v), r * s);
  /** Ground the buildings cover, where no tree grows: all of it, unless the plan has a garden. */
  let covered: (u: number, v: number) => boolean = () => true;

  if (type === "minster") {
    const lead: RoofTint = random() < 0.5 ? "lead" : "slate";
    // Aisles below, then the high roofs; the choir ends in a ring of chapels.
    for (const a of [-1.1, -0.4, 0.4, 1.1]) spire(27 + 8 * Math.cos(a), 9 * Math.sin(a), 3, lead, 8);
    spire(27, 0, 8.4, lead, 10);
    for (const v of [-7.6, 7.6]) roof(-1, v, 27, 3, lead);
    if (variant === 0) {
      roof(0, 0, 29, 5.2, lead);
      roof(8, 0, 5.4, 19, lead);
      spire(8, 0, 6, lead);
      for (const v of [-8, 8]) spire(-30, v, 5.2, lead);
    } else {
      roof(0, 0, 29, 5.2, lead);
      roof(14, 0, 4.6, 16, lead);
      roof(1, 0, 4.6, 18, lead);
      spire(-31, 0, 8.2, lead);
      spire(7.5, 0, 4.2, lead, 8);
    }
    roof(17, 21, 5, 3, "tile");
    spire(27, 21, 5.6, lead, 8);
    covered = (u, v) => Math.abs(v) < 21 && Math.abs(u) < 40;
  } else if (type === "abbey") {
    const tint: RoofTint = random() < 0.5 ? "slate" : "tile";
    // A church along one side of a cloister, the houses round the others.
    if (variant === 0) {
      spire(23, -17, 4.4, "slate", 8);
      roof(0, -17, 23, 5, "slate");
      roof(9, -17, 4.4, 11.5, "slate");
      spire(9, -17, 4.6, "slate");
    } else if (variant === 1) {
      roof(-2, -18, 26, 4.6, "slate");
      roof(-2, -11.4, 20, 2.2, "slate");
      spire(4, -18, 3, "slate", 8);
    } else {
      roof(3, -17, 20, 6, "slate");
      spire(-21, -17, 6, "slate");
    }
    roof(-15, 6, 4, 13, tint);
    roof(13, 6, 4, 13, tint);
    roof(-1, 16, 18, 4, tint);
    if (variant !== 1) roof(25, 19, 8, 4, "tile");
    const [a, b, c, d] = [at(-10, -5), at(8, -5), at(8, 11), at(-10, 11)];
    const garth = `M${[a, b, c, d].map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join("L")}Z`;
    pen.fill(garth, "#b3ad79");
    pen.stroke(garth, "#241b13", 0.9);
    const [gx, gy] = at(-1, 3);
    tree(gx, gy, 3.2 * s, (x, y) => Math.hypot(x - gx, y - gy) < 7 * s);
    covered = (u, v) => Math.abs(u) < 25 && Math.abs(v) < 24;
  } else if (type === "church") {
    const tint = (["slate", "tile", "lead"] as const)[Math.floor(random() * 3)];
    if (variant === 0) {
      // Nave, chancel, west tower.
      roof(14, 0, 6, 3.4, tint);
      roof(0, 0, 11, 5, tint);
      spire(-14, 0, 4.4, tint);
    } else if (variant === 1) {
      // Cross-shaped, the tower over the crossing.
      roof(-1, 0, 17, 4.6, tint);
      roof(4, 0, 4.2, 11, tint);
      spire(4, 0, 4.8, tint);
    } else if (variant === 2) {
      // Wide hall with aisles and a tower on one corner.
      spire(15, 0, 4.6, tint, 8);
      for (const v of [-6.8, 6.8]) roof(0, v, 14, 2.6, tint);
      roof(0, 0, 15, 4.6, tint);
      tower(-14, -9, 4.4);
    } else if (variant === 3) {
      // Round, like those the pilgrims built.
      roof(11, 0, 8, 3.8, tint);
      spire(-3, 0, 10, tint, 12);
      spire(-3, 0, 4, tint, 12);
    } else if (variant === 4) {
      // A small chapel with a bell turret.
      roof(0, 0, 10, 4.6, tint);
      spire(-7.5, 0, 2.4, "slate");
      roof(3, 7, 3.4, 3, "tile");
    } else {
      // Two naves side by side.
      roof(1, -4.2, 14, 4.2, tint);
      roof(3, 4.2, 12, 4.2, tint);
      spire(-15, -4.2, 4.6, tint, 8);
    }
    covered = (u, v) => Math.abs(u) < 20 && Math.abs(v) < 12;
  } else if (type === "manor") {
    if (variant === 0) {
      // Open court.
      roof(0, -8, 14, 4.8, "tile");
      roof(-11, 1, 4.2, 9, "tile");
      roof(11, 1, 4.2, 9, "tile");
    } else if (variant === 1) {
      // Four wings round a yard.
      roof(-13, 0, 4, 13, "slate");
      roof(13, 0, 4, 13, "slate");
      roof(0, -11, 15, 4.2, "slate");
      roof(0, 11, 15, 3.6, "tile");
    } else if (variant === 2) {
      // An angle with a stair tower.
      roof(3, -8, 14, 4.8, "tile");
      roof(-8, 3, 4.6, 12, "tile");
      tower(-8, -8, 5.4);
      roof(11, 12, 6, 3, "straw");
    } else if (variant === 3) {
      // Hall between two cross wings.
      roof(0, 0, 13, 4.4, "slate");
      roof(-13, 0, 4.4, 11, "slate");
      roof(13, 0, 4.4, 11, "slate");
    } else {
      // Long house and its barns.
      roof(0, -9, 17, 5, "tile");
      spire(0, -9, 3, "slate", 8);
      roof(-14, 9, 6, 3.6, "straw");
      roof(8, 11, 9, 3.4, "straw");
    }
    covered = (u, v) => Math.abs(u) < 20 && Math.abs(v) < 16;
  } else if (type === "guildhall") {
    if (variant === 0) {
      roof(0, 0, 15, 7, "tile");
      tower(15, 0, 4.6);
    } else if (variant === 1) {
      roof(0, -4, 17, 5, "slate");
      roof(0, 5, 5, 6, "slate");
      spire(0, -4, 3.6, "slate", 8);
    } else {
      roof(0, -5, 15, 4.6, "tile");
      roof(0, 4.4, 15, 4.6, "tile");
      spire(-17, 0, 4.2, "slate");
    }
  } else if (type === "granary") {
    if (variant === 0) {
      for (const v of [-9, 0, 9]) roof(-3, v, 9, 3.6, "straw");
      for (const v of [-9, 0, 9]) tower(12, v, 3.6);
    } else {
      roof(0, -8, 16, 5, "straw");
      roof(-11, 7, 4.6, 8, "straw");
      roof(9, 8, 6, 4, "tile");
    }
  } else if (variant === 0) {
    roof(-9, 0, 4.6, 12, "slate");
    roof(6, -9, 9, 4, "tile");
    roof(6, 9, 9, 4, "tile");
  } else {
    for (const u of [-11, 0, 11]) roof(u, -2, 3.8, 11, "tile");
    roof(0, 13, 13, 2.8, "slate");
  }

  if (landmark.paved) return;
  for (let i = 0; i < 12; i++) {
    const [u, v] = [(random() * 2 - 1) * (landmark.halfWidth / s - 5), (random() * 2 - 1) * (landmark.halfDepth / s - 5)];
    if (!covered(u, v)) {
      tree(...at(u, v), 3 + random() * 2, (x, y) => {
        const [dx, dy] = [(x - p[0]) / s, (y - p[1]) / s];
        return !covered(dx * Math.cos(angle) + dy * Math.sin(angle), (dy * Math.cos(angle) - dx * Math.sin(angle)) * flip);
      });
    }
  }
}
