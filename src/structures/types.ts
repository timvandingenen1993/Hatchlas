/**
 * Structures: user-placed roads and towns. Positions are normalized map
 * coordinates (u = 0..1 left to right, v = 0..1 top to bottom), so they stay
 * valid across DEM resolution, preview size and export size.
 */

export interface MapPoint {
  u: number;
  v: number;
}

export interface Waypoint extends MapPoint {
  id: string;
}

export type RoadKind = "track" | "road" | "highway";

export interface Road {
  id: string;
  name: string;
  kind: RoadKind;
  waypoints: Waypoint[];
  visible: boolean;
}

/** A contiguous run of route points that crosses water. Indices are inclusive. */
export interface RouteCrossing {
  from: number;
  to: number;
  /** Small streams are forded instead of bridged. */
  ford: boolean;
}

export interface RoadRoute {
  points: MapPoint[];
  bridges: RouteCrossing[];
  lengthKm: number;
  ascentM: number;
  maxGradePct: number;
  bridgeCount: number;
  fordCount: number;
  /** True when at least one segment could not be routed and fell back to a straight line. */
  blocked: boolean;
}

/** Default icon size, in pixels of a 2048px wide frame. */
export const DEFAULT_TOWN_SIZE = 19;

export type TownLabelPosition = "below" | "right" | "above";

/** Settlements drawn from building parts; each town's seed picks its layout. */
export type SettlementKind = "hamlet" | "village" | "keep" | "walled-town" | "castle" | "city";

export interface SettlementInfo {
  kind: SettlementKind;
  label: string;
  /** Icon size a new town of this kind starts at, in 2048px frame pixels. */
  defaultSize: number;
}

export const SETTLEMENT_KINDS: readonly SettlementInfo[] = [
  { kind: "hamlet", label: "Hamlet", defaultSize: 14.5 },
  { kind: "village", label: "Village", defaultSize: 19 },
  { kind: "keep", label: "Keep", defaultSize: 19 },
  { kind: "walled-town", label: "Walled town", defaultSize: 30 },
  { kind: "castle", label: "Castle", defaultSize: 30 },
  { kind: "city", label: "City", defaultSize: 35 },
];

/** Icon ids of settlement kinds are this prefix plus the kind. */
export const SETTLEMENT_ICON_PREFIX = "settlement:";
export const DEFAULT_TOWN_ICON_ID = `${SETTLEMENT_ICON_PREFIX}village`;
export function randomTownSeed(): number {
  return Math.floor(Math.random() * 1e9);
}

export function settlementOfIcon(iconId: string): SettlementInfo | undefined {
  return iconId.startsWith(SETTLEMENT_ICON_PREFIX)
    ? SETTLEMENT_KINDS.find((info) => SETTLEMENT_ICON_PREFIX + info.kind === iconId)
    : undefined;
}

export interface Town extends MapPoint {
  id: string;
  name: string;
  subtitle?: string;
  /** A settlement kind (see SETTLEMENT_ICON_PREFIX), a symbol or an uploaded icon. */
  iconId: string;
  /** Picks the buildings of a settlement icon; other icons ignore it. */
  seed: number;
  /** Icon size in pixels at the 2048px reference frame width. */
  size: number;
  labelPosition: TownLabelPosition;
  /** Extra distance from the icon, in 2048px frame pixels; negative moves the label closer. */
  labelOffset?: number;
  showLabel: boolean;
}

export interface RoutingSettings {
  /** Comfortable maximum grade, in percent, for a standard road. */
  maxGradePct: number;
  /** 0..3, how strongly grades below the maximum (and steep side-slopes) are avoided. */
  slopeAvoidance: number;
  /** 0..3, how strongly roads stay off exposed mountain ridges and prefer valleys/passes. */
  ridgeAvoidance: number;
  /** Fixed cost of one bridge, as km of detour, before its length is counted. */
  bridgeReluctanceKm: number;
  /** Small streams (Strahler order <= 2) may be forded cheaply. */
  allowFords: boolean;
  /** 0..3, how strongly roads steer around forest and shrub stands. */
  forestAvoidance: number;
  /** Longest bridge or ford, bank to bank, in metres. Wider water is avoided. */
  maxBridgeLengthM: number;
  /** Bridges longer than this get steeply more expensive, in metres. */
  typicalBridgeLengthM: number;
  /** 0..1, how readily climbs are straightened into long legs and switchbacks. */
  straightness: number;
  /** Shortest leg between two turns on a climb, in metres. */
  minLegLengthM: number;
  /** Merge lower-tier roads into existing higher-tier corridors and bridges when nearby. */
  shareCorridors: boolean;
}

export const DEFAULT_ROUTING_SETTINGS: RoutingSettings = {
  maxGradePct: 12,
  slopeAvoidance: 1.5,
  ridgeAvoidance: 1.2,
  bridgeReluctanceKm: 0.6,
  allowFords: true,
  forestAvoidance: 1,
  maxBridgeLengthM: 300,
  typicalBridgeLengthM: 150,
  straightness: 0.5,
  minLegLengthM: 200,
  shareCorridors: true,
};

/** Per-type appearance; all road types use the same line geometry. Pixel sizes use a 2048px frame. */
export interface RoadKindStyle {
  width: number;
  color: string;
  outline: boolean;
  outlineColor: string;
  outlineWidth: number;
  /** Gap between dashes in reference pixels. Zero draws a continuous line. */
  dashSpacing: number;
  /** Length of each dash (section) in reference pixels; unused for a continuous line. */
  dashLength: number;
  /** Drop shadow beneath the line: offset down-right, softened over `shadowBlur`. */
  shadowOpacity: number;
  shadowColor: string;
  shadowOffset: number;
  shadowBlur: number;
}

export const DEFAULT_ROAD_KIND_STYLE: RoadKindStyle = {
  width: 4.2,
  color: "#563a26",
  outline: false,
  outlineColor: "#f4ecd6",
  outlineWidth: 1.2,
  dashSpacing: 0,
  dashLength: 14,
  shadowOpacity: 0,
  shadowColor: "#281c14",
  shadowOffset: 1.5,
  shadowBlur: 2.5,
};

/** Map-wide road appearance. Legacy shared fields provide defaults for saved maps. */
export interface RoadStyle {
  byKind?: Partial<Record<RoadKind, Partial<RoadKindStyle>>>;
  color: string;
  opacity: number;
  widthScale: number;
  /** Charcoal pen texture on road outlines; lines and dashes are always clean. */
  handDrawn: boolean;
  outline: boolean;
  outlineColor: string;
  outlineWidth: number;
  bridgeColor: string;
  /** Outline drawn around a bridge and along its side sections. */
  bridgeOutlineColor: string;
  /** Thickness of the bridge outline lines, in reference pixels. */
  bridgeOutlineWidth: number;
  /** Extra corridor, beyond the road edge, kept clear of trees and shrubs. */
  clearance: number;
}

export const DEFAULT_ROAD_STYLE: RoadStyle = {
  color: "#563a26",
  opacity: 1,
  widthScale: 1,
  handDrawn: true,
  outline: false,
  outlineColor: "#f4ecd6",
  outlineWidth: 1.2,
  bridgeColor: "#eee2c4",
  bridgeOutlineColor: "#382a1e",
  bridgeOutlineWidth: 0.2,
  clearance: 2,
  byKind: {
    track: {
      color: "#947e62",
      width: 0.9,
      dashSpacing: 2.2,
      dashLength: 3.5,
    },
    road: {
      color: "#f2e3c2",
      outline: true,
      outlineColor: "#574330",
      outlineWidth: 0.5,
      width: 1.7,
      dashSpacing: 0,
      dashLength: 14,
      shadowOpacity: 0.14,
      shadowColor: "#291e14",
      shadowOffset: 0.8,
      shadowBlur: 1.5,
    },
    highway: {
      color: "#d99a5b",
      outline: true,
      outlineColor: "#4a311e",
      outlineWidth: 0.85,
      width: 2.6,
      dashSpacing: 0,
      dashLength: 12,
      shadowOpacity: 0.22,
      shadowColor: "#261a10",
      shadowOffset: 0.9,
      shadowBlur: 2,
    },
  },
};

/** Shared defaults and per-type settings, with no geometry inferred from the road kind. */
export function roadKindStyle(style: RoadStyle, kind: RoadKind): RoadKindStyle {
  return {
    ...DEFAULT_ROAD_KIND_STYLE,
    width: DEFAULT_ROAD_KIND_STYLE.width * style.widthScale,
    color: style.color,
    outline: style.outline,
    outlineColor: style.outlineColor,
    outlineWidth: style.outlineWidth,
    ...style.byKind?.[kind],
  };
}

export type TownFont = "serif" | "oldstyle" | "garamond" | "didone" | "sans" | "script" | "blackletter";

export const TOWN_FONT_STACKS: Record<TownFont, { label: string; css: string }> = {
  serif: { label: "Serif (Georgia)", css: 'Georgia, "Times New Roman", serif' },
  oldstyle: { label: "Old style (Palatino)", css: '"Palatino Linotype", "Book Antiqua", Palatino, Georgia, serif' },
  garamond: { label: "Garamond", css: 'Garamond, "EB Garamond", "Times New Roman", serif' },
  didone: { label: "Didone (Bodoni)", css: '"Bodoni MT", Didot, "Times New Roman", serif' },
  sans: { label: "Sans (Trebuchet)", css: '"Trebuchet MS", "Segoe UI", Helvetica, Arial, sans-serif' },
  script: { label: "Script", css: '"Segoe Script", "Brush Script MT", "Apple Chancery", cursive' },
  blackletter: { label: "Blackletter", css: '"Old English Text MT", "UnifrakturMaguntia", "Times New Roman", serif' },
};

export type TownSymbol = "icon" | "dot";
export const TOWN_SYMBOLS: readonly TownSymbol[] = ["icon", "dot"];

/** Map-wide town label appearance. */
export interface TownStyle {
  /** Draw each town's own icon, or a plain white dot with a black outline. */
  symbol: TownSymbol;
  /** Halo traced around the icon's silhouette; width and blur in 2048px frame pixels. 0 width and blur remove it. */
  iconHaloColor: string;
  iconHaloWidth: number;
  iconHaloBlur: number;
  iconHaloOpacity: number;
  /** Black ring around the dot symbol, in 2048px frame pixels. */
  dotOutlineWidth: number;
  /** Dot diameter as a multiple of the default, which follows the settlement size. */
  dotScale: number;
  font: TownFont;
  bold: boolean;
  textColor: string;
  haloColor: string;
  /** Halo thickness as a multiple of the default. 0 removes the halo. */
  haloWidth: number;
  haloOpacity: number;
  /** Name size as a multiple of the default (0.42 × icon size). */
  labelScale: number;
  /** Subtitle size relative to the name. */
  subtitleScale: number;
  /** Extra space between letters, in em. */
  letterSpacing: number;
  uppercase: boolean;
  subtitleItalic: boolean;
}

export const DEFAULT_TOWN_STYLE: TownStyle = {
  symbol: "icon",
  iconHaloColor: "#ffffff",
  iconHaloWidth: 2,
  iconHaloBlur: 0,
  iconHaloOpacity: 1,
  dotOutlineWidth: 2,
  dotScale: 1,
  font: "serif",
  bold: true,
  textColor: "#2b2a26",
  haloColor: "#f7f4e8",
  haloWidth: 1,
  haloOpacity: 0.92,
  labelScale: 1.65,
  subtitleScale: 0.72,
  letterSpacing: 0,
  uppercase: false,
  subtitleItalic: true,
};

/** Grade tolerance multiplier per road kind, relative to `maxGradePct`. */
export const ROAD_KIND_GRADE_SCALE: Record<RoadKind, number> = {
  track: 1.5,
  road: 1,
  highway: 0.66,
};

export const ROAD_KIND_LABELS: Record<RoadKind, string> = {
  track: "Track",
  road: "Road",
  highway: "Highway",
};

export interface MapStructures {
  roads: Road[];
  towns: Town[];
}

export interface IconAsset {
  id: string;
  name: string;
  builtin: boolean;
  /** Object or bundled asset URL usable as an <img> source. */
  url: string;
}

/** Road geometry handed to the renderer, already routed and smoothed. */
export interface RoadRenderPath {
  points: MapPoint[];
  kind: RoadKind;
  /** Pen width in reference pixels, in place of that of its kind. */
  width?: number;
  bridges: RouteCrossing[];
}

/** Settlement footprint handed to the renderer for surrounding farmland. */
export interface FarmlandSettlement {
  u: number;
  v: number;
  size: number;
}

/** One pen or brush stroke of ground artwork, in metres from the map's top-left corner. */
export interface GroundShape {
  /** SVG path data. */
  path: string;
  fill?: string;
  stroke?: string;
  width?: number;
  alpha?: number;
  cap?: "butt" | "square";
  evenOdd?: boolean;
}

/** A tree of a town map, seen from above: its middle and the width of its crown, in metres. */
export interface GroundTree {
  x: number;
  y: number;
  width: number;
}

/** Vector artwork lying on the terrain, drawn above the roads: the buildings of a town map. */
export interface GroundArtwork {
  /** Changes whenever the shapes do. */
  key: string;
  mapWidthM: number;
  shapes: readonly GroundShape[];
  /** Drawn over the shapes, with the pen of the forests. */
  trees?: readonly GroundTree[];
}

export interface StructureRenderOptions {
  roads: RoadRenderPath[];
  style: RoadStyle;
  towns?: readonly FarmlandSettlement[];
  ground?: GroundArtwork;
}

export function createStructureId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}
