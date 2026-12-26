/**
 * Pen work on the lakes of a town map, after the sea: water that deepens in soft
 * steps, and long lines that follow the shore, dark and pale side by side, close
 * together beside the land and wider apart toward the open water.
 */
import type { GroundShape } from "../structures/types";
import { evenly, smoothed, taperedStroke } from "../rendering/hillPenwork";
import { contours, createNoise, createRandom, Field, type Point } from "./townGeometry";

const LINE_INK = "#285a73";
const LINE_LIGHT = "#e4f3f7";
const DEEP_WATER = "#4f91b1";
/** Where the water gets a step deeper, in pixels of the 2048 px map from the shore, and how much of the deep colour each step adds. */
const DEPTHS = [{ from: 24, alpha: 0.16 }, { from: 58, alpha: 0.17 }, { from: 120, alpha: 0.16 }];
/** Distance of the first line from the shore and to the second, in the same pixels; each gap is wider than the last. */
const FIRST_LINE = 4;
const LINE_GAP = 5;
const GAP_GROWTH = 1.14;
const WIDEST_GAP = 27;
/** The lines run out this far from the shore; beyond it only a few are left. */
const OPEN_WATER = 150;

/**
 * @param lake Distance to the shore in metres, positive on the lake.
 * @param water The same for lake and rivers together, so lines run on where a river comes in or leaves.
 * @param unit One pixel of the 2048 px map in metres, as in riverInk.
 */
export function lakeInk(lake: Field, water: Field, unit: number, seed: number): GroundShape[] {
  const random = createRandom(seed + 131);
  const noise = createNoise((seed + 131) & 0xffff);
  const deepest = lake.data.reduce((most, d) => Math.max(most, d), 0);
  if (deepest < FIRST_LINE * unit) return [];
  const blurred = (field: Field, reach: number) => {
    const radius = Math.max(1, Math.round((reach * unit) / field.step));
    return field.blurred(radius).blurred(radius);
  };

  const shapes: GroundShape[] = [];
  const basin = blurred(lake, 9);
  for (const { from, alpha } of DEPTHS) {
    // A rim of dry cells closes the outline along the edge of the map.
    const rimmed = new Field(basin.x0 - basin.step, basin.y0 - basin.step, basin.step, basin.width + 2, basin.height + 2).map((x, y) => {
      const [i, j] = [Math.round((x - basin.x0) / basin.step), Math.round((y - basin.y0) / basin.step)];
      if (i < 0 || j < 0 || i >= basin.width || j >= basin.height) return -1;
      const reach = (90 + from) * unit;
      return basin.data[j * basin.width + i] - from * unit * (1 + 0.7 * noise(x / reach, y / reach, 5));
    });
    const path = contours(rimmed, 0).filter(({ points }) => points.length > 24)
      .map(({ points }) => `M${points.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join("L")}Z`).join("");
    if (path !== "") shapes.push({ path, fill: DEEP_WATER, alpha, evenOdd: true });
  }

  const step = 2 * unit;
  const near = blurred(water, 1.5);
  const open = blurred(water, 12);
  const inks = { near: "", open: "", light: "" };
  let gap = LINE_GAP;
  for (let depth = FIRST_LINE; depth * unit < deepest; depth += gap, gap = Math.min(WIDEST_GAP, gap * GAP_GROWTH)) {
    // Far out the lines no longer copy every bend of the shore.
    const far = Math.min(1, depth / OPEN_WATER);
    const sway = 0.3 * gap * unit;
    const reach = (50 + 60 * far) * unit;
    const level = near.map((x, y, k) => near.data[k] + (open.data[k] - near.data[k]) * Math.min(1, far * 2.5) + sway * noise(x / reach, y / reach, 3));
    for (const { points, closed } of contours(level, depth * unit)) {
      const ring = closed ? [...points, points[0]] : points;
      let run: Point[] = [];
      for (const p of [...evenly(ring, step), null]) {
        if (p && lake.at(...p) > 2 * unit) { run.push(p); continue; }
        if (run.length > 12) {
          const line = smoothed(run, 6 + Math.round(70 * far));
          // One long stroke after another, now and then a pale one beside or in place of the dark.
          for (let i = Math.floor(random() * 20); i < line.length - 10;) {
            const length = Math.round((34 + 85 * random() + 45 * random() * random()) * (1 - 0.25 * far));
            const part = line.slice(i, i + length);
            const pale = random() < 0.3;
            const stroke = part.length > 9 ? taperedStroke(part, (pale ? 1.5 : 1.45 - 0.35 * far) * unit * (0.8 + 0.4 * random()), 0.25 + 0.5 * random()) : "";
            if (pale) inks.light += stroke; else if (far < 0.22) inks.near += stroke; else inks.open += stroke;
            i += length + Math.round((4 + 26 * random() ** 2) * (1 + 3.4 * far) + (depth > OPEN_WATER ? 60 * random() : 0));
          }
        }
        run = [];
      }
    }
  }
  shapes.push(
    { path: inks.light, fill: LINE_LIGHT, alpha: 0.75 },
    { path: inks.near, fill: LINE_INK, alpha: 0.72 },
    { path: inks.open, fill: LINE_INK, alpha: 0.64 },
  );
  return shapes.filter(({ path }) => path !== "");
}
