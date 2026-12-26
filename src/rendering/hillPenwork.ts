/**
 * The pen work of the open ground on a town map: the hatching of the region's
 * mountains, long strokes that run around a slope with a few down it, a line
 * along the crests and dune lines on the sand.
 * Every stroke is a filled outline in metres that tapers to a point, so it is
 * as sharp in the largest export as on screen.
 */
import type { GroundShape } from "../structures/types";
import { contours, type Field, type Point } from "../townmap/townGeometry";
import { createPen } from "../townmap/townPen";

type Noise = (x: number, y: number, k: number) => number;

const DUNE_INK = "#85633a";

/** Pens of the hills, from the studio's mountain linework; widths and density are times the usual. */
export interface HillPen {
  hatchColor: string;
  /** Opacity of the strokes around a slope and of those down it. */
  contourOpacity: number;
  downhillOpacity: number;
  density: number;
  thickness: number;
  ridgeColor: string;
  ridgeOpacity: number;
  ridgeThickness: number;
}

const DEFAULT_PEN: HillPen = {
  hatchColor: "#4e443b", contourOpacity: 0.9, downhillOpacity: 0.9, density: 1, thickness: 1,
  ridgeColor: "#3b3627", ridgeOpacity: 0.9, ridgeThickness: 1,
};

/** Slope, in degrees, where the hatching begins and where it is closest and darkest. */
const HATCH_FROM_DEG = 10;
const HATCH_FULL_DEG = 32;
/** Between fields only a clear slope is hatched. */
const HATCH_BUSY_DEG = 16;
/** Sand (see coastSand) from here on takes dune lines, less of it still takes the hatching of its slope. */
const BARE_SAND = 0.62;
/** Map width the pens below are cut for; larger maps take a wider pen and spacing. */
const PEN_MAP_M = 1350;

/** A pen stroke as an outline: swelling to its full width at `heavy` (0..1) of its length and drawn out to points. */
export function taperedStroke(points: readonly Point[], width: number, heavy: number): string {
  if (points.length < 2) return "";
  const left: string[] = [];
  const right: string[] = [];
  const last = points.length - 1;
  points.forEach((p, i) => {
    const a = points[Math.max(0, i - 1)];
    const b = points[Math.min(last, i + 1)];
    const long = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const t = i / last;
    const press = t < heavy ? 0.3 + 0.7 * Math.sin((t / heavy) * Math.PI / 2) : Math.cos(((t - heavy) / (1 - heavy)) * Math.PI / 2) ** 0.8;
    const half = Math.max(0.04, press) * width / 2;
    const nx = -(b[1] - a[1]) / long * half;
    const ny = (b[0] - a[0]) / long * half;
    left.push(`${(p[0] + nx).toFixed(2)} ${(p[1] + ny).toFixed(2)}`);
    right.push(`${(p[0] - nx).toFixed(2)} ${(p[1] - ny).toFixed(2)}`);
  });
  return `M${left.join("L")}L${right.reverse().join("L")}Z`;
}

/** Evens a traced line out; both ends stay. */
export function smoothed(points: readonly Point[], passes: number): Point[] {
  let line = points.slice();
  for (let pass = 0; pass < passes; pass++) {
    line = line.map((p, i): Point => (i === 0 || i === line.length - 1 ? p
      : [(line[i - 1][0] + 2 * p[0] + line[i + 1][0]) / 4, (line[i - 1][1] + 2 * p[1] + line[i + 1][1]) / 4]));
  }
  return line;
}

/** The same line with a point every `step` metres. */
export function evenly(points: readonly Point[], step: number): Point[] {
  const result: Point[] = [points[0]];
  let carry = 0;
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1], points[i]];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let at = step - carry;
    for (; at <= length; at += step) result.push([a[0] + (b[0] - a[0]) * at / length, a[1] + (b[1] - a[1]) * at / length]);
    carry = length - (at - step);
  }
  return result;
}

/**
 * The line as a hand draws it, with the pen lifted now and then: pieces of
 * uneven length and weight, each set down a little beside the last. Some
 * pieces are left out. `piece` and `gap` count points.
 */
function brokenStroke(line: readonly Point[], width: number, piece: number, gap: number, random: () => number): string {
  let path = "";
  let i = 0;
  while (i < line.length - 3) {
    const length = Math.max(4, Math.round(piece * (random() < 0.2 ? 0.5 + 0.25 * random() : 0.75 + 0.75 * random())));
    const end = line.length - i - length < 5 ? line.length : i + length;
    if (i === 0 || end === line.length || random() > 0.12) {
      const slip = (random() - 0.5) * 0.9 * width;
      const part = line.slice(i, end).map((p, k, all): Point => {
        const a = all[Math.max(0, k - 1)];
        const b = all[Math.min(all.length - 1, k + 1)];
        const long = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        return [p[0] - (b[1] - a[1]) / long * slip, p[1] + (b[0] - a[0]) / long * slip];
      });
      path += taperedStroke(part, width * (0.72 + 0.5 * random()), 0.2 + 0.6 * random());
    }
    i = end + Math.max(1, Math.round(gap * (0.5 + 1.3 * random() ** 2)));
  }
  return path;
}

const DX = [1, 1, 0, -1, -1, -1, 0, 1];
const DY = [0, 1, 1, 1, 0, -1, -1, -1];

/**
 * Lines along the crests of the ground, longest catchment of the upturned
 * ground first. `keep` tells where a crest is clear enough to be drawn.
 */
function crestLines(heights: Field, cellM: number, minAreaM2: number, keep: (x: number, y: number) => boolean): Point[][] {
  const width = Math.max(8, Math.floor((heights.width * heights.step) / cellM));
  const height = Math.max(8, Math.floor((heights.height * heights.step) / cellM));
  const z = new Float32Array(width * height);
  const place = (c: number): Point => [((c % width) + 0.5) * cellM, (Math.floor(c / width) + 0.5) * cellM];
  for (let c = 0; c < z.length; c++) z[c] = heights.at(...place(c));
  const up = new Int32Array(z.length).fill(-1);
  const area = new Float32Array(z.length).fill(cellM * cellM);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const c = y * width + x;
      let best = 1e-4;
      for (let d = 0; d < 8; d++) {
        const rise = (z[c + DX[d] + DY[d] * width] - z[c]) / Math.hypot(DX[d], DY[d]);
        if (rise > best) { best = rise; up[c] = c + DX[d] + DY[d] * width; }
      }
    }
  }
  const order = Uint32Array.from(z.keys()).sort((a, b) => z[a] - z[b]);
  for (const c of order) if (up[c] >= 0) area[up[c]] += area[c];
  const used = new Uint8Array(z.length);
  const lines: Point[][] = [];
  // From the low end of each crest, where nothing below it is large enough, up to a top or a drawn crest.
  const fed = new Uint8Array(z.length);
  for (let c = 0; c < z.length; c++) if (area[c] >= minAreaM2 && up[c] >= 0) fed[up[c]] = 1;
  for (const start of order) {
    if (area[start] < minAreaM2 || fed[start] || used[start]) continue;
    let run: Point[] = [];
    for (let c = start; c >= 0; c = up[c]) {
      const p = place(c);
      if (keep(...p)) run.push(p);
      else { if (run.length > 1) lines.push(run); run = []; }
      if (used[c]) break;
      used[c] = 1;
    }
    if (run.length > 1) lines.push(run);
  }
  return lines;
}

export interface PenworkGround {
  /** Heights in metres, lightly evened out. */
  heights: Field;
  /** Slope in degrees. */
  slope: Field;
  /** Distance to the sea in metres. */
  toSea: Field;
  /** Sand beside the sea, 0..1. */
  sand?: Float32Array;
  /** Open ground, where a stroke may lie. */
  free: (x: number, y: number) => boolean;
  /** Ground whose own drawing (streets, fields) a gentle slope's hatching would only clutter. */
  busy: (x: number, y: number) => boolean;
  noise: Noise;
  random: () => number;
  mapM: number;
  pen?: HillPen;
}

/** Places already drawn on, to keep strokes a chosen distance apart. */
class Spaced {
  private readonly cells = new Map<number, Point[]>();
  private readonly cell: number;
  constructor(cell: number) { this.cell = cell; }
  private key(x: number, y: number): number { return Math.floor(y / this.cell) * 65536 + Math.floor(x / this.cell); }
  add(points: readonly Point[]): void {
    for (const p of points) {
      const key = this.key(...p);
      const list = this.cells.get(key);
      if (list) list.push(p); else this.cells.set(key, [p]);
    }
  }
  /** Whether nothing lies within `apart`, which is at most one cell. */
  clear(x: number, y: number, apart: number): boolean {
    for (let j = -1; j <= 1; j++) {
      for (let i = -1; i <= 1; i++) {
        for (const p of this.cells.get(this.key(x + i * this.cell, y + j * this.cell)) ?? []) {
          if ((p[0] - x) ** 2 + (p[1] - y) ** 2 < apart * apart) return false;
        }
      }
    }
    return true;
  }
}

export function hillPenwork(shapes: GroundShape[], ground: PenworkGround): void {
  const { heights, slope, toSea, sand, free, busy, noise, random, mapM } = ground;
  const unit = mapM / PEN_MAP_M;
  const hillPen = ground.pen ?? DEFAULT_PEN;
  const pen = createPen(shapes);
  const { width, height, step } = heights;
  const sandAt = (x: number, y: number): number => {
    if (!sand) return 0;
    const i = Math.max(0, Math.min(width - 1, Math.round(x / step)));
    const j = Math.max(0, Math.min(height - 1, Math.round(y / step)));
    return sand[j * width + i];
  };
  const reach = 5;
  // The hatching follows the hill, not each gully in it, so its strokes sweep.
  const even = Math.max(1, Math.round(22 * unit / step));
  const hill = heights.blurred(even).blurred(even);
  const down = (x: number, y: number): Point => {
    const gx = hill.at(x + reach, y) - hill.at(x - reach, y);
    const gy = hill.at(x, y + reach) - hill.at(x, y - reach);
    const g = Math.hypot(gx, gy) || 1;
    return [-gx / g, -gy / g];
  };
  const open = (x: number, y: number) => x > 0 && y > 0 && x < mapM && y < mapM && free(x, y);

  // The light comes from the upper left: slopes turned away from it carry more ink.
  const shadeAt = (x: number, y: number): number => {
    const [dx, dy] = down(x, y);
    return Math.max(0, Math.min(1, 0.5 + 0.5 * (dx + dy) * 0.7071));
  };
  const strengthAt = (x: number, y: number): number => Math.max(0, Math.min(1,
    (slope.at(x, y) - (busy(x, y) ? HATCH_BUSY_DEG : HATCH_FROM_DEG)) / (HATCH_FULL_DEG - HATCH_FROM_DEG)));
  const hatched = (x: number, y: number) => open(x, y) && sandAt(x, y) < BARE_SAND && strengthAt(x, y) > 0;
  const seeds: Point[] = [];
  const mesh = 7 * unit;
  for (let y = mesh / 2; y < mapM; y += mesh) {
    for (let x = mesh / 2; x < mapM; x += mesh) seeds.push([x + (random() - 0.5) * mesh, y + (random() - 0.5) * mesh]);
  }
  for (let i = seeds.length - 1; i > 0; i--) {
    const k = Math.floor(random() * (i + 1));
    [seeds[i], seeds[k]] = [seeds[k], seeds[i]];
  }
  const tight = 1 / Math.sqrt(Math.max(0.15, hillPen.density));
  const pace = 2 * unit;

  // Around the slope: long strokes that keep their height, closer together the steeper it is.
  const around = ["", "", ""];
  const drawn = new Spaced(36 * unit * Math.max(1, tight));
  const apartAt = (x: number, y: number) => (33 - 16 * strengthAt(x, y) - 3 * shadeAt(x, y)) * unit * tight;
  for (const seed of seeds) {
    if (!hatched(...seed) || !drawn.clear(...seed, apartAt(...seed))) continue;
    const strength = strengthAt(...seed);
    // Open ground is left between the bundles, less of it on steep and shaded slopes.
    const gathered = noise(seed[0] / (105 * unit), seed[1] / (105 * unit), 141) + 0.5 * noise(seed[0] / (38 * unit), seed[1] / (38 * unit), 142);
    if (gathered < 0.3 - 0.85 * strength - 0.25 * shadeAt(...seed)) continue;
    const level = hill.at(...seed);
    const long = (50 + 130 * random() + 90 * strength) * unit;
    const trace = (side: number, length: number): Point[] => {
      const line: Point[] = [];
      let [x, y] = seed;
      let [hx, hy] = [0, 0];
      for (let gone = 0; gone < length; gone += pace) {
        const [dx, dy] = down(x, y);
        // Back onto the height it started at, so neighbours never cross.
        const off = Math.max(-1, Math.min(1, (hill.at(x, y) - level) / Math.max(0.08, Math.tan(slope.at(x, y) * Math.PI / 180)) / pace)) * 0.5;
        const [nx, ny] = [-dy * side + dx * off, dx * side + dy * off];
        // A sharp turn is the end of the face.
        if (gone > 0 && nx * hx + ny * hy < 0.7) break;
        [hx, hy] = [nx, ny];
        x += nx * pace;
        y += ny * pace;
        if (!hatched(x, y) || !drawn.clear(x, y, apartAt(x, y) * 0.62)) break;
        line.push([x, y]);
      }
      return line;
    };
    const ahead = long * (0.3 + 0.4 * random());
    const line = [...trace(-1, long - ahead).reverse(), seed, ...trace(1, ahead)];
    if (line.length * pace < 24 * unit) continue;
    drawn.add(line);
    const middle = line[line.length >> 1];
    const tone = 0.55 * strengthAt(...middle) + 0.45 * shadeAt(...middle);
    around[tone > 0.62 ? 2 : tone > 0.36 ? 1 : 0] += brokenStroke(smoothed(line, 3),
      (1.05 + 0.75 * strength) * unit * hillPen.thickness, 30, 2.4, random);
  }
  around.forEach((path, tone) => pen.fill(path, hillPen.hatchColor, { alpha: [0.21, 0.28, 0.35][tone] * hillPen.contourOpacity }));

  // Down the slope: a few long strokes in twos and threes across the others.
  let falling = "";
  const bundles = new Spaced(46 * unit * Math.max(1, tight));
  for (const seed of seeds) {
    if (!hatched(...seed)) continue;
    const strength = strengthAt(...seed);
    const shade = shadeAt(...seed);
    if (strength < 0.42 || noise(seed[0] / (80 * unit), seed[1] / (80 * unit), 144) < 0.25 - 0.5 * shade
      || !bundles.clear(...seed, 44 * unit * tight)) continue;
    const [dx, dy] = down(...seed);
    const count = 1 + Math.floor(random() * 3);
    for (let k = 0; k < count; k++) {
      const aside = (k - (count - 1) / 2) * (7 + 3 * random()) * unit;
      let [x, y] = [seed[0] - dy * aside, seed[1] + dx * aside];
      const long = (26 + 46 * random()) * unit * (0.7 + 0.5 * strength);
      const line: Point[] = [];
      for (let gone = 0; gone < long && hatched(x, y); gone += pace) {
        line.push([x, y]);
        const [ax, ay] = down(x, y);
        x += ax * pace;
        y += ay * pace;
      }
      if (line.length * pace < 16 * unit) continue;
      bundles.add(line);
      falling += brokenStroke(smoothed(line, 2), 1.1 * unit * hillPen.thickness, 20, 2.2, random);
    }
  }
  pen.fill(falling, hillPen.hatchColor, { alpha: 0.25 * hillPen.downhillOpacity });

  // Crests: one line, lifted more often than not.
  const broad = heights.blurred(Math.max(1, Math.round(26 * unit / step)));
  const crest = (x: number, y: number) => {
    if (!open(x, y) || sandAt(x, y) > BARE_SAND) return false;
    const [dx, dy] = down(x, y);
    const flank = Math.min(slope.at(x - dy * 16 * unit, y + dx * 16 * unit), slope.at(x + dy * 16 * unit, y - dx * 16 * unit));
    return heights.at(x, y) - broad.at(x, y) > 1.3 * unit && flank > 14;
  };
  let crests = "";
  const ridges = new Spaced(26 * unit);
  for (const traced of crestLines(heights, 4 * unit, 1500 * unit * unit, crest)) {
    // A side crest ends where it meets a drawn one.
    const whole = evenly(smoothed(traced, 14), 2 * unit);
    const meets = whole.findIndex((p) => !ridges.clear(...p, 24 * unit));
    const line = meets < 0 ? whole : whole.slice(0, meets);
    if (line.length < 40) continue;
    ridges.add(line);
    crests += brokenStroke(line, 1.45 * unit * hillPen.ridgeThickness, 32, 2.8, random);
  }
  pen.fill(crests, hillPen.ridgeColor, { alpha: 0.45 * hillPen.ridgeOpacity });

  // Dunes: low ridges in the sand that run with the shore, each with a few strokes down its lee.
  if (!sand) return;
  const ripple = toSea.map((x, y, k) => -toSea.data[k] + 5 * unit * noise(x / (46 * unit), y / (46 * unit), 151)).blurred(2);
  let dunes = "";
  [7, 13, 20].forEach((metres, row) => {
    for (const { points } of contours(ripple, metres * unit)) {
      if (points.length < 20) continue;
      const line = evenly(smoothed(points, 8), 2 * unit);
      let i = Math.floor(random() * 14);
      while (i < line.length - 8) {
        const length = 9 + Math.floor(random() * 17);
        const [x, y] = line[i];
        if (noise(x / (60 * unit), y / (60 * unit), 152 + row) < -0.15) { i += 8; continue; }
        const stroke: Point[] = [];
        for (let k = i; k < Math.min(line.length, i + length); k++) {
          if (!open(...line[k]) || sandAt(...line[k]) < BARE_SAND + 0.06) break;
          stroke.push(line[k]);
        }
        if (stroke.length > 7) {
          dunes += taperedStroke(stroke, 1.1 * unit, 0.4 + 0.2 * random());
          if (random() < 0.45) {
            for (let k = 3; k < stroke.length - 3; k += 2) {
              const [px, py] = stroke[k];
              const gx = ripple.at(px + 3, py) - ripple.at(px - 3, py);
              const gy = ripple.at(px, py + 3) - ripple.at(px, py - 3);
              const g = Math.hypot(gx, gy) || 1;
              const long = (3.2 + 2 * random()) * unit * Math.sin((k / stroke.length) * Math.PI);
              const tick: Point[] = [0, 0.34, 0.67, 1].map((t) => [px + (gx / g) * long * t, py + (gy / g) * long * t + 0.5 * unit * t * t]);
              dunes += taperedStroke(tick, 0.65 * unit, 0.2);
            }
          }
        }
        i += length + 4 + Math.floor(random() * 12);
      }
    }
  });
  pen.fill(dunes, DUNE_INK, { alpha: 0.72 });
}
