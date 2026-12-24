/** Slope, shading and relief of a terrain tile, derived from its elevation alone. */
import type { MountainDEMData } from "../terrain/mountainBaseDEM";
import type { MountainRenderOptions } from "./mountainDetailRenderer";

/** The relief's exaggeration and the directions of its two suns. */
export function localTerrainLight(
  options: Pick<MountainRenderOptions, "verticalExaggeration" | "sunAzimuthDeg" | "sunAltitudeDeg">,
): { verticalExaggeration: number; sun1: number[]; sun2: number[] } {
  const verticalExaggeration = options.verticalExaggeration ?? 1;
  const sunAzimuth = ((options.sunAzimuthDeg ?? 315) * Math.PI) / 180;
  const sunAltitude = ((options.sunAltitudeDeg ?? 45) * Math.PI) / 180;
  const sun1 = [Math.sin(sunAzimuth) * Math.cos(sunAltitude), -Math.cos(sunAzimuth) * Math.cos(sunAltitude), Math.sin(sunAltitude)];
  const sun2Azimuth = sunAzimuth + Math.PI / 2;
  const sun2Altitude = (Math.max(10, (options.sunAltitudeDeg ?? 45) - 15) * Math.PI) / 180;
  const sun2 = [Math.sin(sun2Azimuth) * Math.cos(sun2Altitude), -Math.cos(sun2Azimuth) * Math.cos(sun2Altitude), Math.sin(sun2Altitude)];
  return { verticalExaggeration, sun1, sun2 };
}

export function deriveLocalTerrain(
  elevation: Float32Array,
  width: number,
  height: number,
  dxMeters: number,
  dyMeters: number,
  options: MountainRenderOptions,
): Pick<MountainDEMData, "slopeDeg" | "aspectDeg" | "normals" | "hillshade" | "ambientOcclusion" | "curvature" | "tpi"> {
  const slopeDeg = new Float32Array(elevation.length);
  const aspectDeg = new Float32Array(elevation.length);
  const normals = new Float32Array(elevation.length * 3);
  const hillshade = new Float32Array(elevation.length);
  const ambientOcclusion = new Float32Array(elevation.length);
  const curvature = new Float32Array(elevation.length);
  const tpi = new Float32Array(elevation.length);
  const { verticalExaggeration, sun1, sun2 } = localTerrainLight(options);

  for (let y = 0; y < height; y++) {
    const yPrev = Math.max(0, y - 1);
    const yNext = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const xPrev = Math.max(0, x - 1);
      const xNext = Math.min(width - 1, x + 1);
      const index = y * width + x;
      const zC = elevation[index];
      const zNW = elevation[yPrev * width + xPrev];
      const zN = elevation[yPrev * width + x];
      const zNE = elevation[yPrev * width + xNext];
      const zW = elevation[y * width + xPrev];
      const zE = elevation[y * width + xNext];
      const zSW = elevation[yNext * width + xPrev];
      const zS = elevation[yNext * width + x];
      const zSE = elevation[yNext * width + xNext];
      const dzdx = (zNE + 2 * zE + zSE - zNW - 2 * zW - zSW) / (8 * dxMeters);
      const dzdy = (zSW + 2 * zS + zSE - zNW - 2 * zN - zNE) / (8 * dyMeters);
      const ex = dzdx * verticalExaggeration;
      const ey = dzdy * verticalExaggeration;
      const length = Math.sqrt(ex * ex + ey * ey + 1);
      const nx = -ex / length;
      const ny = -ey / length;
      const nz = 1 / length;
      normals[index * 3] = nx;
      normals[index * 3 + 1] = ny;
      normals[index * 3 + 2] = nz;
      const gradient = Math.sqrt(dzdx * dzdx + dzdy * dzdy);
      slopeDeg[index] = Math.atan(gradient) * (180 / Math.PI);
      let aspect = Math.atan2(dzdx, -dzdy) * (180 / Math.PI);
      if (aspect < 0) aspect += 360;
      aspectDeg[index] = aspect;
      const dot1 = Math.max(0, nx * sun1[0] + ny * sun1[1] + nz * sun1[2]);
      const dot2 = Math.max(0, nx * sun2[0] + ny * sun2[1] + nz * sun2[2]);
      hillshade[index] = Math.max(0, Math.min(1, 0.22 + 0.65 * Math.pow(dot1, 0.95) + 0.13 * dot2));
      const average = (zNW + zN + zNE + zW + zE + zSW + zS + zSE) / 8;
      const elevationDifference = zC - average;
      ambientOcclusion[index] = Math.max(0.1, Math.min(1, 0.4 + 0.6 / (1 + Math.exp(-elevationDifference / 40))));
      curvature[index] = (zN + zS + zW + zE - 4 * zC) / (dxMeters * dxMeters);
      tpi[index] = elevationDifference;
    }
  }
  return { slopeDeg, aspectDeg, normals, hillshade, ambientOcclusion, curvature, tpi };
}
