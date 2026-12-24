/**
 * Places raster props on several workers at once.
 *
 * Each biome is placed independently (own collision grid and candidates), so
 * groups of biomes run side by side and the per-biome lists are joined in
 * placement order: the result equals one sequential pass. One group runs on
 * the calling worker while the others run on a small persistent sub-pool.
 */
import type { MountainDEMData } from "../terrain/mountainBaseDEM";
import type { MountainProfiler } from "./mountainProfiler";
import {
  buildPropStandsForBuckets,
  finishPropStands,
  placeRasterPropsInBiomes,
  preparePropStandFields,
  propStandSizes,
  propStandTerrain,
  rasterPropPlacementBiomes,
  type PropStandFields,
  type VegetationGeometry,
  type VegetationPatternOptions,
  type VegetationPropStand,
  type VegetationRasterPropPlacement,
} from "./vegetationRenderer";

const MAX_PLACEMENT_HELPERS = 3;
/**
 * Memory for the helpers' terrain copies together. All helpers fit at preview
 * size (~200 MB each); an export of a large heightmap uses fewer.
 */
const MAX_PLACEMENT_COPY_BYTES = 1.5 * 1024 * 1024 * 1024;

interface PlacementReply {
  id: number;
  lists?: VegetationRasterPropPlacement[][];
  stands?: VegetationPropStand[];
  /** Wall-clock time the placement was done, before the reply waited to be read. */
  finishedAt?: number;
  error?: string;
}

let helpers: Worker[] | undefined;
/** Settles once every helper has loaded; a helper that fails to load counts too. */
let helpersReady: Promise<unknown> = Promise.resolve();
let nextId = 1;
/**
 * The DEM each helper last received. A helper keeps it for the stand step of
 * the same render, so the ~150 MB snapshot is not copied to it twice.
 */
const demOnHelper = new WeakMap<Worker, MountainDEMData>();
/** Stand fields built here while the helpers were still placing, for the stand step of the same render. */
const preparedFields = new WeakMap<MountainDEMData, { options: VegetationPatternOptions | undefined; fields: PropStandFields; finishedAt: number[] }>();

function placementHelpers(): Worker[] {
  if (helpers) return helpers;
  helpers = [];
  if (typeof Worker === "undefined") return helpers;
  const threads = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 1 : 1;
  // The preview already runs a main, a water, a flow and a props worker.
  const count = Math.max(0, Math.min(MAX_PLACEMENT_HELPERS, Math.floor(threads / 2) - 2));
  const ready: Promise<void>[] = [];
  for (let index = 0; index < count; index++) {
    try {
      const worker = new Worker(new URL("./vegetationPlacement.worker.ts", import.meta.url), { type: "module" });
      ready.push(new Promise((resolve) => {
        worker.addEventListener("message", () => resolve(), { once: true });
        worker.addEventListener("error", () => resolve(), { once: true });
      }));
      helpers.push(worker);
    } catch {
      break;
    }
  }
  helpersReady = Promise.all(ready);
  return helpers;
}

/**
 * Starts the helpers ahead of the first placement: each loads the whole
 * vegetation module, which on a cold load otherwise lands on the props
 * critical path.
 */
export function warmPlacementHelpers(): void {
  placementHelpers();
}

/** The helpers this terrain can be copied to within the memory limit. */
function helpersForTerrain(dem: MountainDEMData): Worker[] {
  let bytes = 0;
  for (const field of Object.values(propStandTerrain(dem))) {
    if (ArrayBuffer.isView(field)) bytes += field.byteLength;
  }
  return placementHelpers().slice(0, Math.floor(MAX_PLACEMENT_COPY_BYTES / Math.max(1, bytes)));
}

/** Sends one job to a helper; resolves with its reply. */
function askHelper(worker: Worker, message: Record<string, unknown>): Promise<PlacementReply> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const stopListening = (): void => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      worker.removeEventListener("messageerror", onMessageError);
    };
    const onMessage = (event: MessageEvent<PlacementReply>): void => {
      if (event.data?.id !== id) return;
      stopListening();
      if (event.data.error === undefined) resolve(event.data);
      else reject(new Error(event.data.error));
    };
    const onError = (event: ErrorEvent): void => {
      // Handled here; unhandled it would also fail this worker.
      event.preventDefault();
      stopListening();
      reject(new Error(event.message || "Prop placement helper failed"));
    };
    const onMessageError = (): void => {
      stopListening();
      reject(new Error("Prop placement reply could not be received"));
    };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    worker.addEventListener("messageerror", onMessageError);
    worker.postMessage({ ...message, id });
  });
}

async function placeOnHelper(
  worker: Worker,
  dem: MountainDEMData,
  options: VegetationPatternOptions | undefined,
  biomes: number[],
): Promise<{ lists: VegetationRasterPropPlacement[][]; finishedAt: number }> {
  demOnHelper.set(worker, dem);
  const reply = await askHelper(worker, { dem: propStandTerrain(dem), options, biomes, keepDem: true });
  if (!reply.lists) throw new Error("Prop placement helper failed");
  return { lists: reply.lists, finishedAt: reply.finishedAt ?? Infinity };
}

/**
 * Splits biomes into `groups` sets of about equal work: biome area times the
 * number of prop kinds placed there, longest first onto the lightest set.
 */
export function groupBiomesForPlacement(
  biomeType: ArrayLike<number>,
  biomes: readonly number[],
  assetsPerBiome: ReadonlyMap<number, number>,
  groups: number,
): number[][] {
  const cells = new Map<number, number>();
  for (let index = 0; index < biomeType.length; index++) {
    const biome = biomeType[index];
    cells.set(biome, (cells.get(biome) ?? 0) + 1);
  }
  const weighted = biomes
    .map(biome => ({ biome, work: (cells.get(biome) ?? 0) * (assetsPerBiome.get(biome) ?? 1) + 1 }))
    .sort((a, b) => b.work - a.work);
  const sets = Array.from({ length: Math.max(1, groups) }, () => ({ biomes: [] as number[], work: 0 }));
  for (const { biome, work } of weighted) {
    const lightest = sets.reduce((best, set) => (set.work < best.work ? set : best));
    lightest.biomes.push(biome);
    lightest.work += work;
  }
  return sets.map(set => set.biomes).filter(set => set.length > 0);
}

/**
 * All raster prop placements, placed in parallel, joined in placement order;
 * undefined when there is nothing to split (the caller places them itself).
 */
export async function placeRasterPropsInParallel(
  dem: MountainDEMData,
  options: VegetationPatternOptions | undefined,
  profiler?: MountainProfiler,
): Promise<VegetationRasterPropPlacement[] | undefined> {
  const biomes = rasterPropPlacementBiomes(options);
  const pool = helpersForTerrain(dem);
  if (biomes.length < 2 || pool.length === 0) return undefined;
  const stop = profiler?.begin("vegetation parallel raster prop placement");
  try {
    // A helper finishes loading only while this worker is idle: placing the
    // first group right away would leave the others waiting for it.
    await helpersReady;
    const assetsPerBiome = new Map<number, number>();
    for (const asset of options?.rasterPropAssets ?? []) {
      for (const biome of asset.eligibleBiomeIds) assetsPerBiome.set(biome, (assetsPerBiome.get(biome) ?? 0) + 1);
    }
    const groups = groupBiomesForPlacement(dem.biomeType, biomes, assetsPerBiome, pool.length + 1);
    profiler?.recordMetric("vegetation prop placement groups", groups.length, "groups");
    // Hand the other groups out first, then place the first one here.
    // Per worker (this one first): when its biomes were placed.
    const finishedAt = new Array<number>(pool.length + 1).fill(Infinity);
    const remote = groups.slice(1).map((group, index) =>
      placeOnHelper(pool[index], dem, options, group)
        .then((placed) => {
          finishedAt[index + 1] = placed.finishedAt;
          return placed.lists;
        })
        // A failed helper's biomes are placed here instead.
        .catch(() => placeRasterPropsInBiomes(dem, options, group)));
    const local = placeRasterPropsInBiomes(dem, options, groups[0], profiler);
    // The stand step comes next; use the wait for the helpers to prepare it,
    // as each helper does once its own biomes are placed.
    finishedAt[0] = performance.timeOrigin + performance.now();
    preparedFields.set(dem, { options, fields: preparePropStandFields(dem, options, profiler), finishedAt });
    const lists = [local, ...await Promise.all(remote)];
    const byBiome = new Map<number, VegetationRasterPropPlacement[]>();
    groups.forEach((group, groupIndex) => {
      group.forEach((biome, index) => byBiome.set(biome, lists[groupIndex][index]));
    });
    const placements: VegetationRasterPropPlacement[] = [];
    for (const biome of biomes) {
      for (const placement of byBiome.get(biome) ?? []) placements.push(placement);
    }
    return placements;
  } finally {
    stop?.();
  }
}

/**
 * Turns the stand placements of a geometry built with `deferStands` into
 * stands, building them on the helpers and here side by side. Each stand
 * depends only on the placements and the DEM, so the result equals one
 * sequential pass.
 */
export async function buildPropStandsInParallel(
  geometry: VegetationGeometry,
  dem: MountainDEMData,
  options: VegetationPatternOptions | undefined,
  profiler?: MountainProfiler,
): Promise<void> {
  const stop = profiler?.begin("vegetation forest stand geometry");
  const kept = preparedFields.get(dem);
  preparedFields.delete(dem);
  const prepared = kept?.options === options ? kept : undefined;
  try {
    const rasterProps = geometry.rasterProps ?? [];
    const sizes = propStandSizes(rasterProps, options);
    const pool = helpersForTerrain(dem);
    const prebuilt = new Map<number, VegetationPropStand>();
    if (sizes.length > 1 && pool.length > 0) {
      // Largest stands first, each onto the lightest set.
      const sets = Array.from({ length: Math.min(sizes.length, pool.length + 1) }, () => ({ indices: [] as number[], work: 0 }));
      [...sizes.keys()].sort((a, b) => sizes[b] - sizes[a]).forEach((index) => {
        const lightest = sets.reduce((best, set) => (set.work < best.work ? set : best));
        lightest.indices.push(index);
        lightest.work += sizes[index] + 1;
      });
      profiler?.recordMetric("vegetation stand worker sets", sets.length, "sets");
      // The heaviest set goes to the worker that has been free the longest:
      // its fields are ready first. Worker 0 is this one.
      const free = (worker: number): number => prepared?.finishedAt[worker] ?? worker;
      const workers = Array.from({ length: pool.length + 1 }, (_, worker) => worker)
        .sort((a, b) => (free(a) === free(b) ? a - b : free(a) - free(b)));
      sets.sort((a, b) => b.work - a.work);
      let own: number[] = [];
      const remote = sets.map((set, position) => {
        if (workers[position] === 0) {
          own = set.indices;
          return undefined;
        }
        const helper = pool[workers[position] - 1];
        // Placement already sent this DEM to the helper; it reuses that copy
        // once and then lets it go.
        const reuse = demOnHelper.get(helper) === dem;
        demOnHelper.delete(helper);
        return askHelper(helper, {
          kind: "stands",
          dem: reuse ? undefined : propStandTerrain(dem),
          options,
          rasterProps,
          bucketIndices: set.indices,
        })
          .then((reply) => {
            reply.stands?.forEach((stand, index) => prebuilt.set(set.indices[index], stand));
          })
          // A failed helper's stands are built here by finishPropStands.
          .catch(() => undefined);
      });
      buildPropStandsForBuckets(dem, options, rasterProps, own, profiler, prepared?.fields)
        .forEach((stand, index) => prebuilt.set(own[index], stand));
      await Promise.all(remote);
    }
    finishPropStands(geometry, dem, options, prebuilt, profiler);
  } finally {
    stop?.();
  }
}
