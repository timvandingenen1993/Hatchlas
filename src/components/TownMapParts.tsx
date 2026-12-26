/** Town map page: the town's names over the preview, and its controls. */
import { useEffect, useRef, type RefObject } from "react";
import { Loader2, RotateCcw } from "lucide-react";
import {
  InspectorColor, InspectorFold, InspectorNote, InspectorSection, InspectorSeed, InspectorSelect, InspectorToggle,
} from "./InspectorParts";
import { NumericControl } from "./NumericControl";
import type { TownStyle } from "../structures/types";
import { sourceToScreen, type CameraGrid } from "../structures/viewProjection";
import { paintTownName } from "../townmap/townPainter";
import { townMapUrl } from "../townmap/townSite";
import { hasTownBlocks, TOWN_COLORS, usualTown, type TownBuildingStyle, type TownColor } from "../townmap/townLayout";
import { TOWN_LIMITS, type TownLayer } from "../townmap/useTownLayer";

export function TownNamesOverlay({ layer, style, cameraGrid, sourceCanvasRef, frameVersion }: {
  layer: TownLayer;
  style: TownStyle;
  /** Where the tilted camera shows each map point; null when seen from above. */
  cameraGrid: CameraGrid | null;
  /** The preview canvas this overlay matches pixel for pixel. */
  sourceCanvasRef: RefObject<HTMLCanvasElement | null>;
  /** Changes with every preview frame, which may have a new size. */
  frameVersion: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const { names } = layer;
  const mapSizeM = layer.source.km * 1000;
  useEffect(() => {
    const canvas = canvasRef.current;
    const source = sourceCanvasRef.current;
    if (!canvas || !source) return;
    // Setting the size also clears the canvas.
    canvas.width = source.width;
    canvas.height = source.height;
    const context = canvas.getContext("2d");
    if (!context) return;
    for (const name of names) {
      const place = sourceToScreen(cameraGrid, { u: name.x / mapSizeM, v: name.y / mapSizeM });
      paintTownName(context, name, place.x * canvas.width, place.y * canvas.height, canvas.width / mapSizeM, style);
    }
  }, [names, mapSizeM, style, cameraGrid, sourceCanvasRef, frameVersion]);
  return <canvas ref={canvasRef} data-town-names className="absolute inset-0 h-full w-full pointer-events-none" aria-hidden="true" />;
}

const COLOR_LABELS: Record<TownColor, string> = {
  blocks: "Houses", streets: "Streets", stone: "Walls and towers", gardens: "Gardens and yards",
};

/** Everything about the drawn town itself; its roads and lettering follow in StructuresPanel. */
export function TownMapPanel({ layer }: { layer: TownLayer }) {
  const { options: { layout: plan, look }, setLayout, setLook, layout, source } = layer;
  const usual = usualTown(source.kind);
  const blocks = hasTownBlocks(source.kind);
  const amount = (name: keyof typeof TOWN_LIMITS, label: string, title: string) => {
    const [min, max] = TOWN_LIMITS[name];
    return <NumericControl label={label} value={plan[name]} min={min} max={max} step={name === "districts" ? 1 : 0.05}
      unit={name === "districts" ? "" : "×"} defaultValue={usual[name]} limits={[min, max]} title={title}
      onChange={(value) => setLayout({ [name]: name === "districts" ? Math.round(value) : value })} />;
  };
  const counted = (count: number, one: string, many: string) => `${count.toLocaleString()} ${count === 1 ? one : many}`;
  return <>
    <InspectorSection title={`Town map: ${source.town.name}`} collapsible={false} aside={
      <span className="flex items-center gap-2">
        {layer.pending && <Loader2 size={12} className="animate-spin text-sky-300" aria-label="Laying out the town" />}
        <button type="button" title="Reset this town" aria-label="Reset this town" onClick={layer.resetOptions}
          className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-slate-100"><RotateCcw size={12} /></button>
      </span>}>
      {layer.error && <InspectorNote>{`The town could not be laid out: ${layer.error}`}</InspectorNote>}
      <InspectorSelect label="Town" value={source.town.id} options={source.towns.map((town) => [town.id, town.name] as const)}
        onChange={(id) => window.location.assign(townMapUrl(id))} />
      <InspectorSeed label="Layout" value={plan.seed} onChange={(seed) => setLayout({ seed })} />
      {layout && <InspectorNote>
        {[
          blocks && plan.style === "blocks"
            ? counted(layout.stats.blocks, "block of houses", "blocks of houses") : counted(layout.stats.houses, "house", "houses"),
          `${Math.round(layout.stats.areaHa)} ha`,
          layout.stats.gates > 0 && counted(layout.stats.gates, "gate", "gates"),
          layout.stats.bridges > 0 && counted(layout.stats.bridges, "bridge", "bridges"),
          layout.stats.piers > 0 && counted(layout.stats.piers, "pier", "piers"),
          `map ${source.km} km wide`,
        ].filter(Boolean).join(", ")}
      </InspectorNote>}
    </InspectorSection>

    <InspectorSection title="Streets and houses">
      <InspectorSelect<TownBuildingStyle> label="Buildings" value={plan.style}
        options={[["blocks", "Solid blocks"], ["roofs", "Separate roofs"]]} onChange={(style) => setLayout({ style })} />
      {amount("size", "Town size", "Ground the town covers.")}
      {blocks && amount("blockSize", "Block size", "Ground one block covers: small blocks make a denser web of lanes.")}
      {amount("streetWidth", "Street width", "Width of every street and lane.")}
      {amount("outskirts", blocks ? "Houses outside town" : "Outlying houses", "Houses along the roads beyond the town's edge.")}
    </InspectorSection>

    <InspectorSection title="Walls and places">
      <InspectorToggle label="Town wall" checked={plan.walls} onChange={(walls) => setLayout({ walls })} />
      <InspectorToggle label="Keep" checked={plan.keep} onChange={(keep) => setLayout({ keep })} />
      {amount("landmarks", "Landmarks", blocks
        ? "Churches, abbeys, halls, manors, granaries and barracks."
        : "Chapel, watermill, village inn, and landing sheds.")}
      {(layout?.stats.piers || plan.piers !== 1) ? amount("piers", "Piers", "Piers along the harbour or lakeshore.") : null}
      {amount("greenery", blocks ? "Gardens and parks" : "Greens and orchards", blocks
        ? "Greens and gardens between the blocks."
        : "Village green, pond, and orchard trees.")}
    </InspectorSection>

    <InspectorSection title="Town colors">
      {(Object.keys(COLOR_LABELS) as TownColor[]).map((color) => <InspectorColor key={color} label={COLOR_LABELS[color]}
        value={look.colors[color]} onChange={(value) => setLook({ colors: { ...look.colors, [color]: value } })} />)}
      <button type="button" onClick={() => setLook({ colors: { ...TOWN_COLORS } })}
        className="self-start text-[11px] text-slate-400 hover:text-slate-100">Reset colors</button>
    </InspectorSection>

    <InspectorSection title="Names">
      <InspectorToggle label="Show names" checked={look.labels} onChange={(labels) => setLook({ labels })} />
      {blocks && amount("districts", "Named districts", "How many districts get a name.")}
      <NumericControl label="Name size" value={look.nameScale} min={0.5} max={2} step={0.05} unit="×" defaultValue={1}
        limits={[0.4, 2.5]} disabled={!look.labels} onChange={(nameScale) => setLook({ nameScale })} />
      {layout && layout.names.length > 0 && <InspectorFold title="Rename" defaultOpen>
        {layout.names.map(({ text }) => <input key={text} type="text" aria-label={`Name for ${text}`} placeholder={`${text} (hidden)`}
          value={look.renames[text] ?? text} maxLength={60} disabled={!look.labels}
          onChange={(event) => setLook({ renames: { ...look.renames, [text]: event.target.value } })}
          className="w-full rounded bg-white/5 px-2 py-1 text-[12px] text-slate-100 outline-none placeholder:text-slate-500 focus:ring-1 focus:ring-sky-500 disabled:opacity-40" />)}
        <InspectorNote>Clear a name to leave it off the map.</InspectorNote>
      </InspectorFold>}
    </InspectorSection>
  </>;
}
