/**
 * The full-terrain camera on the GPU. One WebGL2 chain per output band, on the
 * worker's shared context (vegetationFieldGl.ts), with a single readback of
 * the finished RGBA pixels:
 *
 *  1. surface: every mesh cell is drawn as a box around its projected corners
 *     and tests both of its triangles per pixel with the CPU camera's own
 *     barycentric rule, so coverage does not depend on the GPU's vertex
 *     snapping. It keeps the winning source position and depth.
 *  2. ridges: the round pen dabs, tested against that depth. All ridge ink has
 *     one color, so the dabs only multiply how much of the terrain still
 *     shows through, which makes their order irrelevant.
 *  3. compose: samples the source tiles, then ridge ink, stand cover and the
 *     foreground layer, with the CPU camera's rounding.
 *
 * fullTerrainCameraRenderer.ts stays the reference and the fallback.
 */
import {
  DEFAULT_CAMERA_BACKGROUND,
  fullTerrainCameraRidgeColor,
  prepareFullTerrainCameraRidges,
  type FullTerrainCameraProjection,
  type FullTerrainCameraSettings,
} from "./fullTerrainCameraRenderer";
import type { MountainDEMData } from "../terrain/mountainBaseDEM";
import { program, withField, type FieldGl } from "./vegetationFieldGl";

/** One rendered piece of the camera's source image, on a regular grid. */
export interface CameraGlTile {
  x: number;
  y: number;
  width: number;
  height: number;
  data: Uint8ClampedArray;
  foreground?: Uint8ClampedArray;
  standCover?: Uint8Array | Uint8ClampedArray;
}

export interface FullTerrainCameraGlOptions {
  dem: MountainDEMData;
  projection: FullTerrainCameraProjection;
  settings: FullTerrainCameraSettings;
  /** Grid pitch of the source tiles; the output size for one whole image. */
  tileWidth: number;
  tileHeight: number;
  /** Source tiles kept on the GPU at once. */
  tileCapacity: number;
  /** Tallest band this camera will render. */
  maxRows: number;
  /** Stand cover is read at the nearest pixel (tiles) or interpolated. */
  standCover: "nearest" | "bilinear";
}

const HEADER = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;
precision highp usampler2D;
`;

const SURFACE_VERTEX = /* glsl */ `${HEADER}
uniform sampler2D uMeshX;
uniform sampler2D uMeshY;
uniform sampler2D uMeshDepth;
uniform sampler2D uMeshInverseDistance;
uniform int uPerspective;
uniform int uCellColumns;
uniform int uFirstCell;
uniform vec2 uBandSize;
uniform float uRowStart;
flat out vec4 vX;
flat out vec4 vY;
flat out vec4 vDepth;
flat out vec4 vQ;
flat out ivec2 vCell;
vec4 corners(sampler2D field, ivec2 cell) {
  return vec4(
    texelFetch(field, cell, 0).r,
    texelFetch(field, cell + ivec2(1, 0), 0).r,
    texelFetch(field, cell + ivec2(0, 1), 0).r,
    texelFetch(field, cell + ivec2(1, 1), 0).r);
}
void main() {
  int index = uFirstCell + gl_InstanceID;
  vCell = ivec2(index % uCellColumns, index / uCellColumns);
  vX = corners(uMeshX, vCell);
  vY = corners(uMeshY, vCell);
  vDepth = corners(uMeshDepth, vCell);
  vQ = uPerspective == 1 ? corners(uMeshInverseDistance, vCell) : vec4(1.0);
  // The box only has to reach every pixel centre inside the cell; the pad
  // covers the GPU snapping its corners to a sub-pixel grid.
  vec2 low = vec2(min(min(vX.x, vX.y), min(vX.z, vX.w)), min(min(vY.x, vY.y), min(vY.z, vY.w))) - 0.03;
  vec2 high = vec2(max(max(vX.x, vX.y), max(vX.z, vX.w)), max(max(vY.x, vY.y), max(vY.z, vY.w))) + 0.03;
  vec2 corner = vec2((gl_VertexID & 1) == 1 ? high.x : low.x, (gl_VertexID & 2) == 2 ? high.y : low.y);
  corner.y -= uRowStart;
  gl_Position = vec4(corner / uBandSize * 2.0 - 1.0, 0.0, 1.0);
}
`;

const SURFACE_FRAGMENT = /* glsl */ `${HEADER}
uniform sampler2D uColumns;
uniform sampler2D uRows;
uniform vec2 uSourceScale;
uniform ivec2 uSourceSize;
uniform float uRowStart;
uniform vec2 uDepthRange;
uniform int uPerspective;
flat in vec4 vX;
flat in vec4 vY;
flat in vec4 vDepth;
flat in vec4 vQ;
flat in ivec2 vCell;
layout(location = 0) out vec4 outSource;
layout(location = 1) out vec4 outDepth;
float cross2(vec2 a, vec2 b) { return a.x * b.y - b.x * a.y; }
// The CPU camera's inside test with its corner weights. Positions are taken
// relative to the pixel, so 32-bit floats lose nothing that matters.
bool weightsAt(vec2 a, vec2 b, vec2 c, vec2 pixel, out vec3 weights) {
  float area = cross2(b - a, c - a);
  if (abs(area) <= 1e-7) return false;
  a -= pixel;
  b -= pixel;
  c -= pixel;
  weights = vec3(cross2(b, c), cross2(c, a), cross2(a, b)) / area;
  return all(greaterThanEqual(weights, vec3(-1e-6)));
}
void main() {
  vec2 pixel = vec2(gl_FragCoord.x, gl_FragCoord.y + uRowStart);
  vec2 topLeft = vec2(vX.x, vY.x);
  vec2 topRight = vec2(vX.y, vY.y);
  vec2 bottomLeft = vec2(vX.z, vY.z);
  vec2 bottomRight = vec2(vX.w, vY.w);
  bool hit = false;
  float depth = 0.0;
  // Position inside the cell, 0..1 on both axes.
  vec2 local = vec2(0.0);
  vec3 w;
  if (weightsAt(topLeft, topRight, bottomLeft, pixel, w)) {
    vec3 depths = vDepth.xyz;
    if (uPerspective == 1) {
      w *= vQ.xyz;
      float q = w.x + w.y + w.z;
      w = q > 1e-8 ? w / q : vec3(0.0);
    }
    depth = dot(depths, w);
    local = vec2(w.y, w.z);
    hit = true;
  }
  if (weightsAt(topRight, bottomRight, bottomLeft, pixel, w)) {
    vec3 depths = vec3(vDepth.y, vDepth.w, vDepth.z);
    if (uPerspective == 1) {
      w *= vec3(vQ.y, vQ.w, vQ.z);
      float q = w.x + w.y + w.z;
      w = q > 1e-8 ? w / q : vec3(0.0);
    }
    float second = dot(depths, w);
    if (!hit || second >= depth) {
      depth = second;
      local = vec2(w.x + w.y, w.y + w.z);
    }
    hit = true;
  }
  if (!hit) discard;
  // Whole and fractional source position apart: a 32-bit float cannot hold
  // both for an 8K source.
  vec2 column = texelFetch(uColumns, ivec2(vCell.x, 0), 0).rg;
  vec2 row = texelFetch(uRows, ivec2(vCell.y, 0), 0).rg;
  vec2 offset = vec2(column.y, row.y) + local * uSourceScale;
  vec2 whole = floor(offset);
  vec2 base = vec2(column.x, row.x) + whole;
  vec2 fraction = offset - whole;
  vec2 last = vec2(uSourceSize - 1);
  bvec2 past = greaterThanEqual(base, last);
  bvec2 before = lessThan(base, vec2(0.0));
  base = clamp(base, vec2(0.0), last);
  fraction = vec2(past.x || before.x ? 0.0 : fraction.x, past.y || before.y ? 0.0 : fraction.y);
  outSource = vec4(base, fraction);
  outDepth = vec4(depth, 0.0, 0.0, 0.0);
  gl_FragDepth = clamp((depth - uDepthRange.x) * uDepthRange.y, 0.0, 1.0);
}
`;

const RIDGE_VERTEX = /* glsl */ `${HEADER}
layout(location = 0) in vec4 aCentre;
layout(location = 1) in vec3 aPen;
uniform vec2 uBandSize;
flat out vec4 vCentre;
flat out vec3 vPen;
void main() {
  vCentre = aCentre;
  vPen = aPen;
  vec2 side = vec2((gl_VertexID & 1) == 1 ? 1.0 : -1.0, (gl_VertexID & 2) == 2 ? 1.0 : -1.0);
  vec2 corner = aCentre.xy + aCentre.zw + side * (aPen.x + 1.0);
  gl_Position = vec4(corner / uBandSize * 2.0 - 1.0, 0.0, 1.0);
}
`;

const RIDGE_FRAGMENT = /* glsl */ `${HEADER}
uniform sampler2D uSource;
uniform sampler2D uDepth;
uniform float uDepthTolerance;
flat in vec4 vCentre;
flat in vec3 vPen;
out vec4 outShows;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float distance = length(vec2(p) - vCentre.xy + 0.5 - vCentre.zw);
  if (distance > vPen.x || texelFetch(uSource, p, 0).x < 0.0) discard;
  if (vPen.z < texelFetch(uDepth, p, 0).r - uDepthTolerance) discard;
  outShows = vec4(1.0 - clamp((vPen.x + 1.0 - distance) * vPen.y, 0.0, 1.0));
}
`;

const COMPOSE_FRAGMENT = /* glsl */ `${HEADER}
uniform sampler2D uSource;
uniform sampler2D uShows;
uniform sampler2DArray uColor;
uniform sampler2DArray uForeground;
uniform sampler2DArray uCover;
uniform usampler2D uTiles;
uniform ivec2 uTileSize;
uniform ivec2 uSourceSize;
uniform vec4 uBackground;
uniform vec3 uRidgeColor;
uniform int uCoverNearest;
uniform ivec2 uColumnRange;
out vec4 outColor;
const uint HAS_FOREGROUND = 1u;
const uint HAS_COVER = 2u;
// The texel's place in the tile arrays, with the tile's layer flags.
ivec3 place(ivec2 texel, out uint flags) {
  ivec2 tile = texel / uTileSize;
  uvec2 entry = texelFetch(uTiles, tile, 0).rg;
  flags = entry.g;
  return ivec3(texel - tile * uTileSize, int(entry.r));
}
vec4 jsRound(vec4 value) { return floor(value + 0.5); }
vec4 mixTexels(vec4 a, vec4 b, vec4 c, vec4 d, vec2 t) {
  return (a * (1.0 - t.x) + b * t.x) * (1.0 - t.y) + (c * (1.0 - t.x) + d * t.x) * t.y;
}
float coverTexel(ivec3 at, uint flags) {
  return (flags & HAS_COVER) != 0u ? texelFetch(uCover, at, 0).r : 0.0;
}
vec4 foregroundTexel(ivec3 at, uint flags) {
  return (flags & HAS_FOREGROUND) != 0u ? texelFetch(uForeground, at, 0) * 255.0 : vec4(0.0);
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 source = texelFetch(uSource, p, 0);
  if (source.x < 0.0 || p.x < uColumnRange.x || p.x >= uColumnRange.y) {
    outColor = uBackground / 255.0;
    return;
  }
  ivec2 first = ivec2(source.xy);
  ivec2 second = min(first + 1, uSourceSize - 1);
  uint fa, fb, fc, fd;
  ivec3 a = place(first, fa);
  ivec3 b = place(ivec2(second.x, first.y), fb);
  ivec3 c = place(ivec2(first.x, second.y), fc);
  ivec3 d = place(second, fd);
  vec2 t = source.zw;
  vec4 terrain = jsRound(mixTexels(texelFetch(uColor, a, 0), texelFetch(uColor, b, 0),
    texelFetch(uColor, c, 0), texelFetch(uColor, d, 0), t) * 255.0);
  vec4 color = terrain;
  float shows = texelFetch(uShows, p, 0).r;
  if (shows < 1.0) {
    // Cool alpine snow ridges gently toward glacial slate-blue instead of harsh dark ink.
    float snowMix = smoothstep(185.0, 228.0, min(terrain.r, min(terrain.g, terrain.b)));
    vec3 ridgeTint = mix(uRidgeColor, vec3(78.0, 106.0, 132.0), snowMix * 0.72);
    vec3 inked = floor(mix(ridgeTint, terrain.rgb, shows) + 0.5);
    float cover;
    if (uCoverNearest == 1) {
      uint flags;
      ivec3 at = place(min(first + ivec2(floor(t + 0.5)), uSourceSize - 1), flags);
      cover = coverTexel(at, flags);
    } else {
      cover = mix(mix(coverTexel(a, fa), coverTexel(b, fb), t.x), mix(coverTexel(c, fc), coverTexel(d, fd), t.x), t.y);
    }
    color = vec4(floor(mix(inked, terrain.rgb, cover) + 0.5), 255.0);
  }
  if (((fa | fb | fc | fd) & HAS_FOREGROUND) != 0u) {
    vec4 front = jsRound(mixTexels(foregroundTexel(a, fa), foregroundTexel(b, fb),
      foregroundTexel(c, fc), foregroundTexel(d, fd), t));
    float frontAlpha = front.a / 255.0;
    if (frontAlpha > 0.0) {
      float backAlpha = color.a / 255.0 * (1.0 - frontAlpha);
      float alpha = frontAlpha + backAlpha;
      color = jsRound(vec4((front.rgb * frontAlpha + color.rgb * backAlpha) / alpha, alpha * 255.0));
    }
  }
  outColor = color / 255.0;
}
`;

const DAB_FLOATS = 7;

/** The last whole-frame camera, kept so live frames redraw only what changed. */
let liveCamera: FullTerrainCameraGl | null = null;

/** Frees the camera kept for live frames. */
export function releaseLiveCamera(): void {
  liveCamera?.dispose();
  liveCamera = null;
}

/**
 * Renders a whole frame whose source image is complete; null to use the CPU
 * camera. `keepForLive` leaves the camera on the GPU for drawLiveCameraGl.
 */
export function renderFullTerrainCameraGl(
  dem: MountainDEMData,
  image: { width: number; height: number; data: Uint8ClampedArray },
  settings: FullTerrainCameraSettings & { projection: FullTerrainCameraProjection },
  layers: Pick<CameraGlTile, "foreground" | "standCover">,
  keepForLive = false,
): Uint8ClampedArray<ArrayBuffer> | null {
  const { width, height } = image;
  if (keepForLive) releaseLiveCamera();
  const camera = FullTerrainCameraGl.create(wholeFrameOptions(dem, settings, width, height));
  if (!camera) return null;
  let rendered = false;
  try {
    const pixels = new Uint8ClampedArray(width * height * 4);
    const tile = { x: 0, y: 0, width, height, data: image.data, ...layers };
    rendered = camera.renderBand(0, height, ["0,0"], () => tile, pixels);
    return rendered ? pixels : null;
  } finally {
    if (rendered && keepForLive) liveCamera = camera;
    else camera.dispose();
  }
}

function wholeFrameOptions(
  dem: MountainDEMData,
  settings: FullTerrainCameraSettings & { projection: FullTerrainCameraProjection },
  width: number,
  height: number,
): FullTerrainCameraGlOptions {
  return {
    dem,
    projection: settings.projection,
    settings,
    tileWidth: width,
    tileHeight: height,
    tileCapacity: 1,
    maxRows: height,
    standCover: "bilinear",
  };
}

/**
 * Draws a live frame from a composition that is still on the GPU and returns
 * the texture holding it, or null when the GPU cannot. The terrain and ridges
 * are drawn again only when the projection or the ridges changed.
 */
export function drawLiveCameraGl(
  dem: MountainDEMData,
  settings: FullTerrainCameraSettings & { projection: FullTerrainCameraProjection },
  size: { width: number; height: number },
  /** Color attachments 0 and 1 are the image and its foreground; `foreground` replaces the latter. */
  source: { framebuffer: WebGLFramebuffer; foreground?: Uint8ClampedArray },
  standCover?: Uint8Array | Uint8ClampedArray,
): WebGLTexture | null {
  const options = wholeFrameOptions(dem, settings, size.width, size.height);
  if (!liveCamera?.accepts(options)) {
    releaseLiveCamera();
    liveCamera = FullTerrainCameraGl.create(options);
  }
  const drawn = liveCamera?.drawLive(settings, source, standCover) ?? null;
  if (!drawn) releaseLiveCamera();
  return drawn;
}

/** Set when the GPU camera failed once; this worker then stays on the CPU. */
let disabled = false;

export class FullTerrainCameraGl {
  private readonly field: FieldGl;
  private options: FullTerrainCameraGlOptions;
  private readonly textures: WebGLTexture[] = [];
  private readonly framebuffers: WebGLFramebuffer[] = [];
  private readonly mesh: Record<string, WebGLTexture>;
  private readonly source: WebGLTexture;
  private readonly depth: WebGLTexture;
  private readonly shows: WebGLTexture;
  private readonly colorTiles: WebGLTexture;
  private readonly foregroundTiles: WebGLTexture;
  private readonly coverTiles: WebGLTexture;
  private readonly tileMap: WebGLTexture;
  private readonly depthBuffer: WebGLRenderbuffer;
  private readonly surfaceFramebuffer: WebGLFramebuffer;
  private readonly ridgeFramebuffer: WebGLFramebuffer;
  private readonly outputFramebuffer: WebGLFramebuffer;
  private readonly output: WebGLTexture;
  private readonly dabArray: WebGLVertexArrayObject;
  private readonly dabBuffer: WebGLBuffer;
  private readonly depthRange: readonly [number, number];
  private readonly tileColumns: number;
  private readonly tileEntries: Uint8Array;
  /** Tile key to its layer, least recently used first. */
  private readonly layers = new Map<string, number>();
  /** The stand cover the live tile holds. */
  private liveCover?: Uint8Array | Uint8ClampedArray;

  /** Null when the GPU cannot run this camera, so the caller uses the CPU. */
  static create(options: FullTerrainCameraGlOptions): FullTerrainCameraGl | null {
    if (disabled) return null;
    const { projection, tileCapacity, tileWidth, tileHeight } = options;
    return withField(
      Math.max(projection.width, projection.meshWidth, tileWidth),
      Math.max(options.maxRows, projection.meshHeight, tileHeight),
      (field) => {
        const { gl } = field;
        if (tileCapacity > Math.min(255, gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number)) return null;
        let camera: FullTerrainCameraGl | undefined;
        try {
          camera = new FullTerrainCameraGl(field, options);
          const error = gl.getError();
          if (error !== gl.NO_ERROR) throw new Error(`WebGL error ${error}`);
          return camera;
        } catch (error) {
          console.warn("GPU camera fell back to the CPU", error);
          disabled = true;
          camera?.dispose();
          return null;
        }
      },
    );
  }

  private constructor(field: FieldGl, options: FullTerrainCameraGlOptions) {
    this.field = field;
    this.options = options;
    const { gl } = field;
    const { projection, tileWidth, tileHeight, tileCapacity, maxRows } = options;
    const { width, fullHeight, meshWidth, meshHeight } = projection;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.mesh = {
      uMeshX: this.floatTexture(meshWidth, meshHeight, projection.x),
      uMeshY: this.floatTexture(meshWidth, meshHeight, projection.y),
      uMeshDepth: this.floatTexture(meshWidth, meshHeight, projection.depth),
      uMeshInverseDistance: projection.inverseDistance
        ? this.floatTexture(meshWidth, meshHeight, projection.inverseDistance)
        : this.floatTexture(1, 1, new Float32Array(1)),
      uColumns: this.positionTable(meshWidth, (width - 1) / Math.max(1, meshWidth - 1)),
      uRows: this.positionTable(meshHeight, (fullHeight - 1) / Math.max(1, meshHeight - 1)),
    };
    let nearest = -Infinity;
    let farthest = Infinity;
    for (let index = 0; index < projection.depth.length; index++) {
      const depth = projection.depth[index];
      if (depth > nearest) nearest = depth;
      if (depth < farthest) farthest = depth;
    }
    this.depthRange = [farthest, 1 / Math.max(1e-6, nearest - farthest)];

    this.source = this.storage(gl.RGBA32F, width, maxRows);
    this.depth = this.storage(gl.R32F, width, maxRows);
    this.shows = this.storage(gl.R16F, width, maxRows);
    this.output = this.storage(gl.RGBA8, width, maxRows);
    this.surfaceFramebuffer = this.framebuffer([this.source, this.depth]);
    this.depthBuffer = gl.createRenderbuffer()!;
    gl.bindRenderbuffer(gl.RENDERBUFFER, this.depthBuffer);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT32F, width, maxRows);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.depthBuffer);
    this.checkFramebuffer();
    this.ridgeFramebuffer = this.framebuffer([this.shows]);
    this.checkFramebuffer();
    this.outputFramebuffer = this.framebuffer([this.output]);
    this.checkFramebuffer();

    this.colorTiles = this.tileStorage(gl.RGBA8, tileWidth, tileHeight, tileCapacity);
    this.foregroundTiles = this.tileStorage(gl.RGBA8, tileWidth, tileHeight, tileCapacity);
    this.coverTiles = this.tileStorage(gl.R8, tileWidth, tileHeight, tileCapacity);
    this.tileColumns = Math.ceil(width / tileWidth);
    const tileRows = Math.ceil(fullHeight / tileHeight);
    this.tileEntries = new Uint8Array(this.tileColumns * tileRows * 2);
    this.tileMap = this.storage(gl.RG8UI, this.tileColumns, tileRows);

    this.dabArray = gl.createVertexArray()!;
    this.dabBuffer = gl.createBuffer()!;
    gl.bindVertexArray(this.dabArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dabBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, DAB_FLOATS * 4, 0);
    gl.vertexAttribDivisor(0, 1);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, DAB_FLOATS * 4, 16);
    gl.vertexAttribDivisor(1, 1);
    gl.bindVertexArray(null);
  }

  /** The most source tiles one band may sample. */
  get tileCapacity(): number {
    return this.options.tileCapacity;
  }

  /**
   * Renders rows rowStart..rowEnd into `destination`, which holds just those
   * rows at the full output width. `tileFor` is asked only for tiles the GPU
   * does not hold yet. Returns false when the GPU failed; the caller then
   * renders the band, and all later ones, on the CPU.
   */
  renderBand(
    rowStart: number,
    rowEnd: number,
    tileKeys: readonly string[],
    tileFor: (key: string) => CameraGlTile,
    destination: Uint8ClampedArray,
  ): boolean {
    if (disabled) return false;
    const { gl } = this.field;
    try {
      if (gl.isContextLost()) throw new Error("GPU context lost");
      this.uploadTiles(tileKeys, tileFor);
      this.drawSurface(rowStart, rowEnd);
      const ridgeColor = this.drawRidges(rowStart, rowEnd);
      this.compose(rowEnd - rowStart, ridgeColor);
      const { width } = this.options.projection;
      gl.readBuffer(gl.COLOR_ATTACHMENT0);
      gl.readPixels(0, 0, width, rowEnd - rowStart, gl.RGBA, gl.UNSIGNED_BYTE, destination);
      const error = gl.getError();
      if (error !== gl.NO_ERROR || gl.isContextLost()) throw new Error(`WebGL error ${error}`);
      return true;
    } catch (error) {
      console.warn("GPU camera fell back to the CPU", error);
      disabled = true;
      return false;
    } finally {
      // The context is shared: leave the state its other passes expect.
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);
      gl.bindVertexArray(null);
    }
  }

  /** Whether this whole-frame camera can draw a live frame with `options`. */
  accepts({ dem, projection, tileWidth, tileHeight }: FullTerrainCameraGlOptions): boolean {
    const own = this.options;
    return own.dem === dem && own.projection === projection
      && own.tileWidth === tileWidth && own.tileHeight === tileHeight
      && !this.field.gl.isContextLost();
  }

  /** Draws the whole frame from GPU layers, without reading it back; null when the GPU failed. */
  drawLive(
    settings: FullTerrainCameraSettings,
    source: { framebuffer: WebGLFramebuffer; foreground?: Uint8ClampedArray },
    standCover?: Uint8Array | Uint8ClampedArray,
  ): WebGLTexture | null {
    if (disabled) return null;
    const { gl } = this.field;
    const { tileWidth, tileHeight, projection } = this.options;
    const before = this.options.settings;
    this.options = { ...this.options, settings };
    try {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, source.framebuffer);
      const copyLayer = (attachment: number, target: WebGLTexture): void => {
        gl.readBuffer(attachment);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, target);
        gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 0, 0, tileWidth, tileHeight);
      };
      copyLayer(gl.COLOR_ATTACHMENT0, this.colorTiles);
      const tile = { x: 0, y: 0, width: tileWidth, height: tileHeight, data: new Uint8ClampedArray(0) };
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      if (source.foreground) this.uploadLayer(this.foregroundTiles, gl.RGBA, 0, tile, source.foreground);
      else copyLayer(gl.COLOR_ATTACHMENT1, this.foregroundTiles);
      const drawnBefore = this.layers.size > 0;
      if (standCover && (!drawnBefore || standCover !== this.liveCover)) {
        this.uploadLayer(this.coverTiles, gl.RED, 0, tile, standCover);
      }
      this.liveCover = standCover;
      this.tileEntries.set([0, standCover ? 3 : 1]);
      gl.bindTexture(gl.TEXTURE_2D, this.tileMap);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RG_INTEGER, gl.UNSIGNED_BYTE, this.tileEntries);
      this.layers.set("0,0", 0);
      if (!drawnBefore) this.drawSurface(0, projection.fullHeight);
      if (!drawnBefore || before.ridgePaths !== settings.ridgePaths
        || before.ridgeThicknessScale !== settings.ridgeThicknessScale
        || before.charcoalRidges !== settings.charcoalRidges) {
        gl.viewport(0, 0, projection.width, projection.fullHeight);
        this.drawRidges(0, projection.fullHeight);
      }
      this.compose(projection.fullHeight, fullTerrainCameraRidgeColor(settings));
      const error = gl.getError();
      if (error !== gl.NO_ERROR || gl.isContextLost()) throw new Error(`WebGL error ${error}`);
      return this.output;
    } catch (error) {
      console.warn("Live camera frame skipped", error);
      return null;
    } finally {
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);
      gl.bindVertexArray(null);
    }
  }

  dispose(): void {
    const { gl } = this.field;
    if (gl.isContextLost()) return;
    for (const created of this.textures) gl.deleteTexture(created);
    for (const created of this.framebuffers) gl.deleteFramebuffer(created);
    gl.deleteRenderbuffer(this.depthBuffer);
    gl.deleteVertexArray(this.dabArray);
    gl.deleteBuffer(this.dabBuffer);
    this.textures.length = 0;
    this.framebuffers.length = 0;
  }

  private uploadTiles(keys: readonly string[], tileFor: (key: string) => CameraGlTile): void {
    const { gl } = this.field;
    const { tileCapacity, tileWidth, tileHeight } = this.options;
    if (keys.length > tileCapacity) throw new Error("Camera band needs more tiles than the GPU holds");
    const needed = new Set(keys);
    let changed = false;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.activeTexture(gl.TEXTURE0);
    for (const key of keys) {
      const held = this.layers.get(key);
      if (held !== undefined) {
        this.layers.delete(key);
        this.layers.set(key, held);
        continue;
      }
      let layer = this.layers.size;
      if (layer >= tileCapacity) {
        for (const [candidate, candidateLayer] of this.layers) {
          if (needed.has(candidate)) continue;
          this.layers.delete(candidate);
          layer = candidateLayer;
          break;
        }
      }
      const tile = tileFor(key);
      this.uploadLayer(this.colorTiles, gl.RGBA, layer, tile, tile.data);
      if (tile.foreground) this.uploadLayer(this.foregroundTiles, gl.RGBA, layer, tile, tile.foreground);
      if (tile.standCover) this.uploadLayer(this.coverTiles, gl.RED, layer, tile, tile.standCover);
      const entry = (Math.floor(tile.y / tileHeight) * this.tileColumns + Math.floor(tile.x / tileWidth)) * 2;
      this.tileEntries[entry] = layer;
      this.tileEntries[entry + 1] = (tile.foreground ? 1 : 0) | (tile.standCover ? 2 : 0);
      this.layers.set(key, layer);
      changed = true;
    }
    if (!changed) return;
    gl.bindTexture(gl.TEXTURE_2D, this.tileMap);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.tileColumns, this.tileEntries.length / 2 / this.tileColumns,
      gl.RG_INTEGER, gl.UNSIGNED_BYTE, this.tileEntries);
  }

  private uploadLayer(
    target: WebGLTexture,
    format: number,
    layer: number,
    tile: CameraGlTile,
    data: Uint8Array | Uint8ClampedArray,
  ): void {
    const { gl } = this.field;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, target);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, tile.width, tile.height, 1, format, gl.UNSIGNED_BYTE, data);
  }

  private drawSurface(rowStart: number, rowEnd: number): void {
    const { gl } = this.field;
    const { projection } = this.options;
    const { width, fullHeight, meshWidth, meshHeight } = projection;
    const linked = this.use("camera surface", SURFACE_FRAGMENT, SURFACE_VERTEX, this.mesh);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.surfaceFramebuffer);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    gl.viewport(0, 0, width, rowEnd - rowStart);
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    // Nearer is larger, and an equal depth is overwritten by the later cell.
    gl.depthFunc(gl.GEQUAL);
    gl.clearBufferfv(gl.COLOR, 0, [-1, -1, 0, 0]);
    gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 0]);
    gl.clearBufferfv(gl.DEPTH, 0, [0]);
    const at = (name: string) => gl.getUniformLocation(linked, name);
    gl.uniform1i(at("uPerspective"), projection.inverseDistance ? 1 : 0);
    gl.uniform1i(at("uCellColumns"), meshWidth - 1);
    gl.uniform2f(at("uBandSize"), width, rowEnd - rowStart);
    gl.uniform1f(at("uRowStart"), rowStart);
    gl.uniform2f(at("uSourceScale"),
      (width - 1) / Math.max(1, meshWidth - 1), (fullHeight - 1) / Math.max(1, meshHeight - 1));
    gl.uniform2i(at("uSourceSize"), width, fullHeight);
    gl.uniform2f(at("uDepthRange"), this.depthRange[0], this.depthRange[1]);
    const firstCell = at("uFirstCell");
    for (const [firstRow, lastRow] of this.meshRowsReaching(rowStart, rowEnd)) {
      gl.uniform1i(firstCell, firstRow * (meshWidth - 1));
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, (lastRow - firstRow + 1) * (meshWidth - 1));
    }
    gl.disable(gl.DEPTH_TEST);
  }

  /** Runs of mesh cell rows with a block that can touch the band, from the projection's block bounds. */
  private meshRowsReaching(rowStart: number, rowEnd: number): Array<[number, number]> {
    const {
      meshHeight, meshBlockSize, meshBlockColumns, meshBlockRows, meshBlockMinY, meshBlockMaxY,
    } = this.options.projection;
    const lastCellRow = meshHeight - 2;
    if (!meshBlockSize || !meshBlockColumns || !meshBlockRows || !meshBlockMinY || !meshBlockMaxY) {
      return [[0, lastCellRow]];
    }
    const runs: Array<[number, number]> = [];
    for (let blockY = 0; blockY < meshBlockRows; blockY++) {
      let reaches = false;
      for (let blockX = 0; blockX < meshBlockColumns && !reaches; blockX++) {
        const block = blockY * meshBlockColumns + blockX;
        reaches = meshBlockMaxY[block] >= rowStart && meshBlockMinY[block] < rowEnd;
      }
      if (!reaches) continue;
      const first = blockY * meshBlockSize;
      const last = Math.min(lastCellRow, first + meshBlockSize - 1);
      const previous = runs[runs.length - 1];
      if (previous && previous[1] === first - 1) previous[1] = last;
      else runs.push([first, last]);
    }
    return runs;
  }

  /** Draws the dabs of paintMountainCameraSegment for the band's ridge strokes. */
  private drawRidges(rowStart: number, rowEnd: number): readonly [number, number, number] {
    const { gl } = this.field;
    const { dem, projection, settings } = this.options;
    const { segments, color, depthTolerance } =
      prepareFullTerrainCameraRidges(dem, projection, settings, rowStart, rowEnd);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.ridgeFramebuffer);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.clearBufferfv(gl.COLOR, 0, [1, 1, 1, 1]);
    const stepsOf = ({ a, b }: (typeof segments)[number]): number =>
      Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) * 1.8));
    let count = 0;
    for (const segment of segments) count += stepsOf(segment) + 1;
    if (count === 0) return color;
    const perspective = projection.cameraType === "perspective";
    const dabs = new Float32Array(count * DAB_FLOATS);
    let offset = 0;
    for (const segment of segments) {
      const { a, b, radius, opacity } = segment;
      const steps = stepsOf(segment);
      for (let step = 0; step <= steps; step++) {
        const t = step / steps;
        const x = a.x * (1 - t) + b.x * t;
        const y = a.y * (1 - t) + b.y * t - rowStart;
        const wholeX = Math.floor(x);
        const wholeY = Math.floor(y);
        dabs[offset] = wholeX;
        dabs[offset + 1] = wholeY;
        dabs[offset + 2] = x - wholeX;
        dabs[offset + 3] = y - wholeY;
        dabs[offset + 4] = radius;
        dabs[offset + 5] = opacity;
        dabs[offset + 6] = perspective
          ? -1 / (a.inverseDistance * (1 - t) + b.inverseDistance * t)
          : a.depth * (1 - t) + b.depth * t;
        offset += DAB_FLOATS;
      }
    }
    const linked = this.use("camera ridges", RIDGE_FRAGMENT, RIDGE_VERTEX, {
      uSource: this.source,
      uDepth: this.depth,
    });
    gl.uniform2f(gl.getUniformLocation(linked, "uBandSize"), projection.width, rowEnd - rowStart);
    gl.uniform1f(gl.getUniformLocation(linked, "uDepthTolerance"), depthTolerance);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ZERO, gl.SRC_COLOR);
    gl.bindVertexArray(this.dabArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dabBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, dabs, gl.STREAM_DRAW);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    gl.bindVertexArray(null);
    gl.disable(gl.BLEND);
    return color;
  }

  private compose(rows: number, ridgeColor: readonly [number, number, number]): void {
    const { gl } = this.field;
    const { projection, settings, tileWidth, tileHeight, standCover } = this.options;
    const { width, fullHeight } = projection;
    const linked = this.use("camera compose", COMPOSE_FRAGMENT, undefined, {
      uSource: this.source,
      uShows: this.shows,
      uTiles: this.tileMap,
    }, {
      uColor: this.colorTiles,
      uForeground: this.foregroundTiles,
      uCover: this.coverTiles,
    });
    const at = (name: string) => gl.getUniformLocation(linked, name);
    const background = settings.background ?? DEFAULT_CAMERA_BACKGROUND;
    gl.uniform2i(at("uTileSize"), tileWidth, tileHeight);
    gl.uniform2i(at("uSourceSize"), width, fullHeight);
    gl.uniform4f(at("uBackground"), background[0], background[1], background[2], background[3]);
    gl.uniform3f(at("uRidgeColor"), ridgeColor[0], ridgeColor[1], ridgeColor[2]);
    gl.uniform1i(at("uCoverNearest"), standCover === "nearest" ? 1 : 0);
    gl.uniform2i(at("uColumnRange"), settings.colStart ?? 0, settings.colEnd ?? width);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.outputFramebuffer);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.viewport(0, 0, width, rows);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private use(
    key: string,
    fragment: string,
    vertex: string | undefined,
    textures: Record<string, WebGLTexture>,
    arrays: Record<string, WebGLTexture> = {},
  ): WebGLProgram {
    const { gl } = this.field;
    const linked = program(this.field, key, fragment, vertex);
    gl.useProgram(linked);
    let unit = 0;
    for (const [target, bound] of [[gl.TEXTURE_2D, textures], [gl.TEXTURE_2D_ARRAY, arrays]] as const) {
      for (const [name, created] of Object.entries(bound)) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(target, created);
        gl.uniform1i(gl.getUniformLocation(linked, name), unit);
        unit++;
      }
    }
    return linked;
  }

  private newTexture(target: number): WebGLTexture {
    const { gl } = this.field;
    const created = gl.createTexture()!;
    this.textures.push(created);
    gl.bindTexture(target, created);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return created;
  }

  private storage(format: number, width: number, height: number): WebGLTexture {
    const { gl } = this.field;
    const created = this.newTexture(gl.TEXTURE_2D);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
    return created;
  }

  private tileStorage(format: number, width: number, height: number, layers: number): WebGLTexture {
    const { gl } = this.field;
    const created = this.newTexture(gl.TEXTURE_2D_ARRAY);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, format, width, height, layers);
    return created;
  }

  private floatTexture(width: number, height: number, data: Float32Array): WebGLTexture {
    const { gl } = this.field;
    const created = this.newTexture(gl.TEXTURE_2D);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, width, height, 0, gl.RED, gl.FLOAT, data);
    return created;
  }

  /** Source position of every mesh line, as its whole and fractional part. */
  private positionTable(count: number, scale: number): WebGLTexture {
    const { gl } = this.field;
    const data = new Float32Array(count * 2);
    for (let index = 0; index < count; index++) {
      const position = index * scale;
      data[index * 2] = Math.floor(position);
      data[index * 2 + 1] = position - Math.floor(position);
    }
    const created = this.newTexture(gl.TEXTURE_2D);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, count, 1, 0, gl.RG, gl.FLOAT, data);
    return created;
  }

  private framebuffer(targets: readonly WebGLTexture[]): WebGLFramebuffer {
    const { gl } = this.field;
    const created = gl.createFramebuffer()!;
    this.framebuffers.push(created);
    gl.bindFramebuffer(gl.FRAMEBUFFER, created);
    targets.forEach((target, index) => {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + index, gl.TEXTURE_2D, target, 0);
    });
    return created;
  }

  private checkFramebuffer(): void {
    const { gl } = this.field;
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error("Camera framebuffer incomplete");
    }
  }
}
