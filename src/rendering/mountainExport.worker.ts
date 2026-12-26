/**
 * Export worker: prepares the global illustration, then renders tiles in helper workers.
 */
import {
  extractDeepOpenOceanMask,
  getHeightmapExportAnalysisResolution,
  prepareAnalysisHeightmap,
  processMountainBaseDEM,
  resampleHeightmapLuminance,
  resampleHeightmapMask,
  type BaseDEMOptions,
  type MountainDEMData,
} from "../terrain/mountainBaseDEM";
import {
  buildDistanceToCoast,
  buildRiverSplinesForExport,
  buildVisualWaterSurfaceDEM,
  smoothFieldSeparable,
} from "./waterRenderer";
import { buildCoastSand } from "./coastSand";
import { buildRiverSiltCreaseField, buildRiverSiltDepthForDEM } from "./riverSilt";
import {
  renderMountainExportTile,
  renderMountainExportTileAsync,
  getMountainExportTileDimensions,
  prepareMountainExportTile,
  prepareMountainExportTileWithSampler,
  buildExportVegetationWashGrid,
  sampleExportFieldsCpu,
  buildMountainExportPattern,
} from "./mountainExportRenderer";
import { compareExportSamples, ExportTileGpuSampler } from "./exportTileGpuSampler";
import { MountainTileGpu } from "./mountainTileGpu";
import { TileComputeError, type TileChainTimings } from "./tileComputeChain";
import { TileTerrainGpu } from "./tileTerrainGpu";
import { WaterTileGpu } from "./waterTileGpu";
import {
  getMountainPatternOptions,
  terrainFlatShade,
  vegetationFlowGeometryStageKey,
  vegetationPropsGeometryStageKey,
  type MountainDetailImageData,
} from "./mountainDetailRenderer";
import { blitTownStamps } from "../structures/townStamp";
import { projectThroughMesh } from "../structures/viewProjection";
import {
  prepareFullTerrainCameraProjection,
  prepareFullTerrainCameraBand,
  getCameraBandTextureTileKeys,
  getCameraBandTextureTileKeysFromBlocks,
  processFullTerrainCameraBandWithinTextureBudget,
  type FullTerrainCameraProjection,
  type FullTerrainCameraTextureSource,
} from "./fullTerrainCameraRenderer";
import {
  buildVegetationGeometry,
  buildWetlandImageWaterDistance,
  mergeVegetationGeometry,
  type VegetationGeometry,
} from "./vegetationRenderer";
import { createMountainCrestCache, type MountainPatternOverlay } from "./mountainPatternRenderer";
import {
  buildMountainRoughnessField,
  buildMountainSnowTransportFields,
  type MountainSnowTransportFields,
} from "./mountainIllustrationRenderer";
import { encodeRgbaPngRowsInWorker } from "../utils/pngEncodingWorkerClient";
import type { PreparedMountainExportTile } from "./mountainExportRenderer";
import type { MountainExportTileMessage, MountainExportTileWarmMessage } from "./mountainExportTile.worker";
import { CameraTileScheduler } from "./cameraTileScheduler";
import { FullTerrainCameraGl } from "./fullTerrainCameraGl";
import { ExportStageCache, sameArrayFields } from "./exportStageCache";
import { getExportHelperMemoryBudget, readDeviceMemoryGb } from "./exportMemoryBudget";
import { collectArrayBuffers, transferableBuffers } from "./transferables";
import type {
  MountainExportGlobalContext,
  MountainExportRequest,
  MountainExportStageTiming,
  MountainExportTile,
  MountainExportWorkerResponse,
  MountainExportWaterSurface,
} from "./mountainExportTypes";
import {
  createMountainProfiler,
  diffMountainProfileSettings,
} from "./mountainProfiler";
import { createRenderExecution } from "./renderExecution";
import {
  MountainLayerWorkerPool,
  type MountainLayerPreparationResult,
} from "./mountainLayerWorkerPool";
import type { MountainProfiler } from "./mountainProfiler";
import {
  asPreparedFieldSet,
  createMountainIllustrationFieldBackend,
  type MountainIllustrationFieldBackend,
} from "./mountainIllustrationGpuExperiment";
import {
  compareMountainGpuImages,
  createMountainGpuSession,
  type MountainGpuRenderMode,
  type MountainGpuSession,
} from "./mountainGpuRenderer";

const cancelled = new Set<number>();
/** The analysis and global stages of the last request with an analysisKey, kept for its next one. */
let keptAnalysis: { key: string; dem: MountainDEMData | undefined; stages: ExportStageCache } | undefined;
// One export worker owns one lazy GPU session. Camera exports never call this
// backend because their synchronous texture source must remain CPU-backed.
let mountainFieldBackend: MountainIllustrationFieldBackend | null = null;
let mountainFieldBackendMode: "auto" | "cpu" | undefined;
let mountainGpuSession: MountainGpuSession | null = null;
let mountainGpuSessionMode: MountainGpuRenderMode | undefined;
let mountainGpuSessionGeneration = 0;
let mountainGpuSessionPromise: Promise<MountainGpuSession | null> | undefined;
let mountainGpuFallbackReason: string | undefined;
let layerWorkerPool: MountainLayerWorkerPool | null = null;
// One worker per vegetation half. Each job holds a copy of the layer fields
// (~80 bytes per analysis cell, ~450 MB at 2400²), so both fit side by side.
/** Longest an export waits for its vegetation workers to load before it prepares the terrain. */
const LAYER_WORKER_START_LIMIT_MS = 1500;
const EXPORT_LAYER_POOL_OPTIONS = { maxWorkers: 2, maxCpuBytes: 2 * 1024 * 1024 * 1024 };
const activeCameraTileWorkerCancels = new Map<number, () => void>();

function usesMountainGpu(mode: MountainGpuRenderMode): boolean {
  return mode === "gpuFast" || mode === "gpuApprox";
}

function ensureMountainGpuSession(
  mode: MountainGpuRenderMode,
): Promise<MountainGpuSession | null> {
  if (mode === "cpuExact") {
    mountainGpuSessionGeneration += 1;
    mountainGpuSession?.dispose();
    mountainGpuSession = null;
    mountainGpuSessionMode = undefined;
    mountainGpuSessionPromise = undefined;
    return Promise.resolve(null);
  }
  if (mountainGpuSession && mountainGpuSessionMode === mode && mountainGpuSession.available) {
    return Promise.resolve(mountainGpuSession);
  }
  if (mountainGpuSessionMode !== undefined && mountainGpuSessionMode !== mode) {
    mountainGpuSessionGeneration += 1;
    mountainGpuSession?.dispose();
    mountainGpuSession = null;
    mountainGpuSessionPromise = undefined;
  }
  if (!mountainGpuSessionPromise) {
    const generation = ++mountainGpuSessionGeneration;
    mountainGpuSessionMode = mode;
    mountainGpuSessionPromise = createMountainGpuSession({
      mode,
      tileSize: 1024,
      maxGpuBytes: 128 * 1024 * 1024,
    }).then(session => {
      if (generation !== mountainGpuSessionGeneration || mountainGpuSessionMode !== mode) {
        session?.dispose();
        return null;
      }
      mountainGpuSession = session;
      mountainGpuFallbackReason = session ? undefined : "WebGPU is unavailable";
      return session ? session.warmup().then(() => session) : null;
    }).catch(error => {
      if (generation !== mountainGpuSessionGeneration || mountainGpuSessionMode !== mode) {
        return null;
      }
      mountainGpuSession = null;
      mountainGpuFallbackReason = error instanceof Error ? error.message : String(error);
      return null;
    }).finally(() => {
      if (generation === mountainGpuSessionGeneration) {
        mountainGpuSessionPromise = undefined;
      }
    });
  }
  return mountainGpuSessionPromise;
}

function recordGpuComposeReport(
  profiler: MountainProfiler | undefined,
  report: Awaited<ReturnType<MountainGpuSession["compose"]>>["report"],
  expected: ImageData,
  actual: ImageData,
): void {
  if (!profiler) return;
  const diff = compareMountainGpuImages(expected.data, actual.data);
  profiler.setMetadata({ mountainGpuBackend: report.backend });
  if (report.initializationMs > 0) {
    profiler.recordMetric("gpu bootstrap", report.initializationMs, "ms");
  }
  profiler.recordMetric("gpu input upload", report.uploadMs, "ms");
  profiler.recordMetric("gpu mountain compute", report.mountainComputeMs, "ms");
  profiler.recordMetric("gpu water compute", report.waterComputeMs, "ms");
  profiler.recordMetric("gpu vegetation compute", report.vegetationComputeMs, "ms");
  profiler.recordMetric("gpu composition", report.compositionMs, "ms");
  profiler.recordMetric("gpu final readback", report.readbackMs, "ms");
  profiler.recordMetric("gpu total", report.totalMs, "ms");
  profiler.recordCache("gpu compositor", report.cacheHit);
  profiler.recordMetric("gpu retained", report.retainedGpuBytes, "bytes");
  profiler.recordMetric("gpu peak", report.peakGpuBytes, "bytes");
  profiler.recordMetric("gpu max abs error", diff.maxAbsError ?? 0, "code");
  profiler.recordMetric("gpu mean abs error", diff.meanAbsError ?? 0, "code");
  profiler.recordMetric("gpu changed pixels", diff.changedPixels ?? 0, "pixels");
}

function recordParallelLayerProfile(
  profiler: MountainProfiler | undefined,
  report: MountainLayerPreparationResult["profile"],
): void {
  if (!profiler || !report) return;
  for (const stage of report.stages) {
    profiler.recordExternalStage(`parallel ${stage.stage}`, stage.durationMs, stage.calls);
  }
  for (const metric of report.metrics) {
    profiler.recordMetric(`parallel ${metric.metric}`, metric.average, metric.unit);
  }
}

/** Bytes a camera tile image holds: RGBA, foreground props and stand cover. */
function cameraTileImageBytes(image: MountainDetailImageData): number {
  return image.data.byteLength
    + (image.foregroundPropsRGBA?.byteLength ?? 0)
    + (image.standCover?.byteLength ?? 0);
}

interface CameraTileWorkerResult {
  image: MountainDetailImageData;
  foregroundPropsRGBA?: Uint8ClampedArray;
  computeMs: number;
  roundTripMs: number;
  outputBytes: number;
  externalStages: Array<{ stage: string; durationMs: number; calls: number }>;
}

interface PendingCameraTile {
  resolve: (result: CameraTileWorkerResult) => void;
  reject: (error: Error) => void;
  startedAt: number;
}

interface CameraTileWorkerClient {
  render(prepared: PreparedMountainExportTile, transfer: Transferable[]): Promise<CameraTileWorkerResult>;
  dispose(): void;
}

/**
 * Starts a helper that renders prepared tiles. It needs no export context, so
 * it starts up while the global preparation is still running.
 */
async function createCameraTileWorker(
  profiler: MountainProfiler | undefined,
  profileEnabled: boolean,
  /** The tiles draw vegetation on the GPU: prepare its programs right away. */
  warm: boolean,
  registerCancel: (cancel: () => void) => void,
  onStartFailure: (message: string) => void,
): Promise<CameraTileWorkerClient | undefined> {
  const workerStartedAt = performance.now();
  let worker: Worker;
  try {
    worker = new Worker(new URL("./mountainExportTile.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch (error) {
    onStartFailure(error instanceof Error ? error.message : String(error));
    return undefined;
  }
  if (warm) worker.postMessage({ type: "warm" } satisfies MountainExportTileWarmMessage);
  const pending = new Map<number, PendingCameraTile>();
  let nextId = 1;
  let initialized = false;
  let failed = false;
  let sentPropAssets: unknown;
  let resolveReady: ((client: CameraTileWorkerClient | undefined) => void) | undefined;
  const makeError = (message: string): Error => new Error(message || "Camera tile worker failed");
  const failWorker = (error: Error): void => {
    if (failed) return;
    failed = true;
    if (!initialized) onStartFailure(error.message);
    worker.terminate();
    for (const job of pending.values()) job.reject(error);
    pending.clear();
  };
  registerCancel(() => {
    failWorker(makeError("Export cancelled"));
    resolveReady?.(undefined);
  });
  const client: CameraTileWorkerClient = {
    render(prepared, transfer): Promise<CameraTileWorkerResult> {
      if (failed || !initialized) {
        return Promise.reject(makeError("Camera tile worker is unavailable"));
      }
      const id = nextId++;
      const startedAt = performance.now();
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, startedAt });
        const postStartedAt = performance.now();
        try {
          // Transferring the tile-sized buffers avoids copying several hundred
          // MB per tile and holding the copy next to the original.
          // The prop images are the same for every tile: a helper keeps them.
          const { renderOptions } = prepared;
          const propAssets = renderOptions?.vegetation?.rasterPropAssets;
          worker.postMessage({
            type: "tile",
            id,
            prepared: propAssets
              ? {
                  ...prepared,
                  renderOptions: {
                    ...renderOptions,
                    vegetation: { ...renderOptions!.vegetation, rasterPropAssets: undefined },
                  },
                }
              : prepared,
            propAssets: propAssets === sentPropAssets ? undefined : propAssets,
            keepsPropAssets: Boolean(propAssets),
            profileEnabled,
          } satisfies MountainExportTileMessage, transfer);
          if (propAssets) sentPropAssets = propAssets;
          profiler?.recordMetric(
            "camera tile worker input dispatch",
            performance.now() - postStartedAt,
            "ms",
          );
        } catch (error) {
          pending.delete(id);
          reject(error instanceof Error ? error : makeError(String(error)));
        }
      });
    },
    dispose(): void {
      if (failed) return;
      failed = true;
      worker.terminate();
      for (const job of pending.values()) job.reject(makeError("Camera tile worker stopped"));
      pending.clear();
    },
  };
  return new Promise<CameraTileWorkerClient | undefined>((resolve) => {
    resolveReady = resolve;
    worker.onmessage = (event: MessageEvent<{
      type: "ready" | "tile" | "error";
      id?: number;
      width?: number;
      height?: number;
      data?: ArrayBuffer;
      foregroundData?: ArrayBuffer;
      coverData?: ArrayBuffer;
      computeMs?: number;
      externalStages?: CameraTileWorkerResult["externalStages"];
      message?: string;
    }>) => {
      const response = event.data;
      if (response.type === "ready") {
        initialized = true;
        profiler?.recordMetric(
          "camera tile worker bootstrap",
          performance.now() - workerStartedAt,
          "ms",
        );
        resolve(client);
        return;
      }
      if (response.id === undefined) return;
      const job = pending.get(response.id);
      if (!job) return;
      pending.delete(response.id);
      if (response.type === "error") {
        job.reject(makeError(response.message ?? "Camera tile worker failed"));
        return;
      }
      if (!response.data || !response.width || !response.height) {
        job.reject(makeError("Camera tile worker returned an invalid image"));
        return;
      }
      const image = {
        width: response.width,
        height: response.height,
        data: new Uint8ClampedArray(response.data),
      } as MountainDetailImageData;
      if (response.foregroundData) {
        image.foregroundPropsRGBA = new Uint8ClampedArray(response.foregroundData);
      }
      if (response.coverData) image.standCover = new Uint8Array(response.coverData);
      job.resolve({
        image,
        foregroundPropsRGBA: image.foregroundPropsRGBA,
        computeMs: response.computeMs ?? 0,
        roundTripMs: performance.now() - job.startedAt,
        outputBytes: cameraTileImageBytes(image),
        externalStages: response.externalStages ?? [],
      });
    };
    worker.onerror = (event) => {
      event.preventDefault();
      failWorker(makeError(event.message));
      resolve(undefined);
    };
    worker.onmessageerror = () => {
      failWorker(makeError("Camera tile worker message could not be decoded"));
      resolve(undefined);
    };
  });
}

// Finished camera tiles wait in a cache for the bands that sample them. It
// holds the largest band's tiles plus those rendered ahead: a 16K band samples
// 30 to 40 tiles, more than the least size below. A tilted view whose band
// reaches past the most size splits that band instead, down to single rows.
const CAMERA_TILE_CACHE_LEAST_BYTES = 256 * 1024 * 1024;
const CAMERA_TILE_CACHE_MOST_BYTES = 1024 * 1024 * 1024;
/** Share of the cache that tiles rendered ahead of their band may fill it to. */
const CAMERA_TILE_LOOKAHEAD_SHARE = 0.75;
// A cached camera tile holds RGBA, the foreground-prop RGBA layer and the
// one-byte stand cover.
const CAMERA_TILE_CACHE_BYTES_PER_PIXEL = 9;
// Each helper holds one prepared tile plus the renderer scratch, so its memory
// depends on the tile size only, never on the size of the export. Tiles are
// admitted one by one against a budget that scales with the machine's RAM
// (see exportMemoryBudget.ts).
const CAMERA_HELPER_MAX_COUNT = 8;
// Camera tile construction retains dozens of full-tile numeric fields across
// terrain mapping, pattern mapping, and illustration painting. This estimate
// deliberately rounds above the known live buffers: a measured tile peaks at
// ~205 B/px of its frame in all (prepared tile included) since the tile
// renderer releases each stage's inputs (doc 4.17), against 338 before. 290
// (from 320) lets an 8K export run 5 helpers on the 6.4 GiB budget; the 4K
// pass keeps its 6.
const CAMERA_TILE_SCRATCH_ESTIMATE_BYTES_PER_PIXEL = 290;
// The prepared tile the helper receives: sampled terrain and vector inputs.
const CAMERA_PREPARED_TILE_ESTIMATE_BYTES_PER_PIXEL = 200;
// A wave frame: ~13 float and ~8 byte water fields plus the water overlay's
// scratch, rounded up like the estimates above.
const CAMERA_WAVE_FRAME_ESTIMATE_BYTES_PER_PIXEL = 200;
// With the water built on the GPU a helper only paints the ocean waves over
// that frame: the distance and its clip (5 bytes), six stroke buffers, and two
// band blurs of three float fields (24), plus the strokes' GPU readback.
const CAMERA_GPU_WATER_WAVES_ESTIMATE_BYTES_PER_PIXEL = 60;

/** Terrains up to this size are what the helper memory budget was measured with. */
const ORDINARY_ANALYSIS_CELLS = 8_000_000;
/** The export's global terrain (~110) and the fields built from it, rounded up. */
const GLOBAL_DATA_BYTES_PER_CELL = 150;
/** Always left for the helpers: one of the largest tiles. */
const LARGE_TERRAIN_LEAST_HELPER_BYTES = 2 * 1024 * 1024 * 1024;

// A helper that gets no result within this time is given up on, and its tile
// is rendered here instead, so a dead or starved helper cannot hang the export.
const CAMERA_HELPER_TILE_TIMEOUT_MS = 4 * 60 * 1000;

/**
 * A failed typed-array/ArrayBuffer allocation: memory ran short, not a bug.
 * Helpers report errors as plain messages, so match on the text, not the type.
 */
function isOutOfMemoryError(error: unknown): boolean {
  return error instanceof Error
    && /allocation failed|out of memory|invalid (typed )?array length/i.test(error.message);
}

function withHelperTimeout<T>(promise: Promise<T>, helper = "camera tile helper"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(helper + " gave no result within " + CAMERA_HELPER_TILE_TIMEOUT_MS / 1000 + " s")),
      CAMERA_HELPER_TILE_TIMEOUT_MS,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The most camera tile helpers an export may use, before the memory budget:
 * a count chosen in the export dialog keeps one thread for the export
 * worker; Auto uses half the threads less one. Either way at most one fewer
 * than the tiles.
 */
function getCameraHelperLimits(request: MountainExportRequest, totalTiles: number): {
  hardwareThreads: number;
  chosenHelperCount: number | undefined;
  upperBound: number;
} {
  const hardwareThreads = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 1 : 1;
  const chosenHelperCount = request.helperCount !== undefined && Number.isFinite(request.helperCount)
    ? Math.round(request.helperCount)
    : undefined;
  const upperBound = chosenHelperCount !== undefined
    ? Math.max(0, Math.min(CAMERA_HELPER_MAX_COUNT, hardwareThreads - 1, totalTiles - 1, chosenHelperCount))
    : Math.max(0, Math.min(CAMERA_HELPER_MAX_COUNT, Math.floor(hardwareThreads / 2) - 1, totalTiles - 1));
  return { hardwareThreads, chosenHelperCount, upperBound };
}

/**
 * Memory a helper needs while it renders one tile. Edge tiles can expand far
 * beyond interior ones (wave halos), so each tile is admitted by its own size.
 */
function estimateCameraTileHelperBytes(
  context: MountainExportGlobalContext,
  tile: MountainExportTile,
  waterOnGpu = false,
): number {
  const dimensions = getMountainExportTileDimensions(context, tile);
  // A coastal tile's wave frame reaches past its terrain and carries a
  // water-only terrain plus the water overlay's own scratch.
  const waveHalo = dimensions.illustrated && dimensions.compositeHalo < dimensions.detailHalo
    ? dimensions.detailHalo
    : 0;
  const waveWidth = Math.min(context.outputWidth, tile.x + tile.width + waveHalo) - Math.max(0, tile.x - waveHalo);
  const waveHeight = Math.min(context.outputHeight, tile.y + tile.height + waveHalo) - Math.max(0, tile.y - waveHalo);
  const wavePixels = waveWidth * waveHeight > dimensions.width * dimensions.height
    ? waveWidth * waveHeight
    : 0;
  return dimensions.width * dimensions.height
    * (CAMERA_TILE_SCRATCH_ESTIMATE_BYTES_PER_PIXEL + CAMERA_PREPARED_TILE_ESTIMATE_BYTES_PER_PIXEL)
    + wavePixels * (waterOnGpu
      ? CAMERA_GPU_WATER_WAVES_ESTIMATE_BYTES_PER_PIXEL
      : CAMERA_WAVE_FRAME_ESTIMATE_BYTES_PER_PIXEL)
    + tile.width * tile.height * 4;
}

/** Cache size for camera tiles, so that every band (or row, see above) fits. */
function cameraTileCacheBytes(
  projection: FullTerrainCameraProjection,
  outputWidth: number,
  outputHeight: number,
  tileSize: number,
  rowStart: number,
  rowEnd: number,
  bandHeight: number,
  colStart: number,
  colEnd: number,
): number {
  const tileBytes = tileSize * tileSize * CAMERA_TILE_CACHE_BYTES_PER_PIXEL;
  const columns = Math.ceil(colEnd / tileSize) - Math.floor(colStart / tileSize);
  const mostTiles = Math.floor(CAMERA_TILE_CACHE_MOST_BYTES / tileBytes);
  const tilesFor = (start: number, end: number): number => {
    const keys = getCameraBandTextureTileKeysFromBlocks(
      projection, start, end, outputWidth, outputHeight, tileSize, colStart, colEnd,
    );
    if (!keys) return columns * 3;
    if (keys.length <= mostTiles || end - start <= 1) return keys.length;
    const middle = Math.floor((start + end) / 2);
    return Math.max(tilesFor(start, middle), tilesFor(middle, end));
  };
  let largest = 0;
  for (let y = rowStart; y < rowEnd; y += bandHeight) {
    largest = Math.max(largest, tilesFor(y, Math.min(rowEnd, y + bandHeight)));
  }
  // One more row of tiles keeps the helpers busy while a band waits.
  const withLookahead = Math.ceil((largest + columns) / CAMERA_TILE_LOOKAHEAD_SHARE) * tileBytes;
  return Math.max(
    CAMERA_TILE_CACHE_LEAST_BYTES,
    largest * tileBytes,
    Math.min(CAMERA_TILE_CACHE_MOST_BYTES, withLookahead),
  );
}

function post(message: MountainExportWorkerResponse, transfer: Transferable[] = []): void {
  self.postMessage(message, { transfer });
}

/** Strips each PNG scanline's filter byte, collecting the rows as one RGBA image. */
async function collectRgbaRows(
  width: number,
  height: number,
  rows: AsyncIterable<Uint8Array>,
): Promise<Uint8ClampedArray<ArrayBuffer>> {
  const rgbaBytes = width * 4;
  const rowBytes = rgbaBytes + 1;
  const pixels = new Uint8ClampedArray(rgbaBytes * height);
  let row = 0;
  for await (const band of rows) {
    for (let offset = 0; offset < band.length && row < height; offset += rowBytes, row++) {
      pixels.set(band.subarray(offset + 1, offset + rowBytes), row * rgbaBytes);
    }
  }
  return pixels;
}

function sendProgress(
  request: MountainExportRequest,
  completedTiles: number,
  totalTiles: number,
  phase: "analysis" | "rendering" | "projecting" | "encoding",
  message?: string,
  completedRows?: number,
  totalRows?: number,
  stage?: string,
  stageStartedAt?: number,
  completedStages?: MountainExportStageTiming[],
  stageCompleted?: number,
  stageTotal?: number,
): void {
  post({
    type: "progress",
    id: request.id,
    completedTiles,
    totalTiles,
    phase,
    completedRows,
    totalRows,
    message,
    stage,
    stageStartedAt,
    completedStages,
    stageCompleted,
    stageTotal,
  });
}

function prepareGlobalDEM(
  request: MountainExportRequest,
  profiler?: MountainProfiler,
  onStage?: (stage: string) => void,
): MountainDEMData {
  const source = request.source;
  const analysisSize = getHeightmapExportAnalysisResolution(
    source.width,
    source.height,
    request.outputWidth,
    request.outputHeight,
    request.analysisLongEdge,
  );
  const { luminance: denoised, oceanMask: analysisOceanMask } = prepareAnalysisHeightmap(
    source.luminance,
    source.oceanMask,
    source.width,
    source.height,
    analysisSize.width,
    analysisSize.height,
    Number(request.heightmapSmoothingPasses ?? 0),
  );
  const options: BaseDEMOptions = {
    ...request.analysis,
    oceanMask: analysisOceanMask,
  };
  onStage?.("Analyzing terrain model");
  return processMountainBaseDEM(
    denoised,
    analysisSize.width,
    analysisSize.height,
    options,
    profiler,
    onStage,
  );
}

function recordMountainFieldPreparation(
  profiler: MountainProfiler | undefined,
  report: Awaited<ReturnType<MountainIllustrationFieldBackend["prepare"]>>["report"],
): void {
  if (!profiler) return;
  profiler.recordCache("mountain illustration fields", false);
  profiler.setMetadata({ mountainFieldBackend: report.backend });
  profiler.recordMetric("mountain fields backend", report.backend === "webgpu" ? 1 : 0, "webgpu");
  if (report.initializationMs > 0) {
    profiler.recordMetric("mountain fields initialization", report.initializationMs, "ms");
  }
  profiler.recordMetric("mountain fields upload", report.uploadMs, "ms");
  profiler.recordMetric("mountain fields compute", report.computeMs, "ms");
  profiler.recordMetric("mountain fields readback", report.readbackMs, "ms");
  profiler.recordMetric("mountain fields preparation", report.totalMs, "ms");
  profiler.recordMetric("mountain fields tiles", report.tileCount, "tiles");
  profiler.recordMetric("mountain fields retained GPU", report.retainedGpuBytes, "bytes");
  if (report.peakGpuBytes !== undefined) {
    profiler.recordMetric("mountain fields peak GPU", report.peakGpuBytes, "bytes");
  }
  if (report.fallbackReason) profiler.setMetadata({ mountainFieldFallback: report.fallbackReason });
}

/**
 * Keeps the viewport's visual-water decisions when export analysis runs at a
 * different resolution. Masks use nearest-neighbour sampling so categorical
 * water membership stays stable; fractional coverage remains bilinear so the
 * export renderer can still antialias the boundary.
 */
function resampleExportWaterSurface(
  surface: MountainExportWaterSurface | undefined,
  targetWidth: number,
  targetHeight: number,
): MountainExportWaterSurface | undefined {
  if (!surface) return undefined;
  const sourceWidth = Math.floor(surface.width);
  const sourceHeight = Math.floor(surface.height);
  const sourceLength = sourceWidth * sourceHeight;
  if (
    sourceWidth < 1 ||
    sourceHeight < 1 ||
    !Number.isFinite(sourceWidth) ||
    !Number.isFinite(sourceHeight) ||
    surface.wetlandPoolMask.length !== sourceLength ||
    surface.visualWaterMask.length !== sourceLength ||
    surface.wetlandPoolCoverage.length !== sourceLength ||
    surface.visualWaterCoverage.length !== sourceLength
  ) {
    return undefined;
  }
  if (sourceWidth === targetWidth && sourceHeight === targetHeight) return surface;
  return {
    width: targetWidth,
    height: targetHeight,
    wetlandPoolMask: resampleHeightmapMask(
      surface.wetlandPoolMask,
      sourceWidth,
      sourceHeight,
      targetWidth,
      targetHeight,
    ),
    visualWaterMask: resampleHeightmapMask(
      surface.visualWaterMask,
      sourceWidth,
      sourceHeight,
      targetWidth,
      targetHeight,
    ),
    wetlandPoolCoverage: resampleHeightmapLuminance(
      surface.wetlandPoolCoverage,
      sourceWidth,
      sourceHeight,
      targetWidth,
      targetHeight,
    ),
    visualWaterCoverage: resampleHeightmapLuminance(
      surface.visualWaterCoverage,
      sourceWidth,
      sourceHeight,
      targetWidth,
      targetHeight,
    ),
  };
}

async function runExport(request: MountainExportRequest): Promise<void> {
  const tileSize = Math.max(128, Math.min(2048, Math.floor(request.tileSize ?? 1024)));
  const halo = Math.max(0, Math.min(96, Math.floor(request.halo ?? 32)));
  const cameraEnabled = request.render.fullTerrainCameraElevationDeg !== undefined;
  // Camera projection samples the unprojected compositor through 1024px source
  // tiles. Non-camera exports retain the caller's tile size for composition.
  const sourceTileSize = cameraEnabled ? 1024 : tileSize;
  // Split exports and region previews render only this output rectangle of
  // the full-size image; framing and tile placement stay those of the full export.
  const rowStart = Math.max(0, Math.min(request.outputHeight - 1, Math.floor(request.rowStart ?? 0)));
  const rowEnd = Math.max(rowStart + 1, Math.min(request.outputHeight, Math.floor(request.rowEnd ?? request.outputHeight)));
  const colStart = Math.max(0, Math.min(request.outputWidth - 1, Math.floor(request.colStart ?? 0)));
  const colEnd = Math.max(colStart + 1, Math.min(request.outputWidth, Math.floor(request.colEnd ?? request.outputWidth)));
  const outputRegionWidth = colEnd - colStart;
  const columns = Math.ceil(colEnd / sourceTileSize) - Math.floor(colStart / sourceTileSize);
  const rows = Math.ceil(rowEnd / sourceTileSize) - Math.floor(rowStart / sourceTileSize);
  // A camera export replaces this with the tiles its view needs.
  let totalTiles = columns * rows;
  // Tile work can outlive a cancelled pass. This worker goes on to the next
  // pass, so whatever is left must still see itself as cancelled.
  let ended = false;
  let cameraGl: FullTerrainCameraGl | null = null;
  const execution = createRenderExecution(
    request.id,
    () => ended || cancelled.has(request.id),
  );
  let completedTiles = 0;
  // GPU field sampling for camera tiles.
  let tileGpuSamplerPromise: Promise<ExportTileGpuSampler | null> | undefined;
  /** The mountain and water layers of camera tiles, on the sampler's device. */
  let mountainTileGpuPromise: Promise<MountainTileGpu | null> | undefined;
  let waterTileGpuPromise: Promise<WaterTileGpu | null> | undefined;
  let tileTerrainGpuPromise: Promise<TileTerrainGpu | null> | undefined;
  let tileGpuSamplerDisabled = false;
  let tileGpuSamplerFallback: string | undefined;
  /**
   * Creates the GPU sampler and compiles the tile chains' shaders. Camera
   * exports call it up front: compiling takes about a second, which passes
   * while this worker prepares the global fields.
   */
  const startTileGpu = (): Promise<ExportTileGpuSampler | null> => {
    tileGpuSamplerPromise ??= ExportTileGpuSampler.create().catch((error: unknown) => {
      tileGpuSamplerFallback = error instanceof Error ? error.message : String(error);
      return null;
    });
    mountainTileGpuPromise ??= tileGpuSamplerPromise.then(sampler => sampler && MountainTileGpu.create(sampler));
    // A failure surfaces with the first tile; never unhandled.
    mountainTileGpuPromise.catch(() => undefined);
    waterTileGpuPromise ??= tileGpuSamplerPromise.then(sampler => sampler && WaterTileGpu.create(sampler));
    waterTileGpuPromise.catch(() => undefined);
    tileTerrainGpuPromise ??= tileGpuSamplerPromise.then(sampler => sampler && TileTerrainGpu.create(sampler));
    tileTerrainGpuPromise.catch(() => undefined);
    return tileGpuSamplerPromise;
  };
  let exportGpuFallback = false;
  let cpuFieldBackend: MountainIllustrationFieldBackend | null = null;
  const profileSettings = request.profile === true ? {
    sourceWidth: request.source.width,
    sourceHeight: request.source.height,
    analysisLongEdge: request.analysisLongEdge,
    analysisResolution: getHeightmapExportAnalysisResolution(
      request.source.width,
      request.source.height,
      request.outputWidth,
      request.outputHeight,
      request.analysisLongEdge,
    ),
    heightmapSmoothingPasses: request.heightmapSmoothingPasses,
    outputWidth: request.outputWidth,
    outputHeight: request.outputHeight,
    tileSize,
    halo,
    layer: request.render.layer,
    gpuRenderMode: request.render.gpuRenderMode ?? "auto",
    palette: request.render.palette,
    sunAzimuthDeg: request.render.sunAzimuthDeg,
    sunAltitudeDeg: request.render.sunAltitudeDeg,
    mountainLightingMode: request.render.mountainLightingMode,
    mountainViewAngleDeg: request.render.mountainViewAngleDeg,
    mountainHeightExaggeration: request.render.mountainHeightExaggeration,
    mountainLineworkScale: request.render.mountainLineworkScale,
    mountainLineworkOpacity: request.render.mountainLineworkOpacity,
    mountainHatchOpacity: request.render.mountainHatchOpacity,
    mountainHatchHorizontalOpacity: request.render.mountainHatchHorizontalOpacity,
    mountainHatchVerticalOpacity: request.render.mountainHatchVerticalOpacity,
    mountainHatchDensity: request.render.mountainHatchDensity,
    mountainLocalDetailDensityMax: request.render.mountainLocalDetailDensityMax,
    mountainFoothillDetailMultiplier: request.render.mountainFoothillDetailMultiplier,
    mountainBiomeDetailMultiplier: request.render.mountainBiomeDetailMultiplier,
    mountainHatchThickness: request.render.mountainHatchThickness,
    mountainRidgeDensity: request.render.mountainRidgeDensity,
    mountainRidgeThickness: request.render.mountainRidgeThickness,
    fullTerrainCameraElevationDeg: request.render.fullTerrainCameraElevationDeg,
    fullTerrainCameraHeightExaggeration: request.render.fullTerrainCameraHeightExaggeration,
    fullTerrainCameraType: request.render.fullTerrainCameraType,
    snowfallAmount: request.render.snowfallAmount,
    snowfallDrift: request.render.snowfallDrift,
    snowfallPersistence: request.render.snowfallPersistence,
    snowRedistributionSteps: request.render.snowRedistributionSteps,
    windAzimuthDeg: request.render.windAzimuthDeg,
    ambientOcclusionStrength: request.render.ambientOcclusionStrength,
    showRivers: request.render.showRivers,
    showWaterDetails: request.render.showWaterDetails,
    showOceanDetails: request.render.showOceanDetails,
    showContours: request.render.showContours,
    contourSmoothingPasses: request.render.contourSmoothingPasses,
    wetlandPuddleContours: request.render.wetlandPuddleContours,
    wetlandPuddleDensity: request.render.wetlandPuddleDensity,
    wetlandPuddleSizeMin: request.render.wetlandPuddleSizeMin,
    wetlandPuddleSizeMax: request.render.wetlandPuddleSizeMax,
    wetlandPuddleCoastDistance: request.render.wetlandPuddleCoastDistance,
    vegetation: request.render.vegetation
      ? {
          preset: request.render.vegetation.preset,
          seed: request.render.vegetation.seed,
          density: request.render.vegetation.density,
          patternScale: request.render.vegetation.patternScale,
          strokeLength: request.render.vegetation.strokeLength,
          strokeThickness: request.render.vegetation.strokeThickness,
          strokeOpacity: request.render.vegetation.strokeOpacity,
          mountainSideRidgeDensity: request.render.vegetation.mountainSideRidgeDensity,
          mountainMainRidgeThickness: request.render.vegetation.mountainMainRidgeThickness,
        }
      : undefined,
  } : undefined;
  const profiler = request.profile === true
    ? createMountainProfiler(true, {
        requestId: request.id,
        width: request.outputWidth,
        height: request.outputHeight,
        layer: request.render.layer,
        changedSettings: profileSettings
          ? diffMountainProfileSettings(undefined, profileSettings)
          : [],
      })
    : undefined;
  const totalStop = profiler?.begin("export request total");
  let readCameraHelperIdle: (() => { preparation: number; memory: number; nothingQueued: number }) | undefined;
  let readCameraHelperPeakBytes: (() => number) | undefined;
  let readCameraTextureCacheMetrics: (() => {
    hits: number;
    misses: number;
    evictions: number;
    repeatRenders: number;
    peakRetainedBytes: number;
    actualRenderCount: number;
    uniqueTiles: number;
  }) | undefined;
  let profileStatus: "completed" | "cancelled" | "failed" | undefined;
  const finishProfile = (status: "completed" | "cancelled" | "failed"): void => {
    if (profileStatus) return;
    profileStatus = status;
    totalStop?.();
    const helperIdle = readCameraHelperIdle?.();
    if (helperIdle) {
      profiler?.recordMetric("camera helper idle waiting for tile preparation", helperIdle.preparation, "ms");
      profiler?.recordMetric("camera helper idle with a tile held for memory", helperIdle.memory, "ms");
      profiler?.recordMetric("camera helper idle with no tile to start", helperIdle.nothingQueued, "ms");
    }
    const helperPeakBytes = readCameraHelperPeakBytes?.();
    if (helperPeakBytes !== undefined) {
      profiler?.recordMetric("camera helper memory budget peak admitted", helperPeakBytes, "bytes");
    }
    const cacheMetrics = readCameraTextureCacheMetrics?.();
    if (cacheMetrics) {
      profiler?.recordMetric("camera texture cache hits", cacheMetrics.hits, "tiles");
      profiler?.recordMetric("camera texture cache misses", cacheMetrics.misses, "tiles");
      profiler?.recordMetric("camera texture cache evictions", cacheMetrics.evictions, "tiles");
      profiler?.recordMetric("camera texture repeat renders", cacheMetrics.repeatRenders, "tiles");
      profiler?.recordMetric("camera texture peak retained", cacheMetrics.peakRetainedBytes, "bytes");
      profiler?.recordMetric("camera texture actual renders", cacheMetrics.actualRenderCount, "tiles");
      profiler?.recordMetric("camera texture unique rendered tiles", cacheMetrics.uniqueTiles, "tiles");
    }
    profiler?.finish(status);
    if (status === "cancelled") {
      post({
        type: "cancelled",
        id: request.id,
        completedTiles,
        totalTiles,
      });
    }
  };
  const completedStages: MountainExportStageTiming[] = [];
  let stage = "";
  let stageTimingLabel = "";
  let stageStartedAt = 0;
  let stageStartedPerformance = 0;
  const reportProgress = (
    phase: "analysis" | "rendering" | "projecting" | "encoding",
    message?: string,
    completedRows?: number,
    totalRows?: number,
    stageCompleted?: number,
    stageTotal?: number,
  ): void => sendProgress(
    request, completedTiles, totalTiles, phase, message,
    completedRows, totalRows, stage, stageStartedAt, completedStages,
    stageCompleted, stageTotal,
  );
  const finishStage = (): void => {
    if (!stage) return;
    const durationMs = performance.now() - stageStartedPerformance;
    const existing = completedStages.find(item => item.label === stageTimingLabel);
    if (existing) existing.durationMs += durationMs;
    else completedStages.push({ label: stageTimingLabel, durationMs });
    stage = "";
    stageTimingLabel = "";
  };
  const beginStage = (
    label: string,
    phase: "analysis" | "rendering" | "projecting" | "encoding" = "analysis",
    completedRows?: number,
    totalRows?: number,
    timingLabel = label,
  ): void => {
    const previous = stage;
    const previousMs = previous ? performance.now() - stageStartedPerformance : 0;
    finishStage();
    if (request.profile === true) {
      // Streamed per stage so a crash or hang still shows the last stage reached.
      const heapMb = (performance as unknown as { memory?: { usedJSHeapSize: number } })
        .memory?.usedJSHeapSize;
      console.log(
        `[mountain export] ${previous ? `done "${previous}" ${Math.round(previousMs)}ms | ` : ""}` +
        `start "${label}"${heapMb !== undefined ? ` | heap ${Math.round(heapMb / 1048576)} MB` : ""}`,
      );
    }
    stage = label;
    stageTimingLabel = timingLabel;
    stageStartedAt = Date.now();
    stageStartedPerformance = performance.now();
    reportProgress(phase, label, completedRows, totalRows);
  };
  try {

  if (execution.cancelled()) {
    finishProfile("cancelled");
    return;
  }

  // Camera tile helpers need no export context, so they start now and their
  // module bootstrap (seconds under the dev server) overlaps the global
  // preparation. As many start as the thread limits allow; how many are used
  // needs the context's memory estimate (startCameraTileHelpers), and the
  // spare ones are stopped then.
  const prepareOnly = request.output === "prepared";
  const cameraHelperCancels: Array<() => void> = [];
  const warnHelperStart = (message: string): void => {
    if (!execution.cancelled()) console.warn("[mountain export] camera tile helper could not start:", message);
  };
  let earlyCameraHelpers: Promise<Array<CameraTileWorkerClient | undefined>> | undefined;
  const cameraHelperLimits = getCameraHelperLimits(request, totalTiles);
  const warmHelpers = request.render.layer === "vegetation_patterns" && request.render.vegetation?.gpuFields !== false;
  if (!prepareOnly && cameraEnabled && !request.debugForceSerialCameraTiles && cameraHelperLimits.upperBound > 0) {
    activeCameraTileWorkerCancels.set(request.id, () => {
      for (const cancel of cameraHelperCancels) cancel();
    });
    earlyCameraHelpers = Promise.all(Array.from({ length: cameraHelperLimits.upperBound }, () => createCameraTileWorker(
      profiler,
      request.profile === true,
      warmHelpers,
      cancel => cameraHelperCancels.push(cancel),
      warnHelperStart,
    )));
  }

  const analysisSize = getHeightmapExportAnalysisResolution(
    request.source.width,
    request.source.height,
    request.outputWidth,
    request.outputHeight,
    request.analysisLongEdge,
  );
  const kept = request.analysisKey !== undefined && keptAnalysis?.key === request.analysisKey
    ? keptAnalysis
    : undefined;
  const stages = kept?.stages ?? new ExportStageCache();
  const offeredAnalysis = request.analysisDem ?? kept?.dem;
  const suppliedAnalysis = offeredAnalysis?.width === analysisSize.width
    && offeredAnalysis.height === analysisSize.height
    ? offeredAnalysis
    : undefined;
  profiler?.recordCache("export global terrain preparation", Boolean(suppliedAnalysis));
  // The vegetation workers, and the placement helpers of their own, finish
  // loading only while this worker is idle, and the preparation below never
  // is. Load them now, or both halves start seconds late.
  if (
    request.render.layer === "vegetation_patterns" && request.render.vegetation
    && !(stages.hasSetting("vegetation flow", vegetationFlowGeometryStageKey(request.render))
      && stages.hasSetting("vegetation props", vegetationPropsGeometryStageKey(request.render)))
  ) {
    const layerBootStop = profiler?.begin("export vegetation worker start");
    layerWorkerPool ??= new MountainLayerWorkerPool(EXPORT_LAYER_POOL_OPTIONS);
    layerWorkerPool.warmPlacement();
    await Promise.race([
      layerWorkerPool.warmup().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, LAYER_WORKER_START_LIMIT_MS)),
    ]);
    layerBootStop?.();
  }
  if (!suppliedAnalysis) beginStage("Resampling and smoothing heightmap");
  const preparedDEM = suppliedAnalysis ?? (profiler
    ? profiler.measure("export global terrain preparation", () => prepareGlobalDEM(request, profiler, beginStage))
    : prepareGlobalDEM(request, undefined, beginStage));
  if (kept) kept.dem = preparedDEM;
  beginStage("Preparing water surfaces");
  const requestedWaterSurface = resampleExportWaterSurface(
    request.waterSurface,
    preparedDEM.width,
    preparedDEM.height,
  );
  // Each pass brings a new copy of the viewport's water. With the same
  // contents, the kept copy stands in for it and so do the stages built on it.
  const previousWaterSurface = stages.get<typeof requestedWaterSurface>("water surface", []);
  const suppliedWaterSurface = requestedWaterSurface && sameArrayFields(previousWaterSurface, requestedWaterSurface)
    ? previousWaterSurface
    : stages.set("water surface", [], requestedWaterSurface);
  const canReuseViewportWaterSurface = Boolean(suppliedWaterSurface);
  profiler?.recordCache("export global visual water preparation", canReuseViewportWaterSurface);
  const globalWaterStop = profiler?.begin("export global visual water preparation");
  const waterDemInputs = [preparedDEM, suppliedWaterSurface, JSON.stringify([
    request.render.wetlandPuddleContours !== false,
    request.render.wetlandPuddleDensity,
    request.render.wetlandPuddleSizeMin,
    request.render.wetlandPuddleSizeMax,
    request.render.wetlandPuddleCoastDistance,
    request.render.wetlandPuddleSeed,
    request.render.riverThresholdKm2,
    request.render.siltReachM,
    request.render.siltTopRemoved,
  ])];
  const keptWaterDem = stages.get<MountainDEMData>("water terrain", waterDemInputs);
  const reusedSiltDepth = canReuseViewportWaterSurface && !keptWaterDem
    ? buildRiverSiltDepthForDEM(preparedDEM, request.render.riverThresholdKm2, {
        reachM: request.render.siltReachM,
        topRemoved: request.render.siltTopRemoved,
      })
    : null;
  // Every later stage is keyed on this object, so keeping it keeps them.
  const dem: MountainDEMData = keptWaterDem ?? stages.set("water terrain", waterDemInputs, canReuseViewportWaterSurface
    ? {
        ...preparedDEM,
        siltDepth: reusedSiltDepth ?? undefined,
        siltCreaseDepth: reusedSiltDepth ? buildRiverSiltCreaseField(reusedSiltDepth, preparedDEM) : undefined,
        coastSand: buildCoastSand(preparedDEM),
        wetlandPoolMask: suppliedWaterSurface!.wetlandPoolMask,
        visualWaterMask: suppliedWaterSurface!.visualWaterMask,
        wetlandPoolCoverage: suppliedWaterSurface!.wetlandPoolCoverage,
        visualWaterCoverage: suppliedWaterSurface!.visualWaterCoverage,
      }
    : buildVisualWaterSurfaceDEM(preparedDEM, {
        enabled: request.render.wetlandPuddleContours !== false,
        density: request.render.wetlandPuddleDensity,
        sizeMin: request.render.wetlandPuddleSizeMin,
        sizeMax: request.render.wetlandPuddleSizeMax,
        coastDistance: request.render.wetlandPuddleCoastDistance,
        seed: request.render.wetlandPuddleSeed,
        riverThresholdKm2: request.render.riverThresholdKm2,
        siltReachM: request.render.siltReachM,
        siltTopRemoved: request.render.siltTopRemoved,
      }, profiler));
  globalWaterStop?.();
  if (cancelled.has(request.id)) {
    finishProfile("cancelled");
    return;
  }

  // Props are generated once in global coordinates. Every tile receives the
  // same deterministic list and maps it into its local coordinate system.
  const vectorPreparationStop = profiler?.begin("export global vector preparation");
  beginStage("Placing wetland details");
  const render: MountainExportRequest["render"] = {
    ...request.render,
  };
  // Every tile measures terrain darkness against the whole map's flat ground,
  // as the preview does, instead of against its own frame.
  render.terrainFlatShadeOverride ??= terrainFlatShade(
    dem,
    Math.max(0, Math.min(1, render.hillshadeStrength ?? 1)),
    render.ambientOcclusionStrength,
  );
  const gpuMode: MountainGpuRenderMode = render.gpuRenderMode ?? "auto";
  if (!prepareOnly && usesMountainGpu(gpuMode) && render.fullTerrainCameraElevationDeg !== undefined) void startTileGpu();
  // The experimental compositor currently transfers a completed CPU tile;
  // keep it opt-in until regular water/vegetation fields are composed on the
  // device. Automatic export stays on the exact CPU path.
  if (!usesMountainGpu(gpuMode) && mountainGpuSession) {
    mountainGpuSessionGeneration += 1;
    mountainGpuSession.dispose();
    mountainGpuSession = null;
    mountainGpuSessionMode = undefined;
    mountainGpuSessionPromise = undefined;
  }
  // Automatic export remains exact CPU rendering. `gpuFast` moves reusable
  // fields to WebGPU but keeps the CPU material; `gpuApprox` additionally opts
  // into the experimental compositor.
  const desiredFieldBackendMode = usesMountainGpu(gpuMode) ? "auto" : "cpu";
  if (mountainFieldBackend && mountainFieldBackendMode !== desiredFieldBackendMode) {
    mountainFieldBackend.dispose();
    mountainFieldBackend = null;
    mountainFieldBackendMode = undefined;
  }
  // The field backend's device and pipelines need no inputs, so start them now
  // (same options as its first use below) to overlap global preparation.
  if (usesMountainGpu(gpuMode) && !mountainFieldBackend) {
    mountainFieldBackend = createMountainIllustrationFieldBackend({
      backend: "auto",
      gpu: { tileSize: 1024, maxGpuBytes: 128 * 1024 * 1024 },
      disableGpuOnFailure: false,
    });
    mountainFieldBackendMode = desiredFieldBackendMode;
    mountainFieldBackend.warmup?.();
  }
  // Pipeline/device warmup overlaps global vector and vegetation preparation.
  // Camera exports keep their synchronous source-tile path and therefore only
  // use this session if the ordinary async tile path is selected.
  const gpuSessionPromise = usesMountainGpu(gpuMode)
    ? ensureMountainGpuSession(gpuMode)
    : undefined;
  void gpuSessionPromise?.catch(() => undefined);
  // Vegetation is the longest global stage. Its flow and prop halves are
  // independent, so two layer workers build them side by side while this
  // worker traces rivers and coastlines and prepares snow and the mountain
  // drawing. A half the pool skips (memory budget) is built here instead.
  let parallelVegetationPromise: Promise<
    [MountainLayerPreparationResult | null, MountainLayerPreparationResult | null]
  > | undefined;
  const flowInputs = [dem, vegetationFlowGeometryStageKey(render)];
  const propsInputs = [dem, vegetationPropsGeometryStageKey(render)];
  const keptFlow = stages.get<VegetationGeometry>("vegetation flow", flowInputs);
  const keptProps = stages.get<VegetationGeometry>("vegetation props", propsInputs);
  if (render.layer === "vegetation_patterns" && render.vegetation && !(keptFlow && keptProps)) {
    if (!layerWorkerPool) layerWorkerPool = new MountainLayerWorkerPool(EXPORT_LAYER_POOL_OPTIONS);
    if (layerWorkerPool.available) {
      const control = {
        isCancelled: execution.cancelled,
        checkpoint: () => execution.checkpoint(true),
        profile: Boolean(profiler),
      };
      const pool = layerWorkerPool;
      const buildFlow = () => keptFlow ? null : pool.prepare(dem, render, control, "vegetationGeometryFlow");
      const buildProps = () => keptProps ? null : pool.prepare(dem, render, control, "vegetationGeometryProps");
      // Preparing ahead is in no hurry: one half at a time needs less memory at once.
      parallelVegetationPromise = prepareOnly
        ? (async () => [await buildFlow(), await buildProps()])()
        : Promise.all([buildFlow(), buildProps()]);
      void parallelVegetationPromise.catch(() => undefined);
    }
  }
  beginStage("Tracing river geometry");
  const riverSplines = stages.use("river splines", [
    dem, render.riverThresholdKm2, render.waterFlowThickness, render.waterFillSmoothing,
  ], () => buildRiverSplinesForExport(dem, {
    riverThresholdKm2: render.riverThresholdKm2,
    // River banks and coastlines use the charcoal thickness. Outline
    // thickness is reserved for ocean wave strokes.
    outlineThickness: render.waterFlowThickness,
    fillSmoothing: render.waterFillSmoothing,
    useEcologicalBiomeWater: true,
  }));
  // The DEM ocean mask is categorical at the selected global analysis
  // resolution.
  // A short separable blur gives the export sampler a continuous shoreline
  // instead of repeating analysis-grid stair steps across the output raster. Keep the
  // original DEM mask untouched for analysis; only export geometry uses this
  // coverage field.
  beginStage("Smoothing coastlines");
  const {
    oceanMaskCoverage,
    oceanDistanceToCoast,
    openOceanMask,
    oceanDistanceToCoastMax,
  } = stages.use("ocean fields", [dem], () => {
    const rawOceanCoverage = new Float32Array(dem.isOcean.length);
    for (let index = 0; index < rawOceanCoverage.length; index++) {
      rawOceanCoverage[index] = dem.isOcean[index];
    }
    const oceanMaskCoverage = smoothFieldSeparable(
      rawOceanCoverage,
      dem.width,
      dem.height,
      1.25,
      2,
    );
    const softenedOceanMask = new Uint8Array(dem.isOcean.length);
    for (let index = 0; index < softenedOceanMask.length; index++) {
      softenedOceanMask[index] = oceanMaskCoverage[index] >= 0.5 ? 1 : 0;
    }
    const oceanDistanceToCoast = buildDistanceToCoast(
      softenedOceanMask,
      dem.width,
      dem.height,
    );
    // Same open-sea test the preview water renderer uses, scaled to this DEM.
    const openOceanMask = extractDeepOpenOceanMask(
      softenedOceanMask,
      dem.isRiverChannel,
      dem.width,
      dem.height,
      30 * Math.max(dem.width, dem.height) / 2048,
    );
    let oceanDistanceToCoastMax = 0;
    for (const distance of oceanDistanceToCoast) {
      if (distance < 1e5 && distance > oceanDistanceToCoastMax) {
        oceanDistanceToCoastMax = distance;
      }
    }
    return { oceanMaskCoverage, oceanDistanceToCoast, openOceanMask, oceanDistanceToCoastMax };
  });
  vectorPreparationStop?.();
  const snowInputs = [
    dem, render.windAzimuthDeg ?? 225, render.layer === "vegetation_patterns", usesMountainGpu(gpuMode),
  ];
  let globalSnowTransport = stages.get<MountainSnowTransportFields>("snow transport", snowInputs);
  if (!globalSnowTransport
    && (render.layer === "vegetation_patterns" || render.fullTerrainCameraElevationDeg !== undefined)) {
    beginStage("Preparing wind and snow fields");
    const windAzimuthDeg = render.windAzimuthDeg ?? 225;
    if (render.layer === "vegetation_patterns") {
      // Keep roughness on the coordinator while the persistent WebGPU session
      // evaluates the ray-based wind fields. Camera texture composition stays
      // synchronous, while its independent wind-field preparation can use GPU.
      if (!mountainFieldBackend) {
        mountainFieldBackend = createMountainIllustrationFieldBackend({
          backend: usesMountainGpu(gpuMode) ? "auto" : "cpu",
          gpu: { tileSize: 1024, maxGpuBytes: 128 * 1024 * 1024 },
          disableGpuOnFailure: false,
        });
        mountainFieldBackendMode = desiredFieldBackendMode;
      }
      const windPromise = mountainFieldBackend.prepareWindFields(
        dem,
        windAzimuthDeg,
        {
          isCancelled: execution.cancelled,
          checkpoint: () => execution.checkpoint(true),
        },
      );
      const roughness = profiler
        ? profiler.measure("export global snow roughness", () => buildMountainRoughnessField(dem))
        : buildMountainRoughnessField(dem);
      try {
        const windResult = await windPromise;
        globalSnowTransport = { roughness, ...windResult.fields };
        profiler?.setMetadata({ mountainWindBackend: windResult.report.backend });
        if (windResult.report.initializationMs > 0) {
          profiler?.recordMetric("mountain wind initialization", windResult.report.initializationMs, "ms");
        }
        profiler?.recordMetric("mountain wind upload", windResult.report.uploadMs, "ms");
        profiler?.recordMetric("mountain wind compute", windResult.report.computeMs, "ms");
        profiler?.recordMetric("mountain wind readback", windResult.report.readbackMs, "ms");
        profiler?.recordMetric("mountain wind preparation", windResult.report.totalMs, "ms");
        profiler?.recordMetric("mountain wind tiles", windResult.report.tileCount, "tiles");
        profiler?.recordMetric("mountain wind peak GPU", windResult.report.peakGpuBytes ?? 0, "bytes");
      } catch (error) {
        if (execution.cancelled()) {
          finishProfile("cancelled");
          return;
        }
        profiler?.setMetadata({
          mountainWindFallback: error instanceof Error ? error.message : String(error),
        });
        globalSnowTransport = profiler
          ? profiler.measure("export global snow transport CPU fallback", () =>
              buildMountainSnowTransportFields(dem, windAzimuthDeg),
            )
          : buildMountainSnowTransportFields(dem, windAzimuthDeg);
      }
    } else {
      globalSnowTransport = profiler
        ? profiler.measure("export global snow transport preparation", () =>
            buildMountainSnowTransportFields(dem, windAzimuthDeg),
          )
        : buildMountainSnowTransportFields(dem, windAzimuthDeg);
    }
    stages.set("snow transport", snowInputs, globalSnowTransport);
  }
  // The mountain drawing needs only the DEM, so it is built here while the
  // vegetation halves are still running on the layer workers.
  let mountainPattern: MountainPatternOverlay | undefined;
  if (render.layer === "vegetation_patterns" || cameraEnabled) {
    beginStage("Drawing mountain ridges");
    // Kept passes detect the crests once: ridge and hatching edits only
    // select and draw from them. A single export has nothing to reuse.
    const crestCache = kept ? stages.use("mountain crests", [dem], createMountainCrestCache) : undefined;
    mountainPattern = stages.use(
      "mountain pattern",
      [dem, JSON.stringify(getMountainPatternOptions(dem, render))],
      () => profiler
        ? profiler.measure("export mountain pattern", () => buildMountainExportPattern(dem, render, profiler, crestCache))
        : buildMountainExportPattern(dem, render, undefined, crestCache),
    );
  }
  // Like the pattern, the biome wash grid needs only the DEM: build it while
  // the vegetation halves are still running.
  const vegetationWashGrid = render.layer === "vegetation_patterns"
    ? stages.use("biome wash grid", [
        dem, request.outputWidth, request.outputHeight,
        JSON.stringify([render.vegetationBiomeColors, render.vegetationBiomeTransitionStrength]),
      ], () => profiler
      ? profiler.measure("export global biome wash grid", () => buildExportVegetationWashGrid(
          dem, oceanMaskCoverage, render, request.outputWidth, request.outputHeight))
      : buildExportVegetationWashGrid(dem, oceanMaskCoverage, render, request.outputWidth, request.outputHeight))
    : undefined;
  const vegetationWaterDistance = render.layer === "vegetation_patterns"
    ? stages.use("vegetation water distance", [dem], () => profiler
      ? profiler.measure("vegetation wetland image distance", () =>
          buildWetlandImageWaterDistance(dem, profiler),
        )
      : buildWetlandImageWaterDistance(dem, profiler))
    : undefined;
  // The camera's projection needs the terrain and ridges, not the vegetation.
  const camera = cameraEnabled ? (() => {
    const settings = {
      ridgePaths: mountainPattern!.cameraRidgePaths ?? mountainPattern!.paths,
      ridgeColor: render.mountainRidgeColor ?? render.vegetation?.inkColor,
      ridgeThicknessScale: 0.75, // user thickness is already in global path widths
      charcoalRidges: true,
      cameraType: render.fullTerrainCameraType ?? "orthographic",
      elevationDeg: render.fullTerrainCameraElevationDeg,
      fieldOfViewDeg: 35,
      heightExaggeration:
        (render.fullTerrainCameraHeightExaggeration ?? 1) *
        Math.max(0.25, render.verticalExaggeration ?? 1),
      elevationField: mountainPattern!.surfaceElevation ?? dem.elevation,
      outputWidth: request.outputWidth,
      outputHeight: request.outputHeight,
      colStart,
      colEnd,
    };
    // Fit and project the native DEM once. Every 128-row band reuses these
    // packed coordinates, so band streaming only repeats raster work.
    const projectionStop = profiler?.begin("export camera projection preparation");
    const projection = prepareFullTerrainCameraProjection(dem, settings);
    projectionStop?.();
    return { settings, projection };
  })() : undefined;
  const vegetationPreparationStop = profiler?.begin("export global vegetation preparation");
  if (render.layer === "vegetation_patterns") beginStage("Preparing vegetation geometry");
  let vegetationGeometry: VegetationGeometry | undefined;
  if (render.layer === "vegetation_patterns") {
    let flow = keptFlow;
    let props = keptProps;
    if (parallelVegetationPromise) {
      try {
        // A worker that dies without a word must not hang the export.
        const results = await withHelperTimeout(parallelVegetationPromise, "vegetation worker");
        flow ??= results[0]?.vegetationGeometry ?? undefined;
        props ??= results[1]?.vegetationGeometry ?? undefined;
        for (const prepared of results) {
          if (!prepared) continue;
          recordParallelLayerProfile(profiler, prepared.profile);
          profiler?.recordMetric("parallel vegetation geometry", prepared.timings.vegetationGeometryMs, "ms");
          profiler?.recordMetric(
            "parallel vegetation worker total",
            prepared.timings.wallMs ?? prepared.timings.totalMs,
            "ms",
          );
          profiler?.recordMetric("parallel vegetation bootstrap", prepared.timings.bootstrapMs ?? 0, "ms");
          profiler?.recordMetric("parallel vegetation input copy", prepared.timings.inputCopyMs ?? 0, "ms");
          profiler?.recordMetric("parallel vegetation output transfer", prepared.timings.outputTransferMs ?? 0, "ms");
          profiler?.recordMetric("parallel vegetation queue and transfer", prepared.timings.queueMs ?? 0, "ms");
        }
        profiler?.recordMetric("parallel layer peak CPU", layerWorkerPool?.peakTrackedBytes ?? 0, "bytes");
        profiler?.setMetadata({
          parallelLayerBackend: flow && props ? "worker" : flow || props ? "partial worker" : "cpu-fallback",
        });
      } catch (error) {
        if (execution.cancelled()) {
          vegetationPreparationStop?.();
          finishProfile("cancelled");
          return;
        }
        console.warn("[mountain export] vegetation is built without its workers:", error);
        // Free what the workers still hold before building it all here.
        layerWorkerPool?.dispose();
        layerWorkerPool = null;
        profiler?.setMetadata({
          parallelLayerBackend: "cpu-fallback",
          parallelLayerFallback: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const buildHere = (part: "all" | "flow" | "props"): VegetationGeometry => buildVegetationGeometry(
      dem,
      render.vegetation,
      profiler,
      (label, completed, total) => {
        if (label !== stage) beginStage(label);
        reportProgress("analysis", label, undefined, undefined, completed, total);
      },
      part,
    );
    // Built in one go, the geometry serves as both halves.
    if (!flow && !props) flow = props = buildHere("all");
    vegetationGeometry = mergeVegetationGeometry(
      stages.set("vegetation flow", flowInputs, flow ?? buildHere("flow")),
      stages.set("vegetation props", propsInputs, props ?? buildHere("props")),
    );
  }
  // The layer workers are done; their module caches would otherwise hold
  // memory the tile helpers need.
  layerWorkerPool?.dispose();
  layerWorkerPool = null;
  vegetationPreparationStop?.();
  if (prepareOnly) {
    finishStage();
    finishProfile(execution.cancelled() ? "cancelled" : "completed");
    if (!execution.cancelled()) post({ type: "prepared", id: request.id });
    return;
  }
  let currentCameraBandNumber = 0;
  let currentCameraBandStartRow = 0;
  let currentCameraBandCount = 0;
  const context: MountainExportGlobalContext = {
    dem,
    source: request.source,
    render,
    riverSplines,
    vegetationGeometry,
    vegetationWaterDistance,
    oceanDistanceToCoast,
    oceanDistanceToCoastMax,
    openOceanMask,
    oceanMaskCoverage,
    vegetationWashGrid,
    snowTransport: globalSnowTransport,
    mountainPattern,
    outputWidth: request.outputWidth,
    outputHeight: request.outputHeight,
    profiler,
    onTileStage: cameraEnabled
      ? label => {
          if (currentCameraBandNumber <= 0) return;
          beginStage(
            `${label} · camera tile ${Math.min(totalTiles, completedTiles + 1)}/${totalTiles}`,
            "rendering",
            currentCameraBandStartRow,
            request.outputHeight,
            `Camera tile ${label}`,
          );
        }
      : undefined,
  };
  let cameraHelperPromise: Promise<CameraTileWorkerClient[]> = Promise.resolve([]);
  /** Starts one more helper with the pool's settings (to replace a restarted one). */
  let startCameraTileHelper: (() => Promise<CameraTileWorkerClient | undefined>) | undefined;
  const helperMemoryBudget = getExportHelperMemoryBudget(
    readDeviceMemoryGb(),
    request.helperMemoryGb,
  );
  if (helperMemoryBudget.source !== "override") {
    // The budget leaves room for the global data of an ordinary terrain. What
    // a larger one takes beyond that comes out of the helpers' share.
    const extraCells = Math.max(0, dem.width * dem.height - ORDINARY_ANALYSIS_CELLS);
    helperMemoryBudget.bytes = Math.max(
      Math.min(helperMemoryBudget.bytes, LARGE_TERRAIN_LEAST_HELPER_BYTES),
      helperMemoryBudget.bytes - extraCells * GLOBAL_DATA_BYTES_PER_CELL,
    );
  }
  // What tiles are admitted against: the budget, or more when the export
  // dialog asks for more helpers than it fits (request.helperCount).
  let helperBudgetBytes = helperMemoryBudget.bytes;
  /**
   * Starts the tile helper pool. Helpers receive only prepared tiles, so they
   * start before the global mountain pattern exists and their memory does not
   * grow with the export.
   */
  const startCameraTileHelpers = (): void => {
    if (request.debugForceSerialCameraTiles) {
      profiler?.setMetadata({ cameraTileMode: "serial", cameraTileModeReason: "diagnostic override" });
      return;
    }
    const { hardwareThreads, chosenHelperCount } = cameraHelperLimits;
    // This worker prepares every tile, so helpers only do the rendering. The
    // scheduler admits tiles by memory, but an idle helper still holds the
    // caches and pooled buffers of its last tile, which the budget does not
    // count. So start only as many helpers as the budget can run with
    // typical interior tiles (corner tiles are smaller and would overcount).
    const interiorX = request.outputWidth > sourceTileSize * 2 ? sourceTileSize : 0;
    const interiorY = request.outputHeight > sourceTileSize * 2 ? sourceTileSize : 0;
    const typicalTileBytes = estimateCameraTileHelperBytes(context, {
      x: interiorX,
      y: interiorY,
      width: Math.min(sourceTileSize, request.outputWidth - interiorX),
      height: Math.min(sourceTileSize, request.outputHeight - interiorY),
      halo,
    });
    const helperCount = chosenHelperCount !== undefined
      ? cameraHelperLimits.upperBound
      : Math.min(
          cameraHelperLimits.upperBound,
          Math.max(1, Math.floor(helperMemoryBudget.bytes / Math.max(1, typicalTileBytes))),
        );
    // Room for the chosen helpers to run at once even on the largest tiles
    // (coastal ones carry a wave frame); sized by typical tiles, helpers sat
    // held for memory twice as long. The count is the user's call.
    if (chosenHelperCount !== undefined) {
      let largestTileBytes = typicalTileBytes;
      const firstX = Math.floor(colStart / sourceTileSize) * sourceTileSize;
      const firstY = Math.floor(rowStart / sourceTileSize) * sourceTileSize;
      for (let y = firstY; y < rowEnd; y += sourceTileSize) {
        for (let x = firstX; x < colEnd; x += sourceTileSize) {
          largestTileBytes = Math.max(largestTileBytes, estimateCameraTileHelperBytes(context, {
            x,
            y,
            width: Math.min(sourceTileSize, request.outputWidth - x),
            height: Math.min(sourceTileSize, request.outputHeight - y),
            halo,
          }));
        }
      }
      helperBudgetBytes = Math.max(helperMemoryBudget.bytes, helperCount * largestTileBytes);
    }
    profiler?.recordMetric("camera export helper count", helperCount, "helpers");
    profiler?.recordMetric("camera export helper memory budget", helperBudgetBytes, "bytes");
    if (request.profile === true) {
      console.log("[mountain export] camera helpers: " + helperCount
        + (chosenHelperCount !== undefined ? " (chosen " + chosenHelperCount + ")" : "")
        + " (threads " + hardwareThreads
        + ", memory budget " + Math.round(helperBudgetBytes / 1048576) + " MiB from "
        + helperMemoryBudget.source
        + (helperMemoryBudget.deviceMemoryGb !== undefined
          ? ", device memory " + helperMemoryBudget.deviceMemoryGb + " GB"
          : "")
        + ")");
    }
    if (helperCount < 1) {
      void earlyCameraHelpers?.then(helpers => helpers.forEach(helper => helper?.dispose()));
      const reason = "thread count or tile count leaves no helper";
      profiler?.setMetadata({ cameraTileMode: "serial", cameraTileModeReason: reason });
      console.warn("[mountain export] camera tiles render serially:", reason);
      return;
    }
    profiler?.setMetadata({ cameraTileMode: "parallel", cameraTileModeReason: helperCount + " helper workers" });
    activeCameraTileWorkerCancels.set(request.id, () => {
      for (const cancel of cameraHelperCancels) cancel();
    });
    startCameraTileHelper = () => createCameraTileWorker(
      profiler,
      request.profile === true,
      warmHelpers,
      cancel => cameraHelperCancels.push(cancel),
      warnHelperStart,
    );
    const startHelper = startCameraTileHelper;
    cameraHelperPromise = (earlyCameraHelpers ?? Promise.all(
      Array.from({ length: helperCount }, () => startHelper()),
    )).then(helpers => {
      const started = helpers.filter((helper): helper is CameraTileWorkerClient => helper !== undefined);
      // Helpers started early beyond the count the memory budget allows.
      for (const spare of started.splice(helperCount)) spare.dispose();
      if (started.length < helperCount) {
        profiler?.setMetadata({
          cameraTileMode: "degraded",
          cameraTileModeReason: started.length + " of " + helperCount + " helper workers started",
        });
      }
      return started;
    });
  };
  beginStage(
    cameraEnabled ? "Preparing terrain camera" : "Rendering and encoding PNG tiles",
    cameraEnabled ? "projecting" : "rendering",
  );
  const rowBytes = outputRegionWidth * 4 + 1;
  const townStamps = request.townStamps ?? [];
  // Top-down anchors map straight onto the output; the camera path replaces
  // them with projected positions once its mesh is ready.
  let townPositions: { x: number; y: number }[] = townStamps.map((stamp) => ({
    x: stamp.u * (request.outputWidth - 1),
    y: stamp.v * (request.outputHeight - 1),
  }));
  /**
   * Serve camera texture samples from a bounded 1024px source-tile LRU. The
   * tile renderer still receives global coordinates and halos, so the camera
   * sees the same compositor pixels as a fully assembled source while color
   * memory stays within `cacheBudget`.
   */
  function createCameraTextureSource(
    helpers: CameraTileWorkerClient[],
    cacheBudget: number,
  ): FullTerrainCameraTextureSource & {
    ensureTiles(keys: readonly string[]): Promise<void>;
    /** Renders tiles ahead of need, in order, within the cache budget. */
    prefetch(keys: readonly string[]): void;
    /** Drops cached tiles that no later band samples. */
    retire(keys: readonly string[]): void;
    pin(keys: readonly string[]): void;
    unpin(keys: readonly string[]): void;
    /** A tile that ensureTiles rendered, for upload to the GPU camera. */
    tile(key: string): { tile: MountainExportTile; image: MountainDetailImageData };
    sampleField(
      x: number,
      y: number,
      output: Uint8ClampedArray,
      offset: number,
      foreground: boolean,
    ): void;
    sampleForegroundRGBA(
      x: number,
      y: number,
      output: Uint8ClampedArray,
      offset: number,
    ): void;
    sampleStandCover(x: number, y: number): number;
  } {
    const cache = new Map<string, MountainDetailImageData>();
    const renderedSourceTiles = new Set<string>();
    const pinnedKeys = new Set<string>();
    let cachedBytes = 0;
    let cacheHits = 0;
    let cacheMisses = 0;
    let cacheEvictions = 0;
    let repeatRenders = 0;
    let peakRetainedBytes = 0;
    let actualRenderCount = 0;
    let mostRecentTileX = -1;
    let mostRecentTileY = -1;
    let mostRecentImage: MountainDetailImageData | undefined;
    if (profiler) {
      readCameraTextureCacheMetrics = () => ({
        hits: cacheHits,
        misses: cacheMisses,
        evictions: cacheEvictions,
        repeatRenders,
        peakRetainedBytes,
        actualRenderCount,
        uniqueTiles: renderedSourceTiles.size,
      });
    }
    const tileFromKey = (key: string): MountainExportTile => {
      const [tileX, tileY] = key.split(",").map(Number);
      return {
        x: tileX,
        y: tileY,
        width: Math.min(sourceTileSize, request.outputWidth - tileX),
        height: Math.min(sourceTileSize, request.outputHeight - tileY),
        halo,
      };
    };
    const dropTile = (key: string): void => {
      const image = cache.get(key);
      if (!image) return;
      cache.delete(key);
      cachedBytes -= cameraTileImageBytes(image);
      if (key === `${mostRecentTileX},${mostRecentTileY}`) {
        mostRecentTileX = -1;
        mostRecentTileY = -1;
        mostRecentImage = undefined;
      }
    };
    const storeTile = (tile: MountainExportTile, image: MountainDetailImageData): void => {
      const key = `${tile.x},${tile.y}`;
      if (cache.has(key)) return;
      cache.set(key, image);
      cachedBytes += cameraTileImageBytes(image);
      actualRenderCount++;
      if (!renderedSourceTiles.has(key)) {
        renderedSourceTiles.add(key);
        completedTiles++;
        totalTiles = Math.max(totalTiles, completedTiles);
        reportProgress("rendering");
      } else {
        repeatRenders++;
      }
      peakRetainedBytes = Math.max(peakRetainedBytes, cachedBytes);
      while (cachedBytes > cacheBudget) {
        let oldestKey: string | undefined;
        for (const candidate of cache.keys()) {
          if (!pinnedKeys.has(candidate) && candidate !== key) {
            oldestKey = candidate;
            break;
          }
        }
        if (oldestKey === undefined) {
          cache.delete(key);
          cachedBytes -= cameraTileImageBytes(image);
          throw new Error("Pinned camera texture tiles exceeded the cache budget");
        }
        dropTile(oldestKey);
        cacheEvictions++;
      }
      mostRecentTileX = tile.x;
      mostRecentTileY = tile.y;
      mostRecentImage = image;
    };
    const renderTileLocally = (tile: MountainExportTile): { image: MountainDetailImageData; durationMs: number } => {
      if (execution.cancelled()) throw new Error("Export cancelled");
      const rasterizingCameraBand = currentCameraBandNumber > 0;
      if (rasterizingCameraBand) {
        beginStage(
          `Rendering camera texture tile ${tile.x}, ${tile.y}`,
          "projecting",
          currentCameraBandStartRow,
          request.outputHeight,
          "Camera source tile composition",
        );
      }
      const startedAt = performance.now();
      const sourceTileStop = profiler?.begin("export camera source tile composition");
      let image: MountainDetailImageData;
      try {
        image = renderMountainExportTile(context, tile);
      } finally {
        sourceTileStop?.();
      }
      const durationMs = performance.now() - startedAt;
      profiler?.recordMetric("camera tile local compute", durationMs, "ms");
      storeTile(tile, image);
      if (rasterizingCameraBand) {
        beginStage(
          `Rasterizing camera band ${currentCameraBandNumber}/${currentCameraBandCount}`,
          "projecting",
          currentCameraBandStartRow,
          request.outputHeight,
          "Camera rasterization",
        );
      }
      return { image, durationMs };
    };
    const tileAt = (tileX: number, tileY: number): MountainDetailImageData => {
      if (tileX === mostRecentTileX && tileY === mostRecentTileY && mostRecentImage) {
        cacheHits++;
        return mostRecentImage;
      }
      const key = `${tileX},${tileY}`;
      const cached = cache.get(key);
      if (cached) {
        cacheHits++;
        cache.delete(key);
        cache.set(key, cached);
        mostRecentTileX = tileX;
        mostRecentTileY = tileY;
        mostRecentImage = cached;
        return cached;
      }
      cacheMisses++;
      profiler?.recordMetric("camera tile unprefetched fallback renders", 1, "tiles");
      return renderTileLocally(tileFromKey(key)).image;
    };
    // Context buffers stay with this worker; only tile-sized buffers move.
    const retainedBuffers = collectArrayBuffers(context);
    /**
     * Samples a tile's global fields on the GPU. The first tile is checked
     * against the CPU sampler; a mismatch, an error or no WebGPU switches the
     * rest of the export to CPU sampling. Returns undefined to use the CPU.
     */
    let gpuSamplingVerified = false;
    let gpuUploadRecorded = false;
    let lastSamplerTimings = { prepareMs: 0, encodeMs: 0, waitMs: 0, copyMs: 0, readbackBytes: 0, batches: 0 };
    /**
     * Builds one layer of each tile with a GPU chain. An error leaves that
     * layer of this and later tiles to the helpers' CPU stage.
     */
    const createLayerChain = <Chain extends { timings: TileChainTimings; dispose(): void }, Input, Surface>(
      layer: "mountain" | "water" | "terrain",
      started: () => Promise<Chain | null> | undefined,
      build: (chain: Chain, input: Input) => Promise<Surface>,
    ) => {
      let disabled = false;
      let last: TileChainTimings = { encodeMs: 0, waitMs: 0, copyMs: 0, readbackBytes: 0 };
      const run = async (input: Input): Promise<Surface | undefined> => {
        try {
          const setupStarted = performance.now();
          const chain = await started();
          if (!chain) return undefined;
          profiler?.recordMetric(`gpu ${layer} layer setup wait`, performance.now() - setupStarted, "ms");
          const surface = await build(chain, input);
          if (profiler) {
            const timings = { ...chain.timings };
            profiler.recordMetric(`gpu ${layer} layer encode`, timings.encodeMs - last.encodeMs, "ms");
            profiler.recordMetric(`gpu ${layer} layer wait`, timings.waitMs - last.waitMs, "ms");
            profiler.recordMetric(`gpu ${layer} layer copy`, timings.copyMs - last.copyMs, "ms");
            profiler.recordMetric(`gpu ${layer} layer readback`, timings.readbackBytes - last.readbackBytes, "bytes");
            last = timings;
          }
          profiler?.setMetadata({ [`${layer}LayerBackend`]: "webgpu" });
          return surface;
        } catch (error) {
          // This worker running out of memory is not a GPU fault (see below).
          if (!(error instanceof TileComputeError) && isOutOfMemoryError(error)) throw error;
          disabled = true;
          void started()?.then(chain => chain?.dispose(), () => undefined);
          const reason = error instanceof Error ? error.message : String(error);
          console.warn(`[mountain export] GPU ${layer} layer disabled:`, reason);
          profiler?.setMetadata({ [`${layer}LayerBackend`]: "cpu", [`${layer}LayerFallback`]: reason });
          return undefined;
        }
      };
      return () => (disabled ? undefined : run);
    };
    const mountainLayerChain = createLayerChain("mountain", () => mountainTileGpuPromise,
      (chain, input: Parameters<MountainTileGpu["shade"]>[0]) => chain.shade(input));
    const waterLayerChain = createLayerChain("water", () => waterTileGpuPromise,
      (chain, input: Parameters<WaterTileGpu["render"]>[0]) => chain.render(input));
    const terrainLayerChain = createLayerChain("terrain", () => tileTerrainGpuPromise,
      (chain, input: Parameters<TileTerrainGpu["render"]>[0]) => chain.render(input));
    const prepareTileOnGpu = async (tile: MountainExportTile): Promise<PreparedMountainExportTile | undefined> => {
      if (!usesMountainGpu(gpuMode) || tileGpuSamplerDisabled) return undefined;
      const sampler = await startTileGpu();
      if (!sampler) {
        tileGpuSamplerDisabled = true;
        profiler?.setMetadata({ tileSamplingBackend: "cpu", tileSamplingFallback: tileGpuSamplerFallback ?? "WebGPU is unavailable" });
        return undefined;
      }
      try {
        const prepared = await prepareMountainExportTileWithSampler(context, tile, async (requests, outputWidth, outputHeight) => {
          const samples = await sampler.sample(requests, outputWidth, outputHeight);
          if (!gpuSamplingVerified) {
            const comparison = compareExportSamples(
              requests,
              sampleExportFieldsCpu(requests, outputWidth, outputHeight),
              samples,
            );
            profiler?.recordMetric("gpu tile sampling max relative error", comparison.maxRelativeError, "ratio");
            if (request.profile === true) {
              console.log("[mountain export] GPU tile sampling check: max relative error "
                + comparison.maxRelativeError.toExponential(2) + ", categorical mismatches "
                + comparison.nearestMismatches);
            }
            if (comparison.nearestMismatches > 0 || !(comparison.maxRelativeError <= 1e-4)) {
              throw new Error("GPU tile samples differ from the CPU reference");
            }
            gpuSamplingVerified = true;
          }
          return samples;
        }, {
          mountain: mountainLayerChain(),
          water: waterLayerChain(),
          // The first tile samples its fields one by one, for the check above.
          terrain: gpuSamplingVerified ? terrainLayerChain() : undefined,
        });
        profiler?.setMetadata({ tileSamplingBackend: "webgpu" });
        // The global rasters upload once, with the first tile.
        if (!gpuUploadRecorded) {
          gpuUploadRecorded = true;
          profiler?.recordMetric("gpu tile sampling uploaded", sampler.uploadedBytes, "bytes");
        }
        // Where a tile's sampling time goes, summed over tiles in the summary.
        if (profiler) {
          const timings = sampler.timings;
          profiler.recordMetric("gpu tile sampling prepare", timings.prepareMs - lastSamplerTimings.prepareMs, "ms");
          profiler.recordMetric("gpu tile sampling encode", timings.encodeMs - lastSamplerTimings.encodeMs, "ms");
          profiler.recordMetric("gpu tile sampling wait", timings.waitMs - lastSamplerTimings.waitMs, "ms");
          profiler.recordMetric("gpu tile sampling copy", timings.copyMs - lastSamplerTimings.copyMs, "ms");
          profiler.recordMetric("gpu tile sampling readback", timings.readbackBytes - lastSamplerTimings.readbackBytes, "bytes");
          profiler.recordMetric("gpu tile sampling batches", timings.batches - lastSamplerTimings.batches, "batches");
          lastSamplerTimings = { ...timings };
        }
        return prepared;
      } catch (error) {
        // Running out of memory is not a GPU fault: the scheduler retries
        // the tile once helpers free memory, still sampling on the GPU.
        if (execution.cancelled() || isOutOfMemoryError(error)) throw error;
        tileGpuSamplerDisabled = true;
        tileGpuSamplerFallback = error instanceof Error ? error.message : String(error);
        console.warn("[mountain export] GPU tile sampling disabled:", tileGpuSamplerFallback);
        profiler?.setMetadata({ tileSamplingBackend: "cpu", tileSamplingFallback: tileGpuSamplerFallback });
        return undefined;
      }
    };
    const tileOutputBytes = (key: string): number => {
      const tile = tileFromKey(key);
      return tile.width * tile.height * CAMERA_TILE_CACHE_BYTES_PER_PIXEL;
    };
    /** Tiles prepared with their water, so no wave frame has to be rendered on a helper. */
    const gpuWaterTiles = new Set<string>();
    readCameraHelperIdle = () => scheduler.idleTimes();
    readCameraHelperPeakBytes = () => scheduler.peakHelperBytes();
    const scheduler = new CameraTileScheduler<PreparedMountainExportTile, CameraTileWorkerResult>({
      helpers: helpers.map(initial => {
        let helper = initial;
        return {
          render: (prepared, transfer) => withHelperTimeout(helper.render(prepared, transfer)),
          dispose: () => helper.dispose(),
          restart: async () => {
            if (!startCameraTileHelper) return false;
            // Terminating the worker releases its whole heap at once.
            helper.dispose();
            const next = await startCameraTileHelper();
            if (!next) return false;
            helper = next;
            return true;
          },
        };
      }),
      prepare: async (key) => {
        const prepareStarted = performance.now();
        const tile = tileFromKey(key);
        const prepared = (await prepareTileOnGpu(tile)) ?? prepareMountainExportTile(context, tile);
        if (prepared.illustration?.water) gpuWaterTiles.add(key);
        else gpuWaterTiles.delete(key);
        profiler?.recordMetric("camera tile prepare on coordinator", performance.now() - prepareStarted, "ms");
        const transfer = transferableBuffers(prepared, retainedBuffers);
        let transferBytes = 0;
        for (const buffer of transfer) transferBytes += buffer.byteLength;
        profiler?.recordMetric("camera tile transferred input", transferBytes, "bytes");
        return { prepared, transfer };
      },
      renderLocally: (key) => {
        renderTileLocally(tileFromKey(key));
      },
      store: (key, result) => {
        profiler?.recordMetric("camera tile helper compute", result.computeMs, "ms");
        profiler?.recordMetric("camera tile helper output bytes", result.outputBytes, "bytes");
        profiler?.recordMetric("camera tile helper response wait", result.roundTripMs, "ms");
        for (const externalStage of result.externalStages) {
          profiler?.recordExternalStage(
            "parallel " + externalStage.stage,
            externalStage.durationMs,
            externalStage.calls,
          );
        }
        storeTile(tileFromKey(key), result.image);
      },
      isAvailable: (key) => cache.has(key),
      helperBytes: (key) => estimateCameraTileHelperBytes(context, tileFromKey(key), gpuWaterTiles.has(key)),
      outputBytes: tileOutputBytes,
      cachedBytes: () => cachedBytes,
      helperBudgetBytes,
      // A second prepared tile keeps this worker busy while the budget holds
      // one back: profiles showed helpers idle as long waiting for tile
      // preparation as for memory, since a freed budget found one tile ready.
      stagingDepth: 2,
      // Headroom for the tiles a band requires, so storing them never evicts
      // a tile rendered ahead for the next bands.
      lookaheadBudgetBytes: cacheBudget * CAMERA_TILE_LOOKAHEAD_SHARE,
      cancelled: () => execution.cancelled(),
      yieldToEvents: () => execution.checkpoint(true),
      onDispatch: (key, running, queued) => {
        if (request.profile === true) {
          console.log("[mountain export] tile " + key + " sent to helper ("
            + running + " running, " + queued + " queued)");
        }
      },
      onComplete: (key, _result, elapsedMs) => {
        if (request.profile === true) {
          console.log("[mountain export] tile " + key + " rendered by helper in " + Math.round(elapsedMs) + "ms");
        }
      },
      isOutOfMemory: isOutOfMemoryError,
      onBudgetRecovered: (budgetBytes) => {
        if (request.profile === true) {
          console.log("[mountain export] helper memory budget back to " + Math.round(budgetBytes / 1048576) + " MiB");
        }
        profiler?.recordMetric("camera tile memory budget recoveries", 1, "times");
      },
      onMemoryPressure: (key, error, reducedBudgetBytes) => {
        console.warn(
          "[mountain export] tile " + key + " ran out of memory ("
            + (error instanceof Error ? error.message : String(error))
            + "); retrying when helpers finish, helper memory budget now "
            + Math.round(reducedBudgetBytes / 1048576) + " MiB",
        );
        profiler?.recordMetric("camera tile memory pressure retries", 1, "tiles");
      },
      onHelperRestart: (key, error, reducedBudgetBytes) => {
        console.warn(
          "[mountain export] tile " + key + " ran out of memory with every helper idle ("
            + (error instanceof Error ? error.message : String(error))
            + "); restarting the helpers to free their memory and retrying, helper memory budget now "
            + Math.round(reducedBudgetBytes / 1048576) + " MiB",
        );
        profiler?.recordMetric("camera tile memory pressure helper restarts", 1, "times");
      },
      onHelperFailure: (_key, error, reducedBudgetBytes) => {
        profiler?.recordMetric("camera tile helper failed", 1, "helpers");
        console.warn(
          "[mountain export] camera tile helper failed:",
          error instanceof Error ? error.message : error,
          "- helper memory budget now " + Math.round(reducedBudgetBytes / 1048576) + " MiB",
        );
        profiler?.setMetadata({
          cameraTileMode: "degraded",
          cameraTileModeReason: error instanceof Error ? error.message : String(error),
        });
      },
    });
    const ensureTiles = async (requestedKeys: readonly string[]): Promise<void> => {
      const missing = [...new Set(requestedKeys)].filter(key => !cache.has(key));
      if (missing.length === 0) return;
      cacheMisses += missing.length;
      // The stage label otherwise still names the last tile prepared here.
      if (currentCameraBandNumber > 0) {
        beginStage(
          "Rendering camera tiles on helpers · camera tile "
            + Math.min(totalTiles, completedTiles + 1) + "/" + totalTiles,
          "rendering",
          currentCameraBandStartRow,
          request.outputHeight,
          "Camera tiles on helpers",
        );
      }
      await scheduler.ensure(missing);
    };
    return {
      width: request.outputWidth,
      height: request.outputHeight,
      ensureTiles,
      prefetch(keys): void {
        scheduler.prefetch(keys);
      },
      retire(keys): void {
        for (const key of keys) {
          if (!pinnedKeys.has(key)) dropTile(key);
        }
        scheduler.resume();
      },
      pin(keys): void {
        for (const key of keys) pinnedKeys.add(key);
      },
      unpin(keys): void {
        for (const key of keys) pinnedKeys.delete(key);
      },
      tile(key) {
        const tile = tileFromKey(key);
        return { tile, image: tileAt(tile.x, tile.y) };
      },
      sampleField(x: number, y: number, output: Uint8ClampedArray, offset: number, foreground: boolean): void {
        const clampedX = Math.max(0, Math.min(request.outputWidth - 1, x));
        const clampedY = Math.max(0, Math.min(request.outputHeight - 1, y));
        const x0 = Math.floor(clampedX);
        const y0 = Math.floor(clampedY);
        const x1 = Math.min(request.outputWidth - 1, x0 + 1);
        const y1 = Math.min(request.outputHeight - 1, y0 + 1);
        const tx = clampedX - x0;
        const ty = clampedY - y0;
        const topLeftTileX = Math.floor(x0 / sourceTileSize) * sourceTileSize;
        const topLeftTileY = Math.floor(y0 / sourceTileSize) * sourceTileSize;
        const topRightTileX = Math.floor(x1 / sourceTileSize) * sourceTileSize;
        const topRightTileY = topLeftTileY;
        const bottomLeftTileX = topLeftTileX;
        const bottomLeftTileY = Math.floor(y1 / sourceTileSize) * sourceTileSize;
        const bottomRightTileX = topRightTileX;
        const bottomRightTileY = bottomLeftTileY;
        if (
          topLeftTileX === topRightTileX &&
          topLeftTileY === bottomLeftTileY &&
          topLeftTileY === bottomRightTileY
        ) {
          const image = tileAt(topLeftTileX, topLeftTileY);
          const topLeftOffset = ((y0 - topLeftTileY) * image.width + (x0 - topLeftTileX)) * 4;
          const topRightOffset = ((y0 - topLeftTileY) * image.width + (x1 - topLeftTileX)) * 4;
          const bottomLeftOffset = ((y1 - topLeftTileY) * image.width + (x0 - topLeftTileX)) * 4;
          const bottomRightOffset = ((y1 - topLeftTileY) * image.width + (x1 - topLeftTileX)) * 4;
          const topWeight = 1 - tx;
          const bottomWeight = 1 - ty;
          for (let channel = 0; channel < 4; channel++) {
            const source = image.foregroundPropsRGBA;
            const top = (foreground ? source?.[topLeftOffset + channel] ?? 0 : image.data[topLeftOffset + channel]) * topWeight
              + (foreground ? source?.[topRightOffset + channel] ?? 0 : image.data[topRightOffset + channel]) * tx;
            const bottom = (foreground ? source?.[bottomLeftOffset + channel] ?? 0 : image.data[bottomLeftOffset + channel]) * topWeight
              + (foreground ? source?.[bottomRightOffset + channel] ?? 0 : image.data[bottomRightOffset + channel]) * tx;
            output[offset + channel] = Math.round(top * bottomWeight + bottom * ty);
          }
          return;
        }
        const topLeftImage = tileAt(topLeftTileX, topLeftTileY);
        const topRightImage = tileAt(topRightTileX, topRightTileY);
        const bottomLeftImage = tileAt(bottomLeftTileX, bottomLeftTileY);
        const bottomRightImage = tileAt(bottomRightTileX, bottomRightTileY);
        const topLeftOffset = ((y0 - topLeftTileY) * topLeftImage.width + (x0 - topLeftTileX)) * 4;
        const topRightOffset = ((y0 - topRightTileY) * topRightImage.width + (x1 - topRightTileX)) * 4;
        const bottomLeftOffset = ((y1 - bottomLeftTileY) * bottomLeftImage.width + (x0 - bottomLeftTileX)) * 4;
        const bottomRightOffset = ((y1 - bottomRightTileY) * bottomRightImage.width + (x1 - bottomRightTileX)) * 4;
        const topWeight = 1 - tx;
        const bottomWeight = 1 - ty;
        for (let channel = 0; channel < 4; channel++) {
          const topLeftSource = topLeftImage.foregroundPropsRGBA;
          const topRightSource = topRightImage.foregroundPropsRGBA;
          const bottomLeftSource = bottomLeftImage.foregroundPropsRGBA;
          const bottomRightSource = bottomRightImage.foregroundPropsRGBA;
          const top = (foreground ? topLeftSource?.[topLeftOffset + channel] ?? 0 : topLeftImage.data[topLeftOffset + channel]) * topWeight
            + (foreground ? topRightSource?.[topRightOffset + channel] ?? 0 : topRightImage.data[topRightOffset + channel]) * tx;
          const bottom = (foreground ? bottomLeftSource?.[bottomLeftOffset + channel] ?? 0 : bottomLeftImage.data[bottomLeftOffset + channel]) * topWeight
            + (foreground ? bottomRightSource?.[bottomRightOffset + channel] ?? 0 : bottomRightImage.data[bottomRightOffset + channel]) * tx;
          output[offset + channel] = Math.round(top * bottomWeight + bottom * ty);
        }
      },
      sampleRGBA(x, y, output, offset): void {
        this.sampleField(x, y, output, offset, false);
      },
      /** 0..1 stand cover, nearest pixel; tiles without stands have none. */
      sampleStandCover(x: number, y: number): number {
        const pixelX = Math.max(0, Math.min(request.outputWidth - 1, Math.round(x)));
        const pixelY = Math.max(0, Math.min(request.outputHeight - 1, Math.round(y)));
        const tileX = Math.floor(pixelX / sourceTileSize) * sourceTileSize;
        const tileY = Math.floor(pixelY / sourceTileSize) * sourceTileSize;
        const image = tileAt(tileX, tileY);
        return (image.standCover?.[(pixelY - tileY) * image.width + (pixelX - tileX)] ?? 0) / 255;
      },
      sampleForegroundRGBA(x, y, output, offset): void {
        this.sampleField(x, y, output, offset, true);
      },
    };
  }

  async function* scanlineBands(): AsyncGenerator<Uint8Array> {
    // Tiles stay on the full export's grid so a cropped region renders the
    // same pixels as the complete image; only the requested rectangle is kept.
    for (let tileY = Math.floor(rowStart / tileSize) * tileSize; tileY < rowEnd; tileY += tileSize) {
      if (cancelled.has(request.id)) return;
      const tileHeight = Math.min(tileSize, request.outputHeight - tileY);
      const bandRowStart = Math.max(rowStart, tileY);
      const bandHeight = Math.min(rowEnd, tileY + tileHeight) - bandRowStart;
      const band = new Uint8Array(rowBytes * bandHeight);
      const bandStop = profiler?.begin("export PNG band assembly");
      for (let row = 0; row < bandHeight; row++) band[row * rowBytes] = 0;
      for (let tileX = Math.floor(colStart / tileSize) * tileSize; tileX < colEnd; tileX += tileSize) {
        if (cancelled.has(request.id)) {
          bandStop?.();
          return;
        }
        const tileWidth = Math.min(tileSize, request.outputWidth - tileX);
        if (execution.cancelled()) {
          bandStop?.();
          return;
        }
        let image = await renderMountainExportTileAsync(
          context,
          {
            x: tileX,
            y: tileY,
            width: tileWidth,
            height: tileHeight,
            halo,
          },
          async preparationRequest => {
            if (execution.cancelled()) throw new Error("Export cancelled");
            if (!mountainFieldBackend) {
              mountainFieldBackend = createMountainIllustrationFieldBackend({
                backend: usesMountainGpu(gpuMode) ? "auto" : "cpu",
                gpu: { tileSize: 1024, maxGpuBytes: 128 * 1024 * 1024 },
                disableGpuOnFailure: false,
              });
              mountainFieldBackendMode = desiredFieldBackendMode;
            }
            const backend = exportGpuFallback
              ? (cpuFieldBackend ??= createMountainIllustrationFieldBackend({ backend: "cpu" }))
              : mountainFieldBackend;
            const result = await backend.prepare(
              // This is the expanded tile DEM and the matching mapped pattern;
              // the detail crop is deliberately not used for field analysis.
              preparationRequest.fieldInputs,
              preparationRequest.fieldCache,
              {
                isCancelled: execution.cancelled,
                checkpoint: () => execution.checkpoint(true),
              },
            );
            if (execution.cancelled()) throw new Error("Export cancelled");
            recordMountainFieldPreparation(profiler, result.report);
            profiler?.recordMetric(
              "mountain fields retained CPU",
              result.retainedBytes + preparationRequest.fieldInputs.faceField.byteLength,
              "bytes",
            );
            if (!exportGpuFallback && result.report.backend === "cpu" && result.report.fallbackReason) {
              exportGpuFallback = true;
            }
            return asPreparedFieldSet(result);
          },
        );
        if (execution.cancelled()) {
          bandStop?.();
          return;
        }
        if (!cameraEnabled && gpuSessionPromise && gpuMode === "gpuApprox") {
          const gpuSession = await gpuSessionPromise;
          if (gpuSession?.available) {
            try {
              const gpuResult = await gpuSession.compose(image, {
                isCancelled: execution.cancelled,
                checkpoint: () => execution.checkpoint(true),
              });
              const diff = compareMountainGpuImages(image.data, gpuResult.imageData.data);
              recordGpuComposeReport(profiler, gpuResult.report, image, gpuResult.imageData);
              if ((diff.maxAbsError ?? 0) <= 1) {
                image = gpuResult.imageData;
              } else {
                profiler?.setMetadata({
                  mountainGpuFallback: `visual diff exceeded one code value (${diff.maxAbsError ?? 0})`,
                });
                mountainGpuSession?.dispose();
                mountainGpuSession = null;
              }
            } catch (error) {
              if (execution.cancelled()) {
                bandStop?.();
                return;
              }
              mountainGpuFallbackReason = error instanceof Error ? error.message : String(error);
              profiler?.setMetadata({ mountainGpuFallback: mountainGpuFallbackReason });
              mountainGpuSession?.dispose();
              mountainGpuSession = null;
            }
          } else if (mountainGpuFallbackReason) {
            profiler?.setMetadata({ mountainGpuFallback: mountainGpuFallbackReason });
          }
        }
        const copyColStart = Math.max(colStart, tileX);
        const copyWidth = Math.min(colEnd, tileX + tileWidth) - copyColStart;
        for (let row = 0; row < bandHeight; row++) {
          const sourceOffset = ((bandRowStart - tileY + row) * tileWidth + copyColStart - tileX) * 4;
          const destinationOffset = row * rowBytes + 1 + (copyColStart - colStart) * 4;
          band.set(
            image.data.subarray(sourceOffset, sourceOffset + copyWidth * 4),
            destinationOffset,
          );
        }
        completedTiles++;
        reportProgress("rendering");
        // Give the worker event loop a turn between tiles so a cancel message
        // can be observed before the next high-resolution tile starts.
        await execution.checkpoint(true);
        if (execution.cancelled()) {
          bandStop?.();
          return;
        }
      }
      if (cancelled.has(request.id)) {
        bandStop?.();
        return;
      }
      if (townStamps.length > 0) {
        blitTownStamps({
          data: band,
          width: outputRegionWidth,
          height: bandHeight,
          rowBytes,
          pixelOffset: 1,
          rowStart: bandRowStart,
          colStart,
        }, townStamps, townPositions);
      }
      reportProgress("rendering", "Rendering and encoding PNG tiles");
      bandStop?.();
      yield band;
      // Let the worker event loop service cancellation between tile rows.
      await execution.checkpoint(true);
    }
  }

  const pngEncodingHooks = {
    beginBand: () => {
      if (cameraEnabled && currentCameraBandNumber > 0) {
        beginStage(
          `Encoding PNG band ${currentCameraBandNumber}/${currentCameraBandCount}`,
          "projecting",
          currentCameraBandStartRow,
          request.outputHeight,
          "PNG band encoding",
        );
      }
      return profiler?.begin("PNG encoding") ?? (() => {});
    },
    beginFinalize: () => {
      beginStage(
        "Finalizing PNG",
        "encoding",
        cameraEnabled ? request.outputHeight : undefined,
        cameraEnabled ? request.outputHeight : undefined,
      );
      return profiler?.begin("PNG encoding finalization") ?? (() => {});
    },
  };
  let rows: AsyncIterable<Uint8Array>;
  if (camera) {
    const { settings: cameraSettingsBase, projection: cameraProjection } = camera;
    if (cancelled.has(request.id)) {
      finishProfile("cancelled");
      return;
    }
    startCameraTileHelpers();
    // Towns stand upright on the draped terrain: project each anchor once.
    townPositions = townStamps.map((stamp) => projectThroughMesh(cameraProjection, stamp));
    await execution.checkpoint(true);
    if (execution.cancelled()) {
      finishProfile("cancelled");
      return;
    }
    const helperWaitStartedAt = performance.now();
    const cameraTileHelpers = await cameraHelperPromise;
    profiler?.recordMetric("camera tile helper workers started", cameraTileHelpers.length, "helpers");
    profiler?.recordMetric("camera tile helper startup wait", performance.now() - helperWaitStartedAt, "ms");
    if (execution.cancelled()) {
      finishProfile("cancelled");
      return;
    }
    // Keep projection and depth memory bounded to one band. The camera band
    // retains full-output coordinates for framing, while its color/depth
    // buffers are local to the requested rows and can be released after PNG
    // encoding consumes them.
    const cameraBandHeight = Math.min(128, request.outputHeight);
    const tileCacheBytes = cameraTileCacheBytes(
      cameraProjection, request.outputWidth, request.outputHeight, sourceTileSize, rowStart, rowEnd, cameraBandHeight,
      colStart, colEnd,
    );
    profiler?.recordMetric("camera texture tile cache", tileCacheBytes, "bytes");
    const cameraSource = createCameraTextureSource(cameraTileHelpers, tileCacheBytes);
    const cameraForegroundSource: FullTerrainCameraTextureSource = {
      width: cameraSource.width,
      height: cameraSource.height,
      sampleRGBA: cameraSource.sampleForegroundRGBA.bind(cameraSource),
    };
    const cameraSettings = {
      ...cameraSettingsBase,
      projection: cameraProjection,
      foregroundSource: cameraForegroundSource,
      ridgeCover: cameraSource.sampleStandCover.bind(cameraSource),
    };
    currentCameraBandCount = Math.ceil((rowEnd - rowStart) / cameraBandHeight);
    const cameraTileCount = Math.ceil(request.outputWidth / sourceTileSize)
      * Math.ceil(request.outputHeight / sourceTileSize);
    if (usesMountainGpu(gpuMode)) {
      const setupStop = profiler?.begin("export camera GPU setup");
      cameraGl = FullTerrainCameraGl.create({
        dem,
        projection: cameraProjection,
        settings: cameraSettings,
        tileWidth: sourceTileSize,
        tileHeight: sourceTileSize,
        // The tiles the source cache may pin for one band, at full size.
        // The camera's tile map stores the layer in a byte.
        tileCapacity: Math.min(255, cameraTileCount, Math.floor(
          tileCacheBytes / (sourceTileSize * sourceTileSize * CAMERA_TILE_CACHE_BYTES_PER_PIXEL),
        )),
        maxRows: cameraBandHeight,
        standCover: "nearest",
      });
      setupStop?.();
    }
    profiler?.setMetadata({ cameraBackend: cameraGl ? "webgl2" : "cpu" });
    /** False when the band has to be rendered by the CPU camera. */
    async function renderCameraRowsOnGpu(
      rowStart: number,
      rowEnd: number,
      destination: Uint8ClampedArray,
      destinationRowStart: number,
    ): Promise<boolean> {
      if (!cameraGl) return false;
      const keys = getCameraBandTextureTileKeysFromBlocks(
        cameraProjection, rowStart, rowEnd, request.outputWidth, request.outputHeight, sourceTileSize,
        colStart, colEnd,
      );
      if (!keys) return false;
      if (keys.length > cameraGl.tileCapacity) {
        if (rowEnd - rowStart <= 1) return false;
        const middle = Math.floor((rowStart + rowEnd) / 2);
        return await renderCameraRowsOnGpu(rowStart, middle, destination, destinationRowStart)
          && await renderCameraRowsOnGpu(middle, rowEnd, destination, destinationRowStart);
      }
      cameraSource.pin(keys);
      try {
        beginStage(
          `Preparing ${keys.length} visible camera texture tiles`,
          "rendering",
          rowStart,
          request.outputHeight,
          "Visible camera texture tile preparation",
        );
        await cameraSource.ensureTiles(keys);
        if (execution.cancelled()) throw new Error("Export cancelled");
        const bandStop = profiler?.begin("export camera band on GPU");
        const rowPixels = request.outputWidth * 4;
        const rendered = cameraGl.renderBand(
          rowStart,
          rowEnd,
          keys,
          (key) => {
            const { tile, image } = cameraSource.tile(key);
            return {
              x: tile.x,
              y: tile.y,
              width: image.width,
              height: image.height,
              data: image.data,
              foreground: image.foregroundPropsRGBA,
              standCover: image.standCover,
            };
          },
          destination.subarray(
            (rowStart - destinationRowStart) * rowPixels,
            (rowEnd - destinationRowStart) * rowPixels,
          ),
        );
        bandStop?.();
        if (!rendered) {
          cameraGl.dispose();
          cameraGl = null;
          profiler?.setMetadata({ cameraBackend: "cpu" });
        }
        return rendered;
      } finally {
        cameraSource.unpin(keys);
      }
    }
    async function renderVisibleCameraRows(
      rowStart: number,
      rowEnd: number,
      destination: Uint8ClampedArray,
      destinationRowStart: number,
  ): Promise<void> {
      if (execution.cancelled()) throw new Error("Export cancelled");
      if (await renderCameraRowsOnGpu(rowStart, rowEnd, destination, destinationRowStart)) return;
      const regionCount = await processFullTerrainCameraBandWithinTextureBudget(
        dem,
        rowStart,
        rowEnd,
        cameraSettings,
        sourceTileSize,
        tileCacheBytes,
        async (plan, neededTileKeys, workingSetBytes) => {
          profiler?.recordMetric("camera visible texture tiles per region", neededTileKeys.length, "tiles");
          profiler?.recordMetric("camera visible texture working set", workingSetBytes, "bytes");
          cameraSource.pin(neededTileKeys);
          try {
            beginStage(
              `Preparing ${neededTileKeys.length} visible camera texture tiles`,
              "rendering",
              plan.rowStart,
              request.outputHeight,
              "Visible camera texture tile preparation",
            );
            await cameraSource.ensureTiles(neededTileKeys);
            if (execution.cancelled()) throw new Error("Export cancelled");
            const sampleStop = profiler?.begin("export camera band texture sampling and linework");
            const rendered = plan.finish(cameraSource);
            sampleStop?.();
            destination.set(
              rendered.data,
              (plan.rowStart - destinationRowStart) * request.outputWidth * 4,
            );
          } finally {
            cameraSource.unpin(neededTileKeys);
          }
        },
        (start, end, settings) => {
          return profiler
            ? profiler.measure("export camera band rasterization", () =>
                prepareFullTerrainCameraBand(dem, start, end, settings),
              )
            : prepareFullTerrainCameraBand(dem, start, end, settings);
        },
        CAMERA_TILE_CACHE_BYTES_PER_PIXEL,
      );
      if (regionCount > 1) {
        profiler?.recordMetric("camera band subdivisions", regionCount - 1, "regions");
      }
    }
    // Learn which source tiles each band samples before drawing any band.
    // Tiles go to the helpers in the order the bands first need them,
    // instead of two or three new tiles per band once projection reaches
    // them. Each tile is dropped after the last band that samples it, so the
    // cache holds only the tiles around the current band plus what is
    // rendered ahead. The projection's mesh block bounds give each band's
    // tiles at once (a superset: hidden blocks count too); rasterizing every
    // band here instead took seconds on this worker while the helpers
    // waited for their first tiles.
    const tilesLastNeededByBand = new Map<number, string[]>();
    if (cameraTileHelpers.length > 0) {
      const lastBandForTile = new Map<string, number>();
      beginStage("Planning camera texture tiles", "projecting", 0, request.outputHeight);
      const planningStop = profiler?.begin("export camera texture tile planning");
      let bandNumber = 0;
      for (let y = rowStart; y < rowEnd; y += cameraBandHeight) {
        if (execution.cancelled()) throw new Error("Export cancelled");
        bandNumber++;
        const bandEnd = Math.min(rowEnd, y + cameraBandHeight);
        const keys = getCameraBandTextureTileKeysFromBlocks(
          cameraProjection,
          y,
          bandEnd,
          request.outputWidth,
          request.outputHeight,
          sourceTileSize,
          colStart,
          colEnd,
        ) ?? getCameraBandTextureTileKeys(
          prepareFullTerrainCameraBand(dem, y, bandEnd, cameraSettings),
          request.outputWidth,
          request.outputHeight,
          sourceTileSize,
        );
        for (const key of keys) lastBandForTile.set(key, bandNumber);
        cameraSource.prefetch(keys);
      }
      planningStop?.();
      totalTiles = lastBandForTile.size;
      profiler?.recordMetric("camera prefetch texture tiles", lastBandForTile.size, "tiles");
      for (const [key, band] of lastBandForTile) {
        const keys = tilesLastNeededByBand.get(band);
        if (keys) keys.push(key);
        else tilesLastNeededByBand.set(band, [key]);
      }
    }
    async function* projectedScanlines(): AsyncGenerator<Uint8Array> {
      let cameraBandNumber = 0;
      for (let y = rowStart; y < rowEnd; y += cameraBandHeight) {
        if (cancelled.has(request.id)) return;
        cameraBandNumber++;
        const bandHeight = Math.min(cameraBandHeight, rowEnd - y);
        currentCameraBandNumber = cameraBandNumber;
        currentCameraBandStartRow = y;
        beginStage(
          `Rasterizing camera band ${cameraBandNumber}/${currentCameraBandCount}`,
          "projecting",
          y,
          request.outputHeight,
          "Camera rasterization",
        );
        const cameraBandData = new Uint8ClampedArray(request.outputWidth * bandHeight * 4);
        await renderVisibleCameraRows(y, y + bandHeight, cameraBandData, y);
        if (townStamps.length > 0) {
          blitTownStamps({
            data: cameraBandData,
            width: request.outputWidth,
            height: bandHeight,
            rowBytes: request.outputWidth * 4,
            pixelOffset: 0,
            rowStart: y,
            colStart: 0,
          }, townStamps, townPositions);
        }
        cameraSource.retire(tilesLastNeededByBand.get(cameraBandNumber) ?? []);
        const cameraBand = {
          width: request.outputWidth,
          height: bandHeight,
          data: cameraBandData,
        } as ImageData;
        const scanlines = new Uint8Array(rowBytes * bandHeight);
        for (let rowIndex = 0; rowIndex < bandHeight; rowIndex++) {
          const rowOffset = rowIndex * rowBytes;
          scanlines[rowOffset] = 0;
          const rgbaStride = cameraBand.width * 4;
          scanlines.set(
            cameraBand.data.subarray(
              rowIndex * rgbaStride + colStart * 4,
              rowIndex * rgbaStride + colEnd * 4,
            ),
            rowOffset + 1,
          );
        }
        yield scanlines;
        reportProgress(
          "projecting",
          stage,
          Math.min(request.outputHeight, y + bandHeight),
          request.outputHeight,
        );
        await execution.checkpoint(true);
      }
    }
    rows = projectedScanlines();
  } else {
    rows = scanlineBands();
  }
  let blob: Blob | undefined;
  let pixels: Uint8ClampedArray<ArrayBuffer> | undefined;
  if (request.output === "pixels") {
    pixels = await collectRgbaRows(outputRegionWidth, rowEnd - rowStart, rows);
  } else {
    blob = await encodeRgbaPngRowsInWorker(
      outputRegionWidth,
      rowEnd - rowStart,
      rows,
      pngEncodingHooks,
    );
  }
  if (cancelled.has(request.id)) {
    finishProfile("cancelled");
    return;
  }
  finishStage();
  finishProfile("completed");
  if (pixels) {
    post({
      type: "pixels",
      id: request.id,
      width: outputRegionWidth,
      height: rowEnd - rowStart,
      data: pixels,
      completedStages,
    }, [pixels.buffer]);
  } else if (blob) {
    post({ type: "result", id: request.id, filename: request.filename, blob, completedStages });
  }
  } catch (error) {
    profiler?.setMetadata({ failure: error instanceof Error ? error.message : String(error) });
    finishProfile(cancelled.has(request.id) ? "cancelled" : "failed");
    throw error;
  } finally {
    ended = true;
    cameraGl?.dispose();
    cameraGl = null;
    // Stops the helper workers on every exit path, including a failure
    // before they were awaited.
    activeCameraTileWorkerCancels.get(request.id)?.();
    activeCameraTileWorkerCancels.delete(request.id);
    // A cancelled pass can leave its vegetation workers running.
    layerWorkerPool?.dispose();
    layerWorkerPool = null;
    void mountainTileGpuPromise?.then(chain => chain?.dispose(), () => undefined);
    void waterTileGpuPromise?.then(chain => chain?.dispose(), () => undefined);
    void tileTerrainGpuPromise?.then(chain => chain?.dispose(), () => undefined);
    void tileGpuSamplerPromise?.then(sampler => sampler?.dispose());
  }
}

let exportQueue: Promise<void> = Promise.resolve();

self.onmessage = (event: MessageEvent<MountainExportRequest | { type: "cancel"; id: number }>) => {
  const request = event.data;
  if (request.type === "cancel") {
    cancelled.add(request.id);
    activeCameraTileWorkerCancels.get(request.id)?.();
    return;
  }
  if (request.analysisKey !== undefined && keptAnalysis?.key !== request.analysisKey) {
    // Kept on arrival: later passes rely on it even if this one is cancelled.
    keptAnalysis = { key: request.analysisKey, dem: request.analysisDem, stages: new ExportStageCache() };
  }
  // One at a time: a cancelled pass first runs to its next checkpoint.
  exportQueue = exportQueue
    .then(() => runExport(request))
    .catch((error: unknown) => {
      if (cancelled.has(request.id)) return;
      post({
        type: "error",
        id: request.id,
        message: error instanceof Error ? error.message : "Mountain export failed",
      });
    })
    .finally(() => {
      cancelled.delete(request.id);
    });
};
