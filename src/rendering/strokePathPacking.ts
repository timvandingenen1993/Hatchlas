/**
 * Stroke paths as flat arrays. An export tile carries tens of thousands of
 * path points; sending them to a worker as objects costs far more than
 * mapping them, while a typed array is handed over without a copy.
 */
import type { MountainStrokePath } from "./mountainPatternRenderer";

export interface PackedStrokePaths {
  strokes: Array<Omit<MountainStrokePath, "points">>;
  /** Index of each path's first point, and the point count at the end. */
  starts: Uint32Array;
  /** x and y of every point. */
  points: Float64Array;
}

/** Packs `paths` mapped to output = input × scale − origin. */
export function packStrokePaths(
  paths: readonly MountainStrokePath[],
  scaleX: number,
  scaleY: number,
  x: number,
  y: number,
  widthScale: number,
): PackedStrokePaths {
  const starts = new Uint32Array(paths.length + 1);
  paths.forEach((path, index) => { starts[index + 1] = starts[index] + path.points.length; });
  const points = new Float64Array(starts[paths.length] * 2);
  let offset = 0;
  const strokes = paths.map(({ points: source, ...stroke }) => {
    for (const point of source) {
      points[offset++] = point.x * scaleX - x;
      points[offset++] = point.y * scaleY - y;
    }
    return { ...stroke, width: stroke.width * widthScale };
  });
  return { strokes, starts, points };
}

export function unpackStrokePaths({ strokes, starts, points }: PackedStrokePaths): MountainStrokePath[] {
  return strokes.map((stroke, index) => ({
    ...stroke,
    points: Array.from({ length: starts[index + 1] - starts[index] }, (_, point) => {
      const offset = (starts[index] + point) * 2;
      return { x: points[offset], y: points[offset + 1] };
    }),
  }));
}
