import { describe, expect, it } from 'vitest';
import {
  erodeCompound,
  erodeToponym,
  generatePOIName,
  generateRealmTitle,
  generateSettlementEtymology,
  type SettlementTemplate,
  type TerrainKind,
} from '../src/utils/fantasyNames';
import {
  poiCategoryForSettlement,
  sampleRegionDemEnvironment,
  sampleWorldGridEnvironment,
} from '../src/utils/siteNameEnvironment';
import { BiomeType } from '../src/core/biomes';
import type { MountainDEMData } from '../src/terrain/mountainBaseDEM';

function makeMockDem(overrides: Partial<MountainDEMData> = {}): MountainDEMData {
  const width = 32;
  const height = 32;
  const n = width * height;
  return {
    width,
    height,
    domainWidthKm: 32,
    domainHeightKm: 32,
    dxMeters: 1000,
    dyMeters: 1000,
    minElevationM: 0,
    maxElevationM: 1200,
    elevation: new Float32Array(n).fill(150),
    normalizedElevation: new Float32Array(n).fill(0.2),
    slopeDeg: new Float32Array(n).fill(3),
    aspectDeg: new Float32Array(n),
    normals: new Float32Array(n * 3),
    hillshade: new Float32Array(n),
    ambientOcclusion: new Float32Array(n),
    curvature: new Float32Array(n),
    tpi: new Float32Array(n),
    flowAccumulation: new Float32Array(n),
    drainageAreaKm2: new Float32Array(n),
    rainfallWeightedAreaKm2: new Float32Array(n),
    runoffDepthMmYr: new Float32Array(n),
    dischargeM3s: new Float32Array(n),
    strahlerOrder: new Uint8Array(n),
    riverCenterlineMask: new Uint8Array(n),
    isRiverChannel: new Uint8Array(n),
    waterDepthM: new Float32Array(n),
    flowDirection: new Int8Array(n),
    erosionDepthM: new Float32Array(n),
    precipitationMmYr: new Float32Array(n).fill(800),
    solarInsolation: new Float32Array(n),
    temperatureC: new Float32Array(n).fill(11),
    biomeType: new Uint8Array(n),
    isOcean: new Uint8Array(n),
    lakeDepthM: new Float32Array(n),
    ...overrides,
  } as MountainDEMData;
}

describe('diachronic phonetic erosion', () => {
  it('shortens compound toponyms over time while keeping them pronounceable', () => {
    const cases: readonly [string, string][] = [
      ['Willow', 'mere'],
      ['Reed', 'holme'],
      ['Thistle', 'ford'],
      ['Brine', 'wick'],
      ['Moss', 'barrow'],
      ['Hollow', 'meet'],
      ['Stone', 'bridge'],
      ['Drift', 'mouth'],
      ['Bramble', 'stead'],
      ['Alder', 'ford'],
    ];

    for (const [spec, gen] of cases) {
      const proto = erodeCompound(spec, gen, 0, 42);
      const pass1 = erodeCompound(spec, gen, 1, 42);
      const pass2 = erodeCompound(spec, gen, 2, 42);
      const pass3 = erodeCompound(spec, gen, 3, 42);

      expect(pass1.length).toBeLessThan(proto.length);
      expect(pass2.length).toBeLessThanOrEqual(pass1.length);
      expect(pass3.length).toBeLessThanOrEqual(pass2.length);
      expect(pass3.length).toBeGreaterThanOrEqual(3);
      for (const word of [pass1, pass2, pass3]) {
        expect(word).toMatch(/^[A-Z][a-z]+$/);
        expect(word).toMatch(/[aeiouy]/i);
        expect(word).not.toMatch(/[bcdfghjklmnpqrstvwxz]{4,}/i);
      }
    }
  });

  it('erodes standalone compound strings with erodeToponym', () => {
    expect(erodeToponym('Willowmere', 1, 7).length).toBeLessThan('Willowmere'.length);
    expect(erodeToponym('Thistleford', 2, 7).length).toBeLessThan('Thistleford'.length);
    expect(erodeToponym('Reedholme', 1, 7).length).toBeLessThan('Reedholme'.length);
    expect(erodeToponym('Reedholme', 0, 7)).toBe('Reedholme');
  });
});

describe('settlement name diversification', () => {
  it('produces a balanced mix across all five structural templates without WordWord spam', () => {
    const counts: Record<SettlementTemplate, number> = {
      'eroded-compound': 0,
      compound: 0,
      simplex: 0,
      'two-word': 0,
      substrate: 0,
    };

    const total = 250;
    for (let i = 0; i < total; i++) {
      const info = generateSettlementEtymology('town', 1000 + i * 31);
      counts[info.template]++;
      expect(info.name.length).toBeGreaterThanOrEqual(3);
    }

    // Transparent WordWord compounds should stay well below half of all names
    expect(counts.compound / total).toBeLessThan(0.35);
    expect(counts['eroded-compound'] / total).toBeGreaterThan(0.18);
    expect(counts.simplex / total).toBeGreaterThan(0.10);
    expect(counts['two-word'] / total).toBeGreaterThan(0.08);
    expect(counts.substrate / total).toBeGreaterThan(0.04);
  });

  it('is deterministic for a given seed and environment', () => {
    const env = { terrains: ['coastal', 'marsh'] as TerrainKind[], climate: 'temperate' as const };
    expect(generatePOIName('town', 98765, env)).toBe(generatePOIName('town', 98765, env));
    expect(generateRealmTitle(12345)).toEqual(generateRealmTitle(12345));
  });

  it('avoids exact duplicates and repeated leading stems when existingNames is supplied', () => {
    const existing: string[] = [];
    for (let i = 0; i < 20; i++) {
      const name = generatePOIName('village', 500 + i, {
        terrains: ['river'],
        existingNames: existing,
      });
      expect(existing.map((n) => n.toLowerCase())).not.toContain(name.toLowerCase());
      existing.push(name);
    }
  });

  it('avoids awkward clipped consonant endings across a large sample', () => {
    const terrains: TerrainKind[] = ['coastal', 'river', 'lake', 'marsh', 'forest', 'highland', 'valley', 'heath', 'arid', 'plains'];
    for (let i = 0; i < 400; i++) {
      const terrain = terrains[i % terrains.length];
      const name = generatePOIName('town', 5000 + i * 73, { terrains: [terrain] });
      expect(name).not.toMatch(/(hf|fh|yw|dst|bw|dw|fw|gw|hw|kw|lw|mw|nw|pw|rw|sw|tw)$/i);
      expect(name.length).toBeGreaterThanOrEqual(3);
    }
  });

  it('reflects local terrain in generated names', () => {
    const coastalNames = Array.from({ length: 40 }, (_, i) =>
      generatePOIName('town', 2000 + i * 17, { terrains: ['coastal'], age: 'young' }),
    );
    const aridNames = Array.from({ length: 40 }, (_, i) =>
      generatePOIName('town', 2000 + i * 17, { terrains: ['arid'], age: 'young' }),
    );
    expect(coastalNames).not.toEqual(aridNames);
    expect(coastalNames.some((n) => /port|haven|bay|ness|salt|silt|brine|tern|reach|cove|wick|quay/i.test(n))).toBe(true);
    expect(aridNames.some((n) => /mesa|well|ochre|sand|dry|shale|wadi|khor|qasr|pass/i.test(n))).toBe(true);
  });
});

describe('site environment sampling', () => {
  it('detects coastal, river, highland, and arid sites from MountainDEMData', () => {
    const coastDem = makeMockDem();
    coastDem.isOcean[16 * 32 + 15] = 1;
    const coastEnv = sampleRegionDemEnvironment(coastDem, { u: 0.5, v: 0.5 });
    expect(coastEnv.terrains?.[0]).toBe('coastal');
    expect(poiCategoryForSettlement('walled-town', coastEnv)).toBe('port');

    const riverDem = makeMockDem();
    riverDem.isRiverChannel[16 * 32 + 16] = 1;
    riverDem.drainageAreaKm2[16 * 32 + 16] = 25;
    riverDem.strahlerOrder[16 * 32 + 16] = 3;
    const riverEnv = sampleRegionDemEnvironment(riverDem, { u: 0.5, v: 0.5 });
    expect(riverEnv.terrains?.[0]).toBe('river');

    const highlandDem = makeMockDem({
      elevation: new Float32Array(32 * 32).fill(1100),
      normalizedElevation: new Float32Array(32 * 32).fill(0.85),
      slopeDeg: new Float32Array(32 * 32).fill(22),
      temperatureC: new Float32Array(32 * 32).fill(2),
    });
    const highlandEnv = sampleRegionDemEnvironment(highlandDem, { u: 0.5, v: 0.5 });
    expect(highlandEnv.terrains).toContain('highland');
    expect(highlandEnv.climate).toBe('cold');

    const aridDem = makeMockDem({
      precipitationMmYr: new Float32Array(32 * 32).fill(180),
      temperatureC: new Float32Array(32 * 32).fill(24),
    });
    const aridEnv = sampleRegionDemEnvironment(aridDem, { u: 0.5, v: 0.5 });
    expect(aridEnv.terrains).toContain('arid');
    expect(aridEnv.climate).toBe('warm');
  });

  it('detects coastal, river, and biome terrain from a world generation grid', () => {
    const width = 16;
    const height = 16;
    const n = width * height;
    const elevation = new Float32Array(n).fill(0.5);
    elevation[8 * width + 7] = 0.3; // below seaLevel -> coastal
    const temperature = new Float32Array(n).fill(14);
    const riverFlux = new Float32Array(n).fill(0);
    const biomes = new Uint8Array(n).fill(BiomeType.TEMPERATE_DECIDUOUS);

    const env = sampleWorldGridEnvironment(
      { width, height, seaLevel: 0.38, elevation, temperature, riverFlux, biomes },
      8,
      8,
    );
    expect(env.terrains).toContain('coastal');
    expect(env.terrains).toContain('forest');
  });
});
