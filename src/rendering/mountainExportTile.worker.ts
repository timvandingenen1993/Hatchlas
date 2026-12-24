import {
  renderPreparedMountainExportTile,
  type PreparedMountainExportTile,
} from "./mountainExportRenderer";
import type { MountainDetailImageData, MountainRenderOptions } from "./mountainDetailRenderer";
import { createMountainProfiler } from "./mountainProfiler";
import { warmTilePrograms } from "./vegetationFieldGl";

/**
 * Renders camera texture tiles prepared by the export worker. A prepared tile
 * is tile-sized data only, so this worker never holds the export context.
 */
export interface MountainExportTileMessage {
  type: "tile";
  id: number;
  prepared: PreparedMountainExportTile;
  /** The prop images, when they differ from the last tile's. */
  propAssets?: VegetationPropAssets;
  /** The tile draws props, with the images this helper last received. */
  keepsPropAssets: boolean;
  profileEnabled: boolean;
}

/** Sent at the start of an export, long before the first tile. */
export interface MountainExportTileWarmMessage {
  type: "warm";
}

type VegetationPropAssets = NonNullable<MountainRenderOptions["vegetation"]>["rasterPropAssets"];

let propAssets: VegetationPropAssets;

self.onmessage = (event: MessageEvent<MountainExportTileMessage | MountainExportTileWarmMessage>) => {
  const message = event.data;
  if (message.type === "warm") {
    warmTilePrograms();
    return;
  }
  propAssets = message.propAssets ?? propAssets;
  const vegetation = message.prepared.renderOptions?.vegetation;
  if (vegetation && message.keepsPropAssets) vegetation.rasterPropAssets = propAssets;
  const startedAt = performance.now();
  try {
    const profiler = createMountainProfiler(message.profileEnabled, {
      layer: "camera source tile",
    });
    const image = renderPreparedMountainExportTile(
      message.prepared,
      { profiler },
    ) as MountainDetailImageData;
    const computeMs = performance.now() - startedAt;
    const externalStages = profiler?.finish("completed", false)?.stages.map(stage => ({
      stage: stage.stage,
      durationMs: stage.durationMs,
      calls: stage.calls,
    })) ?? [];
    const data = image.data;
    const foregroundData = image.foregroundPropsRGBA;
    const coverData = image.standCover;
    const transfer: Transferable[] = [data.buffer];
    if (foregroundData) transfer.push(foregroundData.buffer);
    if (coverData) transfer.push(coverData.buffer);
    self.postMessage({
      type: "tile",
      id: message.id,
      width: image.width,
      height: image.height,
      data: data.buffer,
      foregroundData: foregroundData?.buffer,
      coverData: coverData?.buffer,
      computeMs,
      externalStages,
    }, { transfer });
  } catch (error) {
    self.postMessage({
      type: "error",
      id: message.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};

self.postMessage({ type: "ready" });
