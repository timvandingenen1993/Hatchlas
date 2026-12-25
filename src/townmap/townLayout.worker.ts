import { layoutTown, type TownLayout, type TownLayoutRequest } from "./townLayout";

export type TownLayoutMessage =
  | { id: number; layout: TownLayout }
  | { id: number; error: string };

self.onmessage = (event: MessageEvent<{ id: number; request: TownLayoutRequest }>) => {
  const { id, request } = event.data;
  let message: TownLayoutMessage;
  try {
    message = { id, layout: layoutTown(request) };
  } catch (error) {
    message = { id, error: error instanceof Error ? error.message : String(error) };
  }
  (self as unknown as Worker).postMessage(message);
};
