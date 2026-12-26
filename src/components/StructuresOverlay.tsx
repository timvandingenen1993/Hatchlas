/**
 * Preview overlay for structures. Towns are drawn here with the same stamp
 * code the export uses; roads are baked into the rendered frame, so the
 * overlay only adds editing aids: waypoint handles, the selected route and a
 * dashed placeholder while a road is being re-routed.
 */
import { useEffect, useRef, useState, type RefObject } from "react";
import { loadIconImage, townIconUrl } from "../structures/iconStore";
import { drawTownStamp, TOWN_REFERENCE_FRAME_WIDTH, townSymbolRadius } from "../structures/townStamp";
import type { StructuresEditor } from "../structures/useStructuresEditor";
import { sourceToScreen, type CameraGrid } from "../structures/viewProjection";
import type { MapPoint } from "../structures/types";

interface StructuresOverlayProps {
  editor: StructuresEditor;
  cameraGrid: CameraGrid | null;
  /** The preview canvas this overlay matches pixel for pixel. */
  sourceCanvasRef: RefObject<HTMLCanvasElement | null>;
  /** Shows handles for every road while the road or select tool is active. */
  roadToolActive: boolean;
  /** True specifically when the road creation tool is active (shows rubber-band preview). */
  drawingRoad?: boolean;
  /** True when the town placement tool is active (shows live viable-site snap preview). */
  placingTown?: boolean;
}

const HANDLE_FILL = "#f8fafc";
const HANDLE_ACTIVE = "#38bdf8";
const HANDLE_STROKE = "#0f172a";
const SNAP_ROAD_COLOR = "#f59e0b";
const SNAP_TOWN_COLOR = "#10b981";

export function StructuresOverlay({
  editor,
  cameraGrid,
  sourceCanvasRef,
  roadToolActive,
  drawingRoad = false,
  placingTown = false,
}: StructuresOverlayProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [images, setImages] = useState<ReadonlyMap<string, HTMLImageElement>>(new Map());
  const {
    structures, routes, selection, icons, routingRoadIds, draggingRoadId, townStyle,
    snapPreview, hoverPoint, branchPreview, dragging,
  } = editor;
  const showIcons = townStyle.symbol === "icon";

  // Decode icons used by towns; dots need none.
  useEffect(() => {
    if (!showIcons) return;
    let cancelled = false;
    const urls = new Set(structures.towns.map((town) => townIconUrl(town, icons)));
    for (const url of urls) {
      if (images.has(url)) continue;
      loadIconImage(url)
        .then((image) => {
          if (!cancelled) setImages((previous) => new Map(previous).set(url, image));
        })
        .catch(() => {});
    }
    return () => { cancelled = true; };
  }, [structures.towns, icons, images, showIcons]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const source = sourceCanvasRef.current;
    if (!canvas || !source) return;
    const { width, height } = source;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const context = canvas.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, width, height);
    // Keep handles a constant size on screen regardless of zoom.
    const rect = canvas.getBoundingClientRect();
    const pixelsPerCss = rect.width > 0 ? width / rect.width : 1;
    const toCanvas = (point: MapPoint) => {
      const screen = sourceToScreen(cameraGrid, point);
      return { x: screen.x * width, y: screen.y * height };
    };

    const selectedRoadId = selection?.kind === "road" ? selection.id : null;
    for (const road of structures.roads) {
      if (!road.visible) continue;
      const selected = road.id === selectedRoadId;
      const route = routes[road.id];
      const stale = !route || routingRoadIds.has(road.id) || draggingRoadId === road.id;
      if (stale && road.waypoints.length >= 2 && (selected || roadToolActive)) {
        context.save();
        context.setLineDash([6 * pixelsPerCss, 5 * pixelsPerCss]);
        context.strokeStyle = "rgba(15, 23, 42, 0.75)";
        context.lineWidth = 2 * pixelsPerCss;
        context.beginPath();
        road.waypoints.forEach((waypoint, index) => {
          const point = toCanvas(waypoint);
          if (index === 0) context.moveTo(point.x, point.y);
          else context.lineTo(point.x, point.y);
        });
        context.stroke();
        context.restore();
      } else if (route && selected) {
        context.save();
        context.strokeStyle = "rgba(56, 189, 248, 0.6)";
        context.lineWidth = 3 * pixelsPerCss;
        context.lineJoin = "round";
        context.beginPath();
        route.points.forEach((routePoint, index) => {
          const point = toCanvas(routePoint);
          if (index === 0) context.moveTo(point.x, point.y);
          else context.lineTo(point.x, point.y);
        });
        context.stroke();
        context.restore();
      }
      if (!roadToolActive && !selected) continue;
      for (const waypoint of road.waypoints) {
        const point = toCanvas(waypoint);
        const active = selection?.waypointId === waypoint.id;
        const radius = (selected ? 5.5 : 3.5) * pixelsPerCss;
        context.beginPath();
        context.arc(point.x, point.y, radius, 0, Math.PI * 2);
        context.fillStyle = active ? HANDLE_ACTIVE : HANDLE_FILL;
        context.fill();
        context.lineWidth = 1.5 * pixelsPerCss;
        context.strokeStyle = HANDLE_STROKE;
        context.stroke();
      }
    }

    const stampScale = Math.max(width, height) / TOWN_REFERENCE_FRAME_WIDTH;
    for (const town of structures.towns) {
      const image = showIcons ? images.get(townIconUrl(town, icons)) ?? null : null;
      const point = toCanvas(town);
      drawTownStamp(context, town, image, point.x, point.y, stampScale, townStyle);
      if (selection?.kind === "town" && selection.id === town.id) {
        context.beginPath();
        context.arc(point.x, point.y, townSymbolRadius(town, stampScale, townStyle) + 3 * pixelsPerCss, 0, Math.PI * 2);
        context.setLineDash([4 * pixelsPerCss, 3 * pixelsPerCss]);
        context.strokeStyle = HANDLE_ACTIVE;
        context.lineWidth = 2 * pixelsPerCss;
        context.stroke();
        context.setLineDash([]);
      }
    }

    // Rubber-band guide line from the selected road's end to the hovered / snapped cursor.
    if (drawingRoad && !dragging && !branchPreview && snapPreview?.kind !== "insert" && hoverPoint && selectedRoadId) {
      const selectedRoad = structures.roads.find((road) => road.id === selectedRoadId);
      const lastWaypoint = selectedRoad?.waypoints[selectedRoad.waypoints.length - 1];
      if (lastWaypoint) {
        const from = toCanvas(lastWaypoint);
        const to = toCanvas(hoverPoint);
        context.save();
        context.setLineDash([5 * pixelsPerCss, 4 * pixelsPerCss]);
        context.strokeStyle = snapPreview
          ? (snapPreview.kind === "town" ? "rgba(16, 185, 129, 0.85)" : "rgba(245, 158, 11, 0.9)")
          : "rgba(56, 189, 248, 0.7)";
        context.lineWidth = 2 * pixelsPerCss;
        context.beginPath();
        context.moveTo(from.x, from.y);
        context.lineTo(to.x, to.y);
        context.stroke();
        context.restore();
      }
    }

    // Snap target ring & concise label for clean Y/T junctions, mid-road inserts, town connections, and viable town sites.
    if (snapPreview && (drawingRoad || placingTown || dragging)) {
      const sp = toCanvas(snapPreview.point);
      const color = snapPreview.kind === "insert"
        ? HANDLE_ACTIVE
        : snapPreview.kind === "town" || snapPreview.kind === "site"
          ? SNAP_TOWN_COLOR
          : SNAP_ROAD_COLOR;
      context.save();
      if (snapPreview.kind === "site" && hoverPoint) {
        const hp = toCanvas(hoverPoint);
        if (Math.hypot(hp.x - sp.x, hp.y - sp.y) > 4 * pixelsPerCss) {
          context.save();
          context.setLineDash([4 * pixelsPerCss, 4 * pixelsPerCss]);
          context.strokeStyle = "rgba(16, 185, 129, 0.75)";
          context.lineWidth = 1.6 * pixelsPerCss;
          context.beginPath();
          context.moveTo(hp.x, hp.y);
          context.lineTo(sp.x, sp.y);
          context.stroke();
          context.restore();
        }
      }
      if (snapPreview.kind === "insert") {
        // Distinct "+" marker on the road line so mid-road insertion is unmistakable.
        const r = 7.5 * pixelsPerCss;
        context.beginPath();
        context.arc(sp.x, sp.y, r, 0, Math.PI * 2);
        context.fillStyle = "rgba(15, 23, 42, 0.9)";
        context.fill();
        context.strokeStyle = color;
        context.lineWidth = 2 * pixelsPerCss;
        context.stroke();
        const arm = 3.5 * pixelsPerCss;
        context.beginPath();
        context.moveTo(sp.x - arm, sp.y);
        context.lineTo(sp.x + arm, sp.y);
        context.moveTo(sp.x, sp.y - arm);
        context.lineTo(sp.x, sp.y + arm);
        context.strokeStyle = "#f8fafc";
        context.lineWidth = 1.6 * pixelsPerCss;
        context.stroke();
      } else {
        context.beginPath();
        context.arc(sp.x, sp.y, 10 * pixelsPerCss, 0, Math.PI * 2);
        context.strokeStyle = color;
        context.lineWidth = 2.2 * pixelsPerCss;
        context.stroke();
        context.beginPath();
        context.arc(sp.x, sp.y, 3.6 * pixelsPerCss, 0, Math.PI * 2);
        context.fillStyle = color;
        context.fill();
        context.strokeStyle = HANDLE_STROKE;
        context.lineWidth = 1.2 * pixelsPerCss;
        context.stroke();
      }
      const badgeText = branchPreview
        ? `Branch from ${snapPreview.label}`
        : snapPreview.kind === "insert" || snapPreview.kind === "site"
          ? snapPreview.label
          : snapPreview.kind === "town"
            ? `Snap: ${snapPreview.label}`
            : snapPreview.kind === "waypoint"
              ? `Junction: ${snapPreview.label}`
              : `T/Y join: ${snapPreview.label}`;
      const fontSize = Math.round(11 * pixelsPerCss);
      context.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;
      const padX = 6 * pixelsPerCss;
      const padY = 3 * pixelsPerCss;
      const textWidth = context.measureText(badgeText).width;
      const boxW = textWidth + padX * 2;
      const boxH = fontSize + padY * 2;
      const bx = Math.min(width - boxW - 6 * pixelsPerCss, sp.x + 14 * pixelsPerCss);
      const by = Math.max(6 * pixelsPerCss, sp.y - boxH - 8 * pixelsPerCss);
      context.fillStyle = "rgba(15, 23, 42, 0.88)";
      context.strokeStyle = color;
      context.lineWidth = 1.2 * pixelsPerCss;
      context.beginPath();
      context.roundRect(bx, by, boxW, boxH, 4 * pixelsPerCss);
      context.fill();
      context.stroke();
      context.fillStyle = "#f8fafc";
      context.textBaseline = "middle";
      context.fillText(badgeText, bx + padX, by + boxH / 2);
      context.restore();
    }
  });

  return (
    <canvas
      ref={canvasRef}
      className="absolute inset-0 pointer-events-none w-full h-full"
      aria-hidden="true"
    />
  );
}
