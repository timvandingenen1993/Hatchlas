/** Bluffs: a band of bare earth below a broken, brushed lip, with short bent strokes down the face. */
import { contours, polygonArea, type Field, type Point } from "./townGeometry";
import { f1, line, type TownPen } from "./townPen";

/** Colours of a cliff, and how strongly each lies on the ground. */
export interface CliffPaint {
  earth: string;
  light: string;
  dark: string;
  ink: string;
  /** Opacity of the bare earth, of the thin soil above it, of the light foot, of the shade under the lip and of the ink. */
  alpha: { earth: number; brow: number; foot: number; shade: number; hatch: number; ink: number };
}

/** A break in the ground: a slight tint, in the ink of the hill lines around it. */
export const HILL_BREAK: CliffPaint = {
  earth: "#85705a", light: "#c0a274", dark: "#5b4a3b", ink: "#4d4036",
  alpha: { earth: 0.2, brow: 0.025, foot: 0, shade: 0.16, hatch: 0.6, ink: 0.72 },
};

/** The same colours a little fuller, on a mountainside in shadow, where they would sink into the ground. */
export const SHADED_BREAK: CliffPaint = {
  ...HILL_BREAK, alpha: { earth: 0.26, brow: 0.03, foot: 0, shade: 0.18, hatch: 0.66, ink: 0.78 },
};

/** A river bank: as light, with a pale strip along the water. */
export const RIVER_BANK: CliffPaint = {
  earth: "#85705a", light: "#d8c595", dark: "#5b4a3b", ink: "#4d4036",
  alpha: { earth: 0.3, brow: 0.03, foot: 0.62, shade: 0.2, hatch: 0.68, ink: 0.78 },
};

/** A cliff over the sea: bare earth, dark under its lip, with a pale foot where the waves wash it. */
export const SEA_CLIFF: CliffPaint = {
  earth: "#94795a", light: "#dcc79c", dark: "#4f3f31", ink: "#40342a",
  alpha: { earth: 0.62, brow: 0.045, foot: 0.5, shade: 0.34, hatch: 0.74, ink: 0.86 },
};

export interface CliffStyle {
  /** Smaller (in square metres) or shallower (in metres) patches of steep ground stay part of the hillside. */
  smallest: number;
  shallowest: number;
  /** Whether the foot gets ink of its own. */
  inkFoot: boolean;
  /** Width of the light strip along the foot, in metres. */
  footWidth: number;
  /** Whether there may be a lip here; a face that runs out into the water has none. */
  dry?: (p: Point) => boolean;
  /** Paint of the cliff with this outline. */
  paint: (ring: readonly Point[]) => CliffPaint;
}

const STYLE: CliffStyle = { smallest: 420, shallowest: 5.5, inkFoot: true, footWidth: 4, paint: () => HILL_BREAK };

/** How far a shore or slope is turned away from the viewer, 0..1; `south` is the page-down part of the way up from its foot. */
export function facesAway(south: number): number {
  const t = Math.max(0, Math.min(1, (south - 0.1) / 0.38));
  return t * t * (3 - 2 * t);
}

/** A brush stroke as a filled outline: thick where the brush lands, drawn out to a point. */
export function brushed(points: readonly Point[], width: number, random: () => number): string {
  if (points.length < 2) return "";
  const left: Point[] = [];
  const right: Point[] = [];
  const heavy = 0.2 + 0.35 * random();
  points.forEach((p, i) => {
    const a = points[Math.max(0, i - 1)];
    const b = points[Math.min(points.length - 1, i + 1)];
    const long = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const t = i / (points.length - 1);
    const press = t < heavy ? 0.55 + 0.45 * (t / heavy) : 1 - 0.85 * ((t - heavy) / (1 - heavy)) ** 1.6;
    const half = (width / 2) * press * (0.8 + 0.4 * random());
    const n: Point = [-(b[1] - a[1]) / long, (b[0] - a[0]) / long];
    left.push([p[0] + n[0] * half, p[1] + n[1] * half]);
    right.push([p[0] - n[0] * half, p[1] - n[1] * half]);
  });
  const ring = [...left, ...right.reverse()];
  // Through the middles of its sides, so the outline has no corners.
  const middle = (i: number): Point => {
    const p = ring[i % ring.length];
    const q = ring[(i + 1) % ring.length];
    return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  };
  const [x, y] = middle(0);
  let path = `M${f1(x)} ${f1(y)}`;
  for (let i = 1; i <= ring.length; i++) {
    const c = ring[i % ring.length];
    const m = middle(i);
    path += `Q${f1(c[0])} ${f1(c[1])} ${f1(m[0])} ${f1(m[1])}`;
  }
  return `${path}Z`;
}

/** Evens out the steps of a contour. */
const smoothRing = (points: readonly Point[]): Point[] => points.map((_, i) => {
  let x = 0;
  let y = 0;
  for (let k = -2; k <= 2; k++) {
    const p = points[(i + k + points.length) % points.length];
    x += p[0] / 5;
    y += p[1] / 5;
  }
  return [x, y];
});

/** The outlines of cliffs in one paint. */
export interface CliffLayer { bands: string; shades: string; brows: string; feet: string; ink: string; hatch: string }

export const emptyCliffLayer = (): CliffLayer => ({ bands: "", shades: "", brows: "", feet: "", ink: "", hatch: "" });

/**
 * Draws lips and feet into `layer`. Their points lie about two metres apart;
 * `down` is the way the ground falls. `low` (0..1) shortens the strokes of a low bank.
 */
export function createCliffBrush(layer: CliffLayer, penWidth: number, low: number, random: () => number) {
  /** Goes over a line with separate brush strokes: long ones, dabs and dots. */
  const brokenLine = (run: readonly Point[], weight: number, gap: number) => {
    let i = Math.floor(random() * 3);
    while (i < run.length - 1) {
      const roll = random();
      const long = roll < 0.5 ? 7 + random() * 12 : roll < 0.82 ? 2.5 + random() * 3 : 1.3;
      const end = Math.min(run.length - 1, i + Math.max(1, Math.round(long)));
      const shift = (random() - 0.5) * weight * 0.9;
      const piece = run.slice(i, end + 1).map(([x, y]): Point => [x, y + shift]);
      layer.ink += brushed(random() < 0.5 ? piece : piece.reverse(), weight * (0.65 + 0.6 * random()), random);
      i = end + 1 + Math.floor(random() * gap);
    }
  };
  /** `deepAt` is the height of the face below a point of the lip, `onFace` whether a stroke may go there. */
  const lip = (
    run: readonly Point[], down: (i: number) => Point, deepAt: (i: number) => number, onFace: (p: Point) => boolean,
  ) => {
    layer.brows += line(run);
    layer.shades += line(run.map(([x, y], i) => { const d = down(i); return [x + d[0] * 3, y + d[1] * 3]; }));
    brokenLine(run, penWidth, 2.4);
    // Strokes down the face come in loose bundles with open ground between.
    let i = Math.floor(random() * 4);
    while (i < run.length) {
      const bundle = 2 + Math.floor(random() * 4);
      const bend = (random() - 0.5) * 0.9;
      for (let k = 0; k < bundle && i < run.length; k++, i += 1 + Math.floor(random() * 2.2)) {
        const [x, y] = run[i];
        const d = down(i);
        const deep = deepAt(i);
        if (deep < 5 * low) continue;
        const tiers = deep > 26 ? 2 : 1;
        for (let tier = 0; tier < tiers; tier++) {
          if (tier > 0 && random() < 0.35) continue;
          const from = deep * (tier / tiers + (0.06 + 0.3 * random()) / tiers);
          const to = Math.min(deep - 1, from + Math.max(3.5, (deep / tiers) * (0.3 + 0.4 * random())));
          if (to - from < 2.5 * low) continue;
          const mark: Point[] = [];
          for (let s = 0; s <= 5; s++) {
            const t = s / 5;
            const at = from + (to - from) * t;
            const side = bend * (to - from) * t * t + (random() - 0.5) * 0.5;
            const p: Point = [x + d[0] * at - d[1] * side, y + d[1] * at + d[0] * side];
            if (!onFace(p)) break;
            mark.push(p);
          }
          if (mark.length > 2) layer.hatch += brushed(mark, penWidth * (0.5 + 0.4 * random()), random);
        }
      }
      i += 2 + Math.floor(random() * 6);
    }
  };
  const foot = (run: readonly Point[], down: (i: number) => Point, footWidth: number, ink: boolean) => {
    // The strip lies on the face, not on the water or ground below it.
    layer.feet += line(run.map(([x, y], i) => {
      const d = down(i);
      return [x - d[0] * (footWidth / 2 + 1), y - d[1] * (footWidth / 2 + 1)];
    }));
    if (ink) brokenLine(run, penWidth * 0.8, 6);
  };
  return { lip, foot };
}

export function paintCliffLayer(
  { fill, stroke }: Pick<TownPen, "fill" | "stroke">, { bands, shades, brows, feet, ink, hatch }: CliffLayer,
  paint: CliffPaint, low: number, footWidth: number,
): void {
  // Thin soil shows through the grass before the ground breaks off.
  for (const width of [34, 24, 15, 8]) stroke(brows, paint.earth, width * low, { alpha: paint.alpha.brow });
  fill(bands, paint.earth, { alpha: paint.alpha.earth });
  if (paint.alpha.foot > 0) stroke(feet, paint.light, footWidth, { alpha: paint.alpha.foot });
  stroke(shades, paint.dark, 6 * low, { alpha: paint.alpha.shade });
  fill(hatch, paint.ink, { alpha: paint.alpha.hatch });
  fill(ink, paint.ink, { alpha: paint.alpha.ink });
}

/**
 * Draws the bluffs where `face` is positive (metres inside the steep ground).
 * `down` is the way the ground falls; `penWidth` the width of a full
 * brush stroke.
 */
export function drawCliffs(
  face: Field, down: (x: number, y: number) => Point, pen: TownPen, penWidth: number, random: () => number,
  options: Partial<CliffStyle> = {},
): void {
  const { smallest, shallowest, inkFoot, footWidth, dry, paint: paintOf } = { ...STYLE, ...options };
  /** Outlines per paint. */
  const layers = new Map<CliffPaint, CliffLayer>();
  // A low bank gets shorter strokes.
  const low = Math.min(1, shallowest / STYLE.shallowest);
  for (const contour of contours(face, 0)) {
    if (!contour.closed || contour.points.length < 16 || polygonArea(contour.points) < smallest) continue;
    const ring = smoothRing(contour.points[0][0] === contour.points[contour.points.length - 1][0]
      && contour.points[0][1] === contour.points[contour.points.length - 1][1] ? contour.points.slice(0, -1) : contour.points);
    const steepest = Math.max(...ring.map(([x, y]) => {
      const gx = face.at(x + 3, y) - face.at(x - 3, y);
      const gy = face.at(x, y + 3) - face.at(x, y - 3);
      const g = Math.hypot(gx, gy) || 1;
      return Math.max(face.at(x + (gx / g) * 6, y + (gy / g) * 6), face.at(x + (gx / g) * 12, y + (gy / g) * 12), face.at(x + (gx / g) * 3, y + (gy / g) * 3));
    }));
    if (steepest < shallowest) continue;
    const paint = paintOf(ring);
    let layer = layers.get(paint);
    if (!layer) layers.set(paint, layer = emptyCliffLayer());
    const brush = createCliffBrush(layer, penWidth, low, random);
    layer.bands += line(ring, true);
    /** 1 where the ground rises out of the face, -1 where it falls out of it. */
    const rises = ring.map(([x, y]) => {
      const gx = face.at(x + 3, y) - face.at(x - 3, y);
      const gy = face.at(x, y + 3) - face.at(x, y - 3);
      const [dx, dy] = down(x, y);
      return (gx * dx + gy * dy) / (Math.hypot(gx, gy) || 1);
    });
    const start = rises.findIndex((rise, i) => rise <= 0.15 && rises[(i + 1) % ring.length] > 0.15);
    /** Unbroken runs of the ring that `keep`. */
    const runs = (keep: (rise: number, p: Point) => boolean): Point[][] => {
      const result: Point[][] = [];
      let run: Point[] = [];
      for (let i = 1; i <= ring.length; i++) {
        const k = (Math.max(0, start) + i) % ring.length;
        if (keep(rises[k], ring[k])) { run.push(ring[k]); continue; }
        if (run.length > 3) result.push(run);
        run = [];
      }
      if (run.length > 3) result.push(run);
      return result;
    };
    for (const lip of runs((rise, p) => rise > 0.15 && (!dry || dry(p)))) {
      brush.lip(lip, (i) => down(...lip[i]), (i) => {
        const [x, y] = lip[i];
        const d = down(x, y);
        let deep = 0;
        while (deep < 70 && face.at(x + d[0] * (deep + 2), y + d[1] * (deep + 2)) > 0.8) deep += 2;
        return deep;
      }, (p) => face.at(...p) >= 0.6);
    }
    for (const foot of runs((rise) => rise < -0.3)) brush.foot(foot, (i) => down(...foot[i]), footWidth, inkFoot);
  }
  for (const [paint, layer] of layers) paintCliffLayer(pen, layer, paint, low, footWidth);
}
