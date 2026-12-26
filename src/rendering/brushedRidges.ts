/** Hill ink: crests become brush strokes that darken with the slope. */
import { clamp01, hash01, sampleScalarField } from "./cartographicStrokeRenderer";
import type { MountainStrokePath } from "./mountainPatternRenderer";

type Point = { x: number; y: number };

/** Long strokes that keep a mountain range together on a region map; small dabs for the mountains of a town map; none for its hills, which have pen work of their own (see hillPenwork). */
export type RidgeBrush = "dabs" | "strokes" | "none";

/** The camera thins a stroke over this length at both its ends; shorter ones start heavier to keep their body. */
const TAPER = 14;

/** Slopes in degrees where the ink starts to turn into brush strokes, and where it is all brush. */
const BRUSH_FROM_DEG = 13;
const BRUSH_FULL_DEG = 33;

/** Strokes keep their size on the page, whatever the terrain's resolution. */
const strokeScale = (width: number): number => width / 2048;

/** Width of a stroke of this length (in stroke units) that still shows its body between the thinned ends. */
const bodied = (length: number): number => Math.min(4, Math.max(1, (TAPER * 1.3) / length));

function steepnessField(slopeDeg: Float32Array, width: number, height: number): (x: number, y: number) => number {
  return (x, y) => {
    const t = clamp01((sampleScalarField(slopeDeg, width, height, x, y) - BRUSH_FROM_DEG) / (BRUSH_FULL_DEG - BRUSH_FROM_DEG));
    return t * t * (3 - 2 * t);
  };
}

/** Breaks each crest into strokes, pale on a gentle hill, darker where it is steep. */
export function brushRidges(
  paths: readonly MountainStrokePath[], slopeDeg: Float32Array, width: number, height: number, brush: RidgeBrush = "strokes",
): MountainStrokePath[] {
  if (brush === "none") return [];
  const running = brush === "strokes";
  const scale = strokeScale(width);
  const steepness = steepnessField(slopeDeg, width, height);
  const result: MountainStrokePath[] = [];
  for (const path of paths) {
    const { points } = path;
    if (points.length < 2) continue;
    const reach = [0];
    for (let i = 1; i < points.length; i++) reach.push(reach[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y));
    const total = reach[reach.length - 1];
    const at = (distance: number): Point => {
      let i = 1;
      while (i < points.length - 1 && reach[i] < distance) i++;
      const t = Math.max(0, Math.min(1, (distance - reach[i - 1]) / (reach[i] - reach[i - 1] || 1)));
      return { x: points[i - 1].x + (points[i].x - points[i - 1].x) * t, y: points[i - 1].y + (points[i].y - points[i - 1].y) * t };
    };
    let draw = 0;
    const random = () => hash01(path.key, 7001 + draw++);
    const add = (stroke: Point[], length: number, weight: number, tone: number) => {
      result.push({
        ...path, key: Math.floor(random() * 0x7fffffff), points: stroke,
        width: path.width * weight * bodied(length), opacity: path.opacity * tone,
      });
    };
    let from = random() * 4 * scale;
    while (from < total) {
      const roll = random();
      const length = (running ? (roll < 0.7 ? 18 + random() * 26 : 7 + random() * 8) : roll < 0.45 ? 6 + random() * 7 : roll < 0.85 ? 2.5 + random() * 3 : 1.5) * scale;
      const to = Math.min(total, from + length);
      const along = at(Math.min(total, from + scale * 2));
      const back = at(Math.max(0, from - scale * 2));
      const long = Math.hypot(along.x - back.x, along.y - back.y) || 1;
      const nx = -(along.y - back.y) / long;
      const ny = (along.x - back.x) / long;
      const crestAt = at(from);
      const steep = Math.max(steepness(crestAt.x + nx * 4 * scale, crestAt.y + ny * 4 * scale),
        steepness(crestAt.x - nx * 4 * scale, crestAt.y - ny * 4 * scale));
      const shift = (random() - 0.5) * 1.3 * scale;
      const steps = Math.max(2, Math.ceil((to - from) / (2.5 * scale)));
      const dab = Array.from({ length: steps + 1 }, (_, i) => {
        const p = at(from + ((to - from) * i) / steps);
        return { x: p.x + nx * shift, y: p.y + ny * shift };
      });
      add(dab, Math.max(1, (to - from) / scale), (running ? 0.62 + 0.3 * steep : 0.4 + 0.35 * steep) * (0.8 + 0.4 * random()), 0.5 + 0.4 * steep);
      if (to >= total) break;
      from = to + (running ? -4 + random() * random() * (9 - 5 * steep) : 1.2 + random() * random() * (12 - 7 * steep)) * scale;
    }
  }
  return result;
}
