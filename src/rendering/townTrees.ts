/** Draws the trees of a town map's gardens, parks and crofts from above, with the pen of the forest stands. */
import type { GroundTree } from "../structures/types";
import type { ForestRenderSettings } from "./forestCanvasRenderer";
import { renderForestInkCanvas } from "./forestInkRenderer";
import { DEFAULT_FOREST_INK_PENS, type ForestInkGeometry, type ForestInkMark } from "./forestInkStands";
import type { RoadRasterTarget } from "./roadRenderer";

export interface TownTreePaint {
  /** Width in pixels of a full-grown forest tree, which sets the pen. */
  markSize: number;
  settings: ForestRenderSettings;
  washColor: string;
}

/** The wash is soft: it is painted this many times coarser than the pen. */
const WASH_CELL_PX = 4;

/** The trees inside this frame on a canvas of their own, or null when there are none. */
export function renderTownTrees(
  trees: readonly GroundTree[], mapWidthM: number, frame: RoadRasterTarget, paint: TownTreePaint,
): OffscreenCanvas | null {
  const pixelsPerMetre = frame.domainWidth / mapWidthM;
  const scale = pixelsPerMetre / WASH_CELL_PX;
  const margin = paint.markSize * 4;
  const marks: ForestInkMark[] = [];
  trees.forEach(({ x, y, width }, index) => {
    const px = x * pixelsPerMetre - frame.offsetX;
    const py = (y + width / 2) * pixelsPerMetre - frame.offsetY;
    if (px < -margin || py < -margin || px > frame.width + margin || py > frame.height + margin) return;
    // Every tree keeps its own shape, whatever part of the map is drawn.
    const shape = (Math.imul(index + 1, 0x9e3779b1) >>> 0) || 1;
    marks.push({
      kind: "oval", x: px / WASH_CELL_PX, y: py / WASH_CELL_PX, width: width * scale, height: width * scale,
      cut: 1, count: 1, tip: 1, role: "lone", edge: 0,
      forest: "deciduous",
      above: 1,
      tilt: ((shape >>> 8) % 100 / 100 - 0.5) * 0.14,
      pen: DEFAULT_FOREST_INK_PENS.lone * (0.94 + ((shape >>> 16) % 100) * 0.0012),
      shape,
    });
  });
  if (marks.length === 0) return null;
  marks.sort((a, b) => a.y - b.y);
  const maskWidth = Math.max(1, Math.ceil(frame.width / WASH_CELL_PX));
  const maskHeight = Math.max(1, Math.ceil(frame.height / WASH_CELL_PX));
  const geometry: ForestInkGeometry = {
    markSize: paint.markSize / WASH_CELL_PX, seed: 0x51f15e, marks,
    mask: new Float32Array(maskWidth * maskHeight), maskWidth, maskHeight,
    scaleX: WASH_CELL_PX, scaleY: WASH_CELL_PX, offsetX: 0, offsetY: 0,
  };
  const { settings } = paint;
  return renderForestInkCanvas(frame.width, frame.height, geometry, {
    inkColor: settings.outlineColor, inkWeight: settings.inkWeight,
    washColor: paint.washColor, washAlpha: Math.max(0.85, settings.inkTint),
    washVariation: settings.inkWashVariation, washSoftness: settings.inkWashSoftness,
    lightStrength: settings.inkLight, charcoal: settings.inkCharcoal, interruptions: settings.inkInterruptions,
    gpu: false,
  });
}
