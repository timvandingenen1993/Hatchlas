/**
 * Joins a tile's forest stands with its props on the GPU.
 *
 * The stands are painted on GPU canvases. Reading those back, joining them
 * with the props per pixel and uploading the result again cost more than the
 * join itself, so with a composite frame (mountainCompositeGl.ts) the canvases
 * are copied to textures and joined by a shader that writes the frame's prop,
 * wash, cover and share layers. The arithmetic is that of the CPU join in
 * vegetationRenderer.ts.
 */
import { STAND_AREA_FROM, STAND_AREA_TO } from "./forestInkRenderer";
import type { ForestInkGeometry } from "./forestInkStands";
import { forestMaskCells } from "./forestStandGeometry";
import { frameLayer, markFrameLayers, type CompositeFrameGl } from "./mountainCompositeGl";
import { drawPass, registerTileProgram, texture, withField, type FieldGl } from "./vegetationFieldGl";

/** addForestStandArea: the stand mask's coverage per pixel. */
const AREA_FRAGMENT = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp isampler2D;
uniform sampler2D uMask;
uniform isampler2D uColumns;
uniform isampler2D uRows;
uniform vec2 uRange;
out vec4 outColor;
void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  int column = texelFetch(uColumns, ivec2(pixel.x, 0), 0).r;
  int row = texelFetch(uRows, ivec2(pixel.y, 0), 0).r;
  float value = column < 0 || row < 0 ? 0.0 : texelFetch(uMask, ivec2(column, row), 0).r;
  float t = clamp((value - uRange.x) / (uRange.y - uRange.x), 0.0, 1.0);
  outColor = vec4(floor(t * t * (3.0 - 2.0 * t) * 255.0 + 0.5) / 255.0);
}
`;

/** The stand canvases hold premultiplied colour, as canvases do. */
const JOIN_FRAGMENT = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;
uniform sampler2D uStands;
uniform sampler2D uWash;
uniform sampler2D uCover;
uniform sampler2D uArea;
uniform usampler2D uProp;
uniform int uHasProp;
// Wash this faint or fainter is left out.
uniform float uFaintWash;
// The canvases hold the frame's pixels from uOrigin on.
uniform ivec2 uOrigin;
layout(location = 0) out uvec4 outProp;
layout(location = 1) out uvec4 outWash;
layout(location = 2) out uint outCover;
layout(location = 3) out uint outShare;

// getImageData's straight colour.
vec4 straight(vec4 texel) {
  vec4 bytes = floor(texel * 255.0 + 0.5);
  if (bytes.a <= 0.0) return vec4(0.0);
  return vec4(min(vec3(255.0), floor(bytes.rgb * 255.0 / bytes.a + 0.5)), bytes.a);
}

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  ivec2 local = pixel - uOrigin;
  bool drawn = all(greaterThanEqual(local, ivec2(0))) && all(lessThan(local, textureSize(uStands, 0)));
  vec4 stand = drawn ? straight(texelFetch(uStands, local, 0)) : vec4(0.0);
  vec4 prop = uHasProp == 1 ? vec4(texelFetch(uProp, pixel, 0)) : vec4(0.0);
  float share = 0.0;
  if (stand.a > 0.0) {
    float propAlpha = prop.a / 255.0;
    float under = stand.a / 255.0 * (1.0 - propAlpha);
    float alpha = propAlpha + under;
    prop = vec4(floor((prop.rgb * propAlpha + stand.rgb * under) / alpha + 0.5), floor(alpha * 255.0 + 0.5));
    share = floor(under / alpha * 255.0 + 0.5);
  }
  outProp = uvec4(prop);
  vec4 wash = drawn ? straight(texelFetch(uWash, local, 0)) : vec4(0.0);
  outWash = wash.a > uFaintWash ? uvec4(wash) : uvec4(0u);
  outCover = drawn ? uint(floor(max(texelFetch(uCover, local, 0).a, texelFetch(uArea, local, 0).r) * 255.0 + 0.5)) : 0u;
  outShare = uint(share);
}
`;

/**
 * A canvas keeps premultiplied bytes, so the colour of its faintest pixels
 * rounds to black or to a pure green, and the paint mix turns that into dark
 * and green specks around a stand. Without them the wash simply ends sooner.
 */
export const FAINT_WASH_ALPHA = 5;

/** The canvases cover the frame's window. */
export interface StandLayersGlInput {
  stands: OffscreenCanvas;
  wash: OffscreenCanvas;
  cover: OffscreenCanvas;
  geometries: readonly ForestInkGeometry[];
  /** The other props, painted over the stands; empty without any. */
  props: Uint8ClampedArray;
  /** Leaves out wash of FAINT_WASH_ALPHA and fainter. */
  dropFaintWash?: boolean;
}

function canvasTexture(gl: WebGL2RenderingContext, canvas: OffscreenCanvas): WebGLTexture {
  const created = texture(gl, "rgba8", 1, 1, null);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  return created;
}

/** Mask cell under each pixel centre along one axis, less `first`; -1 off the mask. */
function maskCells(length: number, offset: number, scale: number, cells: number): Int32Array {
  return Int32Array.from({ length }, (_, pixel) => {
    const cell = Math.floor((pixel + 0.5 + offset) / scale);
    return cell < 0 || cell >= cells ? -1 : cell;
  });
}

/** The highest stand area coverage of all stands per pixel of the frame's window, in every channel. */
function drawStandArea(field: FieldGl, frame: CompositeFrameGl, geometries: readonly ForestInkGeometry[], owned: WebGLTexture[]): WebGLTexture {
  const { gl } = field;
  const { x0: left, y0: top } = frame.window;
  const width = frame.window.x1 - left;
  const height = frame.window.y1 - top;
  const area = texture(gl, "rgba8", width, height, null);
  owned.push(area);
  const framebuffer = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, area, 0);
  gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
  gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
  gl.enable(gl.BLEND);
  gl.blendEquation(gl.MAX);
  try {
    for (const geometry of geometries) {
      const { maskWidth, maskHeight, scaleX, scaleY, offsetX, offsetY } = geometry;
      if (maskWidth <= 0 || maskHeight <= 0 || scaleX <= 0 || scaleY <= 0) continue;
      const columns = maskCells(width, offsetX + left, scaleX, maskWidth);
      const rows = maskCells(height, offsetY + top, scaleY, maskHeight);
      const span = (cells: Int32Array): [number, number] => {
        const inside = cells.filter((cell) => cell >= 0);
        return inside.length > 0 ? [inside[0], inside[inside.length - 1] + 1] : [0, 0];
      };
      const [x0, x1] = span(columns);
      const [y0, y1] = span(rows);
      if (x1 <= x0 || y1 <= y0) continue;
      const local = forestMaskCells(geometry.mask, geometry, x0, y0, x1, y1);
      if (!local.some((value) => value > STAND_AREA_FROM)) continue;
      const shifted = (cells: Int32Array, first: number) => cells.map((cell) => (cell < 0 ? -1 : cell - first));
      const inputs = {
        uMask: texture(gl, "f32", x1 - x0, y1 - y0, local),
        uColumns: texture(gl, "i32", width, 1, shifted(columns, x0)),
        uRows: texture(gl, "i32", height, 1, shifted(rows, y0)),
      };
      owned.push(...Object.values(inputs));
      drawPass(field, {
        key: "standArea",
        fragment: AREA_FRAGMENT,
        width,
        height,
        textures: inputs,
        uniforms: { uRange: [STAND_AREA_FROM, STAND_AREA_TO] },
        onto: framebuffer,
        checkOnce: true,
      });
    }
  } finally {
    gl.blendEquation(gl.FUNC_ADD);
    gl.disable(gl.BLEND);
    gl.deleteFramebuffer(framebuffer);
  }
  return area;
}

/** Fills the frame's prop, stand wash, stand cover and stand share layers; false when the GPU failed. */
export function joinStandLayersGl(frame: CompositeFrameGl, input: StandLayersGlInput): boolean {
  const { width, height } = frame;
  const joined = withField(width, height, (field) => {
    const { gl } = field;
    const owned: WebGLTexture[] = [];
    try {
      const area = drawStandArea(field, frame, input.geometries, owned);
      const hasProp = input.props.length > 0;
      const prop = hasProp
        ? texture(gl, "rgba8ui", width, height, new Uint8Array(input.props.buffer, input.props.byteOffset, input.props.length))
        : texture(gl, "rgba8ui", 1, 1, null);
      owned.push(prop);
      const [stands, wash, cover] = [input.stands, input.wash, input.cover].map((canvas) => {
        const created = canvasTexture(gl, canvas);
        owned.push(created);
        return created;
      });
      const pass = drawPass(field, {
        key: "standJoin",
        fragment: JOIN_FRAGMENT,
        width,
        height,
        textures: { uStands: stands, uWash: wash, uCover: cover, uArea: area, uProp: prop },
        uniforms: { uHasProp: { int: hasProp ? 1 : 0 }, uFaintWash: input.dropFaintWash ? FAINT_WASH_ALPHA : 0, uOrigin: { int: [frame.window.x0, frame.window.y0] } },
        checkOnce: true,
        into: [frameLayer(frame, "prop"), frameLayer(frame, "standWash"), frameLayer(frame, "standCover"), frameLayer(frame, "standShare")],
      });
      gl.deleteFramebuffer(pass.framebuffer);
      return true;
    } finally {
      for (const owner of owned) gl.deleteTexture(owner);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
  }) ?? false;
  if (joined) markFrameLayers(frame, "prop", "standWash", "standCover", "standShare");
  return joined;
}

registerTileProgram({ key: "standArea", fragment: AREA_FRAGMENT, outputs: ["rgba8"] });
registerTileProgram({ key: "standJoin", fragment: JOIN_FRAGMENT, outputs: ["rgba8ui", "rgba8ui", "u8", "u8"] });
