/**
 * The ocean coast wave field on the GPU: the wave and its two masked box
 * passes run as one WebGL2 chain on the worker's shared context
 * (vegetationFieldGl.ts) with a single readback. Returns null when the GPU is
 * unavailable or fails, so the caller runs its CPU version.
 *
 * Distance transforms and the lighter smoothing passes stay on the CPU: as
 * separate GPU calls, each upload plus synchronous readPixels cost more than
 * the pass saved (4K profile, December 2026), and the column-search transform
 * ran long on frames far from any zero cell.
 */
import { program, withField, type FieldGl } from "./vegetationFieldGl";

const HEADER = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;
precision highp isampler2D;
`;

/** One masked box-blur axis pass (smoothFieldSeparable). */
const BOX = /* glsl */ `${HEADER}
uniform sampler2D uField;
uniform highp usampler2D uMask;
uniform int uHasMask;
uniform ivec2 uSize;
uniform ivec2 uAxis;
uniform int uRadius;
out vec4 outValue;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float sum = 0.0;
  int count = 0;
  for (int k = -uRadius; k <= uRadius; k++) {
    ivec2 q = clamp(p + uAxis * k, ivec2(0), uSize - 1);
    if (uHasMask == 1 && texelFetch(uMask, q, 0).r == 0u) continue;
    sum += texelFetch(uField, q, 0).r;
    count++;
  }
  outValue = vec4(count > 0 ? sum / float(count) : texelFetch(uField, p, 0).r, 0.0, 0.0, 0.0);
}
`;

/** buildCoastWaveField's per-pixel wave, before its smoothing. */
const COAST_WAVE = /* glsl */ `${HEADER}
uniform highp usampler2D uOcean;
uniform sampler2D uDistance;
uniform float uMaxRange;
uniform float uMarkScale;
uniform float uWavelength;
uniform float uPhase;
uniform float uAngPhase1;
uniform float uAngPhase2;
uniform vec2 uOffset;
out vec4 outValue;
const float PI = 3.141592653589793;
float smoothstepJs(float edge0, float edge1, float value) {
  float t = clamp((value - edge0) / max(1e-6, edge1 - edge0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float value = 0.0;
  float dist = texelFetch(uDistance, p, 0).r;
  if (texelFetch(uOcean, p, 0).r != 0u && dist < uMaxRange) {
    float rangeMask = 1.0 - smoothstepJs(uMaxRange - 72.0 * uMarkScale, uMaxRange, dist);
    if (rangeMask > 0.0) {
      float globalX = (float(p.x) + uOffset.x) / uMarkScale;
      float globalY = (float(p.y) + uOffset.y) / uMarkScale;
      float dPhase = 0.35 * sin(globalX * 0.035 + globalY * 0.022 + uAngPhase1)
        + 0.2 * cos(globalX * 0.022 - globalY * 0.035 + uAngPhase2);
      value = rangeMask * (0.5 - 0.5 * cos((PI * 2.0 * dist) / uWavelength + uPhase + dPhase));
    }
  }
  outValue = vec4(value, 0.0, 0.0, 0.0);
}
`;

/** Four consecutive pixels per texel, so a float readback moves 4 bytes per pixel. */
const PACK_FLOAT = /* glsl */ `${HEADER}
uniform sampler2D uField;
uniform int uWidth;
out vec4 outValues;
void main() {
  ivec2 texel = ivec2(gl_FragCoord.xy);
  vec4 values = vec4(0.0);
  for (int lane = 0; lane < 4; lane++) {
    int x = texel.x * 4 + lane;
    if (x < uWidth) values[lane] = texelFetch(uField, ivec2(x, texel.y), 0).r;
  }
  outValues = values;
}
`;

type Uniform = number | { int: number | readonly number[] } | readonly number[];

interface Target {
  texture: WebGLTexture;
  framebuffer: WebGLFramebuffer;
}

/** Creates textures and framebuffers for one pass chain and frees them all at the end. */
class Passes {
  private readonly textures: WebGLTexture[] = [];
  private readonly framebuffers: WebGLFramebuffer[] = [];

  readonly field: FieldGl;

  constructor(field: FieldGl) {
    this.field = field;
  }

  get gl(): WebGL2RenderingContext {
    return this.field.gl;
  }

  input(kind: "u8" | "f32", width: number, height: number, data: ArrayBufferView): WebGLTexture {
    const { gl } = this;
    const created = this.newTexture();
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (kind === "u8") {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, width, height, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, data);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, width, height, 0, gl.RED, gl.FLOAT, data);
    }
    return created;
  }

  target(format: "r32f" | "rgba32f", width: number, height: number): Target {
    const { gl } = this;
    const created = this.newTexture();
    const internal = {
      r32f: gl.R32F, rgba32f: gl.RGBA32F,
    }[format];
    gl.texStorage2D(gl.TEXTURE_2D, 1, internal, width, height);
    const framebuffer = gl.createFramebuffer()!;
    this.framebuffers.push(framebuffer);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, created, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(`Water field ${format} framebuffer incomplete`);
    }
    return { texture: created, framebuffer };
  }

  draw(
    key: string,
    fragment: string,
    target: Target,
    width: number,
    height: number,
    textures: Record<string, WebGLTexture>,
    uniforms: Record<string, Uniform>,
  ): void {
    const { gl } = this;
    const linked = program(this.field, `water ${key}`, fragment);
    gl.useProgram(linked);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    let unit = 0;
    for (const [name, bound] of Object.entries(textures)) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, bound);
      gl.uniform1i(gl.getUniformLocation(linked, name), unit);
      unit++;
    }
    for (const [name, value] of Object.entries(uniforms)) {
      const location = gl.getUniformLocation(linked, name);
      if (!location) continue;
      if (typeof value === "number") gl.uniform1f(location, value);
      else if ("int" in value) {
        if (typeof value.int === "number") gl.uniform1i(location, value.int);
        else gl.uniform2i(location, value.int[0], value.int[1]);
      } else gl.uniform2f(location, value[0], value[1]);
    }
    gl.viewport(0, 0, width, height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Reads a float field drawn into an R32F target, four pixels per texel. */
  readFloat(source: WebGLTexture, width: number, height: number): Float32Array {
    const { gl } = this;
    const packedWidth = Math.ceil(width / 4);
    const packed = this.target("rgba32f", packedWidth, height);
    this.draw("pack float", PACK_FLOAT, packed, packedWidth, height, { uField: source }, { uWidth: { int: width } });
    const lanes = new Float32Array(packedWidth * 4 * height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, packed.framebuffer);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.readPixels(0, 0, packedWidth, height, gl.RGBA, gl.FLOAT, lanes);
    if (packedWidth * 4 === width) return lanes;
    const values = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      values.set(lanes.subarray(y * packedWidth * 4, y * packedWidth * 4 + width), y * width);
    }
    return values;
  }

  dispose(): void {
    const { gl } = this;
    if (gl.isContextLost()) return;
    for (const created of this.textures) gl.deleteTexture(created);
    for (const framebuffer of this.framebuffers) gl.deleteFramebuffer(framebuffer);
  }

  private newTexture(): WebGLTexture {
    const { gl } = this;
    const created = gl.createTexture()!;
    this.textures.push(created);
    gl.bindTexture(gl.TEXTURE_2D, created);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return created;
  }
}

/** Set when a pass failed once; this worker then stays on the CPU. */
let disabled = false;

function runPasses<T>(width: number, height: number, run: (passes: Passes) => T): T | null {
  if (disabled || width <= 0 || height <= 0) return null;
  return withField(width, height, (field) => {
    const passes = new Passes(field);
    try {
      const result = run(passes);
      if (field.gl.isContextLost()) throw new Error("GPU context lost during a water pass");
      return result;
    } catch (error) {
      console.warn("Water GPU fields fell back to the CPU", error);
      disabled = true;
      return null;
    } finally {
      passes.dispose();
    }
  });
}

/** smoothFieldSeparable's box passes over a float texture; returns the last target. */
function boxPasses(
  passes: Passes,
  source: WebGLTexture,
  width: number,
  height: number,
  radius: number,
  count: number,
  mask: WebGLTexture | undefined,
): WebGLTexture {
  const r = Math.max(1, Math.min(Math.floor(radius), Math.floor(Math.min(width, height) / 4)));
  // Every sampler needs a texture of its own type bound, even an unused one:
  // an integer sampler left on a unit holding a float texture fails the draw.
  const maskTexture = mask ?? passes.input("u8", 1, 1, new Uint8Array(1));
  let current = source;
  let a: Target | undefined;
  let b: Target | undefined;
  for (let pass = 0; pass < count; pass++) {
    for (const axis of [[1, 0], [0, 1]] as const) {
      a ??= passes.target("r32f", width, height);
      passes.draw("box", BOX, a, width, height, { uField: current, uMask: maskTexture }, {
        uHasMask: { int: mask ? 1 : 0 },
        uSize: { int: [width, height] },
        uAxis: { int: axis },
        uRadius: { int: r },
      });
      current = a.texture;
      [a, b] = [b, a];
    }
  }
  return current;
}

export interface CoastWaveFieldGlInput {
  isOcean: Uint8Array;
  distanceToCoast: Float32Array;
  width: number;
  height: number;
  maxRange: number;
  markScale: number;
  wavelength: number;
  phase: number;
  angPhase1: number;
  angPhase2: number;
  offsetX: number;
  offsetY: number;
  smoothingRadius: number;
}

/** buildCoastWaveField: the wave and its two box passes, in one GPU chain. */
export function buildCoastWaveFieldGl(input: CoastWaveFieldGlInput): Float32Array | null {
  const { width, height } = input;
  return runPasses(width, height, (passes) => {
    const ocean = passes.input("u8", width, height, input.isOcean);
    const distance = passes.input("f32", width, height, input.distanceToCoast);
    const wave = passes.target("r32f", width, height);
    passes.draw("coast wave", COAST_WAVE, wave, width, height, { uOcean: ocean, uDistance: distance }, {
      uMaxRange: input.maxRange,
      uMarkScale: input.markScale,
      uWavelength: input.wavelength,
      uPhase: input.phase,
      uAngPhase1: input.angPhase1,
      uAngPhase2: input.angPhase2,
      uOffset: [input.offsetX, input.offsetY],
    });
    const smoothed = input.smoothingRadius > 0
      ? boxPasses(passes, wave.texture, width, height, input.smoothingRadius, 2, undefined)
      : wave.texture;
    return passes.readFloat(smoothed, width, height);
  });
}
