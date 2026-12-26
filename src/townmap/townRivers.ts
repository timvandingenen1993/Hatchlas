/**
 * Pen work on the rivers of a town map: banks of loose flow strokes that slip off
 * into the water, darker water along them, and long current lines that follow the river's own course.
 */
import { createNoise, createRandom, type Point } from "./townGeometry";
import type { GroundShape } from "../structures/types";
import type { RiverCourse } from "../terrain/mountainBaseDEM";

/** A river in metres, from source to mouth, with half its width at every point. */
export interface TownRiver {
  /** `open` rises from 0 to 1 where the river's current reaches out into a lake. */
  points: { p: Point; half: number; open?: number }[];
  areaKm2: number;
}

/**
 * The courses in metres. A river's ink ends where it opens into the sea; into a
 * lake it carries on for `intoLakeM`, if the course does.
 */
export function riversInMetres(
  courses: readonly RiverCourse[],
  mapSizeM: number,
  { width, height, isOcean, lakeDepthM }: { width: number; height: number; isOcean: Uint8Array; lakeDepthM?: Float32Array },
  intoLakeM = 0,
): TownRiver[] {
  const cellAt = (u: number, v: number): number => {
    const x = Math.max(0, Math.min(width - 1, Math.floor(u * width)));
    const y = Math.max(0, Math.min(height - 1, Math.floor(v * height)));
    return y * width + x;
  };
  const inLake = (k: number): boolean => lakeDepthM !== undefined && lakeDepthM[k] > 0;
  const inOpenWater = (u: number, v: number): boolean => {
    const k = cellAt(u, v);
    return isOcean[k] !== 0 || inLake(k);
  };
  const result: TownRiver[] = [];
  for (const { points, areaKm2 } of courses) {
    let run: TownRiver["points"] = [];
    /** The course from its point `i` out into the lake, widening as the banks fall away. */
    const outInto = (i: number, by: 1 | -1): TownRiver["points"] => {
      const reach: TownRiver["points"] = [];
      const { half } = run[by === 1 ? run.length - 2 : 1];
      let away = 0;
      for (let k = i; k >= 0 && k < points.length && away < intoLakeM; k += by) {
        const { u, v } = points[k];
        if (!inLake(cellAt(u, v))) break;
        const from = points[k - by];
        away += Math.hypot(u - from.u, v - from.v) * mapSizeM;
        const open = Math.min(1, away / intoLakeM);
        reach.push({ p: [u * mapSizeM, v * mapSizeM], half: half * (1 + 0.6 * open * open), open });
      }
      return by === 1 ? reach : reach.reverse();
    };
    let first = 0;
    const finish = (after: number) => {
      if (intoLakeM > 0 && run.length > 2) {
        // The reach takes the place of the one point in open water that was carried along.
        const [head, tail] = [first > 0 ? outInto(first - 1, -1) : [], after < points.length ? outInto(after, 1) : []];
        run = [...head, ...run.slice(head.length > 0 ? 1 : 0, tail.length > 0 ? -1 : undefined), ...tail];
      }
      if (run.length >= 2) result.push({ areaKm2, points: run });
      run = [];
    };
    for (let i = 0; i < points.length; i++) {
      const { u, v, radiusM } = points[i];
      if (!inOpenWater(u, v)) {
        // Carry one point from the open water just before an outlet so the ink meets the lake shore cleanly.
        if (run.length === 0) first = i;
        if (run.length === 0 && i > 0 && inOpenWater(points[i - 1].u, points[i - 1].v)) {
          const prev = points[i - 1];
          run.push({ p: [prev.u * mapSizeM, prev.v * mapSizeM], half: prev.radiusM });
        }
        run.push({ p: [u * mapSizeM, v * mapSizeM], half: radiusM });
      } else if (run.length > 0) {
        run.push({ p: [u * mapSizeM, v * mapSizeM], half: radiusM });
        finish(i);
      }
    }
    finish(points.length);
  }
  return result;
}

const BANK_INK = "#2c4654";
const BANK_WATER = "#5795b3";
/** The water close to a shore, bank shade included. */
const EDGE_WATER = "#84bdd3";
const CURRENT_INK = "#285a73";
const CURRENT_LIGHT = "#f3fbfc";

interface Station { x: number; y: number; nx: number; ny: number; half: number; open: number }

/** Even stations along the course, with the direction across it. */
function stationsOf(river: TownRiver, step: number): Station[] {
  const even: Omit<Station, "nx" | "ny">[] = [];
  let carry = 0;
  for (let i = 1; i < river.points.length; i++) {
    const a = river.points[i - 1];
    const b = river.points[i];
    const length = Math.hypot(b.p[0] - a.p[0], b.p[1] - a.p[1]);
    let at = carry;
    for (; at < length; at += step) {
      const t = at / length;
      even.push({
        x: a.p[0] + (b.p[0] - a.p[0]) * t, y: a.p[1] + (b.p[1] - a.p[1]) * t, half: a.half + (b.half - a.half) * t,
        open: (a.open ?? 0) + ((b.open ?? 0) - (a.open ?? 0)) * t,
      });
    }
    carry = at - length;
  }
  return even.map((s, i) => {
    const a = even[Math.max(0, i - 2)];
    const b = even[Math.min(even.length - 1, i + 2)];
    const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    return { ...s, nx: -(b.y - a.y) / length, ny: (b.x - a.x) / length };
  });
}

const pathOf = (points: readonly Point[], closed = false) =>
  points.length < 2 ? "" : `M${points.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join("L")}${closed ? "Z" : ""}`;

/**
 * @param unit One pixel of the 2048 px map in metres: pens keep the weight they
 * have on the region map, whatever the size of the town map.
 */
export function riverInk(rivers: readonly TownRiver[], unit: number, seed: number): GroundShape[] {
  const random = createRandom(seed + 77);
  const noise = createNoise((seed + 77) & 0xffff);
  const step = Math.max(2, unit * 2.5);
  const courses = [...rivers].sort((a, b) => b.areaKm2 - a.areaKm2).map((river) => stationsOf(river, step));

  // Water of the other rivers, to open the banks where two of them meet.
  const bin = 100;
  const bins = new Map<string, { x: number; y: number; half: number; course: number }[]>();
  courses.forEach((stations, course) => stations.forEach(({ x, y, half }) => {
    const key = `${Math.floor(x / bin)},${Math.floor(y / bin)}`;
    const list = bins.get(key);
    if (list) list.push({ x, y, half, course }); else bins.set(key, [{ x, y, half, course }]);
  }));
  const inOther = (x: number, y: number, course: number, largerOnly: boolean, margin: number) => {
    const bx = Math.floor(x / bin);
    const by = Math.floor(y / bin);
    for (let j = by - 1; j <= by + 1; j++) {
      for (let i = bx - 1; i <= bx + 1; i++) {
        for (const s of bins.get(`${i},${j}`) ?? []) {
          if (s.course === course || (largerOnly && s.course > course)) continue;
          if (Math.hypot(s.x - x, s.y - y) < s.half - margin) return true;
        }
      }
    }
    return false;
  };

  let shade = "";
  let deepShade = "";
  let bareEdge = "";
  let heavyBank = "";
  let current = "";
  let light = "";
  /** Shade along the banks fades over this far before a lake, where the banks end. */
  const fadeSteps = Math.round((34 * unit) / step);
  const across = (s: Station, offset: number): Point => [s.x + s.nx * offset, s.y + s.ny * offset];

  /** A pen stroke that swells and thins again, `width` metres at its fullest. */
  const sliver = (points: readonly Point[], width: number): string => {
    if (points.length < 3) return "";
    const left: Point[] = [];
    const right: Point[] = [];
    points.forEach(([x, y], i) => {
      const a = points[Math.max(0, i - 1)];
      const b = points[Math.min(points.length - 1, i + 1)];
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      const swell = (width / 2) * (0.12 + 0.88 * Math.max(0, Math.sin(Math.PI * i / (points.length - 1))) ** 0.7);
      left.push([x - (b[1] - a[1]) / length * swell, y + (b[0] - a[0]) / length * swell]);
      right.push([x + (b[1] - a[1]) / length * swell, y - (b[0] - a[0]) / length * swell]);
    });
    return pathOf([...left, ...right.reverse()], true);
  };

  courses.forEach((stations, course) => {
    if (stations.length < 4) return;
    const widest = stations.reduce((most, s) => Math.max(most, s.half), 0);
    const firstBank = stations.findIndex((s) => s.open === 0);
    const lastBank = stations.findLastIndex((s) => s.open === 0);
    const ends = [stations[0].open > 0, stations[stations.length - 1].open > 0];
    const position = new Map(stations.map((s, i) => [s, i]));
    /** 0 where the banks open into a lake, 1 along the river itself. */
    const banked = (s: Station): number => {
      const i = position.get(s)!;
      const near = Math.min(ends[0] ? i - firstBank : Infinity, ends[1] ? lastBank - i : Infinity) / fadeSteps;
      const t = Math.max(0, Math.min(1, near));
      return t * t * (3 - 2 * t);
    };
    // A lighter pen for small streams, so their water still shows.
    const pen = Math.max(0.5, Math.min(1, widest / (7 * unit)));
    for (const side of [-1, 1]) {
      // Stretches of bank that are not open water of another river.
      let run: Station[] = [];
      const finish = () => {
        if (run.length > 3) {
          // A shore is never ruled: it nibbles into the water in long and short waves.
          const edgeAt = (i: number, inward = 0): Point => {
            const station = run[i];
            const wave = 0.75 * noise(i * step / (24 * unit), course * 9 + side, 3) + 0.5 * noise(i * step / (7 * unit), course * 9 + side, 4) - 0.35;
            return across(station, side * (station.half + wave * unit * pen - inward));
          };
          // On some stretches the shore has no line at all: only the current shows where the water ends.
          const lined = run.map((_, i) => Math.max(0, Math.min(1, 0.45 + 2.6 * noise(i * step / (75 * unit), course * 11 + side, 7))));
          const ring = (share: number, uneven: number) => pathOf([
            ...run.map((s) => across(s, side * s.half)),
            ...run.map((s, i) => across(s, side * s.half * (1 - share * banked(s) * (0.3 + 0.7 * lined[i]) * Math.max(0.12,
              1 + uneven * noise(i * step / (40 * unit), course * 7 + side, 5) + 0.5 * uneven * noise(i * step / (13 * unit), course * 7 + side, 6))))).reverse(),
          ], true);
          shade += ring(0.42, 0.45);
          deepShade += ring(0.17, 0.85);
          // The water layer draws an outline of its own along every shore: water covers it here.
          for (let i = 0; i < run.length; i++) {
            const outer: Point[] = [];
            const inner: Point[] = [];
            for (; i < run.length && lined[i] < 0.5; i++) {
              const open = Math.min(1, (0.5 - lined[i]) * 5) * unit;
              outer.push(across(run[i], side * (run[i].half + 1.1 * open)));
              inner.push(across(run[i], side * (run[i].half - 1.3 * open)));
            }
            if (outer.length > 3) bareEdge += pathOf([...outer, ...inner.reverse()], true);
          }
          // The bank itself is a row of flow strokes: each follows the shore and then slips off
          // into the current, while the next one has already started behind it.
          const slips = Math.min(6.5 * unit, run.reduce((most, s) => Math.max(most, s.half), 0) * 0.42);
          for (let i = 0; i < run.length - 3;) {
            if (lined[i] < 0.5) { i += 2; continue; }
            const length = Math.max(4, Math.round((18 + 85 * random() * random() + 20 * random()) * unit / step));
            const slip = random() < 0.55 ? slips * (0.35 + 0.65 * random()) : 0;
            const from = 0.35 + 0.3 * random();
            const stroke: Point[] = [];
            for (let k = 0; k <= length && i + k < run.length; k++) {
              const t = Math.max(0, (k / length - from) / (1 - from));
              stroke.push(edgeAt(i + k, slip * t * t));
            }
            heavyBank += sliver(stroke, (1.2 + 0.9 * random()) * unit * pen * (0.55 + 0.45 * pen));
            const gap = slip > 0 ? -length * (1 - from) * 0.55 : (2 + 15 * random()) * unit / step;
            i += Math.max(3, length + Math.round(gap));
          }
          // Short flow lines gather close to the shore, two or three side by side, with quiet water between.
          for (let i = Math.floor(random() * 20 * unit / step); i < run.length - 3;) {
            const bare = lined[Math.min(run.length - 1, i)] < 0.5;
            const strokes = (bare ? 2 : 1) + Math.floor(random() * 3);
            const off = (bare ? 0.3 + 1.6 * random() : 1.8 + 2.2 * random()) * unit;
            for (let n = 0; n < strokes; n++) {
              const start = i + Math.round(n * (3 + 9 * random()) * unit / step);
              const length = Math.max(3, Math.round((7 + 26 * random()) * unit / step));
              const inward = (off + n * (1.7 + 0.8 * random()) * unit) * Math.min(1, 0.45 + 0.55 * pen);
              const lean = (random() - 0.3) * 1.6 * unit;
              const stroke: Point[] = [];
              for (let k = 0; k <= length && start + k < run.length; k++) {
                if (inward + lean > run[start + k].half * 0.8) break;
                stroke.push(edgeAt(start + k, inward + lean * (k / length)));
              }
              current += sliver(stroke, (0.8 + 0.6 * random()) * unit * pen);
            }
            i += Math.round((bare ? 7 + 20 * random() : 16 + 60 * random()) * unit / step);
          }
        }
        run = [];
      };
      for (const s of stations) {
        if (s.open > 0 || inOther(...across(s, side * s.half), course, false, 0.5 * unit)) finish(); else run.push(s);
      }
      finish();
    }

    // Current lines: lanes across the river, close together near the banks.
    const lanes = Math.max(1, Math.min(11, Math.round((2 * widest) / (5.2 * unit))));
    for (let lane = 0; lane < lanes; lane++) {
      const t = lanes === 1 ? 0 : (lane / (lanes - 1)) * 2 - 1;
      const share = Math.sign(t) * (1 - Math.max(0, 1 - Math.abs(t)) ** 1.35) * 0.8;
      const nearBank = Math.abs(share);
      for (let i = Math.floor(random() * 40 * unit / step); i < stations.length;) {
        const length = Math.round((45 + 150 * random() * (0.5 + nearBank)) * unit / step);
        const bright = nearBank < 0.62 && random() < 0.35;
        const drift = (random() - 0.5) * 0.16;
        const line: Point[] = [];
        const reach = 0.15 + 0.85 * random();
        for (let k = i; k < Math.min(stations.length, i + length); k++) {
          const s = stations[k];
          const along = (k - i) / length;
          const sway = noise(k * step / (46 * unit), lane * 5 + course * 31, 8) * Math.min(1.8 * unit, s.half * 0.12);
          const p = across(s, s.half * (share + drift * (along - 0.5)) + sway);
          // A lane needs room: narrow upper reaches keep only the middle ones.
          if (s.half * (1 - nearBank) < 1.1 * unit && lanes > 1) break;
          if (inOther(...p, course, true, -unit)) break;
          // Out in the lake the current dies away, one line sooner than the next.
          if (s.open > reach) { if (line.length > 0) break; continue; }
          line.push(p);
        }
        if (bright) light += sliver(line, 1.8 * unit);
        else current += sliver(line, (1.3 + 0.7 * nearBank) * unit * pen);
        i += length + Math.round((14 + 90 * random() * (1.3 - nearBank)) * unit / step);
      }
    }
  });

  const shapes: GroundShape[] = [
    { path: shade, fill: BANK_WATER, alpha: 0.3 },
    { path: deepShade, fill: BANK_WATER, alpha: 0.5 },
    { path: bareEdge, fill: EDGE_WATER, alpha: 1 },
    { path: light, fill: CURRENT_LIGHT, alpha: 0.85 },
    { path: current, fill: CURRENT_INK, alpha: 0.8 },
    { path: heavyBank, fill: BANK_INK, alpha: 0.8 },
  ];
  return shapes.filter(({ path }) => path !== "");
}
