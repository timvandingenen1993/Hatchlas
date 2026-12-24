/**
 * Places raster props for a group of biomes, or builds some of the forest
 * stands, for parallelPropPlacement.
 */
import {
  buildPropStandsForBuckets,
  placeRasterPropsInBiomes,
  preparePropStandFields,
  type PropStandFields,
  type PropStandTerrain,
  type VegetationPatternOptions,
  type VegetationRasterPropPlacement,
} from "./vegetationRenderer";

interface PlacementMessage {
  id: number;
  dem: PropStandTerrain;
  options: VegetationPatternOptions | undefined;
  biomes: number[];
  /** Keep the DEM for this render's stand step (sent without one). */
  keepDem?: boolean;
}

interface StandsMessage {
  kind: "stands";
  id: number;
  /** Absent: the DEM of the last placement message. */
  dem?: PropStandTerrain;
  options: VegetationPatternOptions | undefined;
  rasterProps: VegetationRasterPropPlacement[];
  bucketIndices: number[];
}

let keptDem: PropStandTerrain | undefined;
/** The stand fields of `keptDem`, built while the other biomes are still being placed. */
let keptFields: PropStandFields | undefined;

self.onmessage = (event: MessageEvent<PlacementMessage | StandsMessage>) => {
  const message = event.data;
  try {
    if ("kind" in message) {
      const dem = message.dem ?? keptDem;
      const fields = message.dem ? undefined : keptFields;
      // The stand step ends the render: release the kept snapshot.
      keptDem = undefined;
      keptFields = undefined;
      if (!dem) throw new Error("Stand helper has no DEM");
      const stands = buildPropStandsForBuckets(dem, message.options, message.rasterProps, message.bucketIndices, undefined, fields);
      // The stand masks are map-sized; hand them over instead of copying.
      const transfer: ArrayBuffer[] = [];
      for (const stand of stands) {
        for (const field of [stand.geometry.mask, stand.geometry.shade, stand.debug?.plants, stand.debug?.area]) {
          if (field && field.buffer instanceof ArrayBuffer && !transfer.includes(field.buffer)) transfer.push(field.buffer);
        }
      }
      self.postMessage({ id: message.id, stands }, { transfer });
      return;
    }
    keptDem = message.keepDem ? message.dem : undefined;
    keptFields = undefined;
    const lists = placeRasterPropsInBiomes(message.dem, message.options, message.biomes);
    self.postMessage({ id: message.id, lists, finishedAt: performance.timeOrigin + performance.now() });
  } catch (error) {
    self.postMessage({ id: message.id, error: error instanceof Error ? error.message : String(error) });
    return;
  }
  if (!keptDem) return;
  try {
    keptFields = preparePropStandFields(keptDem, message.options);
  } catch {
    // The stand step builds them itself and reports the error.
  }
};

// A terrain copy too large for the memory left arrives as this event only.
// Failing here tells the caller, which then does this helper's share itself.
self.onmessageerror = () => {
  throw new Error("Prop placement job could not be received");
};

self.postMessage({ type: "ready" });
