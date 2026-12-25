/** Draws vector artwork that lies on the ground, such as the buildings of a town map. */
import type { GroundArtwork, GroundShape } from "../structures/types";
import type { RoadRasterTarget } from "./roadRenderer";
import { renderTownTrees, type TownTreePaint } from "./townTrees";

/** Share of the terrain's shading the artwork takes: its flat colours have to stay readable. */
const SHADE_STRENGTH = 0.5;

/** The parsed outlines of the last artwork drawn here: every export tile draws the same one. */
let parsed: { key: string; paths: Path2D[] } | null = null;

function parsedPaths({ key, shapes }: GroundArtwork): Path2D[] {
  if (parsed?.key !== key) parsed = { key, paths: shapes.map((shape) => new Path2D(shape.path)) };
  return parsed.paths;
}

function drawShape(
  context: OffscreenCanvasRenderingContext2D, shape: GroundShape, path: Path2D, pixelsPerMetre: number,
): void {
  context.globalAlpha = shape.alpha ?? 1;
  if (shape.fill) {
    context.fillStyle = shape.fill;
    context.fill(path, shape.evenOdd ? "evenodd" : "nonzero");
  }
  if (shape.stroke) {
    context.strokeStyle = shape.stroke;
    context.lineCap = shape.cap ?? "round";
    // Below about half a pixel a pen only fades.
    const width = shape.width ?? 1;
    const drawn = Math.max(width, 0.55 / pixelsPerMetre);
    context.globalAlpha *= width / drawn;
    context.lineWidth = drawn;
    context.stroke(path);
  }
}

const pathsOfShapes = new WeakMap<readonly GroundShape[], Path2D[]>();

/** Draws `shapes` through the context's transform; `unit` is its pixels per metre. */
export function paintGroundShapes(context: OffscreenCanvasRenderingContext2D, shapes: readonly GroundShape[], unit: number): void {
  let paths = pathsOfShapes.get(shapes);
  if (!paths) pathsOfShapes.set(shapes, paths = shapes.map((shape) => new Path2D(shape.path)));
  context.lineJoin = "round";
  shapes.forEach((shape, index) => drawShape(context, shape, paths[index], unit));
}

/** The part of the artwork inside this frame, as RGBA; null when nothing can be drawn. */
export function rasterizeGroundArtwork(
  artwork: GroundArtwork, frame: RoadRasterTarget, treePaint: TownTreePaint,
): Uint8ClampedArray | null {
  if (typeof OffscreenCanvas === "undefined" || artwork.shapes.length === 0) return null;
  const context = new OffscreenCanvas(frame.width, frame.height).getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  const pixelsPerMetre = frame.domainWidth / artwork.mapWidthM;
  context.setTransform(pixelsPerMetre, 0, 0, pixelsPerMetre, -frame.offsetX, -frame.offsetY);
  context.lineJoin = "round";
  const paths = parsedPaths(artwork);
  artwork.shapes.forEach((shape, index) => drawShape(context, shape, paths[index], pixelsPerMetre));
  const trees = artwork.trees?.length ? renderTownTrees(artwork.trees, artwork.mapWidthM, frame, treePaint) : null;
  if (trees) {
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.globalAlpha = 1;
    context.drawImage(trees, 0, 0);
  }
  return context.getImageData(0, 0, frame.width, frame.height).data;
}

/** Lays the artwork over an RGBA image of the same size, shaded like the terrain below it. */
export function blendGroundArtwork(target: Uint8ClampedArray, artwork: Uint8ClampedArray, terrainShade?: Float32Array): void {
  for (let offset = 0, index = 0; offset < target.length; offset += 4, index++) {
    if (artwork[offset + 3] === 0) continue;
    const alpha = artwork[offset + 3] / 255;
    const kept = target[offset + 3] / 255 * (1 - alpha);
    const total = alpha + kept;
    const shade = 1 - (1 - (terrainShade?.[index] ?? 1)) * SHADE_STRENGTH;
    for (let channel = offset; channel < offset + 3; channel++) {
      target[channel] = Math.round((artwork[channel] * shade * alpha + target[channel] * kept) / total);
    }
    target[offset + 3] = Math.round(total * 255);
  }
}
