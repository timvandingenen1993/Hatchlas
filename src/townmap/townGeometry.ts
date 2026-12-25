/** Geometry used by the town layout: seeded noise, scalar fields, polygons and contours. Units are metres. */

export type Point = [number, number];
/** Polygon corner; `tag` names the cut that made the edge starting here. */
export interface Corner { p: Point; tag: number | string }
export interface Contour { points: Point[]; closed: boolean }

export function createRandom(seed: number): () => number {
  let state = (Math.imul(seed, 7919) + 17) | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Value noise in -1..1, different for every seed. */
export function createNoise(seed: number): (x: number, y: number, k: number) => number {
  const hash = (x: number, y: number, k: number) => {
    let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(k + seed, 2246822519);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 2147483648 - 1;
  };
  return (x, y, k) => {
    const i = Math.floor(x);
    const j = Math.floor(y);
    let u = x - i;
    let v = y - j;
    u = u * u * (3 - 2 * u);
    v = v * v * (3 - 2 * v);
    const a = hash(i, j, k);
    const b = hash(i + 1, j, k);
    const c = hash(i, j + 1, k);
    const d = hash(i + 1, j + 1, k);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  };
}

export function segmentDistance(x: number, y: number, a: Point, b: Point): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  let t = ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy || 1);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy);
}

export function insidePolygon(polygon: readonly Point[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function polygonArea(polygon: readonly Point[]): number {
  let sum = 0;
  for (let i = 0; i < polygon.length; i++) {
    const p = polygon[i];
    const q = polygon[(i + 1) % polygon.length];
    sum += p[0] * q[1] - p[1] * q[0];
  }
  return Math.abs(sum / 2);
}

export function centroid(points: readonly Point[]): Point {
  return [
    points.reduce((sum, p) => sum + p[0], 0) / points.length,
    points.reduce((sum, p) => sum + p[1], 0) / points.length,
  ];
}

export const pathLength = (points: readonly Point[]): number =>
  points.reduce((sum, p, i) => i ? sum + Math.hypot(p[0] - points[i - 1][0], p[1] - points[i - 1][1]) : 0, 0);

/** Drops points closer than `tolerance` to the line through their neighbours. */
export function simplify(points: Point[], tolerance: number): Point[] {
  if (points.length < 3) return points;
  let worst = 0;
  let at = 0;
  const last = points[points.length - 1];
  for (let i = 1; i < points.length - 1; i++) {
    const d = segmentDistance(points[i][0], points[i][1], points[0], last);
    if (d > worst) { worst = d; at = i; }
  }
  return worst > tolerance
    ? [...simplify(points.slice(0, at + 1), tolerance).slice(0, -1), ...simplify(points.slice(at), tolerance)]
    : [points[0], last];
}

/** Simplifies a closed ring; returns its corners without repeating the first. */
export function simplifyRing(ring: Point[], tolerance: number): Point[] {
  const start = ring[0];
  let far = 0;
  let reach = 0;
  ring.forEach((p, i) => {
    const d = Math.hypot(p[0] - start[0], p[1] - start[1]);
    if (d > reach) { reach = d; far = i; }
  });
  return [
    ...simplify(ring.slice(0, far + 1), tolerance).slice(0, -1),
    ...simplify([...ring.slice(far), start], tolerance).slice(0, -1),
  ];
}

/** Points along a line no further apart than `step`. */
export function densify(points: readonly Point[], step: number): Point[] {
  const result: Point[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const n = Math.max(1, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
    for (let k = 0; k < n; k++) result.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  }
  if (points.length > 0) result.push(points[points.length - 1]);
  return result;
}

/** Keeps the part of a convex polygon where p·n <= c. */
export function clipPolygon(polygon: Corner[], n: Point, c: number, tag: number | string): Corner[] {
  const result: Corner[] = [];
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[(i + 1) % polygon.length];
    const da = a.p[0] * n[0] + a.p[1] * n[1] - c;
    const db = b.p[0] * n[0] + b.p[1] * n[1] - c;
    const cut = (): Point => {
      const t = da / (da - db);
      return [a.p[0] + (b.p[0] - a.p[0]) * t, a.p[1] + (b.p[1] - a.p[1]) * t];
    };
    if (da <= 0) {
      result.push(a);
      if (db > 0) result.push({ p: cut(), tag });
    } else if (db <= 0) result.push({ p: cut(), tag: a.tag });
  }
  return result;
}

export function voronoiCells(seeds: readonly Point[], box: Corner[]): Corner[][] {
  return seeds.map((s, i) => {
    let cell = box;
    seeds.forEach((q, j) => {
      if (j === i || cell.length === 0) return;
      cell = clipPolygon(cell, [q[0] - s[0], q[1] - s[1]],
        (q[0] ** 2 + q[1] ** 2 - s[0] ** 2 - s[1] ** 2) / 2, j);
    });
    return cell;
  });
}

/** Regular grid of samples over a window of the map. */
export class Field {
  readonly x0: number;
  readonly y0: number;
  readonly step: number;
  readonly width: number;
  readonly height: number;
  readonly data: Float32Array;

  constructor(x0: number, y0: number, step: number, width: number, height: number) {
    this.x0 = x0;
    this.y0 = y0;
    this.step = step;
    this.width = width;
    this.height = height;
    this.data = new Float32Array(width * height);
  }

  /** New field on the same grid. */
  map(value: (x: number, y: number, index: number) => number): Field {
    const result = new Field(this.x0, this.y0, this.step, this.width, this.height);
    for (let j = 0, k = 0; j < this.height; j++) {
      for (let i = 0; i < this.width; i++, k++) {
        result.data[k] = value(this.x0 + i * this.step, this.y0 + j * this.step, k);
      }
    }
    return result;
  }

  at(x: number, y: number): number {
    const u = Math.max(0, Math.min(this.width - 1.001, (x - this.x0) / this.step));
    const v = Math.max(0, Math.min(this.height - 1.001, (y - this.y0) / this.step));
    const i = Math.floor(u);
    const j = Math.floor(v);
    const a = u - i;
    const b = v - j;
    const k = j * this.width + i;
    const d = this.data;
    return (d[k] * (1 - a) + d[k + 1] * a) * (1 - b)
      + (d[k + this.width] * (1 - a) + d[k + this.width + 1] * a) * b;
  }

  /** Lowers samples to their distance from the line (minus `inset`), up to `reach` away. */
  stampLine(points: readonly Point[], inset: number, reach: number): void {
    const { x0, y0, step, width, height, data } = this;
    const r = reach + inset;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      const left = Math.max(0, Math.floor((Math.min(a[0], b[0]) - r - x0) / step));
      const right = Math.min(width - 1, (Math.max(a[0], b[0]) + r - x0) / step);
      const top = Math.max(0, Math.floor((Math.min(a[1], b[1]) - r - y0) / step));
      const bottom = Math.min(height - 1, (Math.max(a[1], b[1]) + r - y0) / step);
      for (let y = top; y <= bottom; y++) {
        for (let x = left; x <= right; x++) {
          const k = y * width + x;
          const d = segmentDistance(x0 + x * step, y0 + y * step, a, b) - inset;
          if (d < data[k]) data[k] = d;
        }
      }
    }
  }

  blurred(radius: number): Field {
    const result = new Field(this.x0, this.y0, this.step, this.width, this.height);
    const middle = new Float32Array(this.data.length);
    const pass = (from: Float32Array, to: Float32Array, n: number, lines: number, along: number, across: number) => {
      for (let line = 0; line < lines; line++) {
        const at = (k: number) => from[line * across + Math.max(0, Math.min(n - 1, k)) * along];
        let sum = 0;
        for (let k = -radius; k <= radius; k++) sum += at(k);
        for (let k = 0; k < n; k++) {
          to[line * across + k * along] = sum / (2 * radius + 1);
          sum += at(k + radius + 1) - at(k - radius);
        }
      }
    };
    pass(this.data, middle, this.width, this.height, 1, this.width);
    pass(middle, result.data, this.height, this.width, this.width, 1);
    return result;
  }
}

function squaredDistances(inside: (index: number) => boolean, width: number, height: number): Float32Array {
  const far = 1e12;
  const grid = new Float32Array(width * height);
  for (let k = 0; k < grid.length; k++) grid[k] = inside(k) ? 0 : far;
  const longest = Math.max(width, height);
  const f = new Float64Array(longest);
  const v = new Int32Array(longest);
  const z = new Float64Array(longest + 1);
  const line = (start: number, along: number, n: number) => {
    for (let q = 0; q < n; q++) f[q] = grid[start + q * along];
    let k = 0;
    v[0] = 0;
    z[0] = -Infinity;
    z[1] = Infinity;
    for (let q = 1; q < n; q++) {
      let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) {
        k--;
        s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = Infinity;
    }
    k = 0;
    for (let q = 0; q < n; q++) {
      while (z[k + 1] < q) k++;
      grid[start + q * along] = Math.min(far, (q - v[k]) ** 2 + f[v[k]]);
    }
  };
  for (let x = 0; x < width; x++) line(x, width, height);
  for (let y = 0; y < height; y++) line(y * width, 1, width);
  return grid;
}

/** Distance to the edge of a mask: positive where `inside` is true. */
export function signedDistance(grid: Field, inside: (index: number) => boolean): Field {
  const { width, height, step } = grid;
  const toInside = squaredDistances(inside, width, height);
  const toOutside = squaredDistances((k) => !inside(k), width, height);
  return grid.map((_x, _y, k) => {
    const d = inside(k) ? Math.sqrt(toOutside[k]) - 0.5 : 0.5 - Math.sqrt(toInside[k]);
    return Math.max(-5000, Math.min(5000, d * step));
  });
}

/** Lines where the field crosses `level`; the higher side is always on the same hand. */
export function contours(field: Field, level: number): Contour[] {
  const { width, height, data, step, x0, y0 } = field;
  const next = new Map<number, number>();
  const position = new Map<number, Point>();
  const crossing = (i: number, j: number, vertical: boolean) => {
    const a = j * width + i;
    const key = a * 2 + (vertical ? 1 : 0);
    if (!position.has(key)) {
      const b = vertical ? a + width : a + 1;
      const t = (level - data[a]) / (data[b] - data[a] || 1e-6);
      position.set(key, [x0 + (i + (vertical ? 0 : t)) * step, y0 + (j + (vertical ? t : 0)) * step]);
    }
    return key;
  };
  for (let j = 0; j < height - 1; j++) {
    for (let i = 0; i < width - 1; i++) {
      const k = j * width + i;
      const corners = (data[k] > level ? 8 : 0) | (data[k + 1] > level ? 4 : 0)
        | (data[k + width + 1] > level ? 2 : 0) | (data[k + width] > level ? 1 : 0);
      if (corners === 0 || corners === 15) continue;
      const top = () => crossing(i, j, false);
      const bottom = () => crossing(i, j + 1, false);
      const left = () => crossing(i, j, true);
      const right = () => crossing(i + 1, j, true);
      switch (corners) {
        case 1: next.set(left(), bottom()); break;
        case 2: next.set(bottom(), right()); break;
        case 3: next.set(left(), right()); break;
        case 4: next.set(right(), top()); break;
        case 5: next.set(left(), top()); next.set(right(), bottom()); break;
        case 6: next.set(bottom(), top()); break;
        case 7: next.set(left(), top()); break;
        case 8: next.set(top(), left()); break;
        case 9: next.set(top(), bottom()); break;
        case 10: next.set(top(), right()); next.set(bottom(), left()); break;
        case 11: next.set(top(), right()); break;
        case 12: next.set(right(), left()); break;
        case 13: next.set(right(), bottom()); break;
        case 14: next.set(bottom(), left()); break;
      }
    }
  }
  const entered = new Set(next.values());
  const lines: Contour[] = [];
  const walk = (start: number) => {
    const keys = [start];
    let key = next.get(start);
    next.delete(start);
    while (key !== undefined && key !== start) {
      keys.push(key);
      const following = next.get(key);
      next.delete(key);
      key = following;
    }
    lines.push({ points: keys.map((k) => position.get(k)!), closed: key === start });
  };
  for (const key of [...next.keys()]) if (!entered.has(key) && next.has(key)) walk(key);
  for (const key of [...next.keys()]) if (next.has(key)) walk(key);
  return lines;
}
