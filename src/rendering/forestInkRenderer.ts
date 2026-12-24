import { charcoalStrokePressureAt, createCharcoalStrokeRuns, hash01 } from "./cartographicStrokeRenderer";
import type { MountainProfiler } from "./mountainProfiler";
import { forestMaskCells, mulberry, type ForestStandGeometry } from "./forestStandGeometry";
import { forestStandWashCells, forestStandWashCellsGl, type ForestStandPaint } from "./forestStandRenderer";
import {
  forestMaskView,
  INK_WASH_TREE_SIZE_PER_MARK,
  inkMarkOutline,
  inkMarkPen,
  type ForestInkGeometry,
  type ForestInkMark,
  type ForestInkPens,
} from "./forestInkStands";

/**
 * A mark's pen with the chosen weight for its kind of tree, keeping the
 * mark's own small variation around the default weight.
 */
export function inkMarkThickness(mark: ForestInkMark, pens: Partial<ForestInkPens> = {}): number {
  const base = inkMarkPen(mark);
  return base > 0 ? mark.pen / base * inkMarkPen(mark, pens) : mark.pen;
}

/** Paint-only ink stand settings. */
export interface ForestInkPaint {
  inkColor: string;
  inkWeight: number;
  /** Optional watercolour wash under the stands and inside every crown (on coloured ground). */
  washColor?: string;
  /**
   * Optional wash colour per place, blended across biome borders. The wash
   * keeps its splotches and light tones, shifted from `washColor` to the
   * local colour.
   */
  washField?: ForestInkWashField;
  /**
   * Wash strength: how much paint the wash and crowns mix into the ground
   * below (see mixPaintChannel). 0 is the ground, 1 the wash colour.
   */
  washAlpha?: number;
  /** 0 = flat wash, 1 = default splotches, 2 = strong colour and value variation. */
  washVariation?: number;
  /** 0 = crisp stand edge and splotches, 1 = very soft, bleeding wash. */
  washSoftness?: number;
  /** How strongly terrain light darkens the wash of shaded patches. */
  lightStrength?: number;
  /** 0..1: dry charcoal grain in the ink and pressure tapering toward each stroke's ends. */
  charcoal?: number;
  /** 0..1: how often a stroke breaks where the pen skipped (more inside stands). */
  interruptions?: number;
  /** Line weight per kind of tree (defaults: DEFAULT_FOREST_INK_PENS). */
  thickness?: Partial<ForestInkPens>;
  /** Paint the wash textures on the GPU (WebGL2) when available. */
  gpu?: boolean;
}

/** Wash colours on a coarse grid in the geometry's map pixels. */
export interface ForestInkWashField {
  /** Cell size in map pixels; cell (column, row) is centred at ((column + 0.5) · step, (row + 0.5) · step). */
  step: number;
  columns: number;
  rows: number;
  /** RGB per cell; NaN where the field has no colour (no plants nearby). */
  rgb: Float32Array;
  /** Identifies the colours, for the wash cache. */
  key: string;
}

/**
 * Shift wash cells (x0, y0 in map pixels, `width` cells per row) from the
 * `base` colour to the field's colour at each cell, keeping their variation.
 */
function shiftWashCells(cells: Uint8ClampedArray, width: number, x0: number, y0: number, base: readonly number[], field: ForestInkWashField): void {
  const { step, columns, rows, rgb } = field;
  const height = cells.length / 4 / width;
  const target = [0, 0, 0];
  let weight = 0;
  const corner = (cell: number, w: number) => {
    if (w <= 0 || Number.isNaN(rgb[cell * 3])) return;
    weight += w;
    target[0] += rgb[cell * 3] * w;
    target[1] += rgb[cell * 3 + 1] * w;
    target[2] += rgb[cell * 3 + 2] * w;
  };
  for (let y = 0; y < height; y++) {
    const fy = Math.max(0, Math.min(rows - 1, (y0 + y + 0.5) / step - 0.5));
    const r0 = Math.floor(fy);
    const r1 = Math.min(rows - 1, r0 + 1);
    const ty = fy - r0;
    for (let x = 0; x < width; x++) {
      const fx = Math.max(0, Math.min(columns - 1, (x0 + x + 0.5) / step - 0.5));
      const c0 = Math.floor(fx);
      const c1 = Math.min(columns - 1, c0 + 1);
      const tx = fx - c0;
      // Bilinear over the corners that have a colour.
      weight = 0;
      target[0] = target[1] = target[2] = 0;
      corner(r0 * columns + c0, (1 - tx) * (1 - ty));
      corner(r0 * columns + c1, tx * (1 - ty));
      corner(r1 * columns + c0, (1 - tx) * ty);
      corner(r1 * columns + c1, tx * ty);
      if (weight <= 1e-6) continue;
      const offset = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel++) {
        cells[offset + channel] += target[channel] / weight - base[channel];
      }
    }
  }
}

function washBaseRgb(hex: string): [number, number, number] | null {
  const match = hex.trim().match(/^#([0-9a-f]{6})$/i);
  return match ? [0, 2, 4].map((index) => Number.parseInt(match[1].slice(index, index + 2), 16)) as [number, number, number] : null;
}

/** Outline pen width as a share of the mark size (a 0.1 mm pen on marks about 2 mm wide). */
const PEN_WIDTH = 0.2;

/**
 * Trees drawn narrower than this many output pixels are too small to show
 * charcoal tapering, pen skips or a finely curved outline: they get a
 * coarser outline and are drawn in batches (see renderForestInkCanvas).
 */
const DETAIL_MIN_MARK_PX = 6;

type Ctx = OffscreenCanvasRenderingContext2D;

/** A mark's stroke as flat x, y pairs, with the distance along it at every point. */
interface MarkLine {
  points: Float32Array;
  lengths: Float32Array;
  closed: boolean;
}

/**
 * Stroke lines per mark and detail level. Marks are shared by every mapped
 * view of a geometry (preview, export tiles), so each line is built once
 * and paint edits only redraw.
 */
const detailedLines = new WeakMap<ForestInkMark, MarkLine>();
const simpleLines = new WeakMap<ForestInkMark, MarkLine>();

/** The line being built, x, y pairs; grown as needed. */
let flat = new Float64Array(1024);

/**
 * The mark's stroke as a dense polyline: quadratic curves between the
 * midpoints of the outline points, broken at every corner (tips and valleys
 * stay sharp). A closed stroke ends back on its first point.
 */
function markLine(mark: ForestInkMark, detailed: boolean): MarkLine {
  const cache = detailed ? detailedLines : simpleLines;
  const cached = cache.get(mark);
  if (cached) return cached;
  const { points, corners, closed } = detailed
    ? inkMarkOutline(mark)
    : inkMarkOutline(mark, mark.forest === "deciduous" ? 6 : 10);
  const samples = detailed ? 3 : 1;
  const last = points.length - 1;
  // Room for every sample, the first point and a closing one.
  if (flat.length < (points.length * samples + 2) * 2) flat = new Float64Array((points.length * samples + 2) * 4);
  let used = 0;
  flat[used++] = points[0].x;
  flat[used++] = points[0].y;
  // Pieces run from corner to corner; the corners come in order.
  for (let from = 0, corner = 0; from < last;) {
    while (corner < corners.length && corners[corner] <= from) corner++;
    const to = corner < corners.length && corners[corner] < last ? corners[corner] : last;
    let startX = points[from].x;
    let startY = points[from].y;
    for (let index = from + 1; index < to; index++) {
      const control = points[index];
      const next = points[index + 1];
      const ends = index + 1 === to;
      const endX = ends ? next.x : (control.x + next.x) / 2;
      const endY = ends ? next.y : (control.y + next.y) / 2;
      for (let step = 1; step <= samples; step++) {
        const t = step / samples;
        const u = 1 - t;
        flat[used++] = u * u * startX + 2 * u * t * control.x + t * t * endX;
        flat[used++] = u * u * startY + 2 * u * t * control.y + t * t * endY;
      }
      startX = endX;
      startY = endY;
    }
    if (to === from + 1) {
      flat[used++] = points[to].x;
      flat[used++] = points[to].y;
    }
    from = to;
  }
  if (closed) {
    flat[used++] = flat[0];
    flat[used++] = flat[1];
  }
  const lengths = new Float32Array(used / 2);
  for (let index = 1; index < lengths.length; index++) {
    const dx = flat[index * 2] - flat[index * 2 - 2];
    const dy = flat[index * 2 + 1] - flat[index * 2 - 1];
    lengths[index] = lengths[index - 1] + Math.sqrt(dx * dx + dy * dy);
  }
  const line = { points: Float32Array.from(flat.subarray(0, used)), lengths, closed };
  cache.set(mark, line);
  return line;
}

/** Add the line to a path as one subpath. */
function traceLine(target: Path2D, line: MarkLine, close: boolean): void {
  const { points } = line;
  target.moveTo(points[0], points[1]);
  for (let index = 2; index < points.length; index += 2) target.lineTo(points[index], points[index + 1]);
  if (close) target.closePath();
}

/**
 * Whether any ink of a mark can reach the box [left, right] x [top, bottom]
 * of map pixels. A tree grows up from its foot at (x, y): its outline stays
 * within 1.1 heights above it and, tilted under 0.1 radians, within 0.15
 * widths below it and one width plus 0.15 heights to its sides.
 */
function markReaches(mark: ForestInkMark, left: number, top: number, right: number, bottom: number, lineWidth: number): boolean {
  const side = mark.width + mark.height * 0.15 + lineWidth;
  return mark.x + side >= left && mark.x - side <= right
    && mark.y + mark.width * 0.15 + lineWidth >= top
    && mark.y - mark.height * 1.1 - mark.width * 0.15 - lineWidth <= bottom;
}

/** x (axis 0) or y (axis 1) at a distance along the line, on the segment that ends at point `index`. */
function lineAt({ points, lengths }: MarkLine, distance: number, index: number, axis: 0 | 1): number {
  const span = lengths[index] - lengths[index - 1] || 1;
  const from = points[index * 2 - 2 + axis];
  return from + (points[index * 2 + axis] - from) * ((distance - lengths[index - 1]) / span);
}

/**
 * Stroke the part of the line between two distances along it. The spans of a
 * line come in order: the search starts at point `index`, where the span
 * before stopped, and the point this one stops at is returned.
 */
function strokeSpan(ctx: Ctx, line: MarkLine, from: number, to: number, width: number, index: number): number {
  const { points, lengths } = line;
  const last = lengths.length - 1;
  while (index < last && lengths[index] < from) index++;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(lineAt(line, from, index, 0), lineAt(line, from, index, 1));
  while (index < last && lengths[index] < to) {
    ctx.lineTo(points[index * 2], points[index * 2 + 1]);
    index++;
  }
  const end = Math.min(to, lengths[last]);
  ctx.lineTo(lineAt(line, end, index, 0), lineAt(line, end, index, 1));
  ctx.stroke();
  return index;
}

/** Where a run's tapered ends are split: three steps of width at each end. */
const TAPER_STEPS = [0, 0.067, 0.133, 0.2, 0.8, 0.867, 0.933, 1];
/** Pen pressure halfway along each step. */
const TAPER_PRESSURE = TAPER_STEPS.slice(1).map((to, step) => charcoalStrokePressureAt((TAPER_STEPS[step] + to) / 2));

/**
 * Ink one mark like a charcoal-dipped pen: the stroke breaks where the pen
 * skipped (seeded runs, as for the other charcoal marks), and each run
 * thins toward ends that border a gap or the stroke's own ends, in three
 * steps of width per end.
 */
function strokeCharcoal(ctx: Ctx, mark: ForestInkMark, line: MarkLine, width: number, charcoal: number, breakProbability: number, size: number): void {
  const total = line.lengths[line.lengths.length - 1];
  if (total <= 0) return;
  let runs = createCharcoalStrokeRuns(total, mark.shape | 0, 1, {
    breakProbability,
    dashMin: size * 0.45,
    dashMax: size * 1.5,
    gapMin: size * 0.1,
    gapMax: size * 0.26,
  });
  // A mark the gaps would nearly erase keeps its line.
  if (runs.reduce((sum, run) => sum + run.end - run.start, 0) < total * 0.5) runs = [{ start: 0, end: total }];
  let index = 1;
  for (let runIndex = 0; runIndex < runs.length; runIndex++) {
    const run = runs[runIndex];
    ctx.globalAlpha = 0.84 + hash01(mark.shape | 0, 401 + runIndex) * 0.16;
    const span = run.end - run.start;
    if (charcoal <= 0) {
      index = strokeSpan(ctx, line, run.start, run.end, width, index);
      continue;
    }
    for (let step = 0; step < TAPER_STEPS.length - 1; step++) {
      const from = run.start + span * TAPER_STEPS[step];
      const to = run.start + span * TAPER_STEPS[step + 1];
      // The middle (step 3) is the full-width body.
      const pen = step === 3 ? width : width * (1 - charcoal * 0.55 * (1 - TAPER_PRESSURE[step]));
      index = strokeSpan(ctx, line, from, to, pen, index);
    }
  }
  ctx.globalAlpha = 1;
}

/** A tile of speckles; cut out of the ink it leaves the dry, broken edge of charcoal. */
let grainTile: OffscreenCanvas | null = null;

function charcoalGrain(): OffscreenCanvas {
  if (grainTile) return grainTile;
  const size = 128;
  const rng = mulberry(0x6c8e9cf5);
  const pixels = new Uint8ClampedArray(size * size * 4);
  for (let index = 0; index < size * size; index++) {
    // Mostly light tooth, with the odd bare fleck.
    const tooth = rng() ** 2.4;
    const fleck = rng() < 0.035 ? 0.9 : 0;
    pixels[index * 4 + 3] = Math.min(1, tooth * 0.75 + fleck) * 255;
  }
  grainTile = new OffscreenCanvas(size, size);
  grainTile.getContext("2d")!.putImageData(new ImageData(pixels, size, size), 0, 0);
  return grainTile;
}

interface StandWash {
  key: string;
  /** Wash and opaque fill textures in mask cells, from (gx0, gy0). */
  wash: OffscreenCanvas | ImageBitmap;
  fill: OffscreenCanvas | ImageBitmap;
  gx0: number;
  gy0: number;
}

/** One current wash per mask: ink-only edits reuse it. */
const standWashes = new WeakMap<Float32Array, StandWash>();

/**
 * The hand-drawn stands' watercolour wash for the cells under the view:
 * splotches, soft or crisp edges and two light tones, from the shared stand
 * wash painter.
 */
function standWash(geometry: ForestInkGeometry, paint: ForestInkPaint, width: number, height: number): StandWash | null {
  const { scaleX, scaleY, offsetX, offsetY, maskWidth, maskHeight } = geometry;
  const gx0 = Math.max(0, Math.floor(offsetX / scaleX) - 2);
  const gy0 = Math.max(0, Math.floor(offsetY / scaleY) - 2);
  const gx1 = Math.min(maskWidth, Math.ceil((width + offsetX) / scaleX) + 3);
  const gy1 = Math.min(maskHeight, Math.ceil((height + offsetY) / scaleY) + 3);
  if (gx1 <= gx0 || gy1 <= gy0) return null;
  const treeSize = geometry.markSize * INK_WASH_TREE_SIZE_PER_MARK;
  const standPaint: ForestStandPaint = {
    washColor: paint.washColor!,
    washStrength: paint.washAlpha ?? 0,
    washVariation: paint.washVariation ?? 0,
    washSoftness: paint.washSoftness ?? 0.25,
    lightStrength: paint.lightStrength ?? 0,
    inkColor: paint.inkColor,
    inkWeight: paint.inkWeight,
  };
  const key = JSON.stringify([gx0, gy0, gx1, gy1, maskWidth, maskHeight, geometry.seed, treeSize,
    standPaint.washColor, standPaint.washStrength, standPaint.washVariation, standPaint.washSoftness, standPaint.lightStrength,
    paint.washField?.key ?? null]);
  const cached = standWashes.get(geometry.mask);
  if (cached && cached.key === key) return cached;
  // The painter reads only the mask, light clusters, seed and tree size.
  const stands = {
    mask: geometry.mask, maskWidth, maskHeight, maskWindow: geometry.maskWindow, shade: geometry.shade, treeSize, inkSize: treeSize,
    scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0, seed: geometry.seed, items: [],
  } satisfies ForestStandGeometry;
  const cellWidth = gx1 - gx0;
  const cellHeight = gy1 - gy0;
  const base = paint.washField ? washBaseRgb(standPaint.washColor) : null;
  const shift = paint.washField && base ? { ...paint.washField, base } : undefined;
  // The amount of paint mixed in is the strength itself inside the patch,
  // so the whole slider range stays usable.
  const paintStandWash = () => {
    const washCells = new Uint8ClampedArray(cellWidth * cellHeight * 4);
    const fillCells = forestStandWashCells(stands, standPaint, gx0, gy0, gx1, gy1, true, washCells, 1);
    if (shift) {
      shiftWashCells(washCells, cellWidth, gx0, gy0, shift.base, shift);
      shiftWashCells(fillCells, cellWidth, gx0, gy0, shift.base, shift);
    }
    const wash = new OffscreenCanvas(cellWidth, cellHeight);
    const fill = new OffscreenCanvas(cellWidth, cellHeight);
    // Only drawn from, never read back: GPU canvases keep them on the GPU.
    wash.getContext("2d")!.putImageData(new ImageData(washCells, cellWidth, cellHeight), 0, 0);
    fill.getContext("2d")!.putImageData(new ImageData(fillCells, cellWidth, cellHeight), 0, 0);
    return { wash, fill };
  };
  const gpu = paint.gpu
    ? forestStandWashCellsGl(stands, standPaint, gx0, gy0, gx1, gy1, 1, shift)
    : null;
  const { wash, fill } = gpu ?? paintStandWash();
  const result = { key, wash, fill, gx0, gy0 };
  standWashes.set(geometry.mask, result);
  return result;
}

/**
 * Whether any of the stand reaches a `width` × `height` view: an export tile
 * maps every stand of the map, and most of them grow elsewhere.
 */
function standInView(geometry: ForestInkGeometry, paint: ForestInkPaint, width: number, height: number): boolean {
  const { mask, markSize, scaleX, scaleY, offsetX, offsetY } = geometry;
  const margin = markSize * 4;
  const left = offsetX / scaleX;
  const top = offsetY / scaleY;
  const right = (offsetX + width) / scaleX;
  const bottom = (offsetY + height) / scaleY;
  if (geometry.marks.some((mark) => mark.x >= left - margin && mark.x <= right + margin
    && mark.y >= top - margin && mark.y <= bottom + margin)) return true;
  const { x, y, width: columns, height: rows } = forestMaskView(geometry, width, height, paint.washSoftness ?? 0);
  return forestMaskCells(mask, geometry, x, y, x + columns, y + rows).some((value) => value > 0);
}

/** Scratch ink and wash canvases, reused across stands and renders of one size. */
let scratch: { width: number; height: number; ink: Ctx; tint: Ctx } | null = null;

function scratchContexts(width: number, height: number): { ink: Ctx; tint: Ctx } | null {
  if (!scratch || scratch.width !== width || scratch.height !== height) {
    const ink = new OffscreenCanvas(width, height).getContext("2d");
    const tint = new OffscreenCanvas(width, height).getContext("2d");
    if (!ink || !tint) return null;
    scratch = { width, height, ink, tint };
  }
  for (const ctx of [scratch.ink, scratch.tint]) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, width, height);
  }
  return scratch;
}

/**
 * Draw ink stands back to front. Every cap and oval first clears what lies
 * under it, so a crown in front hides the ones behind as on paper; the
 * layer stays transparent there and shows the ground, or the optional wash
 * under the stands and crowns.
 *
 * Trees large enough on screen are drawn one by one with charcoal tapering
 * and pen skips. Smaller ones (DETAIL_MIN_MARK_PX) get a coarser outline and
 * are drawn in thin horizontal bands: each band's bodies are cleared in one
 * fill and its lines stroked once per line width. Within a band a tree in
 * front does not hide a neighbour's line, which is invisible at that size.
 *
 * With `target`, the stand is drawn onto it (several stands share one
 * canvas and one readback); otherwise onto a new canvas. The geometry's own
 * mapping places it (see mapForestInkGeometry).
 *
 * With `layers.cover`, every crown body is also filled onto it, opaque: the
 * map shows its ground colours without linework there. The stand area itself
 * is added from the mask (see addForestStandArea), which is far cheaper than
 * drawing it.
 *
 * With `layers.wash`, the wash goes onto it instead of under the ink, for the
 * caller to mix into the ground (see mixWashPixels). Without it, the wash
 * is laid under the ink as plain paint.
 */
export function renderForestInkCanvas(
  width: number,
  height: number,
  geometry: ForestInkGeometry,
  paint: ForestInkPaint,
  target?: Ctx,
  layers: ForestInkLayers = {},
  profiler?: MountainProfiler,
): OffscreenCanvas | null {
  const { cover } = layers;
  const window = layers.window ?? { x0: 0, y0: 0, x1: width, y1: height };
  const windowWidth = window.x1 - window.x0;
  const windowHeight = window.y1 - window.y0;
  if (windowWidth <= 0 || windowHeight <= 0 || typeof OffscreenCanvas === "undefined") return null;
  const { scaleX, scaleY } = geometry;
  const offsetX = geometry.offsetX + window.x0;
  const offsetY = geometry.offsetY + window.y0;
  const windowGeometry = { ...geometry, offsetX, offsetY };
  if (target && !standInView(windowGeometry, paint, windowWidth, windowHeight)) return target.canvas as OffscreenCanvas;
  const contexts = scratchContexts(windowWidth, windowHeight);
  if (!contexts) return null;
  const { ink: ctx } = contexts;
  ctx.setTransform(scaleX, 0, 0, scaleY, -offsetX, -offsetY);
  if (cover) {
    cover.save();
    cover.setTransform(scaleX, 0, 0, scaleY, -offsetX, -offsetY);
    cover.globalAlpha = 1;
    cover.globalCompositeOperation = "source-over";
    cover.fillStyle = "#000";
  }
  const washAlpha = paint.washColor ? Math.max(0, Math.min(1, paint.washAlpha ?? 0)) : 0;
  // The wash goes on its own canvas under the ink. Each crown replaces the
  // wash under it with the opaque wash colour at the wash's interior
  // strength, so a crown matches the wash around it and tops above the
  // stand edge look the same.
  const washStop = profiler?.begin("vegetation forest stand wash texture");
  const washTexture = washAlpha > 0 ? standWash(windowGeometry, paint, windowWidth, windowHeight) : null;
  washStop?.();
  const inkStop = profiler?.begin("vegetation forest stand ink");
  const tint = washTexture ? contexts.tint : null;
  let crownFill: CanvasPattern | null = null;
  const crownAlpha = washAlpha;
  if (tint && washTexture) {
    tint.setTransform(scaleX, 0, 0, scaleY, -offsetX, -offsetY);
    tint.imageSmoothingEnabled = true;
    tint.imageSmoothingQuality = "high";
    tint.drawImage(washTexture.wash, washTexture.gx0, washTexture.gy0);
    crownFill = tint.createPattern(washTexture.fill, "no-repeat");
    crownFill?.setTransform(new DOMMatrix([1, 0, 0, 1, washTexture.gx0, washTexture.gy0]));
  }
  const clearBodies = (bodies: Path2D) => {
    if (tint && crownFill) {
      tint.globalAlpha = 1;
      tint.globalCompositeOperation = "destination-out";
      tint.fill(bodies);
      tint.globalCompositeOperation = "source-over";
      tint.globalAlpha = crownAlpha;
      tint.fillStyle = crownFill;
      tint.fill(bodies);
    }
    cover?.fill(bodies);
    ctx.globalCompositeOperation = "destination-out";
    ctx.fill(bodies);
    ctx.globalCompositeOperation = "source-over";
  };
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = paint.inkColor;
  ctx.fillStyle = "#000";
  const pen = geometry.markSize * PEN_WIDTH * paint.inkWeight;
  const charcoal = Math.max(0, Math.min(1, paint.charcoal ?? 0));
  const interruptions = Math.max(0, Math.min(1, paint.interruptions ?? 0));
  const scale = Math.min(scaleX, scaleY);
  const detailed = geometry.markSize * scale >= DETAIL_MIN_MARK_PX;
  // At least a hairline in output pixels, so the fine pen never vanishes.
  const minimum = 0.6 / scale;
  const left = offsetX / scaleX;
  const top = offsetY / scaleY;
  const right = (offsetX + windowWidth) / scaleX;
  const bottom = (offsetY + windowHeight) / scaleY;

  // Small trees: one band of bodies and per-width line paths at a time. The
  // bands start from the marks of the whole view, whatever part is drawn.
  const viewMargin = geometry.markSize * 4;
  const viewLeft = geometry.offsetX / scaleX - viewMargin;
  const viewTop = geometry.offsetY / scaleY - viewMargin;
  const viewRight = (geometry.offsetX + width) / scaleX + viewMargin;
  const viewBottom = (geometry.offsetY + height) / scaleY + viewMargin;
  let banded = false;
  const bandHeight = geometry.markSize * 0.6;
  let bandBottom = -Infinity;
  let bodies = new Path2D();
  let lines = new Map<number, Path2D>();
  // Line widths in steps of a tenth of an output pixel share a path.
  const widthStep = 0.1 / scale;
  const flushBand = () => {
    if (!banded) return;
    banded = false;
    clearBodies(bodies);
    for (const [step, path] of lines) {
      ctx.lineWidth = step * widthStep;
      ctx.stroke(path);
    }
    bodies = new Path2D();
    lines = new Map();
  };

  for (const mark of geometry.marks) {
    if (mark.x < viewLeft || mark.x > viewRight || mark.y < viewTop || mark.y > viewBottom) continue;
    if (!detailed && mark.y > bandBottom) {
      flushBand();
      bandBottom = mark.y + bandHeight;
    }
    const lineWidth = Math.max(minimum, pen * inkMarkThickness(mark, paint.thickness));
    if (!markReaches(mark, left, top, right, bottom, lineWidth)) continue;
    if (!detailed) {
      banded = true;
      const step = Math.max(1, Math.round(lineWidth / widthStep));
      let path = lines.get(step);
      if (!path) {
        path = new Path2D();
        lines.set(step, path);
      }
      if (mark.kind === "dot") {
        path.moveTo(mark.x - mark.width / 2, mark.y);
        path.lineTo(mark.x + mark.width / 2, mark.y);
        continue;
      }
      const line = markLine(mark, false);
      traceLine(bodies, line, true);
      traceLine(path, line, false);
      continue;
    }
    ctx.lineWidth = lineWidth;
    if (mark.kind === "dot") {
      ctx.beginPath();
      ctx.moveTo(mark.x - mark.width / 2, mark.y);
      ctx.lineTo(mark.x + mark.width / 2, mark.y);
      ctx.stroke();
      continue;
    }
    const line = markLine(mark, true);
    // The body (closed over the stroke's ends) hides what lies behind.
    const body = new Path2D();
    traceLine(body, line, true);
    clearBodies(body);
    // The fine pen inside stands skips often, the outline pen less, and the
    // bold front chain hardly at all.
    const breaks = interruptions * (mark.role === "fill" ? 1.5 * (1 - mark.edge) + 0.7 * mark.edge : mark.role === "front" ? 0.25 : 0.7);
    strokeCharcoal(ctx, mark, line, lineWidth, charcoal, breaks, geometry.markSize);
  }
  if (!detailed) flushBand();
  cover?.restore();
  if (charcoal > 0) {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "destination-out";
    ctx.globalAlpha = charcoal * 0.35;
    const grain = ctx.createPattern(charcoalGrain(), "repeat")!;
    // The tooth stays on the same pixels of the view, whatever window is drawn.
    if (window.x0 !== 0 || window.y0 !== 0) grain.setTransform(new DOMMatrix([1, 0, 0, 1, -window.x0, -window.y0]));
    ctx.fillStyle = grain;
    ctx.fillRect(0, 0, windowWidth, windowHeight);
    ctx.restore();
  }
  inkStop?.();
  const output = target ?? new OffscreenCanvas(windowWidth, windowHeight).getContext("2d");
  if (!output) return null;
  const compositeStop = profiler?.begin("vegetation forest stand compositing");
  output.save();
  output.setTransform(1, 0, 0, 1, 0, 0);
  output.globalAlpha = 1;
  output.globalCompositeOperation = "source-over";
  if (tint) {
    if (layers.wash) {
      layers.wash.save();
      layers.wash.setTransform(1, 0, 0, 1, 0, 0);
      layers.wash.globalAlpha = 1;
      layers.wash.globalCompositeOperation = "source-over";
      layers.wash.drawImage(tint.canvas, 0, 0);
      layers.wash.restore();
    } else {
      output.drawImage(tint.canvas, 0, 0);
    }
  }
  output.drawImage(ctx.canvas, 0, 0);
  output.restore();
  compositeStop?.();
  return output.canvas as OffscreenCanvas;
}

/** Mask values where the stand area starts to hide lines, and fully hides them. */
export const STAND_AREA_FROM = 0.3;
export const STAND_AREA_TO = 0.5;

function standAreaAlpha(value: number): number {
  if (value <= STAND_AREA_FROM) return 0;
  if (value >= STAND_AREA_TO) return 255;
  const t = (value - STAND_AREA_FROM) / (STAND_AREA_TO - STAND_AREA_FROM);
  return Math.round(t * t * (3 - 2 * t) * 255);
}

/**
 * Coverage (0..255) of the stand area per mask cell: fully opaque from the
 * stand edge (0.5) inward, fading out just outside it so lines end softly.
 */
export function forestStandAreaAlpha(mask: ArrayLike<number>): Uint8ClampedArray {
  const alpha = new Uint8ClampedArray(mask.length);
  for (let index = 0; index < mask.length; index++) alpha[index] = standAreaAlpha(mask[index]);
  return alpha;
}

/**
 * Raises `cover` (0..255 per pixel of a `width` × `height` view) to the stand
 * area of `geometry`, so no mountain or other lines run through the stand,
 * not just through its crowns.
 */
export function addForestStandArea(
  cover: Uint8Array,
  width: number,
  height: number,
  geometry: ForestInkGeometry,
): void {
  const { mask, maskWidth, maskHeight, scaleX, scaleY, offsetX, offsetY } = geometry;
  if (maskWidth <= 0 || maskHeight <= 0 || scaleX <= 0 || scaleY <= 0) return;
  if (!geometry.maskWindow && scaleX === 1 && scaleY === 1 && offsetX === 0 && offsetY === 0
    && maskWidth === width && maskHeight === height) {
    for (let index = 0; index < width * height; index++) {
      const value = mask[index];
      if (value <= STAND_AREA_FROM) continue;
      const alpha = standAreaAlpha(value);
      if (alpha > cover[index]) cover[index] = alpha;
    }
    return;
  }
  const held = geometry.maskWindow ?? { x: 0, y: 0, width: maskWidth, height: maskHeight };
  for (let y = 0; y < height; y++) {
    const cellY = Math.floor((y + 0.5 + offsetY) / scaleY) - held.y;
    if (cellY < 0 || cellY >= held.height) continue;
    for (let x = 0; x < width; x++) {
      const cellX = Math.floor((x + 0.5 + offsetX) / scaleX) - held.x;
      if (cellX < 0 || cellX >= held.width) continue;
      const alpha = standAreaAlpha(mask[cellY * held.width + cellX]);
      if (alpha > cover[y * width + x]) cover[y * width + x] = alpha;
    }
  }
}

/** Extra layers renderForestInkCanvas fills next to the ink. */
export interface ForestInkLayers {
  /** Crown bodies, opaque: where the ground shows without its linework. */
  cover?: Ctx;
  /** The wash on its own: paint colour, alpha = how much of it is mixed in. */
  wash?: Ctx;
  /**
   * The pixels [x0, x1) x [y0, y1) of the view to draw. Every canvas then has
   * the size of this window and holds just those pixels of the full view.
   */
  window?: { x0: number; y0: number; x1: number; y1: number };
}

const SRGB_TO_LINEAR = Float32Array.from({ length: 256 }, (_, value) => {
  const unit = value / 255;
  return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
});

/** Kubelka-Munk absorption over scattering (K/S) of a linear reflectance. */
function absorption(reflectance: number): number {
  const r = Math.max(0.001, Math.min(1, reflectance));
  return (1 - r) * (1 - r) / (2 * r);
}

/** K/S per sRGB byte; exported for the GPU compositor's copy of mixPaintChannel. */
export const SRGB_TO_ABSORPTION = Float32Array.from(SRGB_TO_LINEAR, absorption);

// Linear light back to sRGB through a table: a power per channel and pixel
// made the stand wash cost more than the rest of the compositor.
export const LINEAR_TO_SRGB_STEPS = 8191;
export const LINEAR_TO_SRGB = Uint8Array.from({ length: LINEAR_TO_SRGB_STEPS + 1 }, (_, step) => {
  const value = step / LINEAR_TO_SRGB_STEPS;
  const unit = value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
  return Math.round(Math.max(0, Math.min(1, unit)) * 255);
});

function linearToSrgb(value: number): number {
  return LINEAR_TO_SRGB[Math.round(Math.max(0, Math.min(1, value)) * LINEAR_TO_SRGB_STEPS)];
}

/**
 * One channel of a paint mix: `amount` of `paint` mixed into `ground` as
 * pigments mix (Kubelka-Munk, in linear light), not as a transparent layer.
 * 0 is the ground, 1 is the paint colour exactly; in between, the darker
 * pigment tints more strongly, as in a real wash, instead of fading to grey.
 */
export function mixPaintChannel(ground: number, paint: number, amount: number): number {
  const groundIndex = Math.max(0, Math.min(255, Math.round(ground)));
  if (amount <= 0) return groundIndex;
  const paintIndex = Math.max(0, Math.min(255, Math.round(paint)));
  if (amount >= 1) return paintIndex;
  const ks = SRGB_TO_ABSORPTION[groundIndex] * (1 - amount) + SRGB_TO_ABSORPTION[paintIndex] * amount;
  return linearToSrgb(1 + ks - Math.sqrt(ks * ks + 2 * ks));
}

/** Mixes an RGBA wash layer (alpha = amount of paint) into RGBA `ground` in place. */
export function mixWashPixels(ground: Uint8ClampedArray, wash: Uint8ClampedArray): void {
  for (let offset = 0; offset + 3 < ground.length && offset + 3 < wash.length; offset += 4) {
    const amount = wash[offset + 3] / 255;
    if (amount <= 0) continue;
    for (let channel = 0; channel < 3; channel++) {
      ground[offset + channel] = mixPaintChannel(ground[offset + channel], wash[offset + channel], amount);
    }
  }
}

/** What the stand builder started from, kept for the stand debug view. */
export interface ForestInkStandDebug {
  /** x, y and lone (1) or in a stand (0) per placed plant, in map pixels. */
  plants: Float32Array;
  /** Stand area the placed plants form, before rounding (edge at 0.5). */
  area: Float32Array;
  /** One line describing the stand. */
  label: string;
}

/** Cells at or above 0.5 in one grey, the rest transparent. */
function maskImage(mask: Float32Array, width: number, height: number, grey: number): OffscreenCanvas {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < mask.length; index++) {
    if (mask[index] < 0.5) continue;
    pixels[index * 4] = grey;
    pixels[index * 4 + 1] = grey;
    pixels[index * 4 + 2] = grey;
    pixels[index * 4 + 3] = 255;
  }
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext("2d")!.putImageData(new ImageData(pixels, width, height), 0, 0);
  return canvas;
}

/**
 * Stand debug view in black and white: light grey is the stand area the
 * placed plants form, darker grey the area left after rounding (the stand
 * the ink is drawn on), black dots plants in a stand, hollow circles lone
 * plants. `row` places the stand's summary line; `background` paints white
 * under everything (give it to the stand drawn underneath the others).
 */
export function renderForestInkDebugCanvas(
  width: number,
  height: number,
  geometry: ForestInkGeometry,
  debug: ForestInkStandDebug,
  row: number,
  background: boolean,
): OffscreenCanvas | null {
  if (width <= 0 || height <= 0 || typeof OffscreenCanvas === "undefined") return null;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  if (background) {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
  }
  const { scaleX, scaleY, offsetX, offsetY, maskWidth, maskHeight } = geometry;
  ctx.setTransform(scaleX, 0, 0, scaleY, -offsetX, -offsetY);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(maskImage(debug.area, maskWidth, maskHeight, 214), 0, 0);
  ctx.drawImage(maskImage(geometry.mask, maskWidth, maskHeight, 140), 0, 0);
  const radius = geometry.markSize * 0.3;
  ctx.fillStyle = "#000000";
  ctx.strokeStyle = "#000000";
  ctx.lineWidth = radius * 0.45;
  for (let index = 0; index < debug.plants.length; index += 3) {
    ctx.beginPath();
    ctx.arc(debug.plants[index], debug.plants[index + 1] - radius, radius, 0, Math.PI * 2);
    if (debug.plants[index + 2] > 0) ctx.stroke();
    else ctx.fill();
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const lineHeight = Math.max(14, Math.round(Math.min(width, height) / 80));
  ctx.font = `${lineHeight - 2}px sans-serif`;
  const y = 8 + row * (lineHeight + 4);
  ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
  ctx.fillRect(6, y - 2, ctx.measureText(debug.label).width + 8, lineHeight + 4);
  ctx.fillStyle = "#000000";
  ctx.textBaseline = "top";
  ctx.fillText(debug.label, 10, y);
  return canvas;
}
