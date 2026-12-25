/** Colours and strokes shared by everything drawn in a town, in metres. */
import type { GroundShape } from "../structures/types";
import { centroid, type Point } from "./townGeometry";

export const INK = "#241b13";
export const SHADOW = "#2b2115";
export const STONE = "#e4d8bd";
export const GARDEN = "#9bae66";
export const GARDEN_INK = "#55592f";
/** Roofs of the buildings drawn one by one: lit side, shaded side. */
const ROOF_TINTS = {
  slate: ["#878b92", "#62666d"], tile: ["#cf7a50", "#a4573a"], straw: ["#c9a465", "#a07f49"], lead: ["#9aa39b", "#737c75"],
} as const;
export type RoofTint = keyof typeof ROOF_TINTS;

export const f1 = (value: number) => value.toFixed(1);
export const line = (points: readonly Point[], close = false): string =>
  points.length < 2 ? "" : `M${points.map((p) => `${f1(p[0])} ${f1(p[1])}`).join("L")}${close ? "Z" : ""}`;
export const dot = (x: number, y: number, r: number): string =>
  `M${f1(x + r)} ${f1(y)}A${r.toFixed(2)} ${r.toFixed(2)} 0 1 1 ${f1(x - r)} ${f1(y)}A${r.toFixed(2)} ${r.toFixed(2)} 0 1 1 ${f1(x + r)} ${f1(y)}Z`;
export const box = (w: number, h: number): Point[] => [[-w, -h], [w, -h], [w, h], [-w, h]];

export type TownPen = ReturnType<typeof createPen>;

/** Draws into `shapes`; later strokes lie on top. */
export function createPen(shapes: GroundShape[]) {
  const stroke = (path: string, color: string, width: number, extra: { alpha?: number; cap?: "butt" | "square" } = {}) => {
    if (path) shapes.push({ path, stroke: color, width, ...extra });
  };
  const fill = (path: string, color: string, extra: { alpha?: number; evenOdd?: boolean } = {}) => {
    if (path) shapes.push({ path, fill: color, ...extra });
  };
  /** A round tower seen from above. */
  const tower = (x: number, y: number, r: number) => {
    fill(dot(x + 2, y + 2.6, r + 0.6), SHADOW, { alpha: 0.3 });
    fill(dot(x, y, r), STONE);
    stroke(dot(x, y, r), INK, 1.5);
    fill(dot(x, y, r * 0.45), "#b9a684");
  };
  /** A curtain wall with a tower every `gap` metres and at both ends. */
  const wall = (points: Point[], gap: number, width: number) => {
    stroke(line(points.map(([x, y]) => [x + 2.2, y + 3.2])), SHADOW, width, { alpha: 0.28 });
    stroke(line(points), INK, width);
    stroke(line(points), "#d3c4a3", width - 2.6);
    let since = gap;
    points.forEach((p, i) => {
      if (i > 0) since += Math.hypot(p[0] - points[i - 1][0], p[1] - points[i - 1][1]);
      if (since < gap && i < points.length - 1) return;
      tower(p[0], p[1], width * 0.95);
      since = 0;
    });
  };
  /** A flat-topped piece of stonework. */
  const shape = (x: number, y: number, scale: number, angle: number, points: readonly Point[], color: string = STONE) => {
    const place = (dx: number, dy: number) => line(points.map(([u, v]) => [
      x + dx + scale * (u * Math.cos(angle) - v * Math.sin(angle)), y + dy + scale * (u * Math.sin(angle) + v * Math.cos(angle)),
    ]), true);
    fill(place(2.4, 3.4), SHADOW, { alpha: 0.32 });
    fill(place(0, 0), color);
    stroke(place(0, 0), INK, 1.5);
  };
  /** A gabled roof, w and d to each side of its middle, its ridge along the longer way. */
  const roof = (x: number, y: number, angle: number, w: number, d: number, tint: RoofTint) => {
    const at = (u: number, v: number): Point => [x + u * Math.cos(angle) - v * Math.sin(angle), y + u * Math.sin(angle) + v * Math.cos(angle)];
    const along = w >= d;
    const corners = [at(-w, -d), at(w, -d), at(w, d), at(-w, d)];
    const half = along ? [at(-w, 0), at(w, 0), at(w, d), at(-w, d)] : [at(0, -d), at(w, -d), at(w, d), at(0, d)];
    const other = along ? [at(-w, 0), at(w, 0), at(w, -d), at(-w, -d)] : [at(0, -d), at(-w, -d), at(-w, d), at(0, d)];
    const sun = (points: Point[]) => { const c = centroid(points); return c[0] + c[1] * 1.2; };
    const [lit, dark] = sun(half) < sun(other) ? [half, other] : [other, half];
    fill(line(corners.map(([px, py]) => [px + 2.4, py + 3.2]), true), SHADOW, { alpha: 0.32 });
    fill(line(lit, true), ROOF_TINTS[tint][0]);
    fill(line(dark, true), ROOF_TINTS[tint][1]);
    stroke(line(corners, true), INK, 1.4);
    stroke(line(along ? [at(-w, 0), at(w, 0)] : [at(0, -d), at(0, d)]), INK, 0.8);
  };
  /** A pointed roof over a tower or apse with `sides` sides. */
  const spire = (x: number, y: number, angle: number, r: number, tint: RoofTint, sides = 4) => {
    const corner = (i: number): Point => {
      const a = angle + ((i + 0.5) / sides) * 2 * Math.PI;
      return [x + r * Math.cos(a), y + r * Math.sin(a)];
    };
    const corners = Array.from({ length: sides }, (_, i) => corner(i));
    let lit = "";
    let dark = "";
    let hips = "";
    corners.forEach((a, i) => {
      const b = corners[(i + 1) % sides];
      const facet = line([a, b, [x, y]], true);
      if ((a[0] + b[0]) / 2 - x + ((a[1] + b[1]) / 2 - y) * 1.2 < 0) lit += facet; else dark += facet;
      if (sides <= 8) hips += line([a, [x, y]]);
    });
    fill(line(corners.map(([px, py]) => [px + 2.2, py + 3]), true), SHADOW, { alpha: 0.32 });
    fill(lit, ROOF_TINTS[tint][0]);
    fill(dark, ROOF_TINTS[tint][1]);
    stroke(hips, INK, 0.6, { alpha: 0.7 });
    stroke(line(corners, true), INK, 1.4);
  };
  return { stroke, fill, tower, wall, shape, roof, spire };
}
