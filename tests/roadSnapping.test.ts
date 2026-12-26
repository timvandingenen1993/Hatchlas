import { describe, expect, it } from 'vitest';
import { findSnapTarget, type ScreenProjector } from '../src/structures/useStructuresEditor';
import { DEFAULT_REGION_STRUCTURES } from '../src/structures/defaultStructures';
import { snapPointOnRegionDem } from '../src/townmap/townTerrain';
import type { MapStructures, RoadRoute } from '../src/structures/types';

const projector: ScreenProjector = {
  project: (point) => ({ x: point.u * 1000, y: point.v * 1000 }),
  unproject: (x, y) => ({ u: x / 1000, v: y / 1000 }),
  referenceScale: 0.5,
};

function makeStructures(): { structures: MapStructures; routes: Record<string, RoadRoute> } {
  const structures: MapStructures = {
    roads: [
      {
        id: 'road-main',
        name: "King's Highway",
        kind: 'highway',
        visible: true,
        waypoints: [
          { id: 'wp-a', u: 0.1, v: 0.5 },
          { id: 'wp-b', u: 0.5, v: 0.5 },
        ],
      },
      {
        id: 'road-hidden',
        name: 'Secret Track',
        kind: 'track',
        visible: false,
        waypoints: [
          { id: 'wp-h1', u: 0.7, v: 0.2 },
          { id: 'wp-h2', u: 0.9, v: 0.2 },
        ],
      },
    ],
    towns: [
      {
        id: 'town-1',
        name: 'Kelderhold',
        u: 0.1,
        v: 0.5,
        size: 32,
        iconId: 'town-ring',
        seed: 1,
        labelPosition: 'below',
        showLabel: true,
      },
    ],
  };

  const routes: Record<string, RoadRoute> = {
    'road-main': {
      points: [
        { u: 0.1, v: 0.5 },
        { u: 0.3, v: 0.5 },
        { u: 0.5, v: 0.5 },
      ],
      bridges: [],
      lengthKm: 10,
      ascentM: 0,
      maxGradePct: 0,
      bridgeCount: 0,
      fordCount: 0,
      blocked: false,
    },
    'road-hidden': {
      points: [
        { u: 0.7, v: 0.2 },
        { u: 0.9, v: 0.2 },
      ],
      bridges: [],
      lengthKm: 5,
      ascentM: 0,
      maxGradePct: 0,
      bridgeCount: 0,
      fordCount: 0,
      blocked: false,
    },
  };

  return { structures, routes };
}

describe('findSnapTarget', () => {
  it('prioritizes town centers over coincident road waypoints and road lines', () => {
    const { structures, routes } = makeStructures();
    const target = findSnapTarget(structures, routes, 105, 503, projector);
    expect(target).not.toBeNull();
    expect(target!.kind).toBe('town');
    expect(target!.targetId).toBe('town-1');
    expect(target!.point).toEqual({ u: 0.1, v: 0.5 });
  });

  it('snaps to a road waypoint with higher priority than the road polyline', () => {
    const { structures, routes } = makeStructures();
    const target = findSnapTarget(structures, routes, 504, 497, projector);
    expect(target).not.toBeNull();
    expect(target!.kind).toBe('waypoint');
    expect(target!.targetId).toBe('road-main');
    expect(target!.waypointId).toBe('wp-b');
    expect(target!.point).toEqual({ u: 0.5, v: 0.5 });
  });

  it('snaps to the closest interpolated point on a routed road polyline for T/Y junctions', () => {
    const { structures, routes } = makeStructures();
    const target = findSnapTarget(structures, routes, 350, 506, projector);
    expect(target).not.toBeNull();
    expect(target!.kind).toBe('road');
    expect(target!.targetId).toBe('road-main');
    expect(target!.point.u).toBeCloseTo(0.35, 5);
    expect(target!.point.v).toBeCloseTo(0.5, 5);
  });

  it('respects exclude.roadId and exclude.waypointId', () => {
    const { structures, routes } = makeStructures();
    expect(findSnapTarget(structures, routes, 350, 504, projector, { roadId: 'road-main' })).toBeNull();
    // Excluding only waypointId skips that waypoint while still allowing another waypoint on the same road.
    expect(
      findSnapTarget(structures, routes, 502, 500, projector, { roadId: 'road-main', waypointId: 'wp-b' }),
    ).toBeNull();
  });

  it('ignores hidden roads and points outside the 14px snap radius', () => {
    const { structures, routes } = makeStructures();
    expect(findSnapTarget(structures, routes, 800, 200, projector)).toBeNull();
    expect(findSnapTarget(structures, routes, 350, 520, projector)).toBeNull();
  });

  it('snaps every non-edge road endpoint in the bundled default regional map to a town or shared junction', () => {
    const { towns, roads } = DEFAULT_REGION_STRUCTURES;
    for (const road of roads) {
      for (const wp of [road.waypoints[0], road.waypoints[road.waypoints.length - 1]]) {
        const onEdge = wp.u < 0.01 || wp.u > 0.99 || wp.v < 0.01 || wp.v > 0.99;
        if (onEdge) continue;
        const onTown = towns.some((t) => Math.hypot(t.u - wp.u, t.v - wp.v) < 1e-6);
        const onOtherRoad = roads.some(
          (other) => other.id !== road.id && other.waypoints.some((ow) => Math.hypot(ow.u - wp.u, ow.v - wp.v) < 1e-6),
        );
        expect(onTown || onOtherRoad, `${road.name} endpoint (${wp.u}, ${wp.v}) should snap to a town or junction`).toBe(
          true,
        );
      }
    }
  });
});

describe('snapPointOnRegionDem', () => {
  it('snaps a cliffside click beside a lake onto the flat lakeshore bench', () => {
    const width = 64;
    const height = 64;
    const dxMeters = 100;
    const elevation = new Float32Array(width * height);
    const isOcean = new Uint8Array(width * height);
    const lakeDepthM = new Float32Array(width * height);
    const drainageAreaKm2 = new Float32Array(width * height).fill(1);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (y < 28 && x >= 24 && x <= 40) {
          lakeDepthM[i] = 12;
          elevation[i] = 180;
        } else if (x < 30 && y >= 28) {
          // Steep cliff west of the lake outlet.
          elevation[i] = 200 + (30 - x) * 55;
        } else {
          // Flat lakeshore meadow east of x=30.
          elevation[i] = 200;
        }
      }
    }
    const dem = {
      width,
      height,
      dxMeters,
      domainWidthKm: (width * dxMeters) / 1000,
      elevation,
      isOcean,
      lakeDepthM,
      drainageAreaKm2,
    };
    const res = snapPointOnRegionDem(dem, { u: 27.5 / width, v: 30.5 / height }, 800, 130);
    expect(res.shifted).toBe(true);
    expect(res.waterKind).toBe('lake');
    const sx = Math.floor(res.point.u * width);
    const sy = Math.floor(res.point.v * height);
    expect(sx).toBeGreaterThanOrEqual(30);
    expect(lakeDepthM[sy * width + sx]).toBe(0);
  });

  it('skips snapping on narrow town-scale DEMs (< 6 km wide)', () => {
    const width = 32;
    const height = 32;
    const dem = {
      width,
      height,
      dxMeters: 80,
      domainWidthKm: 2.4,
      elevation: new Float32Array(width * height).fill(50),
      isOcean: new Uint8Array(width * height),
      drainageAreaKm2: new Float32Array(width * height).fill(1),
    };
    const pt = { u: 0.42, v: 0.51 };
    const res = snapPointOnRegionDem(dem, pt, 800, 130);
    expect(res.shifted).toBe(false);
    expect(res.point).toEqual(pt);
  });
});
