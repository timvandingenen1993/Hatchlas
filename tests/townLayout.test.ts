import { describe, expect, it } from "vitest";
import { layoutTown, usualTown, type TownLayoutRequest } from "../src/townmap/townLayout";
import { refineTownTerrain, regionDrainage, snapSettlementSite, type RegionGrid } from "../src/townmap/townTerrain";
import { STONE } from "../src/townmap/townPen";
import type { Point } from "../src/townmap/townGeometry";

interface SyntheticTerrainOptions {
  sizeM?: number;
  cellM?: number;
  waterAt?: (x: number, y: number) => 0 | 1 | 2 | 3;
  elevationAt?: (x: number, y: number) => number;
}

function makeTerrain(options: SyntheticTerrainOptions = {}): TownLayoutRequest["terrain"] {
  const sizeM = options.sizeM ?? 2000;
  const cellM = options.cellM ?? 10;
  const width = Math.floor(sizeM / cellM) + 1;
  const height = width;
  const elevation = new Float32Array(width * height);
  const water = new Uint8Array(width * height);
  for (let y = 0, k = 0; y < height; y++) {
    const ym = y * cellM;
    for (let x = 0; x < width; x++, k++) {
      const xm = x * cellM;
      elevation[k] = options.elevationAt ? options.elevationAt(xm, ym) : 20;
      water[k] = options.waterAt ? options.waterAt(xm, ym) : 0;
    }
  }
  return { x0: 0, y0: 0, cellM, width, height, elevation, water };
}

function makeRequest(
  kind: TownLayoutRequest["kind"],
  terrain: TownLayoutRequest["terrain"],
  overrides: Partial<TownLayoutRequest> = {},
): TownLayoutRequest {
  const mapSizeM = (terrain.width - 1) * terrain.cellM;
  return {
    ...usualTown(kind),
    seed: 831093246,
    name: "Testtown",
    mapSizeM,
    centre: [mapSizeM / 2, mapSizeM / 2],
    terrain,
    roads: [
      { kind: "highway", points: [[0, mapSizeM / 2], [mapSizeM, mapSizeM / 2]] as Point[] },
      { kind: "road", points: [[mapSizeM / 2, 0], [mapSizeM / 2, mapSizeM]] as Point[] },
    ],
    rivers: [],
    ...overrides,
  };
}

describe("townLayout", () => {
  it("builds riverfront quays and piers along a navigable river and respects piers=0", () => {
    // Wide 60m navigable river passing right beside the western edge of town (x in [760, 820]).
    const terrain = makeTerrain({
      sizeM: 2000,
      cellM: 8,
      waterAt: (x) => (x >= 760 && x <= 820 ? 2 : 0),
    });
    const base = makeRequest("walled-town", terrain, { centre: [1000, 1000] });
    const withPiers = layoutTown(base);
    const withoutPiers = layoutTown({ ...base, piers: 0 });

    expect(withPiers.stats.piers).toBeGreaterThan(0);
    expect(withoutPiers.stats.piers).toBe(0);
    expect(withPiers.stats.bridges).toBeGreaterThan(0);
    // Stone riverfront embankment stroke is drawn along navigable banks.
    expect(withPiers.shapes.some((shape) => shape.stroke === STONE && shape.width === 3.4)).toBe(true);
  });

  it("does not place river piers on narrow non-navigable streams", () => {
    // Narrow 12m creek passing through town (x in [894, 906]).
    const terrain = makeTerrain({
      sizeM: 2000,
      cellM: 6,
      waterAt: (x) => (x >= 894 && x <= 906 ? 2 : 0),
    });
    const layout = layoutTown(makeRequest("walled-town", terrain, { centre: [1000, 1000] }));
    expect(layout.stats.piers).toBe(0);
  });

  it("adds modest timber piers to riverside villages on navigable rivers", () => {
    const terrain = makeTerrain({
      sizeM: 1600,
      cellM: 8,
      waterAt: (x) => (x >= 680 && x <= 740 ? 2 : 0),
    });
    const layout = layoutTown(makeRequest("village", terrain, { centre: [820, 800] }));
    expect(layout.stats.piers).toBeGreaterThan(0);
  });

  it("hugs a flat shoreline on coastal towns and spills coastal cottages outside the wall", () => {
    // Curving shoreline trending SE with a mild coastal rise and two diverging eastern highways (Silthaven-like).
    const coastY = (x: number) => (x < 1000 ? 1040 : 1040 + (x - 1000) * 0.45);
    const terrain = makeTerrain({
      sizeM: 2200,
      cellM: 10,
      waterAt: (x, y) => (y >= coastY(x) ? 1 : 0),
      elevationAt: (x, y) => {
        const d = coastY(x) - y;
        if (d <= 0) return 0;
        // Mild coastal slope (14% near the east shore, gentler inland).
        return x > 1050 && d < 140 ? d * 0.14 : 20 + d * 0.01;
      },
    });
    const request = makeRequest("walled-town", terrain, {
      seed: 848274744,
      name: "Silthaven",
      centre: [1050, 860],
      roads: [
        { kind: "highway", points: [[1050, 860], [2200, 440]] },
        { kind: "highway", points: [[1050, 860], [2200, 1080]] },
        { kind: "track", points: [[0, 860], [1050, 860]] },
      ],
    });
    const withOutskirts = layoutTown(request);
    const withoutOutskirts = layoutTown({ ...request, outskirts: 0 });
    const shoreOnlyOutskirts = layoutTown({
      ...request,
      // No roads outside the wall so only coastal cottages can spawn in outskirts.
      roads: [],
    });

    expect(withOutskirts.stats.piers, JSON.stringify(withOutskirts.stats)).toBeGreaterThan(0);
    expect(withoutOutskirts.stats.houses).toBe(0);
    expect(shoreOnlyOutskirts.stats.houses, JSON.stringify(shoreOnlyOutskirts.stats)).toBeGreaterThan(0);
    expect(withOutskirts.stats.houses).toBeGreaterThan(shoreOnlyOutskirts.stats.houses);
    // All three roads (both eastern highways + west track) should get gates and suburbs.
    expect(withOutskirts.stats.gates).toBeGreaterThanOrEqual(3);
    expect(withOutskirts.stats.houses).toBeGreaterThanOrEqual(25);
  });

  it("does not wall or build an unbridged enclave across a wide river", () => {
    // Wide 52m river right beside the town centre (x in [790, 842]), with roads only on the east bank.
    const terrain = makeTerrain({
      sizeM: 2000,
      cellM: 8,
      waterAt: (x) => (x >= 790 && x <= 842 ? 2 : 0),
    });
    const layout = layoutTown(makeRequest("walled-town", terrain, {
      centre: [950, 1000],
      roads: [
        { kind: "highway", points: [[950, 1000], [2000, 1000]] },
        { kind: "road", points: [[950, 0], [950, 2000]] },
      ],
    }));

    expect(layout.stats.piers).toBeGreaterThan(0);
    // Wall curtain fills use "#d3c4a3"; none of their path vertices may sit on the unbridged west bank (x < 785).
    const wallShapes = layout.shapes.filter((shape) => shape.stroke === "#d3c4a3");
    expect(wallShapes.length).toBeGreaterThan(0);
    for (const wall of wallShapes) {
      const xs = [...wall.path.matchAll(/[ML](-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
      expect(xs.every((x) => x >= 785)).toBe(true);
    }
  });

  it("produces dense suburbs outside walled town gates and respects outskirts=0", () => {
    const terrain = makeTerrain({ sizeM: 2200, cellM: 10 });
    const base = makeRequest("walled-town", terrain, { centre: [1100, 1100] });
    const dense = layoutTown(base);
    const sparse = layoutTown({ ...base, outskirts: 0.4 });
    const none = layoutTown({ ...base, outskirts: 0 });

    // In solid "blocks" style, stats.houses counts extramural suburb houses.
    expect(none.stats.houses).toBe(0);
    expect(dense.stats.houses).toBeGreaterThanOrEqual(40);
    expect(dense.stats.houses).toBeGreaterThan(sparse.stats.houses);
  });

  it("treats lakes like ocean for docks, piers, quaysides, and lakeside villages", () => {
    // Large lake along the northern half (y <= 820) with flat lakeside shore south of it.
    const lakeTerrain = makeTerrain({
      sizeM: 2000,
      cellM: 8,
      waterAt: (_x, y) => (y <= 820 ? 3 : 0),
    });
    const walledLakeTown = layoutTown(makeRequest("walled-town", lakeTerrain, {
      centre: [1000, 1020],
      roads: [
        { kind: "highway", points: [[0, 1060], [1000, 1020], [2000, 1060]] },
        { kind: "road", points: [[1000, 1020], [1000, 2000]] },
      ],
    }));
    expect(walledLakeTown.stats.piers).toBeGreaterThan(0);
    // Stone quayside stroke (3.8 m wide) appears along the lake waterfront just like an ocean harbour.
    expect(walledLakeTown.shapes.some((shape) => shape.stroke === STONE && shape.width === 3.8)).toBe(true);

    const lakeVillage = layoutTown(makeRequest("village", lakeTerrain, {
      centre: [1000, 920],
      roads: [{ kind: "road", points: [[0, 1020], [1000, 960], [2000, 1020]] }],
    }));
    expect(lakeVillage.stats.piers).toBeGreaterThan(0);
    expect(lakeVillage.stats.houses).toBeGreaterThanOrEqual(12);
  });

  it("snaps a village off a steep cliff onto a nearby gentle lakeside bench instead of placing zero houses", () => {
    // Lake north of y=680; flat lakeside meadow in y in [680, 980]; steep 65% cliff south of y=1020.
    // The village marker lands right on the steep cliff at (1000, 1180).
    const cliffLakeTerrain = makeTerrain({
      sizeM: 2000,
      cellM: 10,
      waterAt: (_x, y) => (y <= 680 ? 3 : 0),
      elevationAt: (_x, y) => (y <= 1000 ? 40 : 40 + (y - 1000) * 0.65),
    });
    const layout = layoutTown(makeRequest("village", cliffLakeTerrain, {
      name: "Reedholme",
      centre: [1000, 1180],
      roads: [{ kind: "road", points: [[0, 900], [1000, 900], [2000, 900]] }],
    }));
    expect(layout.stats.houses).toBeGreaterThanOrEqual(10);
  });

  it("snaps a region settlement site from a steep cliff beside a lake onto the flat lakeshore and preserves the lake", () => {
    // Synthetic 96x96 region DEM (cellM = 100m, 9.6 km wide) with a large lake basin
    // in the north-central valley and a steep cliff wall on the west flank of its outlet.
    const width = 96;
    const height = 96;
    const cellM = 100;
    const elevation = new Float32Array(width * height);
    const ocean = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        // Gentle north-to-south drainage feeding a deep closed lake depression around (48, 32..50),
        // with a flat outlet bench to the east (x in 52..62, y in 46..56) and a steep cliff to the west (x < 46).
        const dxLake = (x - 48) / 8;
        const dyLake = (y - 38) / 14;
        const r2 = dxLake * dxLake + dyLake * dyLake;
        let z = 300 - y * 0.35;
        // High catchment slopes north of the lake so it accumulates > 6 km2.
        if (y < 24) z += (24 - y) * 14 + Math.abs(x - 48) * 6;
        // Deep lake depression with rim around 280m.
        if (r2 < 1.1) z -= (1.1 - r2) * 55;
        // Steep cliff on the west side south of the lake (where the bad marker sits).
        if (x < 47 && y >= 44 && y <= 62) z += (47 - x) * 48;
        // Flat meadow bench on the south-east shore.
        if (x >= 48 && x <= 62 && y >= 48 && y <= 60) z = Math.max(z, 286);
        elevation[y * width + x] = Math.max(5, z);
      }
    }
    const region: RegionGrid = { elevation, ocean, width, height, cellM };
    const drainage = regionDrainage(region);
    // Confirm the lake was detected on the region DEM.
    let lakeCells = 0;
    for (let i = 0; i < drainage.lakeMask.length; i++) lakeCells += drainage.lakeMask[i];
    expect(lakeCells).toBeGreaterThan(20);

    // Bad marker placed on the steep cliff west of the lake outlet (x=43, y=52).
    const cliffMarker = { u: 43.5 / width, v: 52.5 / height };
    const snapped = snapSettlementSite(region, drainage, cliffMarker, 800, 130);
    const sx = Math.floor(snapped.u * width);
    const sy = Math.floor(snapped.v * height);
    // Snapped site must move off the steep western cliff onto the flat eastern lakeshore bench.
    expect(sx).toBeGreaterThanOrEqual(47);
    expect(drainage.lakeMask[sy * width + sx]).toBe(0);

    // Refined town terrain around the snapped site must preserve the lake surface.
    const refined = refineTownTerrain({
      region,
      centre: cliffMarker,
      km: 2.4,
      size: 256,
      legs: [],
      harbour: { reachM: 800, gapM: 130 },
    });
    expect(refined.lakeDepthM).toBeDefined();
    let fineLakeCells = 0;
    let minFineZ = Infinity;
    for (let i = 0; i < refined.elevation.length; i++) {
      if (refined.lakeDepthM![i] > 0) fineLakeCells++;
      if (Number.isFinite(refined.elevation[i]) && refined.elevation[i] < minFineZ) minFineZ = refined.elevation[i];
    }
    expect(fineLakeCells).toBeGreaterThan(100);
    // Outlet rivers from an upland lake must stay near lake elevation (~280 m), never carving down to sea level.
    expect(minFineZ).toBeGreaterThan(200);
  });

  it("generates cohesive village greens, crossroads, and hamlets with houses and rural landmarks", () => {
    const flatTerrain = makeTerrain({ sizeM: 1800, cellM: 10 });
    const village = layoutTown(makeRequest("village", flatTerrain, {
      seed: 1017316376,
      roads: [{ kind: "road", points: [[0, 900], [1800, 900]] }],
    }));
    const crossroads = layoutTown(makeRequest("village", flatTerrain, {
      seed: 549683696,
      roads: [
        { kind: "highway", points: [[0, 900], [1800, 900]] },
        { kind: "road", points: [[900, 0], [900, 1800]] },
      ],
    }));
    const hamlet = layoutTown(makeRequest("hamlet", flatTerrain, {
      seed: 50017773,
      roads: [{ kind: "track", points: [[0, 900], [1800, 900]] }],
    }));

    expect(village.stats.houses).toBeGreaterThanOrEqual(12);
    expect(crossroads.stats.houses).toBeGreaterThanOrEqual(12);
    expect(hamlet.stats.houses).toBeGreaterThanOrEqual(5);
    expect(village.stats.houses).toBeGreaterThan(hamlet.stats.houses);
  });
});
