/**
 * Procedural Mike Schley-style patchwork farmland around placed settlements.
 *
 * Fields grow organically within each town's hinterland radius on flat arable
 * terrain, pull back from saltwater ocean shores (while hugging freshwater
 * rivers), and optionally clear bordering forest stands.
 */
export interface FarmlandOptions {
  /** Render patchwork farmland around placed settlements. */
  enabled?: boolean;
  /** Multiplier on each settlement's agricultural hinterland radius. */
  reach?: number;
  /** Multiplier on Voronoi field parcel size and furrow scale. */
  parcelScale?: number;
  /** Multiplier on saltwater ocean setback buffer (0 allows fields to the coast). */
  oceanSetback?: number;
  /** Maximum terrain slope (degrees) for arable fields. */
  maxSlopeDeg?: number;
  /** Maximum normalized elevation (0..1) for arable valley floors. */
  maxElevation?: number;
  /** Opacity/strength multiplier on parcel washes, plowed furrows, and hedgerows. */
  intensity?: number;
  /** Fraction of parcels rendered as grazed green pastures/meadows (0..1). */
  pastureShare?: number;
  /** Density of living hedgerow bushes & trees along field boundaries (0..1). */
  hedgerowDensity?: number;
  /** Carve clearings out of overlapping forest stands inside settlement farmland. */
  clearForests?: boolean;
}

export interface ResolvedFarmlandOptions {
  enabled: boolean;
  reach: number;
  parcelScale: number;
  oceanSetback: number;
  maxSlopeDeg: number;
  maxElevation: number;
  intensity: number;
  pastureShare: number;
  hedgerowDensity: number;
  clearForests: boolean;
}

export const FARMLAND_DEFAULTS: ResolvedFarmlandOptions = {
  enabled: true,
  reach: 1.0,
  parcelScale: 1.0,
  oceanSetback: 1.0,
  maxSlopeDeg: 7.0,
  maxElevation: 0.21,
  intensity: 1.0,
  pastureShare: 0.38,
  hedgerowDensity: 0.62,
  clearForests: true,
};

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value));

export function resolveFarmlandOptions(
  options: FarmlandOptions | undefined,
): ResolvedFarmlandOptions {
  const d = FARMLAND_DEFAULTS;
  return {
    enabled: options?.enabled ?? d.enabled,
    reach: clamp(options?.reach ?? d.reach, 0.25, 2.5),
    parcelScale: clamp(options?.parcelScale ?? d.parcelScale, 0.5, 2.2),
    oceanSetback: clamp(options?.oceanSetback ?? d.oceanSetback, 0, 2.5),
    maxSlopeDeg: clamp(options?.maxSlopeDeg ?? d.maxSlopeDeg, 2, 15),
    maxElevation: clamp(options?.maxElevation ?? d.maxElevation, 0.08, 0.65),
    intensity: clamp(options?.intensity ?? d.intensity, 0.1, 1.5),
    pastureShare: clamp(options?.pastureShare ?? d.pastureShare, 0, 1),
    hedgerowDensity: clamp(options?.hedgerowDensity ?? d.hedgerowDensity, 0, 1),
    clearForests: options?.clearForests ?? d.clearForests,
  };
}
