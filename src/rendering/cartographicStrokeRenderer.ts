/**
 * Deterministic charcoal-style strokes with seeded interruptions, shared by water and vegetation.
 */
export interface ContourTangent {
  tx: number;
  ty: number;
  valid: boolean;
}

export function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function hash01(value: number, salt: number): number {
  let hash = (Math.imul(value ^ 0x9e3779b9, salt | 0) + 0x7f4a7c15) | 0;
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
  hash = Math.imul(hash ^ (hash >>> 13), 0x45d9f3b);
  return ((hash ^ (hash >>> 16)) >>> 0) / 4294967296;
}

export interface CharcoalInterruptionPattern {
  dashLength: number;
  gapLength: number;
  cyclePeriod: number;
  phase: number;
}

export interface CharcoalInterruptionSettings {
  breakProbability?: number;
  dashMin?: number;
  dashMax?: number;
  gapMin?: number;
  gapMax?: number;
}

export interface CharcoalStrokeRun {
  start: number;
  end: number;
}

/** Build the seeded contiguous dash/gap pattern used by charcoal marks. */
export function createCharcoalInterruptionPattern(
  markSeed: number,
  scale = 1,
  settings: CharcoalInterruptionSettings = {},
): CharcoalInterruptionPattern {
  const markScale = Math.max(0.25, scale);
  const breakProbability = clamp01(settings.breakProbability ?? 0.3);
  const dashMin = Math.max(0, settings.dashMin ?? 8);
  const dashMax = Math.max(dashMin, settings.dashMax ?? 24);
  const gapMin = Math.max(0, settings.gapMin ?? 2);
  const gapMax = Math.max(gapMin, settings.gapMax ?? 4);
  const hasBreak = hash01(markSeed, 263) < breakProbability;
  const dashLength = hasBreak
    ? (dashMin + hash01(markSeed, 267) * (dashMax - dashMin)) * markScale
    : 1e5;
  const gapLength =
    (gapMin + hash01(markSeed, 269) * (gapMax - gapMin)) * markScale;
  const cyclePeriod = dashLength + gapLength;
  return {
    dashLength,
    gapLength,
    cyclePeriod,
    phase: hash01(markSeed, 271) * cyclePeriod,
  };
}

/**
 * Build deterministic ink ranges for one continuous charcoal path.
 *
 * Water marks decide independently whether each mark contains a break. A
 * vegetation flow is one longer path, so applying that decision only once
 * would either break the entire flow rhythmically or leave it unbroken. This
 * schedule advances through water-sized candidate marks and inserts a seeded
 * gap only when that candidate receives the same break decision. Adjacent
 * candidates without a break merge into one longer stroke run.
 */
export function createCharcoalStrokeRuns(
  totalLength: number,
  pathSeed: number,
  scale = 1,
  settings: CharcoalInterruptionSettings = {},
): CharcoalStrokeRun[] {
  const length = Math.max(0, totalLength);
  if (length <= 0) return [];

  const markScale = Math.max(0.25, scale);
  const breakProbability = clamp01(settings.breakProbability ?? 0.3);
  const dashMin = Math.max(0, settings.dashMin ?? 8);
  const dashMax = Math.max(dashMin, settings.dashMax ?? 24);
  const gapMin = Math.max(0, settings.gapMin ?? 2);
  const gapMax = Math.max(gapMin, settings.gapMax ?? 4);
  const minimumAdvance = 0.25 * markScale;
  const runs: CharcoalStrokeRun[] = [];
  let cursor = 0;
  let runStart = 0;
  let candidateIndex = 0;

  while (cursor < length) {
    const candidateSeed =
      (pathSeed ^ Math.imul(candidateIndex + 1, 2246822519)) | 0;
    const candidateLength = Math.max(
      minimumAdvance,
      (dashMin + hash01(candidateSeed, 267) * (dashMax - dashMin)) *
        markScale,
    );
    const candidateEnd = Math.min(length, cursor + candidateLength);
    const hasBreak =
      candidateEnd < length &&
      hash01(candidateSeed, 263) < breakProbability;

    if (hasBreak) {
      if (candidateEnd > runStart) {
        runs.push({ start: runStart, end: candidateEnd });
      }
      const gapLength =
        (gapMin + hash01(candidateSeed, 269) * (gapMax - gapMin)) *
        markScale;
      cursor = Math.min(length, candidateEnd + gapLength);
      runStart = cursor;
    } else {
      cursor = candidateEnd;
    }
    candidateIndex++;
  }

  if (runStart < length) runs.push({ start: runStart, end: length });
  return runs;
}

export function findCharcoalStrokeRunAtDistance(
  runs: readonly CharcoalStrokeRun[],
  distance: number,
): CharcoalStrokeRun | undefined {
  let low = 0;
  let high = runs.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const run = runs[middle];
    if (distance < run.start) {
      high = middle - 1;
    } else if (distance >= run.end) {
      low = middle + 1;
    } else {
      return run;
    }
  }
  return undefined;
}

export function isCharcoalInkActiveAtDistance(
  distance: number,
  pattern: CharcoalInterruptionPattern,
): boolean {
  return (distance + pattern.phase) % pattern.cyclePeriod < pattern.dashLength;
}

export function sampleScalarField(
  field: ArrayLike<number>,
  width: number,
  height: number,
  x: number,
  y: number,
): number {
  const clampedX = Math.max(0, Math.min(width - 1, x));
  const clampedY = Math.max(0, Math.min(height - 1, y));
  const x0 = Math.floor(clampedX);
  const y0 = Math.floor(clampedY);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const tx = clampedX - x0;
  const ty = clampedY - y0;
  const top = field[y0 * width + x0] * (1 - tx) + field[y0 * width + x1] * tx;
  const bottom = field[y1 * width + x0] * (1 - tx) + field[y1 * width + x1] * tx;
  return top * (1 - ty) + bottom * ty;
}

/** Tangent to an arbitrary scalar-field isoline. */
export function getContourTangentAt(
  field: Float32Array,
  width: number,
  height: number,
  x: number,
  y: number,
): ContourTangent {
  const ddx =
    (sampleScalarField(field, width, height, x + 2, y) -
      sampleScalarField(field, width, height, x - 2, y)) *
      0.25 +
    (sampleScalarField(field, width, height, x + 1, y) -
      sampleScalarField(field, width, height, x - 1, y)) *
      0.5;
  const ddy =
    (sampleScalarField(field, width, height, x, y + 2) -
      sampleScalarField(field, width, height, x, y - 2)) *
      0.25 +
    (sampleScalarField(field, width, height, x, y + 1) -
      sampleScalarField(field, width, height, x, y - 1)) *
      0.5;
  const length = Math.hypot(ddx, ddy);
  return length < 1e-4
    ? { tx: 1, ty: 0, valid: false }
    : { tx: -ddy / length, ty: ddx / length, valid: true };
}

/** Columns the distance transform copies together. */
const DISTANCE_COLUMN_BLOCK = 16;

/** Exact Euclidean distance from non-zero cells to the nearest zero cell. */
export function buildDistanceField(
  insideMask: Uint8Array,
  width: number,
  height: number,
): Float32Array {
  const total = width * height;
  const distance = new Float32Array(total);
  const inf = 1e9;
  const finiteLimit = 1e8;
  const rowSquared = new Float32Array(total);
  const maxLength = Math.max(width, height);
  const lineValues = new Float32Array(maxLength);
  const lineDistance = new Float32Array(maxLength);
  const envelope = new Int32Array(maxLength);
  const boundaries = new Float64Array(maxLength + 1);

  /** Transforms the cells `from`..`length` of the line. */
  const transformLine = (from: number, length: number): void => {
    let firstFinite = -1;
    for (let i = from; i < length; i++) {
      if (lineValues[i] < finiteLimit) {
        firstFinite = i;
        break;
      }
    }
    if (firstFinite < 0) {
      lineDistance.fill(inf, from, length);
      return;
    }
    let k = 0;
    envelope[0] = firstFinite;
    boundaries[0] = Number.NEGATIVE_INFINITY;
    boundaries[1] = Number.POSITIVE_INFINITY;
    for (let q = firstFinite + 1; q < length; q++) {
      const value = lineValues[q];
      if (value >= finiteLimit) continue;
      let boundary =
        (value + q * q -
          (lineValues[envelope[k]] + envelope[k] * envelope[k])) /
        (2 * (q - envelope[k]));
      while (k > 0 && boundary <= boundaries[k]) {
        k--;
        boundary =
          (value + q * q -
            (lineValues[envelope[k]] + envelope[k] * envelope[k])) /
          (2 * (q - envelope[k]));
      }
      k++;
      envelope[k] = q;
      boundaries[k] = boundary;
      boundaries[k + 1] = Number.POSITIVE_INFINITY;
    }
    k = 0;
    for (let q = from; q < length; q++) {
      while (k < length - 1 && boundaries[k + 1] < q) k++;
      const source = envelope[k];
      const delta = q - source;
      lineDistance[q] = delta * delta + lineValues[source];
    }
  };

  // Along a row the nearest zero cell is the last one on either side.
  for (let y = 0; y < height; y++) {
    const offset = y * width;
    let nearest = -1;
    for (let x = 0; x < width; x++) {
      if (!insideMask[offset + x]) nearest = x;
      const delta = x - nearest;
      rowSquared[offset + x] = nearest < 0 ? inf : delta * delta;
    }
    if (nearest < 0) continue;
    for (let x = nearest - 1; x >= 0; x--) {
      if (!insideMask[offset + x]) nearest = x;
      const delta = nearest - x;
      const squared = delta * delta;
      if (squared < rowSquared[offset + x]) rowSquared[offset + x] = squared;
    }
  }
  // Columns are copied in and out a block at a time, so each row's cache
  // line serves the whole block.
  const block = new Float32Array(DISTANCE_COLUMN_BLOCK * height);
  for (let x0 = 0; x0 < width; x0 += DISTANCE_COLUMN_BLOCK) {
    const columns = Math.min(DISTANCE_COLUMN_BLOCK, width - x0);
    for (let y = 0; y < height; y++) {
      const offset = y * width + x0;
      for (let column = 0; column < columns; column++) block[column * height + y] = rowSquared[offset + column];
    }
    for (let column = 0; column < columns; column++) {
      const start = column * height;
      // Nothing beyond a zero cell can be nearer than the zero cell itself,
      // so each run between two of them is transformed on its own.
      let from = 0;
      while (from < height) {
        if (block[start + from] === 0) {
          from++;
          continue;
        }
        const first = Math.max(0, from - 1);
        let end = from;
        while (end < height && block[start + end] !== 0) end++;
        const last = Math.min(height, end + 1);
        for (let y = first; y < last; y++) lineValues[y] = block[start + y];
        transformLine(first, last);
        for (let y = from; y < end; y++) {
          const squared = lineDistance[y];
          block[start + y] = squared >= finiteLimit ? 1e6 : Math.min(1e6, Math.sqrt(squared));
        }
        from = end;
      }
    }
    for (let y = 0; y < height; y++) {
      const offset = y * width + x0;
      for (let column = 0; column < columns; column++) distance[offset + column] = block[column * height + y];
    }
  }
  return distance;
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = clamp01((value - edge0) / Math.max(1e-6, edge1 - edge0));
  return t * t * (3 - 2 * t);
}

export function charcoalStrokePressureAt(
  strokeT: number,
  taperStart = true,
  taperEnd = true,
): number {
  const t = clamp01(strokeT);
  return (
    0.035 +
    0.965 *
      Math.pow(
        Math.min(
          taperStart ? smoothstep(0, 0.2, t) : 1,
          taperEnd ? smoothstep(0, 0.2, 1 - t) : 1,
        ),
        0.82,
      )
  );
}

// Pressure is sampled for every candidate pixel of every charcoal segment.
// Keep the public analytic function above for callers that need an exact
// scalar value, but use a small deterministic table in the raster hot loop.
// The interpolation error is below 0.00002 for the smoothstep/power curve.
const CHARCOAL_PRESSURE_LUT_SIZE = 1024;
const charcoalPressureLuts: Record<string, Float32Array> = {};

function getCharcoalPressureLut(
  taperStart: boolean,
  taperEnd: boolean,
): Float32Array {
  const key = `${taperStart ? 1 : 0}${taperEnd ? 1 : 0}`;
  const existing = charcoalPressureLuts[key];
  if (existing) return existing;
  const table = new Float32Array(CHARCOAL_PRESSURE_LUT_SIZE + 1);
  for (let i = 0; i <= CHARCOAL_PRESSURE_LUT_SIZE; i++) {
    table[i] = charcoalStrokePressureAt(
      i / CHARCOAL_PRESSURE_LUT_SIZE,
      taperStart,
      taperEnd,
    );
  }
  charcoalPressureLuts[key] = table;
  return table;
}

export function charcoalStrokePressureFast(
  strokeT: number,
  taperStart = true,
  taperEnd = true,
): number {
  const t = clamp01(strokeT);
  const scaled = t * CHARCOAL_PRESSURE_LUT_SIZE;
  const lower = Math.floor(scaled);
  const fraction = scaled - lower;
  const table = getCharcoalPressureLut(taperStart, taperEnd);
  return table[lower] +
    (table[Math.min(CHARCOAL_PRESSURE_LUT_SIZE, lower + 1)] - table[lower]) * fraction;
}

export function paintInkDisk(
  alpha: Uint8Array,
  clip: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  seed = 0,
  coordinateOffsetX = 0,
  coordinateOffsetY = 0,
  coordinateStride = width,
): void {
  const bound = Math.ceil(radius * 2.2 + 2.5);
  const maximumRadius = radius * 1.175;
  const maximumDistanceSquared = (maximumRadius + 0.65) ** 2;
  for (let y = Math.max(0, Math.floor(cy - bound)); y <= Math.min(height - 1, Math.ceil(cy + bound)); y++) {
    const rowOffset = y * width;
    for (let x = Math.max(0, Math.floor(cx - bound)); x <= Math.min(width - 1, Math.ceil(cx + bound)); x++) {
      const index = rowOffset + x;
      if (clip[index] === 0) continue;
      const dx = x - cx;
      const dy = y - cy;
      const distanceSquared = dx * dx + dy * dy;
      if (distanceSquared > maximumDistanceSquared) continue;
      const globalIndex = (y + coordinateOffsetY) * coordinateStride + x + coordinateOffsetX;
      const localRadius = radius * (1 + (hash01(globalIndex * 13 + seed, 541) - 0.5) * 0.35);
      if (distanceSquared >= (localRadius + 0.65) ** 2) continue;
      const coverage = localRadius > 0.35 && distanceSquared <= (localRadius - 0.35) ** 2
        ? 1
        : clamp01(localRadius - Math.sqrt(distanceSquared) + 0.65);
      alpha[index] = Math.max(alpha[index], Math.round(coverage * 255));
    }
  }
}

/** The farthest from its axis a stroke of `radius` can leave ink. */
export function inkReach(radius: number, smoothing: number, solidCore = false): number {
  const variation = 0.6 / (1 + smoothing * 0.8);
  return radius * (solidCore ? 1 : 1 + variation * 0.65 + 0.0825) + 0.65;
}

export function paintInkSegment(
  alpha: Uint8Array,
  clip: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  radius: number,
  seed: number,
  smoothing: number,
  strokeT0 = 0,
  strokeT1 = 1,
  taperStart = true,
  taperEnd = true,
  coordinateOffsetX = 0,
  coordinateOffsetY = 0,
  coordinateStride = width,
  opacity = 1,
  drySkipProbability = 0.05,
  clipStartCap = false,
  clipEndCap = false,
  solidCore = false,
  clipRect?: { minX: number; minY: number; maxX: number; maxY: number },
  depthBuffer?: Float32Array,
  depthValue = 0,
  /** Optional palette ownership, written only where this segment deposits ink. */
  paintTags?: Uint8Array,
  paintTag = 0,
): void {
  const sx = x1 - x0;
  const sy = y1 - y0;
  const lengthSquared = sx * sx + sy * sy || 1;
  const invLengthSquared = 1 / lengthSquared;
  const variation = 0.6 / (1 + smoothing * 0.8);
  const inkOpacity = clamp01(opacity);
  const maxDistance = inkReach(radius, smoothing, solidCore);
  const maxDistanceSquared = maxDistance * maxDistance;
  // Pressure is sampled for every candidate pixel. Resolve the lookup table
  // once per segment instead of rebuilding its key and map lookup for every
  // pixel in the brush footprint.
  const pressureTable = radius > 1000
    ? undefined
    : getCharcoalPressureLut(taperStart, taperEnd);
  // Resolve the segment bounds once. This function is called for every
  // vector/raster stroke and the previous implementation repeated the same
  // min/max and optional-clip lookups for every row in the brush footprint.
  const minY = Math.max(
    clipRect?.minY ?? 0,
    Math.floor(Math.min(y0, y1) - maxDistance),
  );
  const maxY = Math.min(
    clipRect?.maxY ?? (height - 1),
    Math.ceil(Math.max(y0, y1) + maxDistance),
  );
  const minX = Math.max(
    clipRect?.minX ?? 0,
    Math.floor(Math.min(x0, x1) - maxDistance),
  );
  const maxX = Math.min(
    clipRect?.maxX ?? (width - 1),
    Math.ceil(Math.max(x0, x1) + maxDistance),
  );
  for (let y = minY; y <= maxY; y++) {
    const rowOffset = y * width;
    let dot = (minX - x0) * sx + (y - y0) * sy;
    for (let x = minX; x <= maxX; x++) {
      const currentDot = dot;
      dot += sx;
      const index = rowOffset + x;
      if (clip[index] === 0) continue;
      const globalIndex = (y + coordinateOffsetY) * coordinateStride + x + coordinateOffsetX;
      const projectedT = currentDot * invLengthSquared;
      if (
        (clipStartCap && projectedT < 0) ||
        (clipEndCap && projectedT > 1)
      ) {
        continue;
      }
      const t = clamp01(projectedT);
      const axisX = x0 + sx * t;
      const axisY = y0 + sy * t;
      const distanceX = x - axisX;
      const distanceY = y - axisY;
      const distanceSquared = distanceX * distanceX + distanceY * distanceY;
      if (distanceSquared > maxDistanceSquared) continue;
      const strokeT = clamp01(strokeT0 + (strokeT1 - strokeT0) * t);
      // Linear interpolation in the 1025-entry table stays below 0.00002 in
      // pressure error. Extremely large export brushes can amplify that
      // error beyond 0.02px, so retain the analytic curve for that case.
      let pressure: number;
      if (pressureTable) {
        const pressurePosition = clamp01(strokeT) * CHARCOAL_PRESSURE_LUT_SIZE;
        const pressureLower = Math.floor(pressurePosition);
        const pressureFraction = pressurePosition - pressureLower;
        const pressureBase = pressureTable[pressureLower];
        pressure = pressureBase + (
          pressureTable[Math.min(CHARCOAL_PRESSURE_LUT_SIZE, pressureLower + 1)]
          - pressureBase
        ) * pressureFraction;
      } else {
        pressure = charcoalStrokePressureAt(strokeT, taperStart, taperEnd);
      }
      const tooth = solidCore ? 0 :
        (hash01(globalIndex * 17 + seed, 541) - 0.5) * 0.35 +
        (hash01(globalIndex * 31, 733) - 0.5) * 0.2;
      const localRadius =
        radius *
        (solidCore ? 1 : pressure) *
        (solidCore
          ? 1
          : 1 - variation * 0.35 + hash01(globalIndex, seed + 1) * variation + tooth * 0.3);
      const localDistance = localRadius + 0.65;
      if (distanceSquared >= localDistance * localDistance) continue;
      const coverage = localRadius > 0.35 && distanceSquared <= (localRadius - 0.35) * (localRadius - 0.35)
        ? 1
        : clamp01(localRadius - Math.sqrt(distanceSquared) + 0.65);
      if (coverage <= 0) continue;
      const edgeFade = Math.min(strokeT, 1 - strokeT);
      if (!solidCore &&
        hash01(globalIndex + seed * 7, 317) <
        drySkipProbability * (1 - edgeFade)
      ) continue;
      const paintedAlpha = Math.round(
        Math.min(
          1,
          coverage * (solidCore ? 1 : 0.78 + 0.22 * hash01(globalIndex, seed + 991)) * inkOpacity,
        ) * 255,
      );
      alpha[index] = Math.max(alpha[index], paintedAlpha);
      if (paintTags && paintedAlpha > 0) paintTags[index] = paintTag;
      if (depthBuffer && paintedAlpha > 0 && Number.isFinite(depthValue)) {
        depthBuffer[index] = Math.max(depthBuffer[index], depthValue);
      }
    }
  }
}

export interface BatchedInkSegment {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  radius: number;
  seed: number;
  smoothing: number;
  strokeT0?: number;
  strokeT1?: number;
  taperStart?: boolean;
  taperEnd?: boolean;
  coordinateOffsetX?: number;
  coordinateOffsetY?: number;
  coordinateStride?: number;
  opacity?: number;
  drySkipProbability?: number;
  clipStartCap?: boolean;
  clipEndCap?: boolean;
  solidCore?: boolean;
  /** Visual bottom used when this stroke participates in prop depth sorting. */
  depth?: number;
}

/**
 * Rasterize independent alpha strokes through 64x64 bins. Each segment is
 * inserted into every bin touched by its conservative footprint; membership
 * is filled in source order, so deterministic tie behaviour within a layer is
 * retained while destination rows stay hot in cache.
 */
export function paintInkSegmentsBatched(
  alpha: Uint8Array,
  clip: Uint8Array,
  width: number,
  height: number,
  segments: readonly BatchedInkSegment[],
  tileSize = 64,
  depthBuffer?: Float32Array,
): void {
  if (segments.length === 0) return;
  const resolvedTileSize = Math.max(8, Math.floor(tileSize));
  const columns = Math.max(1, Math.ceil(width / resolvedTileSize));
  const rows = Math.max(1, Math.ceil(height / resolvedTileSize));
  const binCount = columns * rows;
  const counts = new Int32Array(binCount);
  const minXs = new Int32Array(segments.length);
  const minYs = new Int32Array(segments.length);
  const maxXs = new Int32Array(segments.length);
  const maxYs = new Int32Array(segments.length);
  minXs.fill(1);
  minYs.fill(1);
  maxXs.fill(0);
  maxYs.fill(0);
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex++) {
    const segment = segments[segmentIndex];
    const reach = inkReach(segment.radius, segment.smoothing, segment.solidCore);
    const minX = Math.max(0, Math.floor(Math.min(segment.x0, segment.x1) - reach));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(segment.x0, segment.x1) + reach));
    const minY = Math.max(0, Math.floor(Math.min(segment.y0, segment.y1) - reach));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(segment.y0, segment.y1) + reach));
    minXs[segmentIndex] = minX;
    minYs[segmentIndex] = minY;
    maxXs[segmentIndex] = maxX;
    maxYs[segmentIndex] = maxY;
    if (minX > maxX || minY > maxY) continue;
    const minBinX = Math.floor(minX / resolvedTileSize);
    const maxBinX = Math.floor(maxX / resolvedTileSize);
    const minBinY = Math.floor(minY / resolvedTileSize);
    const maxBinY = Math.floor(maxY / resolvedTileSize);
    for (let binY = minBinY; binY <= maxBinY; binY++) {
      for (let binX = minBinX; binX <= maxBinX; binX++) {
        counts[binY * columns + binX]++;
      }
    }
  }
  const offsets = new Int32Array(binCount + 1);
  for (let index = 0; index < binCount; index++) offsets[index + 1] = offsets[index] + counts[index];
  const cursor = offsets.slice(0, binCount);
  const membership = new Int32Array(offsets[binCount]);
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex++) {
    const minX = minXs[segmentIndex];
    const maxX = maxXs[segmentIndex];
    const minY = minYs[segmentIndex];
    const maxY = maxYs[segmentIndex];
    if (minX > maxX || minY > maxY) continue;
    const minBinX = Math.floor(minX / resolvedTileSize);
    const maxBinX = Math.floor(maxX / resolvedTileSize);
    const minBinY = Math.floor(minY / resolvedTileSize);
    const maxBinY = Math.floor(maxY / resolvedTileSize);
    for (let binY = minBinY; binY <= maxBinY; binY++) {
      for (let binX = minBinX; binX <= maxBinX; binX++) {
        const bin = binY * columns + binX;
        membership[cursor[bin]++] = segmentIndex;
      }
    }
  }
  for (let bin = 0; bin < binCount; bin++) {
    const binX = bin % columns;
    const binY = Math.floor(bin / columns);
    const clipRect = {
      minX: binX * resolvedTileSize,
      minY: binY * resolvedTileSize,
      maxX: Math.min(width - 1, (binX + 1) * resolvedTileSize - 1),
      maxY: Math.min(height - 1, (binY + 1) * resolvedTileSize - 1),
    };
    for (let membershipIndex = offsets[bin]; membershipIndex < offsets[bin + 1]; membershipIndex++) {
      const segment = segments[membership[membershipIndex]];
      paintInkSegment(
        alpha,
        clip,
        width,
        height,
        segment.x0,
        segment.y0,
        segment.x1,
        segment.y1,
        segment.radius,
        segment.seed,
        segment.smoothing,
        segment.strokeT0 ?? 0,
        segment.strokeT1 ?? 1,
        segment.taperStart ?? true,
        segment.taperEnd ?? true,
        segment.coordinateOffsetX ?? 0,
        segment.coordinateOffsetY ?? 0,
        segment.coordinateStride ?? width,
        segment.opacity ?? 1,
        segment.drySkipProbability ?? 0.05,
        segment.clipStartCap ?? false,
        segment.clipEndCap ?? false,
        segment.solidCore ?? false,
        clipRect,
        depthBuffer,
        segment.depth ?? 0,
      );
    }
  }
}

/** Most cells a PoissonGrid allocates (16 MB); larger maps get larger cells. */
const MAX_POISSON_CELLS = 4_194_304;

/**
 * Placed circles in a flat grid, to test whether another one fits. The cell
 * size affects only the speed, never the answer.
 */
export class PoissonGrid {
  private readonly width: number;
  private readonly height: number;
  private readonly cellSize: number;
  private readonly columns: number;
  private readonly rows: number;
  /** Per cell the last point placed in it; `next` leads to the ones before. */
  private readonly head: Int32Array;
  private next = new Int32Array(256);
  private circles = new Float64Array(256 * 3);
  private count = 0;
  private maximumRadius = 0;

  constructor(
    width: number,
    height: number,
    minimumRadius: number,
  ) {
    this.width = width;
    this.height = height;
    this.cellSize = Math.max(
      1,
      minimumRadius / Math.SQRT2,
      Math.sqrt((width * height) / MAX_POISSON_CELLS),
    );
    this.columns = Math.ceil(width / this.cellSize);
    this.rows = Math.ceil(height / this.cellSize);
    this.head = new Int32Array(this.columns * this.rows).fill(-1);
  }

  isClear(x: number, y: number, radius: number): boolean {
    if (x < 0 || x >= this.width || y < 0 || y >= this.height) return false;
    const { cellSize, columns, head, next, circles } = this;
    // A point can be excluded by the sum of its radius and a previously
    // placed point's radius. Search far enough to include the largest stored
    // point before applying that exact pairwise test below.
    const reach = radius + this.maximumRadius;
    const column0 = Math.max(0, Math.floor((x - reach) / cellSize));
    const column1 = Math.min(columns - 1, Math.floor((x + reach) / cellSize));
    const row0 = Math.max(0, Math.floor((y - reach) / cellSize));
    const row1 = Math.min(this.rows - 1, Math.floor((y + reach) / cellSize));
    for (let row = row0; row <= row1; row++) {
      const offset = row * columns;
      for (let column = column0; column <= column1; column++) {
        for (let point = head[offset + column]; point >= 0; point = next[point]) {
          // For equal-sized lines this is exactly 2 * radius, keeping their
          // rendered footprints from touching or overlapping.
          const required = radius + circles[point * 3 + 2];
          const dx = x - circles[point * 3];
          const dy = y - circles[point * 3 + 1];
          if (dx * dx + dy * dy < required * required) return false;
        }
      }
    }
    return true;
  }

  add(x: number, y: number, radius: number): void {
    // Nothing is ever clear outside the map, so points there exclude nobody.
    if (!(x >= 0 && x < this.width && y >= 0 && y < this.height)) return;
    const point = this.count++;
    if (point === this.next.length) {
      const next = new Int32Array(point * 2);
      next.set(this.next);
      this.next = next;
      const circles = new Float64Array(point * 6);
      circles.set(this.circles);
      this.circles = circles;
    }
    this.circles[point * 3] = x;
    this.circles[point * 3 + 1] = y;
    this.circles[point * 3 + 2] = radius;
    this.maximumRadius = Math.max(this.maximumRadius, radius);
    const cell = Math.floor(y / this.cellSize) * this.columns + Math.floor(x / this.cellSize);
    this.next[point] = this.head[cell];
    this.head[cell] = point;
  }
}
