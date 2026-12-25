/** Banks of a town map's rivers: high where the water cuts into the outside of a bend, open and low inside it. */
import type { RiverCourse } from "../terrain/mountainBaseDEM";
import { createNoise, Field, type Point } from "../townmap/townGeometry";
import { facesAway } from "../townmap/townCliffs";

/** How far from the water the ground still belongs to the river, in metres. */
const REACH_M = 50;
/** The bend of a river is judged over this stretch to both sides. */
const BEND_M = 70;

interface Station { x: number; y: number; half: number; /** Along the course. */ dx: number; dy: number; at: number; /** Turn in radians; positive to the right. */ turn: number }

function stationsOf(course: RiverCourse, mapM: number, mapHeightM: number, step: number): Station[] {
  const even: { x: number; y: number; half: number }[] = [];
  let carry = 0;
  for (let i = 1; i < course.points.length; i++) {
    const a = course.points[i - 1];
    const b = course.points[i];
    const x = a.u * mapM;
    const y = a.v * mapHeightM;
    const dx = b.u * mapM - x;
    const dy = b.v * mapHeightM - y;
    const length = Math.hypot(dx, dy);
    let at = carry;
    for (; at < length; at += step) {
      const t = at / length;
      even.push({ x: x + dx * t, y: y + dy * t, half: a.radiusM + (b.radiusM - a.radiusM) * t });
    }
    carry = at - length;
  }
  const heading = (from: number, to: number): Point => {
    const a = even[Math.max(0, from)];
    const b = even[Math.min(even.length - 1, to)];
    const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    return [(b.x - a.x) / length, (b.y - a.y) / length];
  };
  const span = Math.round(BEND_M / step);
  return even.map((s, i) => {
    const [dx, dy] = heading(i - 2, i + 2);
    const before = heading(i - span, i);
    const after = heading(i, i + span);
    const inside = i > 0 && i < even.length - 1;
    return {
      ...s, dx, dy, at: i * step,
      turn: inside ? Math.atan2(before[0] * after[1] - before[1] * after[0], before[0] * after[0] + before[1] * after[1]) : 0,
    };
  });
}

export interface RiverBanks {
  /** Metres to the nearest river, below 0 in the water; REACH_M and up elsewhere. */
  distance: Field;
  /** Metres inside a bank, above 0 on it. */
  face: Field;
  /** The way to the water. */
  toWater: (x: number, y: number) => Point;
}

export function buildRiverBanks(courses: readonly RiverCourse[], grid: Field, seed: number): RiverBanks {
  const { width, height, step } = grid;
  const noise = createNoise((seed + 191) & 0xffff);
  const distance = grid.map(() => REACH_M);
  const nearest = new Int32Array(width * height).fill(-1);
  const stations: (Station & { course: number })[] = [];
  courses.forEach((river, course) => {
    for (const station of stationsOf(river, width * step, height * step, step)) {
      const id = stations.push({ ...station, course }) - 1;
      const reach = station.half + REACH_M;
      const right = Math.min(width - 1, Math.floor((station.x + reach) / step));
      const bottom = Math.min(height - 1, Math.floor((station.y + reach) / step));
      for (let j = Math.max(0, Math.ceil((station.y - reach) / step)); j <= bottom; j++) {
        for (let i = Math.max(0, Math.ceil((station.x - reach) / step)); i <= right; i++) {
          const away = Math.hypot(i * step - station.x, j * step - station.y) - station.half;
          const k = j * width + i;
          if (away >= distance.data[k]) continue;
          distance.data[k] = away;
          nearest[k] = id;
        }
      }
    }
  });
  const face = grid.map((x, y, k) => {
    const id = nearest[k];
    const i = k % width;
    const j = (k - i) / width;
    // Closed at the map's edge, so a bank that runs off it is still an area.
    if (id < 0 || i === 0 || j === 0 || i === width - 1 || j === height - 1) return -9;
    const s = stations[id];
    const side = s.dx * (y - s.y) - s.dy * (x - s.x) > 0 ? 1 : -1;
    const outside = Math.max(-0.7, Math.min(0.8, -side * s.turn * 2.2));
    const wide = Math.max(9, Math.min(17, 7 + s.half * 0.3)) * (0.75 + outside
      + 0.75 * noise(s.at / 95, s.course * 5 + side, 91) + 0.25 * noise(s.at / 24, s.course * 5 + side, 92));
    // Turned away from the viewer only its edge shows, between the stands (see shoreGrowth).
    const shown = 1 - 0.6 * facesAway((y - s.y) / (Math.hypot(x - s.x, y - s.y) || 1));
    return Math.min(distance.data[k] + 0.6, wide * shown - distance.data[k]);
  });
  return {
    distance, face: face.blurred(1),
    toWater: (x, y) => {
      const i = Math.max(0, Math.min(width - 1, Math.round(x / step)));
      const j = Math.max(0, Math.min(height - 1, Math.round(y / step)));
      const s = stations[nearest[j * width + i]];
      if (!s) return [0, 1];
      const length = Math.hypot(s.x - x, s.y - y) || 1;
      return [(s.x - x) / length, (s.y - y) / length];
    },
  };
}
