/**
 * What grows along the water of a town map. Where the water lies above the land
 * on the page, the bank's face is hidden behind its own edge; low stands mark
 * that edge, and flow lines of grass follow the shore between them.
 */
import { brushed, facesAway } from "../townmap/townCliffs";
import { contours, type Field, type Point } from "../townmap/townGeometry";
import type { TreesFromAbove } from "./forestInkStands";

/** How far from the water growth still follows it, in metres. */
export const SHORE_REACH_M = 50;

type Noise = (x: number, y: number, k: number) => number;

/** The way from the water to the land. */
function inland(shore: Field, x: number, y: number): Point {
  const gx = shore.at(x + 7, y) - shore.at(x - 7, y);
  const gy = shore.at(x, y + 7) - shore.at(x, y - 7);
  const g = Math.hypot(gx, gy) || 1;
  return [gx / g, gy / g];
}

/**
 * Coverage (0..1, edge at 0.5) of the stands along the shore. `shore` is the
 * distance to the water in metres. The bushes stand right on the edge, so their
 * crowns hang over the water. Woods (`wood` above 0) keep their own trees. The
 * built-up middle of `town` stays free.
 */
export function shoreStandCoverage(shore: Field, wood: Field, noise: Noise, town?: TreesFromAbove): Float32Array {
  const mapM = shore.width * shore.step;
  return shore.map((x, y, k) => {
    const away = shore.data[k];
    if (away < -5 || away > SHORE_REACH_M - 1 || wood.data[k] > -6) return 0;
    if (town && Math.hypot(x / mapM - town.u, y / mapM - town.v) < town.inner * 0.85) return 0;
    const hidden = facesAway(inland(shore, x, y)[1]);
    if (hidden <= 0) return 0;
    // A few patches of their own shape that happen to touch the water, never a band along it.
    const patch = 0.95 * noise(x / 62, y / 62, 111) + 0.3 * noise(x / 23, y / 23, 112) - 0.32 - (1 - hidden) * 0.6;
    const from = 0.5 - 2 * hidden;
    const inPatch = patch * 62 - Math.max(0, away - 18) * 0.7;
    return Math.max(0, Math.min(1, 0.5 + Math.min(away - from, inPatch, -6 - wood.data[k]) / 5));
  }).data;
}

/** Grass strokes that run with the shore, as filled outlines in metres. */
export function shoreFlowLines(
  shore: Field, free: (x: number, y: number) => boolean, noise: Noise, random: () => number, penWidth: number,
): string {
  let path = "";
  [6, 11, 17, 24].forEach((level, row) => {
    contours(shore, level).forEach(({ points }, index) => {
      let i = Math.floor(random() * 12);
      while (i < points.length - 4) {
        const [x, y] = points[i];
        const gathered = noise(x / 60, y / 60, 121) + 0.35 - row * 0.16;
        if (random() > gathered + 0.12 || !free(x, y)) { i += 3 + Math.floor(random() * 8); continue; }
        const length = 6 + Math.floor(random() * (12 + 10 * random()));
        const drift = (random() - 0.35) * 5;
        const stroke: Point[] = [];
        for (let n = 0; n <= length && i + n < points.length; n++) {
          const p = points[i + n];
          if (!free(...p)) break;
          const land = inland(shore, ...p);
          const off = drift * (n / length) ** 2 + 1.2 * noise(p[0] / 9, p[1] / 9, 122 + index % 3);
          stroke.push([p[0] + land[0] * off, p[1] + land[1] * off]);
        }
        if (stroke.length > 3) path += brushed(random() < 0.5 ? stroke : stroke.reverse(), penWidth * (0.7 + 0.6 * random()), random);
        i += length + 2 + Math.floor(random() * 14);
      }
    });
  });
  return path;
}
