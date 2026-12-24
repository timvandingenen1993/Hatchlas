/**
 * The vegetation layer's final composition on the GPU.
 *
 * renderMountainDetailDEMWithCache blends ~40 full-size layers per pixel
 * (wash, water, ink, mountain illustration, stands, props). On the CPU that
 * loop cost ~550 ns per pixel, far more than uploading the layers, so it runs
 * here as one WebGL2 fragment pass. The layers go up as three texture arrays
 * (bytes, floats, RGBA), integer-typed so every byte reaches the shader
 * exactly. The shader repeats the CPU loop step for step, including each
 * rounding; float32 arithmetic can still land a value on the other side of a
 * rounding edge, so a channel can differ by a level now and then.
 *
 * Like the other passes (vegetationFieldGl.ts) it is synchronous and returns
 * null when the GPU is unavailable or fails, and the caller runs the CPU loop.
 *
 * Export tiles open a frame first (beginCompositeFrameGl): the passes that
 * make layers on the GPU then draw into the arrays, and only the finished
 * tile is read back.
 */
import { LINEAR_TO_SRGB, LINEAR_TO_SRGB_STEPS, SRGB_TO_ABSORPTION } from "./forestInkRenderer";
import {
  drawPass,
  frameFailed,
  program,
  registerTileProgram,
  texture,
  withField,
  type FieldGl,
  type LayerTarget,
  type VegetationLayerTargets,
} from "./vegetationFieldGl";

/** Byte layers, in texture-array order (U8_* in the shader). */
export const COMPOSITE_U8_LAYERS = [
  "biome", "ocean", "river", "waterAlpha", "wetlandPriority", "waterTone", "waveShadow", "waveLight",
  "turbulence", "outlineBank", "flowAlpha", "flowTone", "oceanFlowAlpha", "oceanFlowTone", "oceanWaveInk", "crest",
  "washShadow", "flowGuide", "vegetationShadow", "vegetationAlpha", "standCover", "propShadow",
  "standShare", "propCharcoal", "mountainInk", "roadClear",
] as const;
/** Float layers, in texture-array order (F32_* in the shader). */
export const COMPOSITE_F32_LAYERS = [
  "normElev", "hillshade", "ambientOcclusion", "slope", "tpi", "insolation", "siltDepth",
  "contourElevation", "backgroundTone", "backgroundNoise", "backgroundDryness", "siltCrease",
] as const;
/**
 * RGBA layers, in texture-array order (RGBA_* in the shader). The two water
 * layers hold the GPU water chain's packed bytes in place of byte layers.
 */
export const COMPOSITE_RGBA_LAYERS = ["prop", "standWash", "illustration", "material", "waterBody", "waterMarks"] as const;

type U8Layer = (typeof COMPOSITE_U8_LAYERS)[number];
type F32Layer = (typeof COMPOSITE_F32_LAYERS)[number];
type RGBALayer = (typeof COMPOSITE_RGBA_LAYERS)[number];
type RGB = readonly [number, number, number];

export interface VegetationCompositeGlInput {
  width: number;
  height: number;
  /** Pixels outside [x0, x1) x [y0, y1) stay zero, as in the CPU loop. */
  window: { x0: number; y0: number; x1: number; y1: number };
  /** Absent layers read as their CPU default (water tone 128, light 0.5, else 0). */
  u8: Partial<Record<U8Layer, Uint8Array | Uint8ClampedArray>>;
  f32: Partial<Record<F32Layer, Float32Array>>;
  rgba: Partial<Record<RGBALayer, Uint8Array | Uint8ClampedArray>>;
  washGrid: { rgba: Uint8Array; width: number; height: number; stride: number; startX: number; startY: number; radiusM: number };
  /** Wash colour per biome id 0..255 (RGB). */
  biomeColors: Float32Array;
  textureOffset: readonly [number, number];
  /** Map width the water marks' grain index runs over (the texture domain width). */
  grainStride: number;
  hillshadeStrength: number;
  aoStrength: number;
  flatShade: number;
  hasTerrainDarkness: boolean;
  waterTerrainShadeStrength: number;
  propTerrainShadeStrength: number;
  hasPropTerrainShade: boolean;
  showWaterDetails: boolean;
  silt: { color: RGB; layers: number };
  wash: { flowStrength: number; darkStrength: number; lightStrength: number; noiseStrength: number };
  dune: { enabled: boolean; coastalEnabled: boolean; colorVariation: number; highlight: number; washShadow: number; spot: RGB };
  contours: {
    show: boolean; interval: number; thickness: number; indexThickness: number; showIndex: boolean;
    indexEvery: number; opacity: number; color: RGB; indexColor: RGB;
  };
  colors: {
    waterShallow: RGB; waterDeep: RGB; waterOutline: RGB; waterFlow: RGB;
    oceanWaveInk: RGB;
    vegetationInk: RGB; aridInk: RGB; propOutline: RGB; flowGuide: RGB;
    meadow: RGB; dry: RGB;
  };
  biomeTransitionStrength: number;
  motifShadowStrength: number;
  oceanWaveInkOpacity: number;
  waterRiverBankHalo?: number;
  waterCenterSheen?: number;
  /** Settlements `[worldX, worldY, radiusPx]` driving surrounding farmland. */
  farmTowns?: readonly (readonly [number, number, number])[];
  /** Tunable farmland parameters from the inspector. */
  farmland?: {
    parcelScale: number;
    oceanSetback: number;
    maxSlopeDeg: number;
    maxElevation: number;
    intensity: number;
    pastureShare: number;
    hedgerowDensity: number;
    clearForests: boolean;
  };
  /** Layers already on the GPU; those given above are added to them. */
  frame?: CompositeFrameGl;
  /** Also return the camera's foreground props and the stand cover. */
  cameraLayers?: boolean;
  /** Return just the window's pixels instead of the whole frame. */
  cropToWindow?: boolean;
  /** Remember which arrays the GPU holds, so a live frame uploads only what changed. */
  holdLayers?: boolean;
}

/** A composition left on the GPU for a live preview frame. */
export interface LiveCompositeGl {
  /** Holds the composed image, and the camera's foreground as its second attachment. */
  framebuffer: WebGLFramebuffer;
  /** The composed image; the frame is its corner at texel 0, 0. */
  image: WebGLTexture;
  /** Read back only when asked for. */
  pixels?: Uint8ClampedArray<ArrayBuffer>;
  foreground?: Uint8ClampedArray<ArrayBuffer>;
}

export interface VegetationCompositeGlResult {
  /** Alpha 255 inside the window, zero outside. */
  pixels: Uint8ClampedArray<ArrayBuffer>;
  /** createForegroundPropRGBA without the roads. */
  foreground?: Uint8ClampedArray<ArrayBuffer>;
  /** The stand cover the frame's passes drew. */
  standCover?: Uint8Array<ArrayBuffer>;
}

const VERTEX = /* glsl */ `#version 300 es
void main() {
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}
`;

const layerConstants = (prefix: string, names: readonly string[]): string =>
  names.map((name, index) => `const int ${prefix}_${name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()} = ${index};`).join("\n");

const FRAGMENT = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2DArray;
precision highp sampler2DArray;
precision highp usampler2D;

uniform highp usampler2DArray uBytes;
uniform highp sampler2DArray uFloats;
uniform highp usampler2DArray uRGBA;
uniform highp usampler2D uWashGrid;
uniform highp sampler2D uBiomeColors;
uniform highp sampler2D uAbsorption;
uniform highp usampler2D uLinearToSrgb;

uniform int uBytePresent;
uniform int uFloatPresent;
uniform int uRGBAPresent;
uniform ivec2 uTextureOffset;
uniform int uGrainStride;
uniform ivec2 uWashSize;
uniform int uWashStride;
uniform ivec2 uWashStart;
uniform float uWashRadius;
uniform float uHillshadeStrength;
uniform float uAoStrength;
uniform float uFlatShade;
uniform int uHasDarkness;
uniform float uWaterShadeStrength;
uniform float uPropShadeStrength;
uniform int uHasPropShade;
uniform int uShowWaterDetails;
uniform vec3 uSiltColor;
uniform int uSiltLayers;
uniform float uFlowStrength;
uniform float uDarkWash;
uniform float uLightWash;
uniform float uWashNoiseStrength;
uniform int uDuneEnabled;
uniform int uCoastalDuneEnabled;
uniform float uDuneColorVariation;
uniform float uDuneHighlight;
uniform float uDuneWashShadow;
uniform vec3 uDuneSpot;
uniform int uShowContours;
uniform float uContourInterval;
uniform float uContourThickness;
uniform float uContourIndexThickness;
uniform int uShowIndexContours;
uniform float uContourIndexEvery;
uniform float uContourOpacity;
uniform vec3 uContourColor;
uniform vec3 uContourIndexColor;
uniform vec3 uWaterShallow;
uniform vec3 uWaterDeep;
uniform vec3 uWaterOutline;
uniform vec3 uWaterFlow;
uniform vec3 uOceanWaveInk;
uniform float uOceanWaveInkOpacity;
uniform float uWaterRiverBankHalo;
uniform float uWaterCenterSheen;
uniform vec3 uVegetationInk;
uniform vec3 uAridInk;
uniform vec3 uPropOutline;
uniform vec3 uFlowGuide;
uniform vec3 uMeadow;
uniform vec3 uDry;
uniform float uTransitionStrength;
uniform float uMotifShadowStrength;
uniform int uLinearSteps;
uniform int uFarmTownCount;
uniform vec3 uFarmTowns[64];
uniform float uFarmParcelScale;
uniform float uFarmOceanSetback;
uniform float uFarmMaxSlope;
uniform float uFarmMaxElev;
uniform float uFarmIntensity;
uniform float uFarmPastureShare;
uniform float uFarmHedgerowDensity;
uniform int uFarmClearForests;

layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outForeground;

${layerConstants("U8", COMPOSITE_U8_LAYERS)}
${layerConstants("F32", COMPOSITE_F32_LAYERS)}
${layerConstants("RGBA", COMPOSITE_RGBA_LAYERS)}

ivec2 pixel;

float jsRound(float value) { return floor(value + 0.5); }
vec3 jsRound3(vec3 value) { return floor(value + 0.5); }
float clamp01(float value) { return clamp(value, 0.0, 1.0); }
float smoothstepJs(float edge0, float edge1, float value) {
  float t = clamp((value - edge0) / (edge1 - edge0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

float byteLayer(int layer, float fallback) {
  if ((uBytePresent & (1 << layer)) == 0) return fallback;
  return float(texelFetch(uBytes, ivec3(pixel, layer), 0).r);
}
float floatLayer(int layer, float fallback) {
  if ((uFloatPresent & (1 << layer)) == 0) return fallback;
  return texelFetch(uFloats, ivec3(pixel, layer), 0).r;
}
bool hasRGBA(int layer) { return (uRGBAPresent & (1 << layer)) != 0; }
vec4 rgbaLayer(int layer) {
  if (!hasRGBA(layer)) return vec4(0.0);
  return vec4(texelFetch(uRGBA, ivec3(pixel, layer), 0));
}

vec3 biomeColor(int biome) { return texelFetch(uBiomeColors, ivec2(biome, 0), 0).rgb; }

vec3 mixRGB(vec3 a, vec3 b, float amount) {
  float t = clamp01(amount);
  return a * (1.0 - t) + b * t;
}
float blendChannel(float base, float contour, float alpha) {
  return jsRound(base * (1.0 - alpha) + contour * alpha);
}
vec3 blend(vec3 base, vec3 contour, float alpha) {
  return vec3(blendChannel(base.r, contour.r, alpha), blendChannel(base.g, contour.g, alpha), blendChannel(base.b, contour.b, alpha));
}

// cartographicStrokeRenderer.hash01
float hashCart(int value, int salt) {
  uint hash = (uint(value) ^ 0x9e3779b9u) * uint(salt) + 0x7f4a7c15u;
  hash = (hash ^ (hash >> 16)) * 0x45d9f3bu;
  hash = (hash ^ (hash >> 13)) * 0x45d9f3bu;
  return float(hash ^ (hash >> 16)) / 4294967296.0;
}

// forestInkRenderer.mixPaintChannel
float mixPaintChannel(float ground, float paint, float amount) {
  int groundIndex = int(clamp(jsRound(ground), 0.0, 255.0));
  if (amount <= 0.0) return float(groundIndex);
  int paintIndex = int(clamp(jsRound(paint), 0.0, 255.0));
  if (amount >= 1.0) return float(paintIndex);
  float ks = texelFetch(uAbsorption, ivec2(groundIndex, 0), 0).r * (1.0 - amount)
    + texelFetch(uAbsorption, ivec2(paintIndex, 0), 0).r * amount;
  float linearValue = 1.0 + ks - sqrt(ks * ks + 2.0 * ks);
  int step = int(jsRound(clamp01(linearValue) * float(uLinearSteps)));
  return float(texelFetch(uLinearToSrgb, ivec2(step % 128, step / 128), 0).r);
}

// riverSilt.riverSiltCoverage / shadeRiverSilt
float siltCoverage(float depth) {
  if (!(depth > 0.0)) return 0.0;
  return smoothstepJs(0.0, 0.35, depth * float(max(1, uSiltLayers)));
}
vec3 shadeRiverSilt(vec3 base, float depth) {
  if (!(depth > 0.0)) return base;
  int passes = max(1, uSiltLayers);
  float position = depth * float(passes);
  int band = min(passes - 1, int(floor(position)));
  float coverage = smoothstepJs(0.0, 0.35, position);
  float tone = 1.0 + ((band % 2) == 0 ? 0.03 : -0.03) - float(band) * 0.015;
  float amount = coverage * 0.9;
  return base + (uSiltColor * tone - base) * amount;
}

// desertDunes.shadeDuneSand
vec3 shadeDuneSand(vec3 sand, float tone, float patchNoise) {
  float toSpot = smoothstepJs(0.0, 0.55, patchNoise) * uDuneColorVariation * 0.7;
  float bleach = smoothstepJs(0.15, 0.7, -patchNoise) * uDuneColorVariation * 0.3;
  vec3 spotted = sand + (uDuneSpot - sand) * toSpot;
  vec3 base = spotted + (255.0 - spotted) * bleach;
  float light = max(0.0, tone - 0.5) * 2.0 * uDuneHighlight * 0.8;
  float shade = max(0.0, 0.5 - tone) * 2.0 * uDuneWashShadow;
  return vec3(
    (base.r + (255.0 - base.r) * light) * (1.0 - shade * 0.4),
    (base.g + (255.0 - base.g) * light) * (1.0 - shade * 0.43),
    (base.b + (255.0 - base.b) * light) * (1.0 - shade * 0.43));
}

// mountainTerrainTint.tintMountainLand
float luminance(vec3 color) { return color.r * 0.299 + color.g * 0.587 + color.b * 0.114; }
float baseGreenAmount(float slopeDeg, float normElev, float tpi) {
  float flatness = 1.0 - smoothstepJs(6.0, 16.0, slopeDeg);
  float ridge = clamp(tpi / 60.0, -1.0, 1.0);
  return (flatness * 0.6 + max(0.0, -ridge) * 0.15) * (1.0 - smoothstepJs(0.55, 0.85, normElev));
}
vec3 tintMountainLand(vec3 base, float slopeDeg, float normElev, float tpi, float insolation, float noise) {
  float baseLum = luminance(base);
  float steep = smoothstepJs(28.0, 45.0, slopeDeg);
  float highness = smoothstepJs(0.5, 1.0, normElev);
  float ridge = clamp(tpi / 60.0, -1.0, 1.0);
  vec3 color = base;
  float greenLum = max(1.0, luminance(uMeadow));
  float greenGain = clamp(baseLum / greenLum, 0.5, 1.6);
  float greenAmount = clamp01(baseGreenAmount(slopeDeg, normElev, tpi) * (1.0 + noise * 0.35));
  color += (uMeadow * greenGain - color) * greenAmount;
  float lum = luminance(color);
  float coolAmount = min(1.0, steep * 0.35 + highness * 0.22);
  color += (lum * vec3(0.94, 1.0, 1.1) - color) * coolAmount;
  float warmth = (insolation - 0.5) * 2.0;
  float value = 1.0 + ridge * 0.08 + noise * 0.08;
  color.r *= value * (1.0 + warmth * 0.08 + noise * 0.03);
  color.g *= value * (1.0 + warmth * 0.03);
  color.b *= value * (1.0 - warmth * 0.08 - noise * 0.03);
  return clamp(color, 0.0, 255.0);
}

vec3 waterWash(float shallowness) {
  float t = clamp01(shallowness);
  vec3 base = uWaterDeep * (1.0 - t) + uWaterShallow * t;
  // Luminous pale aqua-white paper sheen down river centers & shallow lake rims.
  float sheen = smoothstepJs(0.86, 1.0, t) * uWaterCenterSheen;
  return jsRound3(base * (1.0 - sheen) + vec3(242.0, 250.0, 252.0) * sheen);
}

bool isInlandWaterAt(ivec2 coord, ivec2 texSize, bool packedWater) {
  ivec2 c = clamp(coord, ivec2(0), texSize - ivec2(1));
  if ((uBytePresent & (1 << U8_OCEAN)) != 0 && texelFetch(uBytes, ivec3(c, U8_OCEAN), 0).r > 0u) return false;
  if (packedWater) {
    return texelFetch(uRGBA, ivec3(c, RGBA_WATER_BODY), 0).r > 110u;
  }
  if ((uBytePresent & (1 << U8_WATER_ALPHA)) == 0) return false;
  return texelFetch(uBytes, ivec3(c, U8_WATER_ALPHA), 0).r > 110u;
}
float computeRiverBankHalo(ivec2 px, float domainScale, bool packedWater) {
  ivec2 texSize = textureSize(uBytes, 0).xy;
  int r1 = max(1, int(floor(1.55 * domainScale + 0.5)));
  int r1d = max(1, int(floor(1.1 * domainScale + 0.5)));
  int r2 = max(2, int(floor(3.0 * domainScale + 0.5)));
  int r2d = max(1, int(floor(2.15 * domainScale + 0.5)));
  int nearHits = 0;
  if (isInlandWaterAt(px + ivec2(r1, 0), texSize, packedWater)) nearHits++;
  if (isInlandWaterAt(px + ivec2(-r1, 0), texSize, packedWater)) nearHits++;
  if (isInlandWaterAt(px + ivec2(0, r1), texSize, packedWater)) nearHits++;
  if (isInlandWaterAt(px + ivec2(0, -r1), texSize, packedWater)) nearHits++;
  if (isInlandWaterAt(px + ivec2(r1d, r1d), texSize, packedWater)) nearHits++;
  if (isInlandWaterAt(px + ivec2(-r1d, r1d), texSize, packedWater)) nearHits++;
  if (isInlandWaterAt(px + ivec2(r1d, -r1d), texSize, packedWater)) nearHits++;
  if (isInlandWaterAt(px + ivec2(-r1d, -r1d), texSize, packedWater)) nearHits++;
  int farHits = 0;
  if (isInlandWaterAt(px + ivec2(r2, 0), texSize, packedWater)) farHits++;
  if (isInlandWaterAt(px + ivec2(-r2, 0), texSize, packedWater)) farHits++;
  if (isInlandWaterAt(px + ivec2(0, r2), texSize, packedWater)) farHits++;
  if (isInlandWaterAt(px + ivec2(0, -r2), texSize, packedWater)) farHits++;
  if (isInlandWaterAt(px + ivec2(r2d, r2d), texSize, packedWater)) farHits++;
  if (isInlandWaterAt(px + ivec2(-r2d, r2d), texSize, packedWater)) farHits++;
  if (isInlandWaterAt(px + ivec2(r2d, -r2d), texSize, packedWater)) farHits++;
  if (isInlandWaterAt(px + ivec2(-r2d, -r2d), texSize, packedWater)) farHits++;
  return clamp01(float(nearHits) * 0.42 + float(farHits) * 0.18);
}

float farmHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}
float farmValueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = p - i;
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = farmHash(i);
  float b = farmHash(i + vec2(1.0, 0.0));
  float c = farmHash(i + vec2(0.0, 1.0));
  float d = farmHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
bool isOceanAt(ivec2 coord, ivec2 texSize) {
  if ((uBytePresent & (1 << U8_OCEAN)) == 0) return false;
  ivec2 clamped = clamp(coord, ivec2(0), texSize - ivec2(1));
  return texelFetch(uBytes, ivec3(clamped, U8_OCEAN), 0).r > 0u;
}
float computeOceanClear(ivec2 px, float domainScale) {
  if ((uBytePresent & (1 << U8_OCEAN)) == 0 || uFarmOceanSetback <= 0.001) return 1.0;
  float sb = uFarmOceanSetback;
  ivec2 texSize = textureSize(uBytes, 0).xy;
  int r0 = max(1, int(floor(4.5 * sb * domainScale + 0.5)));
  if (isOceanAt(px + ivec2(r0, 0), texSize) || isOceanAt(px + ivec2(-r0, 0), texSize) ||
      isOceanAt(px + ivec2(0, r0), texSize) || isOceanAt(px + ivec2(0, -r0), texSize)) {
    return 0.0;
  }
  int r1 = max(2, int(floor(9.5 * sb * domainScale + 0.5)));
  int r1d = max(1, int(floor(6.7 * sb * domainScale + 0.5)));
  if (isOceanAt(px + ivec2(r1, 0), texSize) || isOceanAt(px + ivec2(-r1, 0), texSize) ||
      isOceanAt(px + ivec2(0, r1), texSize) || isOceanAt(px + ivec2(0, -r1), texSize) ||
      isOceanAt(px + ivec2(r1d, r1d), texSize) || isOceanAt(px + ivec2(-r1d, r1d), texSize) ||
      isOceanAt(px + ivec2(r1d, -r1d), texSize) || isOceanAt(px + ivec2(-r1d, -r1d), texSize)) {
    return 0.0;
  }
  int r2 = max(3, int(floor(16.5 * sb * domainScale + 0.5)));
  int r2d = max(2, int(floor(11.7 * sb * domainScale + 0.5)));
  int outerHits = 0;
  if (isOceanAt(px + ivec2(r2, 0), texSize)) outerHits++;
  if (isOceanAt(px + ivec2(-r2, 0), texSize)) outerHits++;
  if (isOceanAt(px + ivec2(0, r2), texSize)) outerHits++;
  if (isOceanAt(px + ivec2(0, -r2), texSize)) outerHits++;
  if (isOceanAt(px + ivec2(r2d, r2d), texSize)) outerHits++;
  if (isOceanAt(px + ivec2(-r2d, r2d), texSize)) outerHits++;
  if (isOceanAt(px + ivec2(r2d, -r2d), texSize)) outerHits++;
  if (isOceanAt(px + ivec2(-r2d, -r2d), texSize)) outerHits++;
  return clamp01(1.0 - float(outerHits) * 0.42);
}
bool nearBisector(vec2 q, vec2 a, vec2 b, float tol) {
  vec2 ab = b - a;
  float len2 = dot(ab, ab);
  if (len2 < 1e-4) return false;
  vec2 mid = 0.5 * (a + b);
  float dist = abs(dot(q - mid, ab)) / sqrt(len2);
  return dist <= tol;
}
vec4 applyFarmland(vec3 rgb, ivec2 px, vec2 worldPos, float domainScale, int biome, float slopeDeg, float normElev, float siltDepth, float washShade, float roadKeep) {
  if (uFarmTownCount <= 0) return vec4(rgb, 0.0);
  if (biome != 3 && biome != 4 && biome != 5 && biome != 7 && biome != 9 && biome != 18 && biome != 20) return vec4(rgb, 0.0);
  float slopeMask = 1.0 - smoothstepJs(uFarmMaxSlope * 0.55, uFarmMaxSlope, slopeDeg);
  float elevMask = 1.0 - smoothstepJs(uFarmMaxElev * 0.52, uFarmMaxElev, normElev);
  float topoMask = slopeMask * elevMask;
  if (topoMask <= 0.01) return vec4(rgb, 0.0);

  float parcelPx = 17.5 * uFarmParcelScale * domainScale;
  bool nearAnyTown = false;
  for (int t = 0; t < 64; t++) {
    if (t >= uFarmTownCount) break;
    float maxReach = uFarmTowns[t].z * 1.62 + parcelPx * 1.5;
    vec2 dt = worldPos - uFarmTowns[t].xy;
    if (dot(dt, dt) <= maxReach * maxReach) {
      nearAnyTown = true;
      break;
    }
  }
  if (!nearAnyTown) return vec4(rgb, 0.0);

  vec2 p = worldPos / parcelPx;
  vec2 ip = floor(p);
  float d1 = 999.0;
  float d2 = 999.0;
  float d3 = 999.0;
  vec2 bestCell = ip;
  vec2 bestCenter = ip;
  vec2 secondCenter = ip + vec2(1.0, 0.0);
  vec2 thirdCenter = ip + vec2(0.0, 1.0);
  vec2 bestDelta = vec2(0.0);
  for (int oy = -1; oy <= 1; oy++) {
    for (int ox = -1; ox <= 1; ox++) {
      vec2 cell = ip + vec2(float(ox), float(oy));
      vec2 jitter = vec2(
        0.18 + 0.64 * farmHash(cell + vec2(13.7, 29.3)),
        0.18 + 0.64 * farmHash(cell + vec2(47.1, 11.9))
      );
      vec2 center = cell + jitter;
      vec2 delta = p - center;
      float d = length(delta);
      if (d < d1) {
        d3 = d2;
        thirdCenter = secondCenter;
        d2 = d1;
        secondCenter = bestCenter;
        d1 = d;
        bestCell = cell;
        bestCenter = center;
        bestDelta = delta;
      } else if (d < d2) {
        d3 = d2;
        thirdCenter = secondCenter;
        d2 = d;
        secondCenter = center;
      } else if (d < d3) {
        d3 = d;
        thirdCenter = center;
      }
    }
  }

  vec2 parcelWorld = bestCenter * parcelPx;
  float hParcel = farmHash(bestCell + vec2(91.3, 23.7));
  float warp = (farmValueNoise(parcelWorld / (85.0 * domainScale) + vec2(4.7, 9.1)) - 0.5) * 0.58
    + (farmValueNoise(parcelWorld / (36.0 * domainScale) + vec2(17.3, 2.5)) - 0.5) * 0.22;
  float minNormDist = 999.0;
  for (int t = 0; t < 64; t++) {
    if (t >= uFarmTownCount) break;
    float nd = length(parcelWorld - uFarmTowns[t].xy) / max(1.0, uFarmTowns[t].z) + warp;
    if (nd < minNormDist) minNormDist = nd;
  }
  float siltBonus = min(0.14, siltDepth * 0.25);
  float townInfluence = 1.0 - smoothstepJs(0.68, 1.04, minNormDist + (hParcel - 0.5) * 0.24 - siltBonus);
  if (townInfluence <= 0.01) return vec4(rgb, 0.0);

  float oceanClear = computeOceanClear(px, domainScale);
  if (oceanClear <= 0.01) return vec4(rgb, 0.0);

  float farmMask = townInfluence * oceanClear * topoMask;
  if (farmMask <= 0.01) return vec4(rgb, 0.0);

  float edgeDist = (d2 - d1) * parcelPx;
  float h1 = farmHash(bestCell + vec2(3.1, 17.3));
  float h2 = farmHash(bestCell + vec2(31.7, 5.9));
  float h3 = farmHash(bestCell + vec2(71.3, 43.1));
  float cropCut = clamp01(1.0 - uFarmPastureShare);
  bool isPasture = h1 >= cropCut;

  vec3 parcelCol;
  if (isPasture) {
    float pt = (h1 - cropCut) / max(0.01, 1.0 - cropCut);
    parcelCol = pt < 0.37
      ? vec3(184.0, 204.0, 132.0)
      : pt < 0.71
        ? vec3(170.0, 196.0, 124.0)
        : vec3(198.0, 208.0, 140.0);
    float mottle = (farmValueNoise(worldPos / (7.5 * domainScale) + vec2(2.3, 8.1)) - 0.5) * 18.0;
    parcelCol = clamp(parcelCol + vec3(mottle * 0.8, mottle, mottle * 0.5), 0.0, 255.0);
  } else {
    float ctNorm = h1 / max(0.01, cropCut);
    parcelCol = ctNorm < 0.32
      ? vec3(238.0, 224.0, 178.0)
      : ctNorm < 0.61
        ? vec3(226.0, 206.0, 148.0)
        : ctNorm < 0.82
          ? vec3(219.0, 201.0, 154.0)
          : vec3(210.0, 184.0, 140.0);
  }
  float washAlpha = min(0.92, farmMask * (isPasture ? 0.68 : 0.78) * uFarmIntensity);
  vec3 outRgb = jsRound3(mix(rgb, min(vec3(255.0), parcelCol * washShade), washAlpha));

  if (!isPasture) {
    float theta = h2 * 3.14159265;
    float ct = cos(theta);
    float st = sin(theta);
    float u = bestDelta.x * ct + bestDelta.y * st;
    float v = -bestDelta.x * st + bestDelta.y * ct;
    float vCurved = v + sin(u * 3.4 + h3 * 6.2831853) * 0.08;
    float furrowPx = 1.65 * (0.65 + 0.35 * uFarmParcelScale) * domainScale;
    float phase = fract((vCurved * parcelPx) / furrowPx);
    float dFurrow = min(phase, 1.0 - phase) * furrowPx;
    float strokeHalf = 0.28 * domainScale;
    float headland = smoothstepJs(1.25 * domainScale, 2.4 * domainScale, edgeDist);
    float furrowInk = min(0.85, (1.0 - smoothstepJs(strokeHalf * 0.55, strokeHalf + 0.4, dFurrow))
      * headland * farmMask * 0.42 * uFarmIntensity);
    if (furrowInk > 0.01) outRgb = blend(outRgb, vec3(88.0, 66.0, 44.0), furrowInk);
  } else {
    // Subtle grazed grass tufts & clover specks on pastures.
    vec2 tuftCell = floor(worldPos / (2.0 * domainScale));
    float tuftH = farmHash(tuftCell + vec2(53.1, 19.7));
    if (tuftH > 0.945 && edgeDist > 1.5 * domainScale) {
      vec2 tf = fract(worldPos / (2.0 * domainScale)) - vec2(0.5);
      float td = length(tf * vec2(1.0, 1.8));
      float tuftInk = (1.0 - smoothstepJs(0.18, 0.46, td)) * farmMask * 0.28 * uFarmIntensity;
      if (tuftInk > 0.01) outRgb = blend(outRgb, vec3(74.0, 98.0, 54.0), tuftInk);
    }
  }

  // Subtle field boundary lane / ditch line.
  float borderInk = min(0.85, (1.0 - smoothstepJs(0.32 * domainScale, 0.82 * domainScale, edgeDist))
    * farmMask * 0.38 * uFarmIntensity);
  if (borderInk > 0.01) outRgb = blend(outRgb, vec3(70.0, 64.0, 42.0), borderInk);

  // Living bocage hedgerow bushes & scattered trees along field borders & corners.
  float hedgeScale = (0.72 + 0.28 * uFarmParcelScale) * domainScale;
  if (uFarmHedgerowDensity > 0.01 && edgeDist < 3.5 * hedgeScale && roadKeep > 0.1) {
    vec2 c1 = bestCenter * parcelPx;
    vec2 c2 = secondCenter * parcelPx;
    vec2 c3 = thirdCenter * parcelPx;
    float gridPx = 3.8 * hedgeScale;
    vec2 gp = floor(worldPos / gridPx);
    float tol = 1.15 * hedgeScale;
    float bestShadow = 0.0;
    float bestCrownAlpha = 0.0;
    float bestOutlineAlpha = 0.0;
    vec3 bestCrownCol = vec3(86.0, 122.0, 64.0);
    for (int hy = -1; hy <= 1; hy++) {
      for (int hx = -1; hx <= 1; hx++) {
        vec2 hc = gp + vec2(float(hx), float(hy));
        float hExist = farmHash(hc + vec2(19.3, 61.7));
        if (hExist > uFarmHedgerowDensity) continue;
        vec2 hj = vec2(
          0.16 + 0.68 * farmHash(hc + vec2(37.1, 83.9)),
          0.16 + 0.68 * farmHash(hc + vec2(71.7, 13.3))
        );
        vec2 treePos = (hc + hj) * gridPx;
        bool b12 = nearBisector(treePos, c1, c2, tol);
        bool b13 = nearBisector(treePos, c1, c3, tol);
        bool b23 = nearBisector(treePos, c2, c3, tol);
        int hits = (b12 ? 1 : 0) + (b13 ? 1 : 0) + (b23 ? 1 : 0);
        if (hits == 0) continue;

        float hKind = farmHash(hc + vec2(5.7, 97.1));
        float hR = farmHash(hc + vec2(43.3, 29.1));
        float hA = farmHash(hc + vec2(11.9, 53.7));
        float hTone = farmHash(hc + vec2(89.1, 7.3));
        bool isTree = (hits >= 2 && hKind < 0.78) || hKind < 0.30;
        float radius = (isTree ? (1.28 + 0.72 * hR) : (0.68 + 0.46 * hR)) * hedgeScale;

        vec2 rel = worldPos - treePos;
        float dShad = length(rel - vec2(0.36, 0.38) * radius);
        float shad = (1.0 - smoothstepJs(radius * 0.55, radius * 1.15, dShad)) * (isTree ? 0.36 : 0.24);
        bestShadow = max(bestShadow, shad);

        float dist = length(rel);
        if (dist > radius * 1.45) continue;
        float ang = atan(rel.y, rel.x);
        float lobe = 1.0 + 0.13 * sin(ang * 3.0 + hA * 6.2831853) + 0.07 * cos(ang * 5.0 - hTone * 6.2831853);
        float rEff = radius * lobe;
        float soft = max(0.35, 0.24 * hedgeScale);
        float inside = 1.0 - smoothstepJs(rEff - soft, rEff + soft * 0.6, dist);
        float outline = (1.0 - smoothstepJs(0.18 * hedgeScale, 0.46 * hedgeScale, abs(dist - rEff))) * (isTree ? 0.86 : 0.74);
        if (inside > bestCrownAlpha) {
          bestCrownAlpha = inside;
          float sunLit = clamp01(0.54 - (rel.x + rel.y) / (1.85 * max(0.5, rEff)));
          vec3 hiCol = isTree
            ? mix(vec3(114.0, 152.0, 80.0), vec3(132.0, 162.0, 86.0), hTone)
            : mix(vec3(106.0, 146.0, 76.0), vec3(126.0, 156.0, 84.0), hTone);
          vec3 loCol = isTree
            ? vec3(52.0, 88.0, 46.0)
            : vec3(62.0, 96.0, 50.0);
          bestCrownCol = jsRound3(mix(loCol, hiCol, sunLit) * (0.74 + 0.26 * washShade));
        }
        bestOutlineAlpha = max(bestOutlineAlpha, outline);
      }
    }
    float hedgeGate = smoothstepJs(0.16, 0.44, farmMask) * roadKeep * min(1.0, uFarmIntensity);
    if (bestShadow > 0.01) outRgb = blend(outRgb, vec3(48.0, 58.0, 38.0), bestShadow * hedgeGate);
    if (bestCrownAlpha > 0.01) outRgb = blend(outRgb, bestCrownCol, bestCrownAlpha * 0.94 * hedgeGate);
    if (bestOutlineAlpha > 0.01) outRgb = blend(outRgb, vec3(36.0, 50.0, 34.0), bestOutlineAlpha * hedgeGate);
  }
  return vec4(outRgb, farmMask);
}

// The biome wash field's sample(): (colour, transition).
vec4 washSample(int biome, bool ocean, bool river) {
  vec3 center = biomeColor(biome);
  if (uWashRadius <= 0.0 || biome == 0 || biome == 6 || biome == 8 || ocean || river) return vec4(center, 0.0);
  int globalX = uTextureOffset.x + pixel.x;
  int globalY = uTextureOffset.y + pixel.y;
  int minX = max(0, globalX / uWashStride - uWashStart.x);
  int minY = max(0, globalY / uWashStride - uWashStart.y);
  if (texelFetch(uWashGrid, ivec2(minX, minY), 0).a > 0u) return vec4(center, 0.0);
  float sampleX = clamp(float(globalX) / float(uWashStride) - float(uWashStart.x), 0.0, float(uWashSize.x - 1));
  float sampleY = clamp(float(globalY) / float(uWashStride) - float(uWashStart.y), 0.0, float(uWashSize.y - 1));
  int x0 = int(floor(sampleX));
  int y0 = int(floor(sampleY));
  int x1 = min(uWashSize.x - 1, x0 + 1);
  int y1 = min(uWashSize.y - 1, y0 + 1);
  float tx = sampleX - float(x0);
  float ty = sampleY - float(y0);
  vec3 topLeft = vec3(texelFetch(uWashGrid, ivec2(x0, y0), 0).rgb);
  vec3 topRight = vec3(texelFetch(uWashGrid, ivec2(x1, y0), 0).rgb);
  vec3 bottomLeft = vec3(texelFetch(uWashGrid, ivec2(x0, y1), 0).rgb);
  vec3 bottomRight = vec3(texelFetch(uWashGrid, ivec2(x1, y1), 0).rgb);
  vec3 top = topLeft * (1.0 - tx) + topRight * tx;
  vec3 bottom = bottomLeft * (1.0 - tx) + bottomRight * tx;
  vec3 color = top * (1.0 - ty) + bottom * ty;
  vec3 difference = abs(color - center);
  return vec4(color, min(1.0, max(difference.r, max(difference.g, difference.b)) / 36.0));
}

void main() {
  pixel = ivec2(gl_FragCoord.xy);
  // The water marks' charcoal tooth follows map coordinates (see the CPU loop).
  int index = (uTextureOffset.y + pixel.y) * uGrainStride + uTextureOffset.x + pixel.x;

  vec4 prop = rgbaLayer(RGBA_PROP);
  float propCharcoal = byteLayer(U8_PROP_CHARCOAL, 0.0) / 255.0;
  float rasterPropCoverage = max(prop.a / 255.0, propCharcoal);
  float normElev = floatLayer(F32_NORM_ELEV, 0.0);
  float effectiveShade = 1.0 - uHillshadeStrength * (1.0 - floatLayer(F32_HILLSHADE, 0.0)
    * (1.0 - uAoStrength + uAoStrength * floatLayer(F32_AMBIENT_OCCLUSION, 0.0)));
  float terrainDarkness = uHasDarkness == 1
    ? clamp01((uFlatShade - effectiveShade) / max(0.01, uFlatShade))
    : 0.0;
  int biome = int(byteLayer(U8_BIOME, 0.0));
  bool ocean = byteLayer(U8_OCEAN, 0.0) > 0.0;
  bool river = byteLayer(U8_RIVER, 0.0) > 0.0;
  bool dune = (uDuneEnabled == 1 && biome == 15) || (uCoastalDuneEnabled == 1 && biome == 11);
  float siltDepth = floatLayer(F32_SILT_DEPTH, 0.0);

  // The vegetation wash.
  vec4 wetSample = washSample(biome, ocean, river);
  float dryAmount = biome == 7 ? floatLayer(F32_BACKGROUND_DRYNESS, 0.0) : 0.0;
  vec3 c = shadeRiverSilt(mixRGB(wetSample.rgb, uDry, dryAmount), siltDepth);
  float flowTone = floatLayer(F32_BACKGROUND_TONE, 0.5);
  float washNoise = floatLayer(F32_BACKGROUND_NOISE, 0.0);
  vec3 outer = vec3(c.r * (1.0 - uDarkWash), c.g * (1.0 - uDarkWash * 0.73), c.b * (1.0 - uDarkWash * 1.27));
  vec3 middle = vec3(c.r * (1.0 - uDarkWash * 0.14), c.g * (1.0 - uDarkWash * 0.09), c.b * (1.0 - uDarkWash * 0.36));
  vec3 centre = vec3(min(255.0, c.r * (1.0 + uLightWash)), min(255.0, c.g * (1.0 + uLightWash * 0.83)), min(255.0, c.b * (1.0 + uLightWash * 0.33)));
  float baseFlowPosition = clamp01(0.5 + (flowTone - 0.5) * uFlowStrength * 2.0);
  float flowPosition = clamp01(baseFlowPosition + washNoise * uWashNoiseStrength * 0.26);
  vec3 washColor = dune
    ? shadeDuneSand(c, flowTone, washNoise)
    : flowPosition < 0.5
      ? mixRGB(outer, middle, flowPosition * 2.0)
      : mixRGB(middle, centre, (flowPosition - 0.5) * 2.0);
  float washShade = 0.55 + 0.45 * effectiveShade;
  bool tintBiome = (biome >= 1 && biome <= 5) || biome == 20;
  vec3 tinted = tintBiome
    ? tintMountainLand(washColor, floatLayer(F32_SLOPE, 0.0), normElev, floatLayer(F32_TPI, 0.0),
        floatLayer(F32_INSOLATION, 0.5), washNoise)
    : washColor;
  vec3 rgb = clamp(jsRound3(tinted * washShade), 0.0, 255.0);
  vec3 transitionRGB = vec3(0.0);
  float transitionStrength = 0.0;
  if (wetSample.a > 0.0 && hasRGBA(RGBA_ILLUSTRATION)) {
    transitionRGB = rgb;
    transitionStrength = jsRound(wetSample.a * 255.0);
  }

  float washShadowAlpha = dune ? 0.0 : byteLayer(U8_WASH_SHADOW, 0.0) / 255.0;
  if (washShadowAlpha > 0.0) rgb = jsRound3(rgb * (1.0 - washShadowAlpha * 0.52));

  // Water wash.
  bool packedWater = hasRGBA(RGBA_WATER_BODY);
  vec4 waterBody = rgbaLayer(RGBA_WATER_BODY);
  vec4 waterMarks = rgbaLayer(RGBA_WATER_MARKS);
  float waterAlphaByte = packedWater ? waterBody.r : byteLayer(U8_WATER_ALPHA, 0.0);
  float wetlandPriority = packedWater ? waterBody.g : byteLayer(U8_WETLAND_PRIORITY, 0.0);
  bool hasWaterWash = waterAlphaByte > 0.0 || wetlandPriority > 0.0;
  // The ground under forest stands is the map before its water wash: a
  // crown rising over the water hides it as it hides the ground. Stand areas
  // already keep off the painted water.
  vec3 ground = rgb;
  if (hasWaterWash) {
    float waterAlpha = max(waterAlphaByte, wetlandPriority) / 255.0;
    vec3 water = jsRound3(waterWash((packedWater ? waterBody.b : byteLayer(U8_WATER_TONE, 128.0)) / 255.0)
      * (1.0 - uWaterShadeStrength * terrainDarkness));
    float waveShadow = uShowWaterDetails == 1 ? byteLayer(U8_WAVE_SHADOW, 0.0) / 255.0 : 0.0;
    if (waveShadow > 0.0) {
      vec3 shadow = jsRound3(waterWash(0.0) * 0.72);
      float amount = min(0.76, waveShadow * 0.82);
      water = jsRound3(water * (1.0 - amount) + shadow * amount);
    }
    float waveLight = uShowWaterDetails == 1 ? byteLayer(U8_WAVE_LIGHT, 0.0) / 255.0 : 0.0;
    if (waveLight > 0.0) {
      vec3 face = mixRGB(waterWash(0.0), waterWash(1.0), 0.82);
      float amount = min(0.62, waveLight * 0.64);
      water = jsRound3(water * (1.0 - amount) + face * amount);
    }
    float turbulence = uShowWaterDetails == 1 ? (packedWater ? waterMarks.r : byteLayer(U8_TURBULENCE, 0.0)) / 255.0 : 0.0;
    if (turbulence > 0.0) water = jsRound3(water * (1.0 - turbulence));
    rgb = waterAlpha < 1.0 ? jsRound3(rgb * (1.0 - waterAlpha) + water * waterAlpha) : water;
  }

  float rawStandCover = byteLayer(U8_STAND_COVER, 0.0) / 255.0;
  float roadKeepBase = 1.0 - byteLayer(U8_ROAD_CLEAR, 0.0) / 255.0;
  float farmMask = 0.0;
  vec2 worldPos = vec2(float(uTextureOffset.x + pixel.x), float(uTextureOffset.y + pixel.y));
  float domainScale = max(0.5, float(uGrainStride) / 2048.0);
  if (!hasWaterWash && !ocean && !river && !dune && (uFarmClearForests == 1 || rawStandCover < 0.055)) {
    vec4 farm = applyFarmland(rgb, pixel, worldPos, domainScale, biome, floatLayer(F32_SLOPE, 0.0), normElev, siltDepth, washShade, roadKeepBase);
    rgb = farm.rgb;
    farmMask = farm.a;
  }
  // Warm sandy-earth outer riverbank lip along inland rivers & lakes (Mike Schley style).
  if (!hasWaterWash && !ocean && !dune && uShowWaterDetails == 1 && uWaterRiverBankHalo > 0.005) {
    float bankHalo = computeRiverBankHalo(pixel, domainScale, packedWater);
    if (bankHalo > 0.01) {
      float bankNoise = 0.66 + 0.54 * farmValueNoise(worldPos / (9.0 * domainScale) + vec2(3.7, 11.2));
      float slopeSoft = 1.0 - smoothstepJs(16.0, 36.0, floatLayer(F32_SLOPE, 0.0)) * 0.65;
      float lipAlpha = min(0.68, bankHalo * bankNoise * slopeSoft * uWaterRiverBankHalo);
      vec3 bankCol = min(vec3(255.0), vec3(226.0, 211.0, 174.0) * washShade);
      rgb = jsRound3(mix(rgb, bankCol, lipAlpha));
    }
  }
  float farmClear = uFarmClearForests == 1 ? 1.0 - smoothstepJs(0.18, 0.45, farmMask) : 1.0;
  float standCover = rawStandCover * farmClear;
  rasterPropCoverage *= farmClear;

  if (!hasWaterWash && uShowContours == 1 && uContourOpacity > 0.0) {
    float elevation = floatLayer(F32_CONTOUR_ELEVATION, 0.0);
    float modValue = elevation - uContourInterval * floor(elevation / uContourInterval);
    float distanceToContour = min(modValue, uContourInterval - modValue);
    float indexInterval = uContourInterval * uContourIndexEvery;
    float indexMod = elevation - indexInterval * floor(elevation / indexInterval);
    float distanceToIndex = min(indexMod, indexInterval - indexMod);
    if (uShowIndexContours == 1 && distanceToIndex <= uContourIndexThickness) {
      rgb = blend(rgb, uContourIndexColor, uContourOpacity * 0.55);
    } else if (distanceToContour <= uContourThickness) {
      rgb = blend(rgb, uContourColor, uContourOpacity * 0.30);
    }
  }

  float siltCover = siltCoverage(siltDepth);
  float crease = floatLayer(F32_SILT_CREASE, 0.0);
  if (siltCover > 0.0 && crease > 0.0) rgb = blend(rgb, uVegetationInk, crease);
  float siltClip = 1.0 - siltCover;

  float guideAlpha = byteLayer(U8_FLOW_GUIDE, 0.0) / 255.0 * siltClip;
  if (guideAlpha > 0.0) rgb = blend(rgb, uFlowGuide, guideAlpha * 0.78);

  vec3 flowInk = (biome == 15 || biome == 16 || (uCoastalDuneEnabled == 1 && biome == 11)) ? uAridInk : uVegetationInk;
  float farmInkClip = 1.0 - farmMask * 0.85;
  float shadowAlpha = dune ? 0.0 : byteLayer(U8_VEGETATION_SHADOW, 0.0) / 255.0 * siltClip * farmInkClip;
  if (shadowAlpha > 0.0) rgb = blend(rgb, max(vec3(0.0), jsRound3(flowInk * 0.62)), shadowAlpha);
  float vegetationAlpha = byteLayer(U8_VEGETATION_ALPHA, 0.0) / 255.0 * siltClip * farmInkClip;
  if (vegetationAlpha > 0.0) rgb = blend(rgb, flowInk, vegetationAlpha);

  // Water details (a water overlay is always present on this path).
  if (uShowWaterDetails == 1) {
    float outlineBank = (packedWater ? waterBody.a : byteLayer(U8_OUTLINE_BANK, 0.0)) / 255.0 * (1.0 - rasterPropCoverage);
    if (outlineBank > 0.0) rgb = blend(rgb, uWaterOutline, outlineBank);
    float charcoalFlow = (packedWater ? waterMarks.g : byteLayer(U8_FLOW_ALPHA, 0.0)) / 255.0 * (1.0 - rasterPropCoverage);
    float oceanWave = byteLayer(U8_OCEAN_FLOW_ALPHA, 0.0) / 255.0 * (1.0 - rasterPropCoverage);
    if (charcoalFlow > 0.0) {
      float tone = (packedWater ? waterMarks.b : byteLayer(U8_FLOW_TONE, 0.0)) / 255.0;
      float tooth = 0.85 + 0.30 * hashCart(index, 991);
      vec3 flowColor = min(vec3(255.0), jsRound3(uWaterFlow + tone * vec3(18.0, 16.0, 14.0)));
      rgb = blend(rgb, flowColor, min(1.0, charcoalFlow * tooth));
    }
    if (oceanWave > 0.0) {
      float waveTone = byteLayer(U8_OCEAN_FLOW_TONE, 0.0) / 255.0;
      float tooth = 0.85 + 0.30 * hashCart(index, 991);
      vec3 waveColor = mixRGB(uWaterDeep, uWaterShallow, 0.18 + waveTone * 0.28);
      rgb = blend(rgb, jsRound3(waveColor), min(1.0, oceanWave * tooth));
    }
    float foam = byteLayer(U8_CREST, 0.0) / 255.0 * (1.0 - rasterPropCoverage);
    float oceanWaveInk = byteLayer(U8_OCEAN_WAVE_INK, 0.0) / 255.0 * (1.0 - rasterPropCoverage)
      * uOceanWaveInkOpacity * max(0.0, 1.0 - foam * 1.6);
    if (oceanWaveInk > 0.0) {
      rgb = blend(rgb, uOceanWaveInk, min(0.92, oceanWaveInk));
    }
    if (foam > 0.0) {
      vec3 foamColor = mixRGB(uWaterShallow, vec3(246.0, 242.0, 224.0), 0.78);
      rgb = blend(rgb, jsRound3(foamColor), min(0.9, foam));
    }
  }

  // Mountain illustration, its material under stands, and the biome transition.
  float illustrationAlpha = 0.0;
  vec4 illustration = rgbaLayer(RGBA_ILLUSTRATION);
  if (hasRGBA(RGBA_ILLUSTRATION)) {
    illustrationAlpha = illustration.a / 255.0;
    rgb = blend(rgb, illustration.rgb, illustrationAlpha);
  }
  float materialAlpha = max(0.0, illustrationAlpha - byteLayer(U8_MOUNTAIN_INK, 0.0) / 255.0);
  if (standCover > 0.0 && hasRGBA(RGBA_MATERIAL)) {
    vec4 material = rgbaLayer(RGBA_MATERIAL);
    float alpha = material.a / 255.0;
    if (alpha > 0.0) ground = blend(ground, material.rgb, alpha);
  } else if (standCover > 0.0 && materialAlpha > 0.0) {
    ground = blend(ground, illustration.rgb, materialAlpha);
  }
  if (materialAlpha > 0.0 && hasRGBA(RGBA_ILLUSTRATION)) {
    float transitionAlpha = transitionStrength / 255.0 * materialAlpha * min(1.0, 0.72 * uTransitionStrength);
    if (transitionAlpha > 0.0) {
      rgb = blend(rgb, transitionRGB, transitionAlpha);
      ground = blend(ground, transitionRGB, transitionAlpha);
    }
  }
  if (standCover > 0.0) rgb = blend(rgb, ground, standCover);
  vec4 standWash = rgbaLayer(RGBA_STAND_WASH);
  float standWashAmount = standWash.a / 255.0 * farmClear;
  if (standWashAmount > 0.0) {
    rgb = vec3(
      mixPaintChannel(rgb.r, standWash.r, standWashAmount),
      mixPaintChannel(rgb.g, standWash.g, standWashAmount),
      mixPaintChannel(rgb.b, standWash.b, standWashAmount));
  }

  // Props on top, kept off user roads' corridors and cleared farmland around settlements.
  float propKeep = (1.0 - byteLayer(U8_ROAD_CLEAR, 0.0) / 255.0) * farmClear;
  float propShadow = byteLayer(U8_PROP_SHADOW, 0.0) / 255.0 * uMotifShadowStrength * propKeep;
  if (propShadow > 0.0) rgb = blend(rgb, max(vec3(0.0), jsRound3(uVegetationInk * 0.62)), propShadow);
  float standShare = byteLayer(U8_STAND_SHARE, 0.0) / 255.0;
  float propAlpha = prop.a / 255.0 * propKeep;
  float propTerrainShade = uHasPropShade == 1 ? 1.0 - uPropShadeStrength * terrainDarkness : 1.0;
  if (propAlpha > 0.0) {
    float propShade = 1.0 - (1.0 - propTerrainShade) * (1.0 - standShare);
    rgb = blend(rgb, prop.rgb * propShade, propAlpha);
  }
  float keptCharcoal = propCharcoal * propKeep;
  if (keptCharcoal > 0.0) rgb = blend(rgb, uPropOutline, keptCharcoal);

  outColor = vec4(clamp(rgb, 0.0, 255.0) / 255.0, 1.0);

  // The props on their own for the terrain camera (createForegroundPropRGBA),
  // also cleared over farmland so 3D camera props do not reappear on plowed fields.
  vec4 foreground = vec4(prop.rgb, jsRound(prop.a * farmClear));
  float fgPropCharcoal = propCharcoal * farmClear;
  float foregroundShade = 1.0 - (1.0 - propTerrainShade) * (1.0 - standShare);
  if (foregroundShade < 1.0) foreground.rgb = roundEven(foreground.rgb * foregroundShade);
  if (fgPropCharcoal > 0.0) {
    float under = foreground.a / 255.0 * (1.0 - fgPropCharcoal);
    float alpha = fgPropCharcoal + under;
    foreground = vec4(jsRound3((uPropOutline * fgPropCharcoal + foreground.rgb * under) / alpha), jsRound(alpha * 255.0));
  }
  outForeground = foreground / 255.0;
}
`;

/** Four neighbouring stand cover bytes per texel, from the window's first column. */
const COVER_FRAGMENT = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
uniform highp usampler2DArray uBytes;
uniform int uLayer;
uniform ivec2 uOrigin;
uniform ivec2 uEnd;
out vec4 outColor;
void main() {
  ivec2 texel = ivec2(gl_FragCoord.xy);
  vec4 values = vec4(0.0);
  for (int lane = 0; lane < 4; lane++) {
    ivec2 pixel = uOrigin + ivec2(texel.x * 4 + lane, texel.y);
    if (pixel.x < uEnd.x) values[lane] = float(texelFetch(uBytes, ivec3(pixel, uLayer), 0).r);
  }
  outColor = values / 255.0;
}
`;

/** deriveLocalTerrain's hillshade, ambient occlusion, slope and relative height. */
const TERRAIN_FRAGMENT = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uElevation;
uniform ivec2 uSize;
uniform vec2 uCell;
uniform float uVerticalExaggeration;
uniform vec3 uSun1;
uniform vec3 uSun2;
layout(location = 0) out float outHillshade;
layout(location = 1) out float outAmbientOcclusion;
layout(location = 2) out float outSlope;
layout(location = 3) out float outTpi;
float at(int x, int y) {
  return texelFetch(uElevation, clamp(ivec2(x, y), ivec2(0), uSize - 1), 0).r;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  // Heights relative to the centre keep float32 differences exact enough on high ground.
  float c = at(p.x, p.y);
  float nw = at(p.x - 1, p.y - 1) - c;
  float n = at(p.x, p.y - 1) - c;
  float ne = at(p.x + 1, p.y - 1) - c;
  float w = at(p.x - 1, p.y) - c;
  float e = at(p.x + 1, p.y) - c;
  float sw = at(p.x - 1, p.y + 1) - c;
  float s = at(p.x, p.y + 1) - c;
  float se = at(p.x + 1, p.y + 1) - c;
  float dzdx = (ne + 2.0 * e + se - nw - 2.0 * w - sw) / (8.0 * uCell.x);
  float dzdy = (sw + 2.0 * s + se - nw - 2.0 * n - ne) / (8.0 * uCell.y);
  vec3 normal = vec3(-dzdx * uVerticalExaggeration, -dzdy * uVerticalExaggeration, 1.0);
  normal /= length(normal);
  outSlope = atan(sqrt(dzdx * dzdx + dzdy * dzdy)) * 57.29577951308232;
  float dot1 = max(0.0, dot(normal, uSun1));
  float dot2 = max(0.0, dot(normal, uSun2));
  outHillshade = clamp(0.22 + 0.65 * (dot1 > 0.0 ? pow(dot1, 0.95) : 0.0) + 0.13 * dot2, 0.0, 1.0);
  float difference = -(nw + n + ne + w + e + sw + s + se) / 8.0;
  outAmbientOcclusion = clamp(0.4 + 0.6 / (1.0 + exp(-difference / 40.0)), 0.1, 1.0);
  outTpi = difference;
}
`;

interface CompositeTextures {
  gl: WebGL2RenderingContext;
  width: number;
  height: number;
  bytes: WebGLTexture;
  floats: WebGLTexture;
  rgba: WebGLTexture;
  target: WebGLTexture;
  /** The camera's foreground props; made when a frame first asks for them. */
  foreground?: WebGLTexture;
  framebuffer: WebGLFramebuffer;
  absorption: WebGLTexture;
  linearToSrgb: WebGLTexture;
  /** The array each layer was last filled from, while live frames may follow. */
  held?: Map<string, ArrayBufferView>;
}

/**
 * Arrays and render target kept between renders. They only grow: a smaller
 * frame uses their bottom-left corner (the viewport and every fetch stay
 * inside width x height), so export tiles of slightly different sizes share
 * one set instead of allocating ~200 MB of GPU memory per tile.
 */
let cached: CompositeTextures | null = null;
/**
 * Frames up to a 2048 x 2048 preview or export tile keep the set. Larger
 * ones release it after the composition: GPU process memory counts against
 * the same RAM the export's helpers need.
 */
const CACHED_FRAME_PIXELS = 2048 * 2048;
/** Set when the pass failed once; this worker then stays on the CPU loop. */
let disabled = false;

function plainTexture(gl: WebGL2RenderingContext): WebGLTexture {
  const created = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, created);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return created;
}

function arrayTexture(gl: WebGL2RenderingContext, format: number, width: number, height: number, layers: number): WebGLTexture {
  const created = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, created);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, format, width, height, layers);
  return created;
}

function releaseTextures(textures: CompositeTextures): void {
  const { gl } = textures;
  if (gl.isContextLost()) return;
  for (const owned of [textures.bytes, textures.floats, textures.rgba, textures.target, textures.absorption, textures.linearToSrgb]) {
    gl.deleteTexture(owned);
  }
  if (textures.foreground) gl.deleteTexture(textures.foreground);
  gl.deleteFramebuffer(textures.framebuffer);
}

function texturesFor(field: FieldGl, requestedWidth: number, requestedHeight: number): CompositeTextures {
  const { gl } = field;
  if (cached && cached.gl === gl && cached.width >= requestedWidth && cached.height >= requestedHeight) return cached;
  // Grow to cover both the kept set and this frame, unless that would keep
  // a set larger than the pooled size; then size it to this frame alone.
  const grownWidth = cached && cached.gl === gl ? Math.max(cached.width, requestedWidth) : requestedWidth;
  const grownHeight = cached && cached.gl === gl ? Math.max(cached.height, requestedHeight) : requestedHeight;
  const grow = grownWidth * grownHeight <= CACHED_FRAME_PIXELS;
  const width = grow ? grownWidth : requestedWidth;
  const height = grow ? grownHeight : requestedHeight;
  if (cached) releaseTextures(cached);
  cached = null;
  const bytes = arrayTexture(gl, gl.R8UI, width, height, COMPOSITE_U8_LAYERS.length);
  const floats = arrayTexture(gl, gl.R32F, width, height, COMPOSITE_F32_LAYERS.length);
  const rgba = arrayTexture(gl, gl.RGBA8UI, width, height, COMPOSITE_RGBA_LAYERS.length);
  const target = plainTexture(gl);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
  const framebuffer = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    throw new Error("Composite framebuffer incomplete");
  }
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const absorption = plainTexture(gl);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, 256, 1, 0, gl.RED, gl.FLOAT, SRGB_TO_ABSORPTION);
  // 8192 entries as 128 x 64: WebGL2 only guarantees 2048-texel rows.
  const linearRows = Math.ceil((LINEAR_TO_SRGB_STEPS + 1) / 128);
  const linearData = new Uint8Array(128 * linearRows);
  linearData.set(LINEAR_TO_SRGB);
  const linearToSrgb = plainTexture(gl);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, 128, linearRows, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, linearData);
  cached = { gl, width, height, bytes, floats, rgba, target, framebuffer, absorption, linearToSrgb };
  return cached;
}

function setUniform(gl: WebGL2RenderingContext, linked: WebGLProgram, name: string, value: number | boolean | readonly number[], integer = false): void {
  const location = gl.getUniformLocation(linked, name);
  if (!location) return;
  if (typeof value === "boolean") gl.uniform1i(location, value ? 1 : 0);
  else if (typeof value === "number") {
    if (integer) gl.uniform1i(location, value);
    else gl.uniform1f(location, value);
  } else if (integer) gl.uniform2i(location, value[0], value[1]);
  else if (value.length === 3) gl.uniform3f(location, value[0], value[1], value[2]);
  else gl.uniform2f(location, value[0], value[1]);
}

/** Uploads the present layers of one array; returns the presence bit mask. */
function uploadLayers(
  gl: WebGL2RenderingContext,
  target: WebGLTexture,
  names: readonly string[],
  layers: Partial<Record<string, ArrayBufferView>>,
  width: number,
  height: number,
  format: number,
  type: number,
  components: number,
  held?: Map<string, ArrayBufferView>,
  reuseHeld = false,
): number {
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, target);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  let present = 0;
  names.forEach((name, layer) => {
    const data = layers[name];
    // A frame pass filled the layer already, or there is nothing on it.
    if (!data || data.byteLength === 0) return;
    if ((data as unknown as ArrayLike<number>).length !== width * height * components) {
      throw new Error(`Composite layer ${name} has the wrong size`);
    }
    present |= 1 << layer;
    if (reuseHeld && held?.get(name) === data) return;
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, width, height, 1, format, type, data);
    held?.set(name, data);
  });
  return present;
}

/** Pixels [x0, x1) x [y0, y1) of a frame. */
export interface CompositeWindow {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * The compositor's arrays while the layers of one frame are being filled.
 * One frame is open at a time per worker, from beginCompositeFrameGl to its
 * composition.
 */
export interface CompositeFrameGl {
  width: number;
  height: number;
  /** The pixels the composition keeps; layers nothing reads sideways need only these. */
  window: CompositeWindow;
  textures: CompositeTextures;
  /** Bit per layer that holds this frame's data. */
  bytes: number;
  floats: number;
  rgba: number;
}

/** A GPU pass of an open frame failed: make its layers again without the frame. */
export class CompositeFrameError extends Error {
  constructor() {
    super("A composite frame layer could not be drawn");
    this.name = "CompositeFrameError";
  }
}

/** Opens a frame, or null when the GPU is unavailable: compose from arrays then. */
export function beginCompositeFrameGl(width: number, height: number, window: CompositeWindow): CompositeFrameGl | null {
  if (disabled) return null;
  return withField(width, height, (field) => {
    const textures = texturesFor(field, width, height);
    // The frame's passes draw into the layers themselves.
    textures.held = undefined;
    return { width, height, window, textures, bytes: 0, floats: 0, rgba: 0 };
  });
}

/** The array layer a pass draws `name` into. */
export function frameLayer(frame: CompositeFrameGl, name: U8Layer | F32Layer | RGBALayer): LayerTarget {
  const { textures } = frame;
  const at = (names: readonly string[]): number => names.indexOf(name);
  if (at(COMPOSITE_U8_LAYERS) >= 0) return { array: textures.bytes, layer: at(COMPOSITE_U8_LAYERS) };
  if (at(COMPOSITE_F32_LAYERS) >= 0) return { array: textures.floats, layer: at(COMPOSITE_F32_LAYERS) };
  return { array: textures.rgba, layer: at(COMPOSITE_RGBA_LAYERS) };
}

/** Marks layers as drawn, so the composition reads them. */
export function markFrameLayers(frame: CompositeFrameGl, ...names: Array<U8Layer | F32Layer | RGBALayer>): void {
  for (const name of names) {
    const { array, layer } = frameLayer(frame, name);
    if (array === frame.textures.bytes) frame.bytes |= 1 << layer;
    else if (array === frame.textures.floats) frame.floats |= 1 << layer;
    else frame.rgba |= 1 << layer;
  }
}

export function vegetationFrameLayers(frame: CompositeFrameGl): VegetationLayerTargets {
  return {
    tone: frameLayer(frame, "backgroundTone"),
    noise: frameLayer(frame, "backgroundNoise"),
    dryness: frameLayer(frame, "backgroundDryness"),
    washShadow: frameLayer(frame, "washShadow"),
    motifShadow: frameLayer(frame, "vegetationShadow"),
  };
}

export interface FrameTerrainGlInput {
  elevation: Float32Array;
  dxMeters: number;
  dyMeters: number;
  verticalExaggeration: number;
  /** Directions to the two suns of deriveLocalTerrain. */
  sun1: readonly number[];
  sun2: readonly number[];
}

/** Shades the frame's terrain from its elevation; false when the GPU failed. */
export function drawFrameTerrainGl(frame: CompositeFrameGl, input: FrameTerrainGlInput): boolean {
  const { width, height } = frame;
  const drawn = withField(width, height, (field) => {
    const elevation = texture(field.gl, "f32", width, height, input.elevation);
    try {
      const pass = drawPass(field, {
        key: "frameTerrain",
        fragment: TERRAIN_FRAGMENT,
        width,
        height,
        textures: { uElevation: elevation },
        uniforms: {
          uSize: { int: [width, height] },
          uCell: [input.dxMeters, input.dyMeters],
          uVerticalExaggeration: input.verticalExaggeration,
          uSun1: input.sun1,
          uSun2: input.sun2,
        },
        into: [frameLayer(frame, "hillshade"), frameLayer(frame, "ambientOcclusion"), frameLayer(frame, "slope"), frameLayer(frame, "tpi")],
      });
      field.gl.deleteFramebuffer(pass.framebuffer);
      return true;
    } finally {
      field.gl.deleteTexture(elevation);
    }
  }) ?? false;
  if (drawn) markFrameLayers(frame, "hillshade", "ambientOcclusion", "slope", "tpi");
  return drawn;
}

/** The composed image and the camera's layers, or null to run the CPU loop. */
export function composeVegetationLayerGl(input: VegetationCompositeGlInput): VegetationCompositeGlResult | null {
  if (disabled) return null;
  return withField(input.width, input.height, (field) => {
    try {
      return compose(field, input);
    } catch (error) {
      console.warn("GPU composition fell back to the CPU", error);
      disabled = true;
      return null;
    }
  });
}

/**
 * Composes a live preview frame and leaves it on the GPU. Layers whose array
 * is the one already uploaded are not uploaded again. Null when the GPU cannot
 * do it; the full render that follows then shows the change.
 */
export function drawLiveCompositeGl(
  input: VegetationCompositeGlInput,
  read: { pixels: boolean; foreground: boolean },
): LiveCompositeGl | null {
  const { width, height } = input;
  if (disabled || width * height > CACHED_FRAME_PIXELS) return null;
  return withField(width, height, (field) => {
    const { gl } = field;
    try {
      const { textures } = drawComposition(field, input, true);
      const result: LiveCompositeGl = { framebuffer: textures.framebuffer, image: textures.target };
      if (read.pixels) result.pixels = readWindow(gl, gl.COLOR_ATTACHMENT0, input);
      if (read.foreground) result.foreground = readWindow(gl, gl.COLOR_ATTACHMENT1, input);
      return result;
    } catch (error) {
      console.warn("Live composition skipped", error);
      return null;
    }
  });
}

/** The window of the framebuffer's `attachment` as RGBA bytes, alone or placed in the whole frame. */
function readWindow(
  gl: WebGL2RenderingContext,
  attachment: number,
  { width, height, window: { x0, y0, x1, y1 }, cropToWindow }: VegetationCompositeGlInput,
): Uint8ClampedArray<ArrayBuffer> {
  const windowWidth = Math.max(0, x1 - x0);
  const windowHeight = Math.max(0, y1 - y0);
  const whole = windowWidth === width && windowHeight === height;
  const rows = new Uint8ClampedArray(windowWidth * windowHeight * 4);
  // Framebuffer row y is image row y, so the window reads in place.
  gl.readBuffer(attachment);
  if (rows.length > 0) gl.readPixels(x0, y0, windowWidth, windowHeight, gl.RGBA, gl.UNSIGNED_BYTE, rows);
  if (whole || cropToWindow) return rows;
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < windowHeight; row++) {
    pixels.set(rows.subarray(row * windowWidth * 4, (row + 1) * windowWidth * 4), ((y0 + row) * width + x0) * 4);
  }
  return pixels;
}

/** The stand cover layer's window, packed for the readback. */
function readStandCover(
  field: FieldGl,
  bytes: WebGLTexture,
  { width, height, window: { x0, y0, x1, y1 }, cropToWindow }: VegetationCompositeGlInput,
): Uint8Array<ArrayBuffer> {
  const { gl } = field;
  const windowWidth = x1 - x0;
  const windowHeight = y1 - y0;
  const packedWidth = Math.ceil(windowWidth / 4);
  const pass = drawPass(field, {
    key: "standCoverPack",
    fragment: COVER_FRAGMENT,
    width: packedWidth,
    height: windowHeight,
    formats: ["rgba8"],
    textures: {},
    arrays: { uBytes: bytes },
    uniforms: {
      uLayer: { int: COMPOSITE_U8_LAYERS.indexOf("standCover") },
      uOrigin: { int: [x0, y0] },
      uEnd: { int: [x1, y1] },
    },
  });
  try {
    const packed = new Uint8Array(packedWidth * windowHeight * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, pass.framebuffer);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.readPixels(0, 0, packedWidth, windowHeight, gl.RGBA, gl.UNSIGNED_BYTE, packed);
    if (cropToWindow && packedWidth * 4 === windowWidth) return packed;
    const stride = cropToWindow ? windowWidth : width;
    const cover = new Uint8Array(stride * (cropToWindow ? windowHeight : height));
    for (let row = 0; row < windowHeight; row++) {
      const start = row * packedWidth * 4;
      cover.set(packed.subarray(start, start + windowWidth), cropToWindow ? row * stride : (y0 + row) * stride + x0);
    }
    return cover;
  } finally {
    gl.deleteFramebuffer(pass.framebuffer);
    gl.deleteTexture(pass.target);
  }
}

/** Uploads the layers and draws the composition into the kept framebuffer. */
function drawComposition(
  field: FieldGl,
  input: VegetationCompositeGlInput,
  reuseHeld = false,
): { textures: CompositeTextures; bytePresent: number } {
  const { gl } = field;
  const { width, height, frame } = input;
  const textures = texturesFor(field, width, height);
  textures.held = input.holdLayers ? textures.held ?? new Map() : undefined;
  const { held } = textures;
  if (frame && frame.textures !== textures) throw new Error("The composite frame's layers are gone");
  const bytePresent = (frame?.bytes ?? 0) | uploadLayers(gl, textures.bytes, COMPOSITE_U8_LAYERS, input.u8, width, height, gl.RED_INTEGER, gl.UNSIGNED_BYTE, 1, held, reuseHeld);
  const floatPresent = (frame?.floats ?? 0) | uploadLayers(gl, textures.floats, COMPOSITE_F32_LAYERS, input.f32, width, height, gl.RED, gl.FLOAT, 1, held, reuseHeld);
  const rgbaPresent = (frame?.rgba ?? 0) | uploadLayers(gl, textures.rgba, COMPOSITE_RGBA_LAYERS, input.rgba, width, height, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, 4, held, reuseHeld);

  const grid = input.washGrid;
  const washGrid = plainTexture(gl);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8UI, grid.width, grid.height, 0, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, grid.rgba);
  const biomeColors = plainTexture(gl);
  const biomeRGBA = new Float32Array(256 * 4);
  for (let biome = 0; biome < 256; biome++) {
    biomeRGBA.set(input.biomeColors.subarray(biome * 3, biome * 3 + 3), biome * 4);
  }
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 256, 1, 0, gl.RGBA, gl.FLOAT, biomeRGBA);

  try {
    const linked = program(field, "vegetation composite", FRAGMENT, VERTEX);
    gl.useProgram(linked);
    if (input.cameraLayers && !textures.foreground) {
      textures.foreground = plainTexture(gl);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, textures.width, textures.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, textures.framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, textures.foreground, 0);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, textures.framebuffer);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, input.cameraLayers ? gl.COLOR_ATTACHMENT1 : gl.NONE]);
    const samplers: Array<[string, number, WebGLTexture]> = [
      ["uBytes", gl.TEXTURE_2D_ARRAY, textures.bytes],
      ["uFloats", gl.TEXTURE_2D_ARRAY, textures.floats],
      ["uRGBA", gl.TEXTURE_2D_ARRAY, textures.rgba],
      ["uWashGrid", gl.TEXTURE_2D, washGrid],
      ["uBiomeColors", gl.TEXTURE_2D, biomeColors],
      ["uAbsorption", gl.TEXTURE_2D, textures.absorption],
      ["uLinearToSrgb", gl.TEXTURE_2D, textures.linearToSrgb],
    ];
    samplers.forEach(([name, target, bound], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(target, bound);
      setUniform(gl, linked, name, unit, true);
    });
    const set = (name: string, value: number | boolean | readonly number[], integer = false) =>
      setUniform(gl, linked, name, value, integer);
    set("uBytePresent", bytePresent, true);
    set("uFloatPresent", floatPresent, true);
    set("uRGBAPresent", rgbaPresent, true);
    set("uTextureOffset", input.textureOffset, true);
    set("uGrainStride", input.grainStride, true);
    set("uWashSize", [grid.width, grid.height], true);
    set("uWashStride", grid.stride, true);
    set("uWashStart", [grid.startX, grid.startY], true);
    set("uWashRadius", grid.radiusM);
    set("uHillshadeStrength", input.hillshadeStrength);
    set("uAoStrength", input.aoStrength);
    set("uFlatShade", input.flatShade);
    set("uHasDarkness", input.hasTerrainDarkness);
    set("uWaterShadeStrength", input.waterTerrainShadeStrength);
    set("uPropShadeStrength", input.propTerrainShadeStrength);
    set("uHasPropShade", input.hasPropTerrainShade);
    set("uShowWaterDetails", input.showWaterDetails);
    set("uSiltColor", input.silt.color);
    set("uSiltLayers", Math.round(input.silt.layers), true);
    set("uFlowStrength", input.wash.flowStrength);
    set("uDarkWash", input.wash.darkStrength);
    set("uLightWash", input.wash.lightStrength);
    set("uWashNoiseStrength", input.wash.noiseStrength);
    set("uDuneEnabled", input.dune.enabled);
    set("uCoastalDuneEnabled", input.dune.coastalEnabled);
    set("uDuneColorVariation", input.dune.colorVariation);
    set("uDuneHighlight", input.dune.highlight);
    set("uDuneWashShadow", input.dune.washShadow);
    set("uDuneSpot", input.dune.spot);
    set("uShowContours", input.contours.show);
    set("uContourInterval", input.contours.interval);
    set("uContourThickness", input.contours.thickness);
    set("uContourIndexThickness", input.contours.indexThickness);
    set("uShowIndexContours", input.contours.showIndex);
    set("uContourIndexEvery", input.contours.indexEvery);
    set("uContourOpacity", input.contours.opacity);
    set("uContourColor", input.contours.color);
    set("uContourIndexColor", input.contours.indexColor);
    set("uWaterShallow", input.colors.waterShallow);
    set("uWaterDeep", input.colors.waterDeep);
    set("uWaterOutline", input.colors.waterOutline);
    set("uWaterFlow", input.colors.waterFlow);
    set("uOceanWaveInk", input.colors.oceanWaveInk);
    set("uOceanWaveInkOpacity", input.oceanWaveInkOpacity);
    set("uWaterRiverBankHalo", input.waterRiverBankHalo ?? 0.50);
    set("uWaterCenterSheen", input.waterCenterSheen ?? 0.44);
    set("uVegetationInk", input.colors.vegetationInk);
    set("uAridInk", input.colors.aridInk);
    set("uPropOutline", input.colors.propOutline);
    set("uFlowGuide", input.colors.flowGuide);
    set("uMeadow", input.colors.meadow);
    set("uDry", input.colors.dry);
    set("uTransitionStrength", input.biomeTransitionStrength);
    set("uMotifShadowStrength", input.motifShadowStrength);
    set("uLinearSteps", LINEAR_TO_SRGB_STEPS, true);
    const farmTowns = input.farmTowns ?? [];
    const farmTownCount = Math.min(64, farmTowns.length);
    set("uFarmTownCount", farmTownCount, true);
    set("uFarmParcelScale", input.farmland?.parcelScale ?? 1.0);
    set("uFarmOceanSetback", input.farmland?.oceanSetback ?? 1.0);
    set("uFarmMaxSlope", input.farmland?.maxSlopeDeg ?? 7.0);
    set("uFarmMaxElev", input.farmland?.maxElevation ?? 0.21);
    set("uFarmIntensity", input.farmland?.intensity ?? 1.0);
    set("uFarmPastureShare", input.farmland?.pastureShare ?? 0.38);
    set("uFarmHedgerowDensity", input.farmland?.hedgerowDensity ?? 0.62);
    set("uFarmClearForests", input.farmland?.clearForests ?? true);
    if (farmTownCount > 0) {
      const farmTownLoc = gl.getUniformLocation(linked, "uFarmTowns") ?? gl.getUniformLocation(linked, "uFarmTowns[0]");
      if (farmTownLoc) {
        const flat = new Float32Array(farmTownCount * 3);
        for (let t = 0; t < farmTownCount; t++) {
          flat[t * 3] = farmTowns[t][0];
          flat[t * 3 + 1] = farmTowns[t][1];
          flat[t * 3 + 2] = farmTowns[t][2];
        }
        gl.uniform3fv(farmTownLoc, flat);
      }
    }
    gl.viewport(0, 0, width, height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return { textures, bytePresent };
  } finally {
    gl.deleteTexture(washGrid);
    gl.deleteTexture(biomeColors);
  }
}

function compose(field: FieldGl, input: VegetationCompositeGlInput): VegetationCompositeGlResult {
  const { gl } = field;
  const { frame } = input;
  let textures: CompositeTextures | undefined;
  try {
    const drawn = drawComposition(field, input);
    const { bytePresent } = drawn;
    textures = drawn.textures;
    const pixels = readWindow(gl, gl.COLOR_ATTACHMENT0, input);
    const foreground = input.cameraLayers ? readWindow(gl, gl.COLOR_ATTACHMENT1, input) : undefined;
    // A cover that came from an array needs no readback.
    const coverPresent = ((frame || input.cropToWindow ? bytePresent : 0) & (1 << COMPOSITE_U8_LAYERS.indexOf("standCover"))) !== 0;
    const { x0, y0, x1, y1 } = input.window;
    const standCover = input.cameraLayers && coverPresent && x1 > x0 && y1 > y0
      ? readStandCover(field, textures.bytes, input)
      : undefined;
    if (gl.isContextLost()) throw new Error("GPU context lost during composition");
    if (frameFailed(gl)) throw new Error("A GPU pass of the composition failed");
    return { pixels, foreground, standCover };
  } finally {
    textures ??= cached ?? undefined;
    if (textures && textures.width * textures.height > CACHED_FRAME_PIXELS && cached === textures) {
      releaseTextures(textures);
      cached = null;
    }
  }
}

registerTileProgram({ key: "vegetation composite", fragment: FRAGMENT, vertex: VERTEX, outputs: ["rgba8", "rgba8"] });
registerTileProgram({ key: "frameTerrain", fragment: TERRAIN_FRAGMENT, outputs: ["f32", "f32", "f32", "f32"] });
registerTileProgram({ key: "standCoverPack", fragment: COVER_FRAGMENT, outputs: ["rgba8"] });
