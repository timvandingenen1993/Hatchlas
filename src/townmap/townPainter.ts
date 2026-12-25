/** Draws the names of a town map: over the preview, and as stamps for an export. */
import { TOWN_FONT_STACKS, type TownStyle } from "../structures/types";
import type { TownStampRaster } from "../structures/townStamp";
import type { TownName } from "./townLayout";

type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Sets the pen for a name and returns the text as it is written. */
function setNamePen(context: Context, name: TownName, pixelsPerMetre: number, style: TownStyle): string {
  const family = TOWN_FONT_STACKS[style.font]?.css ?? TOWN_FONT_STACKS.serif.css;
  context.font = `${style.bold ? "700" : "400"} ${name.size * pixelsPerMetre}px ${family}`;
  context.letterSpacing = `${style.letterSpacing * name.size * pixelsPerMetre}px`;
  context.textAlign = "center";
  context.lineJoin = "round";
  // Large names need a thinner outline for their size.
  context.lineWidth = Math.sqrt(name.size) * 2 * style.haloWidth * pixelsPerMetre;
  return style.uppercase ? name.text.toLocaleUpperCase() : name.text;
}

/** Writes a name centred on x and standing on y, in pixels. */
export function paintTownName(
  context: Context, name: TownName, x: number, y: number, pixelsPerMetre: number, style: TownStyle,
): void {
  const text = setNamePen(context, name, pixelsPerMetre, style);
  context.globalAlpha = style.haloOpacity;
  context.strokeStyle = style.haloColor;
  if (style.haloWidth > 0) context.strokeText(text, x, y);
  context.globalAlpha = 1;
  context.fillStyle = style.textColor;
  context.fillText(text, x, y);
}

/** The names at export size; the export places each at its point on the ground. */
export function townNameStamps(
  names: readonly TownName[], mapSizeM: number, outputWidth: number, style: TownStyle,
): TownStampRaster[] {
  const scale = outputWidth / mapSizeM;
  const measure = new OffscreenCanvas(1, 1).getContext("2d");
  if (!measure) return [];
  return names.flatMap((name) => {
    const box = measure.measureText(setNamePen(measure, name, scale, style));
    const pad = Math.ceil(measure.lineWidth / 2) + 2;
    const anchorX = Math.ceil(Math.max(0, box.actualBoundingBoxLeft)) + pad;
    const anchorY = Math.ceil(Math.max(0, box.actualBoundingBoxAscent)) + pad;
    const width = anchorX + Math.ceil(Math.max(0, box.actualBoundingBoxRight)) + pad;
    const height = anchorY + Math.ceil(Math.max(0, box.actualBoundingBoxDescent)) + pad;
    const context = new OffscreenCanvas(width, height).getContext("2d");
    if (!context) return [];
    paintTownName(context, name, anchorX, anchorY, scale, style);
    return [{
      u: name.x / mapSizeM, v: name.y / mapSizeM, width, height, anchorX, anchorY,
      rgba: context.getImageData(0, 0, width, height).data,
    }];
  });
}
