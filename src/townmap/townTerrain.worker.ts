import { refineTownTerrain, type TownTerrain, type TownTerrainRequest } from "./townTerrain";

export type TownTerrainMessage =
  | { type: "progress"; share: number }
  | { type: "terrain"; terrain: TownTerrain }
  | { type: "error"; message: string };

const post = (message: TownTerrainMessage, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(message, transfer);

self.onmessage = (event: MessageEvent<TownTerrainRequest>) => {
  try {
    const terrain = refineTownTerrain(event.data, (share) => post({ type: "progress", share }));
    const transfer: Transferable[] = [terrain.elevation.buffer as ArrayBuffer];
    if (terrain.lakeDepthM) transfer.push(terrain.lakeDepthM.buffer as ArrayBuffer);
    post({ type: "terrain", terrain }, transfer);
  } catch (error) {
    post({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
};
