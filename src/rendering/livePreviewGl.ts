/**
 * Presents a live preview frame that is still on the GPU: scaled to the
 * display size like resizePreviewImage (the same bilinear blend and rounding)
 * and handed over as an ImageBitmap, so its pixels never pass through the CPU.
 */
import { program, texture, withField } from "./vegetationFieldGl";
import type { LiveDetailFrame } from "./mountainDetailRenderer";

const PRESENT_FRAGMENT = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D uImage;
uniform ivec2 uSourceSize;
uniform ivec2 uOutputSize;
out vec4 outColor;

vec4 texel(ivec2 at) {
  return floor(texelFetch(uImage, at, 0) * 255.0 + 0.5);
}

void main() {
  // Image row 0 is the top row; the canvas counts from the bottom.
  ivec2 position = ivec2(int(gl_FragCoord.x), uOutputSize.y - 1 - int(gl_FragCoord.y));
  ivec2 steps = max(ivec2(1), uOutputSize - 1);
  ivec2 scaled = position * (uSourceSize - 1);
  ivec2 first = scaled / steps;
  ivec2 second = min(uSourceSize - 1, first + 1);
  vec2 t = vec2(scaled - first * steps) / vec2(steps);
  vec4 top = mix(texel(first), texel(ivec2(second.x, first.y)), t.x);
  vec4 bottom = mix(texel(ivec2(first.x, second.y)), texel(second), t.x);
  outColor = floor(mix(top, bottom, t.y) + 0.5) / 255.0;
}
`;

/** The frame at `width` x `height`, or null when the GPU cannot present it. */
export function presentLiveFrame(frame: LiveDetailFrame, width: number, height: number): ImageBitmap | null {
  return withField(width, height, (field) => {
    const { gl } = field;
    const canvas = gl.canvas as OffscreenCanvas;
    let uploaded: WebGLTexture | undefined;
    try {
      const linked = program(field, "live present", PRESENT_FRAGMENT);
      gl.activeTexture(gl.TEXTURE0);
      if (frame.pixels) {
        uploaded = texture(gl, "rgba8", frame.width, frame.height, new Uint8Array(frame.pixels.buffer));
      }
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.useProgram(linked);
      gl.bindTexture(gl.TEXTURE_2D, uploaded ?? frame.image!);
      gl.uniform1i(gl.getUniformLocation(linked, "uImage"), 0);
      gl.uniform2i(gl.getUniformLocation(linked, "uSourceSize"), frame.width, frame.height);
      gl.uniform2i(gl.getUniformLocation(linked, "uOutputSize"), width, height);
      gl.viewport(0, 0, width, height);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return canvas.transferToImageBitmap();
    } catch (error) {
      console.warn("Live preview frame skipped", error);
      return null;
    } finally {
      if (uploaded) gl.deleteTexture(uploaded);
    }
  });
}
