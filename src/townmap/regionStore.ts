/**
 * Keeps the region map a town map was opened from: the town page builds its
 * land from it, and "Region map" goes back to it. Without this a heightmap
 * the user loaded would be gone as soon as another page opens.
 */
import type { HeightmapRaster } from "../terrain/mountainBaseDEM";
import type { RegionScale } from "./townSite";

const DB_NAME = "hatchlas-region";
const STORE_NAME = "region";
const RECORD_KEY = "last";

/** Opens the region map as it was when the town map was opened. */
export const REGION_MAP_URL = "/?region=last";
export const isReturnToRegion = (): boolean => new URLSearchParams(window.location.search).get("region") === "last";

export interface StoredRegion {
  sourceName: string;
  raster: HeightmapRaster;
  scale: RegionScale;
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open the region storage"));
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, mode);
      const request = run(transaction.objectStore(STORE_NAME));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? new Error("The region could not be stored"));
    });
  } finally {
    database.close();
  }
}

export async function storeRegion(region: StoredRegion): Promise<void> {
  await withStore("readwrite", (store) => store.put(region, RECORD_KEY));
}

/** The stored region map, or null when there is none or storage is blocked. */
export async function loadStoredRegion(): Promise<StoredRegion | null> {
  try {
    return (await withStore<StoredRegion | undefined>("readonly", (store) => store.get(RECORD_KEY))) ?? null;
  } catch {
    return null;
  }
}
