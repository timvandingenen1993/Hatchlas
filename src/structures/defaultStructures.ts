/**
 * Default settlements, roads, and Mike Schley cartographic road/town styling
 * bundled with the default regional heightmap (`default-region-dem.tif`).
 */
import { DEFAULT_ROAD_STYLE, type MapStructures, type RoadStyle, type RoutingSettings, type TownStyle } from "./types";
import { STRUCTURES_STORAGE_KEY, type StoredStructures } from "./structureStore";

export const DEFAULT_HEIGHTMAP_SOURCE_NAME = "default-region-dem.tif";

export const DEFAULT_REGION_ROUTING: RoutingSettings = {
  maxGradePct: 12,
  slopeAvoidance: 1.4,
  ridgeAvoidance: 1.4,
  bridgeReluctanceKm: 0.6,
  allowFords: true,
  forestAvoidance: 1,
  maxBridgeLengthM: 300,
  typicalBridgeLengthM: 150,
  straightness: 0.62,
  minLegLengthM: 200,
  shareCorridors: true,
};

export const DEFAULT_REGION_ROAD_STYLE: RoadStyle = DEFAULT_ROAD_STYLE;

export const DEFAULT_REGION_TOWN_STYLE: TownStyle = {
  symbol: "dot",
  iconHaloColor: "#ffffff",
  iconHaloWidth: 2,
  iconHaloBlur: 0,
  iconHaloOpacity: 1,
  dotOutlineWidth: 2.3,
  dotScale: 1.4,
  font: "serif",
  bold: true,
  textColor: "#241b13",
  haloColor: "#f6eedb",
  haloWidth: 0.5,
  haloOpacity: 0.7,
  labelScale: 1.35,
  subtitleScale: 0.72,
  letterSpacing: 0.03,
  uppercase: false,
  subtitleItalic: true,
};

export const DEFAULT_REGION_STRUCTURES: MapStructures = {
  roads: [
    {
      id: "road_mvm9b0q8_ew1po",
      name: "Kingsmarch Way",
      kind: "highway",
      waypoints: [
        { id: "wp_mvm9b0q8_q31bs", u: 0.001306707839857593, v: 0.34151057678269636 },
        { id: "wp_garrows_rest", u: 0.1594, v: 0.285 },
        { id: "wp_mvm9b2jm_n7zgn", u: 0.26452447679959057, v: 0.22016185262660487 },
        { id: "wp_mvm9b3fz_v5wik", u: 0.18110187709355732, v: 0.44435237751159096 },
        { id: "wp_mvm9b5uo_lep88", u: 0.24661497878360145, v: 0.5662628437309615 },
        { id: "wp_mvm9brt0_x8jub", u: 0.3613, v: 0.5639 },
        { id: "wp_willowmere", u: 0.3313, v: 0.6403 },
        { id: "wp_mvm9co0l_z8fei", u: 0.32808848295217696, v: 0.7086701488177671 },
      ],
      visible: true,
    },
    {
      id: "road_mvm9d7fd_lnvq1",
      name: "Highvale Road",
      kind: "highway",
      waypoints: [
        { id: "wp_mvm9dcjj_jiifm", u: 0.2945486324040334, v: 0.21653739335595623 },
        { id: "wp_my4792j7_f931g", u: 0.41893939393939394, v: 0.203857421875 },
        { id: "wp_pikewater", u: 0.5288, v: 0.2115 },
        { id: "wp_caer_valdrin", u: 0.6064698033908484, v: 0.22560195734796523 },
        { id: "wp_mvm9ih2e_yw1r3", u: 0.8059756974674035, v: 0.21717128797065685 },
      ],
      visible: true,
    },
    {
      id: "road_mvm9huec_zcidb",
      name: "Saltway",
      kind: "highway",
      waypoints: [
        { id: "wp_mvm9hwe4_ij214", u: 0.6977604031115956, v: 0.0009756132570192737 },
        { id: "wp_otterbridge", u: 0.7028, v: 0.1844 },
        { id: "wp_mvm9i2nc_bourp", u: 0.661088591688742, v: 0.25880753974266024 },
      ],
      visible: true,
    },
    {
      id: "road_mvmafxq6_3wkh5",
      name: "Coast Road",
      kind: "road",
      waypoints: [
        { id: "wp_mvmafxq7_dnsip", u: 0.661088591688742, v: 0.25880753974266024 },
        { id: "wp_mvmafxq8_zz5fk", u: 0.662, v: 0.341 },
        { id: "wp_mvmafxq9_2z9ri", u: 0.627, v: 0.417 },
        { id: "wp_mvmafxqa_19r0w", u: 0.6209387320758261, v: 0.4883863991377793 },
      ],
      visible: true,
    },
    {
      id: "road_mvmafxqk_xbeny",
      name: "Vaelen Road",
      kind: "road",
      waypoints: [
        { id: "wp_mvmafxql_jqwx4", u: 0.8059756974674035, v: 0.21717128797065685 },
        { id: "wp_mvmafxqm_hh534", u: 0.88, v: 0.08 },
      ],
      visible: true,
    },
    {
      id: "road_mvmafxqg_zzzg4",
      name: "Tor Track",
      kind: "track",
      waypoints: [
        { id: "wp_mvmafxqh_zdmen", u: 0.3613, v: 0.5639 },
        { id: "wp_mvmafxqi_2khvd", u: 0.48, v: 0.47 },
        { id: "wp_mvmafxqj_gaj8g", u: 0.6209387320758261, v: 0.4883863991377793 },
      ],
      visible: true,
    },
    {
      id: "road_mvmafxqq_8b7tf",
      name: "Delvers' Track",
      kind: "track",
      waypoints: [
        { id: "wp_mvmafxqr_q7xkw", u: 0.26452447679959057, v: 0.22016185262660487 },
        { id: "wp_mvmafxqs_o886v", u: 0.29, v: 0.12 },
      ],
      visible: true,
    },
    {
      id: "road_mvmafxqt_ompzo",
      name: "Lighthouse Track",
      kind: "track",
      waypoints: [
        { id: "wp_mvmafxqu_m75wb", u: 0.3945292419448156, v: 0.8387425649805644 },
        { id: "wp_mvmafxqv_br4qm", u: 0.356, v: 0.88 },
      ],
      visible: true,
    },
    {
      id: "road_mvmafxqw_w2wxf",
      name: "Moss Track",
      kind: "track",
      waypoints: [
        { id: "wp_mvmafxqx_ogo4m", u: 0.18110187709355732, v: 0.44435237751159096 },
        { id: "wp_mvmafxqy_vn4a4", u: 0.1, v: 0.49 },
      ],
      visible: true,
    },
  ],
  towns: [
    { id: "town_mvm95db9_vj44o", name: "Saltreach", u: 0.8059756974674035, v: 0.21717128797065685, iconId: "settlement:walled-town", seed: 220637738, size: 29.7, labelPosition: "below", showLabel: true },
    { id: "town_mvm96q9q_0399f", name: "Port Merrow", u: 0.32808848295217696, v: 0.7086701488177671, iconId: "settlement:walled-town", seed: 154856214, size: 29.7, labelPosition: "below", showLabel: true },
    { id: "town_mvm96z8t_e1qta", name: "Oster", u: 0.24661497878360145, v: 0.5662628437309615, iconId: "settlement:walled-town", seed: 772533193, size: 29.7, labelPosition: "below", showLabel: true },
    { id: "town_mvm9apeg_so2tz", name: "Kelderhold", u: 0.2628787878787879, v: 0.219482421875, iconId: "settlement:walled-town", seed: 831093246, size: 30, labelPosition: "below", showLabel: true },
    { id: "town_mvm9lwig_l7e7v", name: "Caer Valdrin", u: 0.6064698033908484, v: 0.22560195734796523, iconId: "settlement:castle", seed: 325561473, size: 29.7, labelPosition: "below", showLabel: true },
    { id: "town_mvm9o3v7_gl4hu", name: "Silthaven", u: 0.18110187709355732, v: 0.44435237751159096, iconId: "settlement:city", seed: 848274744, size: 35, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpp_ujzde", name: "Garrow's Rest", u: 0.1594, v: 0.285, iconId: "settlement:village", seed: 881836554, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpq_8gxd6", name: "Tisford", u: 0.2941, v: 0.3214, iconId: "settlement:village", seed: 230530420, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpr_cf10e", name: "Flintdelve", u: 0.29, v: 0.12, iconId: "settlement:hamlet", seed: 258409930, size: 14.5, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxps_f91dh", name: "Redham", u: 0.41893939393939394, v: 0.203857421875, iconId: "settlement:village", seed: 1017316376, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpt_odzdo", name: "Old Pike", u: 0.5288, v: 0.2115, iconId: "settlement:hamlet", seed: 50017773, size: 14.5, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpu_9is0j", name: "Otridge", u: 0.7028, v: 0.1844, iconId: "settlement:village", seed: 580557052, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpv_ht9lg", name: "Vaelen", u: 0.88, v: 0.08, iconId: "settlement:hamlet", seed: 624488421, size: 14.5, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpw_mxg9e", name: "Brinick", u: 0.662, v: 0.341, iconId: "settlement:village", seed: 605985841, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpx_dn581", name: "Aber Solen", u: 0.627, v: 0.417, iconId: "settlement:hamlet", seed: 834543047, size: 14.5, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpy_u33xt", name: "Tern's Landing", u: 0.6209387320758261, v: 0.4883863991377793, iconId: "settlement:village", seed: 266746014, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpz_lpft7", name: "High Tor", u: 0.48, v: 0.47, iconId: "settlement:hamlet", seed: 531627138, size: 14.5, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxq0_v2seh", name: "Keld", u: 0.3613, v: 0.5639, iconId: "settlement:village", seed: 549683696, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxq1_0kvj5", name: "Wilmer", u: 0.3313, v: 0.6403, iconId: "settlement:hamlet", seed: 452795163, size: 14.5, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxq2_ce9uv", name: "St. Wren", u: 0.5, v: 0.77, iconId: "settlement:village", seed: 746567716, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxq3_w53ef", name: "Bram", u: 0.42853535353535355, v: 0.827880859375, iconId: "settlement:village", seed: 1014343606, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxq4_r4edt", name: "Farlight", u: 0.356, v: 0.88, iconId: "settlement:hamlet", seed: 694849313, size: 14.5, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxq5_2sywb", name: "Mosber", u: 0.1, v: 0.49, iconId: "settlement:hamlet", seed: 1010013710, size: 14.5, labelPosition: "below", showLabel: true },
  ],
};

function cloneDefaultStructures(): MapStructures {
  return {
    roads: DEFAULT_REGION_STRUCTURES.roads.map((road) => ({
      ...road,
      waypoints: road.waypoints.map((wp) => ({ ...wp })),
    })),
    towns: DEFAULT_REGION_STRUCTURES.towns.map((town) => ({ ...town })),
  };
}

/**
 * Applies the bundled default regional map's roads, towns, and Mike Schley
 * dot/road styles when browser storage has not been customized yet, or seeds
 * the default map layout if no structures exist for `default-region-dem.tif`.
 */
export function withDefaultRegionStructures(stored: StoredStructures): StoredStructures {
  let hasSavedStorage = false;
  try {
    hasSavedStorage = window.localStorage.getItem(STRUCTURES_STORAGE_KEY) !== null;
  } catch {
    hasSavedStorage = false;
  }
  const maps = { ...stored.maps };
  if (!maps[DEFAULT_HEIGHTMAP_SOURCE_NAME]) {
    maps[DEFAULT_HEIGHTMAP_SOURCE_NAME] = cloneDefaultStructures();
  }
  if (!hasSavedStorage) {
    return {
      version: 1,
      maps,
      routing: { ...DEFAULT_REGION_ROUTING },
      roadStyle: {
        ...DEFAULT_REGION_ROAD_STYLE,
        byKind: DEFAULT_REGION_ROAD_STYLE.byKind
          ? {
              track: { ...DEFAULT_REGION_ROAD_STYLE.byKind.track },
              road: { ...DEFAULT_REGION_ROAD_STYLE.byKind.road },
              highway: { ...DEFAULT_REGION_ROAD_STYLE.byKind.highway },
            }
          : undefined,
      },
      townStyle: { ...DEFAULT_REGION_TOWN_STYLE },
    };
  }
  return { ...stored, maps };
}
