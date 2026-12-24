/**
 * Default settlements, roads, and Mike Schley cartographic road/town styling
 * bundled with the default regional heightmap (`default-region-dem.tif`).
 */
import type { MapStructures, RoadStyle, RoutingSettings, TownStyle } from "./types";
import { STRUCTURES_STORAGE_KEY, type StoredStructures } from "./structureStore";

export const DEFAULT_HEIGHTMAP_SOURCE_NAME = "default-region-dem.tif";

export const DEFAULT_REGION_ROUTING: RoutingSettings = {
  maxGradePct: 12,
  slopeAvoidance: 1.2,
  bridgeReluctanceKm: 0.6,
  allowFords: true,
  forestAvoidance: 1,
  maxBridgeLengthM: 300,
  typicalBridgeLengthM: 150,
  straightness: 0.74,
  minLegLengthM: 200,
};

export const DEFAULT_REGION_ROAD_STYLE: RoadStyle = {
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
        { id: "wp_mvm9b2jm_n7zgn", u: 0.25229717937760954, v: 0.22544842832002335 },
        { id: "wp_mvm9cvjd_lcdvp", u: 0.28486618382410345, v: 0.21429047128624606 },
        { id: "wp_mvm9b3fz_v5wik", u: 0.17740897413080078, v: 0.4452494226193456 },
        { id: "wp_mvm9b5uo_lep88", u: 0.2446250264268641, v: 0.5673625819078207 },
        { id: "wp_mxxqznmh_xndd4", u: 0.34133195511419495, v: 0.5566335907188558 },
        { id: "wp_mvm9brt0_x8jub", u: 0.3610436732248615, v: 0.5650071679073938 },
        { id: "wp_mvm9co0l_z8fei", u: 0.3290957958601617, v: 0.7059916245610619 },
      ],
      visible: true,
    },
    {
      id: "road_mvm9d7fd_lnvq1",
      name: "Highvale Road",
      kind: "highway",
      waypoints: [
        { id: "wp_mvm9dcjj_jiifm", u: 0.28464507755147644, v: 0.2142979302349612 },
        { id: "wp_mvm9ih2e_yw1r3", u: 0.7360675367166974, v: 0.16007326788439136 },
      ],
      visible: true,
    },
    {
      id: "road_mvm9huec_zcidb",
      name: "Saltway",
      kind: "highway",
      waypoints: [
        { id: "wp_mvm9hwe4_ij214", u: 0.6977604031115956, v: 0.0009756132570192737 },
        { id: "wp_mvm9i2nc_bourp", u: 0.8062203676302473, v: 0.21698026069053825 },
      ],
      visible: true,
    },
    {
      id: "road_mvmafxq6_3wkh5",
      name: "Coast Road",
      kind: "road",
      waypoints: [
        { id: "wp_mvmafxq7_dnsip", u: 0.8059756974674035, v: 0.21717128797065685 },
        { id: "wp_mvmafxq8_zz5fk", u: 0.662, v: 0.341 },
        { id: "wp_mvmafxq9_2z9ri", u: 0.627, v: 0.417 },
        { id: "wp_mvmafxqa_19r0w", u: 0.616, v: 0.56 },
      ],
      visible: true,
    },
    {
      id: "road_mvmafxqb_yojfl",
      name: "Southshore Road",
      kind: "road",
      waypoints: [
        { id: "wp_mvmafxqc_jooa5", u: 0.616, v: 0.56 },
        { id: "wp_mvmafxqd_lqsaj", u: 0.5, v: 0.77 },
        { id: "wp_mvmafxqe_08xui", u: 0.42, v: 0.83 },
        { id: "wp_mvmafxqf_6d39z", u: 0.32808848295217696, v: 0.7086701488177671 },
      ],
      visible: true,
    },
    {
      id: "road_mvmafxqg_zzzg4",
      name: "Hollow Track",
      kind: "track",
      waypoints: [
        { id: "wp_mvmafxqh_zdmen", u: 0.3613, v: 0.5639 },
        { id: "wp_mvmafxqi_2khvd", u: 0.48, v: 0.47 },
        { id: "wp_mvmafxqj_gaj8g", u: 0.616, v: 0.56 },
      ],
      visible: true,
    },
    {
      id: "road_mvmafxqk_xbeny",
      name: "Gullsbarrow Road",
      kind: "road",
      waypoints: [
        { id: "wp_mvmafxql_jqwx4", u: 0.7109, v: 0.0834 },
        { id: "wp_mvmafxqm_hh534", u: 0.88, v: 0.08 },
      ],
      visible: true,
    },
    {
      id: "road_mvmafxqn_4tfjg",
      name: "Reedholme Lane",
      kind: "track",
      waypoints: [
        { id: "wp_mvmafxqo_vq4k7", u: 0.4204, v: 0.2462 },
        { id: "wp_mvmafxqp_bn7xj", u: 0.415, v: 0.205 },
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
        { id: "wp_mvmafxqu_m75wb", u: 0.4195434898800406, v: 0.8301763052645598 },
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
    { id: "town_mvm96q9q_0399f", name: "Merrowcove", u: 0.32808848295217696, v: 0.7086701488177671, iconId: "settlement:walled-town", seed: 154856214, size: 29.7, labelPosition: "below", showLabel: true },
    { id: "town_mvm96z8t_e1qta", name: "Duskwater", u: 0.24661497878360145, v: 0.5662628437309615, iconId: "settlement:walled-town", seed: 772533193, size: 29.7, labelPosition: "below", showLabel: true },
    { id: "town_mvm9apeg_so2tz", name: "Kelderhold", u: 0.26452447679959057, v: 0.22016185262660487, iconId: "settlement:walled-town", seed: 831093246, size: 30, labelPosition: "below", showLabel: true },
    { id: "town_mvm9lwig_l7e7v", name: "Caer Valdrin", u: 0.6064698033908484, v: 0.22560195734796523, iconId: "settlement:castle", seed: 325561473, size: 29.7, labelPosition: "below", showLabel: true },
    { id: "town_mvm9o3v7_gl4hu", name: "Silthaven", u: 0.18110187709355732, v: 0.44435237751159096, iconId: "settlement:city", seed: 848274744, size: 35, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpp_ujzde", name: "Garrow's Rest", u: 0.1594, v: 0.285, iconId: "settlement:village", seed: 881836554, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpq_8gxd6", name: "Thistleford", u: 0.2941, v: 0.3214, iconId: "settlement:village", seed: 230530420, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpr_cf10e", name: "Flintdelve", u: 0.29, v: 0.12, iconId: "settlement:hamlet", seed: 258409930, size: 14.5, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxps_f91dh", name: "Reedholme", u: 0.415, v: 0.205, iconId: "settlement:village", seed: 1017316376, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpt_odzdo", name: "Pikewater", u: 0.5288, v: 0.2115, iconId: "settlement:hamlet", seed: 50017773, size: 14.5, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpu_9is0j", name: "Otterbridge", u: 0.7028, v: 0.1844, iconId: "settlement:village", seed: 580557052, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpv_ht9lg", name: "Gullsbarrow", u: 0.88, v: 0.08, iconId: "settlement:hamlet", seed: 624488421, size: 14.5, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpw_mxg9e", name: "Brinewick", u: 0.662, v: 0.341, iconId: "settlement:village", seed: 605985841, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpx_dn581", name: "Driftmouth", u: 0.627, v: 0.417, iconId: "settlement:hamlet", seed: 834543047, size: 14.5, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpy_u33xt", name: "Tern's Landing", u: 0.616, v: 0.56, iconId: "settlement:village", seed: 266746014, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxpz_lpft7", name: "Hollowmeet", u: 0.48, v: 0.47, iconId: "settlement:hamlet", seed: 531627138, size: 14.5, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxq0_v2seh", name: "Crowcross", u: 0.3613, v: 0.5639, iconId: "settlement:village", seed: 549683696, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxq1_0kvj5", name: "Willowmere", u: 0.3313, v: 0.6403, iconId: "settlement:hamlet", seed: 452795163, size: 14.5, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxq2_ce9uv", name: "Shellmire", u: 0.5, v: 0.77, iconId: "settlement:village", seed: 746567716, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxq3_w53ef", name: "Crookwater", u: 0.42, v: 0.83, iconId: "settlement:village", seed: 1014343606, size: 19.1, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxq4_r4edt", name: "Farlight", u: 0.356, v: 0.88, iconId: "settlement:hamlet", seed: 694849313, size: 14.5, labelPosition: "below", showLabel: true },
    { id: "town_mvmafxq5_2sywb", name: "Mossbarrow", u: 0.1, v: 0.49, iconId: "settlement:hamlet", seed: 1010013710, size: 14.5, labelPosition: "below", showLabel: true },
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
