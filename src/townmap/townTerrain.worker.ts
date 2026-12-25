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
    post({ type: "terrain", terrain }, [terrain.elevation.buffer as ArrayBuffer]);
  } catch (error) {
    post({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
};
