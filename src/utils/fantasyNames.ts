/**
 * Linguistically grounded procedural fantasy toponymy for realms, settlements,
 * and points of interest.
 *
 * Draws on historical onomastics (Gelling & Cole micro-topography, Blair & Tent
 * naming typology, Coates/Nübling/Dabouis diachronic phonological erosion):
 *  - Environment-driven lexical pools keyed to local terrain & climate
 *  - Five structural templates (eroded compound, transparent compound, simplex
 *    or deeply reduced root, two-word descriptive/eponymous, cultural substrate)
 *  - Multi-pass phonetic erosion (`erodeToponym` / `erodeCompound`) that models
 *    suffix weakening, pre-cluster vowel shortening, syncope, assimilation,
 *    and apocope so older settlements naturally become shorter and more opaque.
 */
import { FastRandom } from '../core/noise';
import type { POICategory } from '../types/map';

export type TerrainKind =
  | 'coastal'
  | 'river'
  | 'lake'
  | 'marsh'
  | 'forest'
  | 'highland'
  | 'valley'
  | 'heath'
  | 'arid'
  | 'plains';

export type NameAge = 'young' | 'middle' | 'ancient';

export type NameClimate = 'cold' | 'temperate' | 'warm';

export type SettlementTemplate =
  | 'eroded-compound'
  | 'compound'
  | 'simplex'
  | 'two-word'
  | 'substrate';

export interface NameEnvironment {
  /** Salient local terrain types, ordered most prominent first. */
  terrains?: readonly TerrainKind[];
  /** Controls phonetic erosion depth when generating compounds. */
  age?: NameAge;
  /** Broad temperature cue used to bias regional lexicons. */
  climate?: NameClimate;
  /** Existing names on the map to avoid duplicates and repeated stems. */
  existingNames?: readonly string[];
}

export interface GeneratedNameInfo {
  name: string;
  /** Un-eroded proto-compound when the name underwent phonetic erosion. */
  protoForm?: string;
  template: SettlementTemplate;
  age: NameAge;
  terrain: TerrainKind;
}

interface TerrainLexicon {
  specifics: readonly string[];
  generics: readonly string[];
  simplexes: readonly string[];
  twoWordFeatures: readonly string[];
  twoWordModifiers: readonly string[];
  substratePrefixes: readonly string[];
  eponymGenerics: readonly string[];
}

const TERRAIN_LEXICONS: Record<TerrainKind, TerrainLexicon> = {
  coastal: {
    specifics: [
      'Salt', 'Silt', 'Brine', 'Shingle', 'Tern', 'Gull', 'Wrack', 'Kelp',
      'Skerry', 'Drift', 'Tide', 'Oster', 'Merrow', 'Seal', 'Chalk', 'Sand',
      'Shell', 'Storm', 'Whit', 'Grey', 'Spray', 'East', 'West', 'Cliff',
    ],
    generics: [
      'haven', 'reach', 'wick', 'cove', 'mouth', 'bay', 'ness', 'point',
      'watch', 'quay', 'head', 'shore', 'vik', 'by',
    ],
    simplexes: [
      'Ness', 'Voe', 'Skerry', 'Rye', 'Barm', 'Kyle', 'Oster', 'Sands',
      'Wick', 'Cove', 'Bight', 'Shingle', 'Merrow',
    ],
    twoWordFeatures: ['Reach', 'Quay', 'Ness', 'Point', 'Haven', 'Head', 'Cove', 'Bay'],
    twoWordModifiers: ['East', 'West', 'South', 'North', 'Old', 'High', 'White', 'Grey', 'Salt'],
    substratePrefixes: ['Aber', 'Porth', 'Tre', 'Dun'],
    eponymGenerics: ['Landing', 'Quay', 'Point', 'Cove', 'Reach', 'Watch'],
  },
  river: {
    specifics: [
      'Alder', 'Willow', 'Reed', 'Otter', 'Pike', 'Weir', 'Mill', 'Sedge',
      'Gravel', 'Swift', 'Broad', 'Crook', 'Stone', 'Rill', 'Bram', 'Calder',
      'Thistle', 'Rush', 'Ash', 'Deep', 'Clear', 'Ouse', 'Hazel', 'Red',
    ],
    generics: [
      'ford', 'bridge', 'water', 'holme', 'cross', 'weir', 'mouth', 'brook',
      'bourne', 'bank', 'stead', 'ton', 'by', 'ley',
    ],
    simplexes: [
      'Keld', 'Weir', 'Stour', 'Wye', 'Ouse', 'Calder', 'Bram', 'Rill',
      'Aire', 'Tame', 'Lune', 'Esk', 'Alder',
    ],
    twoWordFeatures: ['Ford', 'Weir', 'Bridge', 'Crossing', 'Pike', 'Reach', 'Bend', 'Mill'],
    twoWordModifiers: ['Old', 'Upper', 'Lower', 'Broad', 'High', 'West', 'East', 'Red', 'White'],
    substratePrefixes: ['Aber', 'Caer', 'Tre', 'Llan'],
    eponymGenerics: ['Ford', 'Crossing', 'Weir', 'Bridge', 'Mill', 'Rest'],
  },
  lake: {
    specifics: [
      'Glass', 'Tarn', 'Reed', 'Willow', 'Sedge', 'Heron', 'Loon', 'Still',
      'Clear', 'Silver', 'Loch', 'Silt', 'Mist', 'Alder', 'Pike', 'Swan',
      'Deep', 'Grey', 'Bright', 'Whit',
    ],
    generics: [
      'mere', 'water', 'tarn', 'bank', 'side', 'head', 'holme', 'shore',
      'haven', 'wick', 'by', 'ton',
    ],
    simplexes: [
      'Tarn', 'Mere', 'Llyn', 'Bala', 'Loch', 'Sedge', 'Vane', 'Oster', 'Bram',
    ],
    twoWordFeatures: ['Mere', 'Tarn', 'Water', 'Shore', 'Bank', 'Head', 'Haven'],
    twoWordModifiers: ['Great', 'Little', 'Old', 'Still', 'Clear', 'High', 'North', 'South'],
    substratePrefixes: ['Llyn', 'Aber', 'Caer', 'Tre'],
    eponymGenerics: ['Landing', 'Shore', 'Rest', 'Point', 'Haven'],
  },
  marsh: {
    specifics: [
      'Fen', 'Peat', 'Mire', 'Sedge', 'Rush', 'Moss', 'Alder', 'Bog',
      'Carr', 'Shell', 'Cran', 'Moor', 'Silt', 'Ouse', 'Dusk', 'Black',
      'Rye', 'Flag', 'Mist', 'Reed',
    ],
    generics: [
      'wick', 'holme', 'mire', 'fen', 'ford', 'stead', 'mere', 'barrow',
      'marsh', 'by', 'ham', 'ley',
    ],
    simplexes: [
      'Fen', 'Carr', 'Moss', 'Sedge', 'Mire', 'Rye', 'Peat', 'Ouse', 'Sump', 'Bram',
    ],
    twoWordFeatures: ['Fen', 'Mire', 'Moss', 'Carr', 'Ford', 'Marsh', 'Bank'],
    twoWordModifiers: ['Low', 'Old', 'Black', 'Little', 'East', 'West', 'Grey', 'Deep'],
    substratePrefixes: ['Tre', 'Llan', 'Caer'],
    eponymGenerics: ['Causeway', 'Ford', 'Landing', 'Rest', 'Hollow'],
  },
  forest: {
    specifics: [
      'Oak', 'Ash', 'Yew', 'Linden', 'Bramble', 'Thorn', 'Rowan', 'Birch',
      'Hazel', 'Alder', 'Holly', 'Fern', 'Hart', 'Crow', 'Wren', 'Green',
      'Deep', 'Bark', 'Moss', 'Elm', 'Beech', 'Timber',
    ],
    generics: [
      'hurst', 'shaw', 'wood', 'leigh', 'grove', 'stead', 'holt', 'glade',
      'thorp', 'field', 'barrow', 'ton', 'by',
    ],
    simplexes: [
      'Hurst', 'Shaw', 'Weald', 'Alder', 'Linden', 'Rowan', 'Bram', 'Holt',
      'Thorn', 'Yew', 'Fern', 'Holm',
    ],
    twoWordFeatures: ['Shaw', 'Weald', 'Glade', 'Holt', 'Hurst', 'Wood', 'Grove', 'Cross'],
    twoWordModifiers: ['Old', 'High', 'Green', 'West', 'East', 'Deep', 'North', 'Great'],
    substratePrefixes: ['Llan', 'Tre', 'Caer', 'Coed'],
    eponymGenerics: ['Rest', 'Clearing', 'Cross', 'Stead', 'Hollow'],
  },
  highland: {
    specifics: [
      'Crag', 'Cairn', 'Tor', 'Scree', 'Flint', 'Slate', 'Kelder', 'Iron',
      'Stone', 'Hawk', 'Wind', 'Grey', 'High', 'Red', 'Black', 'Cloud',
      'Brae', 'Ridge', 'Copper', 'Shale', 'Keld', 'Crow',
    ],
    generics: [
      'hold', 'fell', 'scar', 'tor', 'watch', 'crag', 'stead', 'delve',
      'pass', 'crest', 'gate', 'keep', 'barrow', 'by',
    ],
    simplexes: [
      'Tor', 'Crag', 'Scar', 'Cairn', 'Fell', 'Brae', 'Keld', 'Knoll',
      'Tarn', 'Vaelen', 'Dorn', 'Skye', 'Kelder',
    ],
    twoWordFeatures: ['Tor', 'Cairn', 'Scar', 'Pass', 'Crag', 'Fell', 'Ridge', 'Watch'],
    twoWordModifiers: ['High', 'Old', 'Red', 'North', 'Upper', 'Grey', 'Black', 'Cold'],
    substratePrefixes: ['Dun', 'Pen', 'Caer', 'Ben'],
    eponymGenerics: ['Watch', 'Pass', 'Hold', 'Rest', 'Cairn'],
  },
  valley: {
    specifics: [
      'Combe', 'Dell', 'Hollow', 'Glen', 'Green', 'Clover', 'Meadow', 'Brook',
      'Alder', 'Ash', 'Hazel', 'Mill', 'Sheep', 'Broad', 'Long', 'Deep',
      'Cleft', 'Fern', 'Stone', 'Bram',
    ],
    generics: [
      'combe', 'dale', 'dell', 'meet', 'brook', 'ford', 'stead', 'ton',
      'ham', 'by', 'thorp', 'head', 'field',
    ],
    simplexes: [
      'Combe', 'Dell', 'Clough', 'Glen', 'Gill', 'Slade', 'Dene', 'Holm',
      'Dale', 'Bram', 'Lorne',
    ],
    twoWordFeatures: ['Combe', 'Dale', 'Hollow', 'Dene', 'Glen', 'Brook', 'Ford', 'Mill'],
    twoWordModifiers: ['Upper', 'Lower', 'Old', 'Green', 'West', 'East', 'High', 'Little'],
    substratePrefixes: ['Cwm', 'Tre', 'Llan', 'Caer'],
    eponymGenerics: ['Rest', 'Hollow', 'Mill', 'Ford', 'Stead'],
  },
  heath: {
    specifics: [
      'Heather', 'Ling', 'Gorse', 'Whin', 'Peat', 'Barrow', 'Moor', 'Wold',
      'Wind', 'Bleak', 'Grey', 'Hound', 'Crow', 'Flint', 'Bracken', 'Brae',
      'Stone', 'Ash', 'Keld', 'Oster',
    ],
    generics: [
      'moor', 'fell', 'barrow', 'wold', 'scar', 'stead', 'by', 'thorp',
      'cross', 'stone', 'ton', 'hurst',
    ],
    simplexes: [
      'Moor', 'Fell', 'Ling', 'Wold', 'Whin', 'Brae', 'Keld', 'Oster',
      'Gorse', 'Cairn', 'Tarn',
    ],
    twoWordFeatures: ['Moor', 'Barrow', 'Wold', 'Heath', 'Fell', 'Cross', 'Stone', 'Tor'],
    twoWordModifiers: ['High', 'Old', 'West', 'East', 'Grey', 'Cold', 'North', 'Bleak'],
    substratePrefixes: ['Dun', 'Pen', 'Caer', 'Tre'],
    eponymGenerics: ['Stone', 'Cross', 'Rest', 'Watch', 'Barrow'],
  },
  arid: {
    specifics: [
      'Ochre', 'Red', 'Sand', 'Dust', 'Dry', 'Sun', 'Salt', 'Clay',
      'Silt', 'Copper', 'Shale', 'Flint', 'Thorn', 'Sage', 'Mesa', 'Dune',
      'Amber', 'Brass', 'Chalk', 'Stone',
    ],
    generics: [
      'well', 'pass', 'mesa', 'step', 'spring', 'ford', 'watch', 'stone',
      'gate', 'stead', 'reach', 'hold',
    ],
    simplexes: [
      'Mesa', 'Ochre', 'Tufa', 'Silt', 'Khor', 'Wadi', 'Shale', 'Cairn',
      'Dorn', 'Sable', 'Sora',
    ],
    twoWordFeatures: ['Well', 'Mesa', 'Spring', 'Pass', 'Shale', 'Pan', 'Gate', 'Watch'],
    twoWordModifiers: ['Dry', 'Red', 'Old', 'Salt', 'High', 'White', 'East', 'South'],
    substratePrefixes: ['Qasr', 'Dar', 'Ain', 'Khor'],
    eponymGenerics: ['Well', 'Spring', 'Pass', 'Rest', 'Watch'],
  },
  plains: {
    specifics: [
      'Barley', 'Oat', 'Wheat', 'Clover', 'Harrow', 'Wain', 'Mill', 'Sheep',
      'Ox', 'Broad', 'White', 'Green', 'East', 'West', 'North', 'South',
      'Stone', 'Thorn', 'Oak', 'Ash', 'Bram', 'Oster', 'Crow', 'Lark',
    ],
    generics: [
      'ton', 'stead', 'by', 'ham', 'field', 'cross', 'thorp', 'wick',
      'garth', 'ford', 'bourne', 'leigh', 'worth', 'bury',
    ],
    simplexes: [
      'Lea', 'Wold', 'Garth', 'Stead', 'Bram', 'Oster', 'Harrow', 'Lorne',
      'Vaelen', 'Alder', 'Keld', 'Maren',
    ],
    twoWordFeatures: ['Reach', 'Mill', 'Cross', 'Wold', 'Field', 'Garth', 'Stead', 'Green'],
    twoWordModifiers: ['East', 'West', 'North', 'South', 'Old', 'White', 'High', 'Great'],
    substratePrefixes: ['Caer', 'Tre', 'Llan', 'Dun'],
    eponymGenerics: ['Cross', 'Rest', 'Mill', 'Stead', 'Ford', 'Green'],
  },
};

const COLD_SPECIFICS = ['Frost', 'Rime', 'Cold', 'Skal', 'Nord', 'Ice', 'Winter', 'Birch', 'Pine'];
const COLD_GENERICS = ['vik', 'ness', 'by', 'garth', 'fell', 'thorp', 'holm'];
const WARM_SPECIFICS = ['Sun', 'Amber', 'Ochre', 'Clay', 'Silt', 'Reed', 'Copper', 'Sage'];

/** Older-stratum cultural roots (non-English phonology, e.g. Caer Valdrin). */
const SUBSTRATE_ROOTS = [
  'Valdrin', 'Keldor', 'Vaelen', 'Morven', 'Taren', 'Caelen', 'Maelor', 'Esken',
  'Iverna', 'Brevik', 'Solen', 'Thalor', 'Orlen', 'Corven', 'Daren', 'Maren',
  'Soren', 'Alric', 'Varn', 'Caron', 'Oren', 'Branor', 'Elwen', 'Naren',
  'Kaldor', 'Faelen', 'Severn', 'Avel', 'Cador', 'Talen', 'Rhosyn', 'Dervin',
  'Arden', 'Lirien', 'Mervin', 'Galen', 'Tovin', 'Vesper', 'Olen', 'Belor',
];

const FOUNDER_NAMES = [
  'Garrow', 'Tern', 'Bram', 'Oster', 'Keld', 'Alden', 'Corin', 'Maren',
  'Harrow', 'Vane', 'Wren', 'Rowan', 'Cade', 'Dorn', 'Sable', 'Lorne',
  'Abbot', 'Miller', 'Cooper', 'Warden', 'Gareth', 'Orin', 'Tamsin',
];

const SAINT_NAMES = [
  'Wren', 'Alder', 'Brine', 'Jude', 'Maren', 'Oster', 'Bede', 'Cairn',
  'Lorne', 'Tarn', 'Rowan', 'Cael', 'Ives', 'Aidan', 'Bram', 'Hilda',
];

const ELVEN_PARTS_1 = ['Sil', 'Loth', 'Cael', 'Gal', 'Thran', 'Elen', 'Aer', 'Fael', 'Nim', 'Laur', 'Ithil', 'Vael'];
const ELVEN_PARTS_2 = ['anar', 'idor', 'lorien', 'dril', 'rion', 'wen', 'gorn', 'thas', 'vallen', 'rond', 'iel'];

const DWARVEN_PARTS_1 = ['Khaz', 'Thor', 'Dur', 'Baruk', 'Grim', 'Bal', 'Grum', 'Krag', 'Keld', 'Dorn', 'Kaz'];
const DWARVEN_PARTS_2 = ['adum', 'gund', 'drak', 'fang', 'hold', 'delve', 'forge', 'peak', 'mor', 'khil'];

const TITLE_EPITHETS = [
  'The Ancient Realm', 'The Crown of Winds', 'The Sundered Lands', 'The Eternal Coast',
  'The Forgotten Marches', 'The Dragon Dominion', 'The Sylvan Expanse', 'The Frostpeak Dominion',
  'The Radiant Sovereignty', 'The Iron Confederacy', 'The Shrouded Reaches', 'The Whispering Wilds',
];

const ALL_TERRAINS: readonly TerrainKind[] = [
  'coastal', 'river', 'lake', 'marsh', 'forest', 'highland', 'valley', 'heath', 'arid', 'plains',
];

function pick<T>(arr: readonly T[], rng: FastRandom): T {
  return arr[Math.floor(rng.next() * arr.length)];
}

function capitalizeWord(word: string): string {
  if (!word) return word;
  return word[0].toUpperCase() + word.slice(1).toLowerCase();
}

function capitalizeName(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => {
      if (part.toLowerCase() === 'of' || part.toLowerCase() === 'the') return part.toLowerCase();
      if (part.toLowerCase() === 'st.') return 'St.';
      return part[0].toUpperCase() + part.slice(1);
    })
    .join(' ');
}

/**
 * Stage 1: Historical suffix weakening (semantic bleaching of unstressed generics).
 * Models real Germanic/English place-name attrition (-holme -> -ham/-am,
 * -water -> -ter/-er, -barrow -> -ber/-bra, -wick -> -ick/-ich, etc.).
 */
const SUFFIX_REDUCTIONS: readonly [RegExp, readonly string[]][] = [
  [/water$/i, ['ter', 'er']],
  [/haven$/i, ['ven', 'en']],
  [/holme?$/i, ['ham', 'am', 'om']],
  [/barrow$/i, ['bury', 'ber', 'bra']],
  [/bridge$/i, ['brig', 'breg']],
  [/mouth$/i, ['muth', 'me']],
  [/wick$/i, ['ick', 'ich']],
  [/watch$/i, ['wich', 'ach']],
  [/reach$/i, ['rich', 'rech']],
  [/stead$/i, ['sted', 'stet']],
  [/field$/i, ['feld', 'fel']],
  [/stone$/i, ['ston', 'sten']],
  [/ford$/i, ['ford', 'fer']],
  [/hold$/i, ['old', 'or', 'eld']],
  [/mere$/i, ['mer', 'mar']],
  [/meet$/i, ['met']],
  [/brook$/i, ['brok', 'bruk']],
  [/bourne$/i, ['born', 'burn']],
  [/hurst$/i, ['herst', 'ust']],
  [/marsh$/i, ['mersh', 'mar']],
  [/grove$/i, ['graf', 'gro']],
  [/combe$/i, ['com', 'cam']],
  [/cliff$/i, ['clif', 'clef']],
  [/shore$/i, ['shor', 'ser']],
  [/point$/i, ['pont', 'pin']],
  [/cove$/i, ['cof', 'co']],
  [/wood$/i, ['wode', 'ud']],
  [/land$/i, ['lan', 'len']],
  [/worth$/i, ['orth', 'erth']],
  [/thorp$/i, ['thorp', 'trop']],
  [/delve$/i, ['del', 'delf']],
  [/crest$/i, ['crest', 'cest']],
  [/glade$/i, ['glad', 'lad']],
  [/leigh$/i, ['ley', 'ly']],
  [/spring$/i, ['sprin', 'spren']],
  [/head$/i, ['hed', 'ed']],
  [/side$/i, ['sid', 'sed']],
  [/bank$/i, ['bink', 'ban']],
  [/gate$/i, ['gat', 'get']],
  [/pass$/i, ['pas', 'pes']],
  [/keep$/i, ['kep', 'kip']],
  [/bury$/i, ['bry', 'ber']],
  [/cross$/i, ['cros', 'ros']],
  [/quay$/i, ['key', 'kay']],
  [/well$/i, ['wel', 'el']],
  [/fell$/i, ['fel']],
  [/moor$/i, ['mor', 'mer']],
  [/scar$/i, ['sker', 'sar']],
  [/dale$/i, ['dal', 'del']],
  [/dell$/i, ['del']],
  [/shaw$/i, ['sha', 'she']],
  [/holt$/i, ['olt', 'hot']],
  [/wold$/i, ['old', 'eld']],
  [/garth$/i, ['gar', 'gath']],
  [/crag$/i, ['crag', 'rag']],
  [/mesa$/i, ['mes', 'ma']],
  [/step$/i, ['step', 'tep']],
  [/tarn$/i, ['tern', 'tan']],
  [/weir$/i, ['wer', 'wir']],
  [/ness$/i, ['nes', 'es']],
  [/mire$/i, ['mer', 'mir']],
];

/**
 * Pre-cluster long-vowel shortening in stressed first elements (Trisyllabic
 * Laxing / closed-syllable shortening, e.g. Stone-ton -> Stanton, White-by ->
 * Whitby, Broad-ford -> Bradford, Reed-holme -> Redham, Brine-wick -> Brinick).
 */
const FIRST_ELEMENT_SHORTENINGS: readonly [RegExp, string][] = [
  [/^stone/i, 'stan'],
  [/^white/i, 'whit'],
  [/^broad/i, 'brad'],
  [/^green/i, 'gren'],
  [/^sheep/i, 'ship'],
  [/^reed/i, 'red'],
  [/^brine/i, 'brin'],
  [/^deep/i, 'dep'],
  [/^brook/i, 'brok'],
  [/^crook/i, 'crok'],
  [/^pike/i, 'pik'],
  [/^oak/i, 'ok'],
  [/^beech/i, 'bech'],
  [/^wheat/i, 'whet'],
  [/^peat/i, 'pet'],
  [/^bleak/i, 'blek'],
  [/^clear/i, 'cler'],
  [/^bright/i, 'brit'],
  [/^chalk/i, 'chal'],
  [/^gulls?/i, 'gul'],
  [/^rush/i, 'rus'],
  [/^moss/i, 'mos'],
  [/^glass/i, 'glas'],
  [/^still/i, 'stil'],
  [/^shell/i, 'shel'],
  [/^mill/i, 'mil'],
  [/^rill/i, 'ril'],
  [/^swift/i, 'swif'],
  [/^drift/i, 'dri'],
  [/^flint/i, 'flin'],
  [/^slate/i, 'slat'],
  [/^shale/i, 'shal'],
  [/^scree/i, 'scri'],
  [/^cairn/i, 'carn'],
  [/^cloud/i, 'clod'],
  [/^ridge/i, 'rid'],
  [/^wrack/i, 'rak'],
  [/^thorn/i, 'thor'],
  [/^south/i, 'suth'],
  [/^north/i, 'nor'],
  [/^east/i, 'es'],
  [/^west/i, 'wes'],
];

/**
 * Syncope of unstressed trailing syllables inside the first element of a
 * compound (e.g. Willow- -> Wil-, Hollow- -> Hol-, Thistle- -> Tis-,
 * Bramble- -> Bram-, Alder- -> Al-, Kelder- -> Keld-, Heather- -> Heth-,
 * Linden- -> Lin-, Shingle- -> Shin-, Otter- -> Ot-, Gravel- -> Grav-).
 */
const FIRST_ELEMENT_SYNCOPE: readonly [RegExp, string][] = [
  [/^thistle/i, 'tis'],
  [/^bramble/i, 'bram'],
  [/^willow/i, 'wil'],
  [/^hollow/i, 'hol'],
  [/^meadow/i, 'med'],
  [/^merrow/i, 'mer'],
  [/^barrow/i, 'bar'],
  [/^harrow/i, 'har'],
  [/^heather/i, 'heth'],
  [/^shingle/i, 'shin'],
  [/^bracken/i, 'brak'],
  [/^linden/i, 'lin'],
  [/^kelder/i, 'keld'],
  [/^calder/i, 'cald'],
  [/^alder/i, 'al'],
  [/^otter/i, 'ot'],
  [/^silver/i, 'sil'],
  [/^timber/i, 'tim'],
  [/^copper/i, 'cop'],
  [/^clover/i, 'clov'],
  [/^gravel/i, 'grav'],
  [/^hazel/i, 'haz'],
  [/^barley/i, 'bar'],
  [/^rowan/i, 'row'],
  [/^heron/i, 'her'],
  [/^holly/i, 'hol'],
  [/^skerry/i, 'sker'],
  [/^oster/i, 'ost'],
  [/^ochre/i, 'och'],
  [/^combe/i, 'com'],
  [/^birch/i, 'bir'],
  [/^gorse/i, 'gor'],
  [/^sedge/i, 'sed'],
];

/** Bare adjectives/directions that should not stand alone after Pass 3 apocope. */
const BARE_ADJECTIVE_STEMS = new Set([
  'grey', 'gray', 'old', 'new', 'high', 'low', 'east', 'west', 'north', 'south',
  'es', 'wes', 'nor', 'suth', 'red', 'whit', 'white', 'black', 'green', 'gren',
  'deep', 'dep', 'broad', 'brad', 'dry', 'cold', 'clear', 'cler', 'still', 'stil',
  'swift', 'swif', 'bleak', 'blek', 'bright', 'brit', 'long', 'great', 'little',
  'quiet', 'warm', 'spray', 'clay',
]);

/** Clean up awkward consonant clusters and double letters created by erosion. */
function polishOrthography(raw: string): string {
  let s = raw.toLowerCase().replace(/[^a-z]/g, '');

  // Collapse duplicated 3-letter syllable echoes at seams (e.g. keldeld -> keldor)
  s = s.replace(/([a-z]{3})\1$/i, (_, tri: string) => `${tri}or`);

  // Assimilation across former compound boundaries
  s = s
    .replace(/nb/g, 'mb')
    .replace(/np/g, 'mp')
    .replace(/nf/g, 'mf')
    .replace(/dt/g, 't')
    .replace(/td/g, 'd')
    .replace(/pb/g, 'b')
    .replace(/bp/g, 'p')
    .replace(/kg/g, 'g')
    .replace(/gk/g, 'k')
    .replace(/sz/g, 's')
    .replace(/zs/g, 's')
    .replace(/ckc/g, 'ck')
    .replace(/cch/g, 'ch')
    .replace(/ght/g, 't')
    .replace(/stl/g, 'sl')
    .replace(/ftm/g, 'm')
    .replace(/nd([bdfglmnprstvw])/g, 'n$1')
    .replace(/ld([bfmnprtvw])/g, 'l$1')
    .replace(/lt([r])/g, 'l$1')
    .replace(/rd([bfmnptvw])/g, 'r$1')
    .replace(/rt([bfmnpvw])/g, 'r$1')
    .replace(/st([bfmnpvw])/g, 's$1')
    .replace(/([bcdfghjklmnpqrstvwxz])\1\1+/g, '$1$1')
    // Simplify doubled consonants adjacent to another consonant
    .replace(/([bcdfghjklmnpqrstvwxz])\1([bcdfghjklmnpqrstvwxz])/g, '$1$2')
    .replace(/([bcdfghjklmnpqrstvwxz])([bcdfghjklmnpqrstvwxz])\2/g, '$1$2')
    // Collapse awkward 3+ consonant medial piles (preserve common digraphs)
    .replace(/([bcdfghjklmnpqrstvwxz])([bdfgkpqtvxz])([bcdfgjklmnpqstvwxz])/g, '$1$3')
    // Avoid double i/u/a/y artifacts
    .replace(/ii+/g, 'i')
    .replace(/uu+/g, 'u')
    .replace(/aa+/g, 'a')
    .replace(/yy+/g, 'y')
    .replace(/yeey$/g, 'yey');

  // Fix awkward word-final clusters
  s = s
    .replace(/(tl|dl|kn|bn|mr|vw|br|dr|gr|kr|pr|tr|cr|fr)$/i, (match) => {
      if (match[1] === 'r') return `${match[0]}er`;
      if (match[1] === 'l') return `${match[0]}el`;
      return match[0];
    })
    .replace(/(rs|ns|ls)c$/i, '$1')
    .replace(/([bcdfgjklmnpqrstvwxz])h$/i, (m, c: string) =>
      /[cstpw]/i.test(c) ? m : c,
    )
    .replace(/([bcdfghjklmnpqrstvwxz])w$/i, '$1')
    .replace(/ck$/i, 'ck')
    .replace(/([aeiou])c$/i, '$1ck');

  return s;
}

const VALID_FINAL_2C = new Set([
  'ch', 'ck', 'ct', 'ft', 'gh', 'lb', 'ld', 'lf', 'lk', 'll', 'lm', 'ln', 'lp',
  'ls', 'lt', 'mb', 'mp', 'nd', 'ng', 'nk', 'nn', 'ns', 'nt', 'ph', 'rb', 'rc',
  'rd', 'rf', 'rg', 'rk', 'rl', 'rm', 'rn', 'rp', 'rr', 'rs', 'rt', 'sh', 'sk',
  'sp', 'ss', 'st', 'th', 'tt', 'wn', 'wl', 'wr', 'ff', 'gg', 'dd', 'bb', 'zz',
]);

function hasLegalEnding(word: string): boolean {
  if (/[jqvx]$/i.test(word)) return false;
  const tail3 = word.slice(-3).toLowerCase();
  if (/^[bcdfghjklmnpqrstvwxz]{3}$/.test(tail3)) {
    return /^(nch|lch|rch|rth|nth|lth|mph|ght|rst|nst|lst|nds|lds|rds|rts|nts|lts|cks|ngs|nks|fts|sts)$/.test(tail3);
  }
  const tail2 = word.slice(-2).toLowerCase();
  if (/^[bcdfghjklmnpqrstvwxz]{2}$/.test(tail2)) {
    return VALID_FINAL_2C.has(tail2);
  }
  return true;
}

function isPronounceable(word: string): boolean {
  if (word.length < 3) return false;
  if (!/[aeiouy]/i.test(word)) return false;
  if (/[bcdfghjklmnpqrstvwxz]{4,}/i.test(word)) return false;
  if (/^[bcdfghjklmnpqrstvwxz]{3}/i.test(word) && !/^(str|spr|spl|scr|shr|thr)/i.test(word)) {
    return false;
  }
  return hasLegalEnding(word);
}

/**
 * Applies `passes` (0..3) of diachronic phonetic erosion to a compound
 * `(specific, generic)` pair so older settlements shorten naturally while
 * remaining pronounceable and evocative of their original terrain roots.
 */
export function erodeCompound(
  specific: string,
  generic: string,
  passes = 1,
  seed = 1,
): string {
  const cleanSpec = specific.trim();
  const cleanGen = generic.trim();
  const proto = capitalizeWord(cleanSpec + cleanGen.toLowerCase());
  if (passes <= 0) return proto;

  const rng = new FastRandom(seed);
  let spec = cleanSpec.toLowerCase();
  let gen = cleanGen.toLowerCase();

  // Pass 1: Pre-cluster shortening, syncope on polysyllabic specifics, and
  // unstressed generic weakening.
  let syncopated = false;
  for (const [pattern, replacement] of FIRST_ELEMENT_SYNCOPE) {
    if (pattern.test(spec)) {
      spec = spec.replace(pattern, replacement);
      syncopated = true;
      break;
    }
  }
  if (!syncopated) {
    for (const [pattern, replacement] of FIRST_ELEMENT_SHORTENINGS) {
      if (pattern.test(spec)) {
        spec = spec.replace(pattern, replacement);
        break;
      }
    }
  }

  // Drop silent trailing -e on first element before fusion
  if (spec.length > 3 && spec.endsWith('e') && !/[aeiou]e$/.test(spec)) {
    spec = spec.slice(0, -1);
  }

  for (const [pattern, variants] of SUFFIX_REDUCTIONS) {
    if (pattern.test(gen)) {
      const idx = Math.floor(rng.next() * variants.length);
      gen = gen.replace(pattern, variants[idx]);
      break;
    }
  }

  let eroded = polishOrthography(spec + gen);

  // Pass 2: Medial vowel syncope, lenition, and boundary compression
  if (passes >= 2) {
    let stage2 = eroded;
    // Intervocalic consonant lenition or medial unstressed vowel loss
    if (stage2.length >= 7) {
      // Drop an internal unstressed e/o/a/i between consonants if length >= 7
      stage2 = stage2.replace(/^([a-z]{2,3}[bcdfghjklmnpqrstvwxz])[eoai]([lmnrst][a-z]{2,})$/i, '$1$2');
    }
    if (rng.next() < 0.45) {
      stage2 = stage2
        .replace(/([aeiou])t([aeiou])/i, '$1d$2')
        .replace(/([aeiou])p([aeiou])/i, '$1b$2')
        .replace(/([aeiou])k([aeiou])/i, '$1g$2');
    }
    // Weaken heavy endings further
    stage2 = stage2
      .replace(/bury$/i, 'ber')
      .replace(/ford$/i, 'fer')
      .replace(/brig$/i, 'bri')
      .replace(/sted$/i, 'stet')
      .replace(/wich$/i, 'ich')
      .replace(/ham$/i, 'am')
      .replace(/ven$/i, 'en')
      .replace(/muth$/i, 'me')
      .replace(/herst$/i, 'ers');
    stage2 = polishOrthography(stage2);
    if (isPronounceable(stage2) && stage2.length <= eroded.length) {
      eroded = stage2;
    }
  }

  // Pass 3: Ancient apocope / truncation down to a compact 1-2 syllable fossil
  if (passes >= 3 && eroded.length >= 6) {
    const clipped = polishOrthography(
      eroded.replace(
        /(ham|am|om|en|er|et|ed|el|es|ich|ick|fer|ber|bra|met|mer|mar|ton|ten|sted|stet|muth|ven|by|fel|mor|dal|del|sha|sar|gar|wel|gat|pas|kep|bry|cros|key|old|eld|ley|ly|or)$/i,
        '',
      ),
    );
    if (
      clipped.length >= 4
      && clipped.length < eroded.length
      && !BARE_ADJECTIVE_STEMS.has(clipped)
      && isPronounceable(clipped)
    ) {
      eroded = clipped;
    }
  }

  // Guarantee erosion never produces gibberish or grows longer than proto-form
  if (!isPronounceable(eroded) || eroded.length > proto.length) {
    const fallback = polishOrthography(spec + gen);
    eroded = isPronounceable(fallback) ? fallback : proto.toLowerCase();
  }

  return capitalizeWord(eroded);
}

/**
 * Applies `passes` (1..3) of diachronic phonetic erosion to an existing
 * compound toponym string (e.g. `erodeToponym("Willowmere", 1)` -> `"Wilmer"`).
 */
export function erodeToponym(protoName: string, passes = 1, seed = 1): string {
  const trimmed = protoName.trim();
  if (!trimmed || passes <= 0 || /\s/.test(trimmed)) return trimmed;

  // Try splitting on a known generic suffix first for accurate boundary erosion
  const lower = trimmed.toLowerCase();
  for (const [pattern] of SUFFIX_REDUCTIONS) {
    const match = lower.match(pattern);
    if (match && match.index !== undefined && match.index >= 2) {
      const spec = trimmed.slice(0, match.index);
      const gen = trimmed.slice(match.index);
      return erodeCompound(spec, gen, passes, seed);
    }
  }

  // Generic single-word erosion fallback (syncope + apocope)
  let s = lower;
  for (const [pattern, replacement] of FIRST_ELEMENT_SYNCOPE) {
    if (pattern.test(s) && s.length >= 7) {
      s = s.replace(pattern, replacement);
      break;
    }
  }
  if (passes >= 2 && s.length >= 7) {
    s = s.replace(/^([a-z]{2,3}[bcdfghjklmnpqrstvwxz])[aeiou]([lmnrst][a-z]{2,})$/i, '$1$2');
  }
  if (passes >= 3 && s.length >= 6) {
    const clipped = s.replace(/(en|er|on|an|el|al|is|us|ia|or)$/i, '');
    if (clipped.length >= 4 && isPronounceable(clipped)) s = clipped;
  }
  s = polishOrthography(s);
  return isPronounceable(s) ? capitalizeWord(s) : trimmed;
}

function chooseTerrain(category: POICategory, env: NameEnvironment | undefined, rng: FastRandom): TerrainKind {
  if (env?.terrains && env.terrains.length > 0) {
    // Prefer the primary terrain ~75% of the time, secondary terrain ~25% when present
    if (env.terrains.length > 1 && rng.next() < 0.25) {
      return env.terrains[1];
    }
    return env.terrains[0];
  }
  switch (category) {
    case 'port':
    case 'sea_label':
      return 'coastal';
    case 'mountain_label':
    case 'mine':
    case 'cave':
    case 'dragon':
    case 'castle':
      return rng.next() < 0.7 ? 'highland' : 'heath';
    case 'shrine':
    case 'tower':
      return pick(['highland', 'forest', 'lake', 'valley'] as const, rng);
    case 'ruins':
    case 'dungeon':
      return pick(['marsh', 'heath', 'highland', 'forest', 'arid'] as const, rng);
    default:
      return pick(ALL_TERRAINS, rng);
  }
}

function chooseAge(category: POICategory, env: NameEnvironment | undefined, rng: FastRandom): NameAge {
  if (env?.age) return env.age;
  const r = rng.next();
  switch (category) {
    case 'capital':
    case 'ruins':
    case 'shrine':
      return r < 0.45 ? 'ancient' : r < 0.85 ? 'middle' : 'young';
    case 'castle':
    case 'town':
      return r < 0.3 ? 'ancient' : r < 0.75 ? 'middle' : 'young';
    case 'port':
      return r < 0.2 ? 'ancient' : r < 0.6 ? 'middle' : 'young';
    default:
      return r < 0.25 ? 'ancient' : r < 0.7 ? 'middle' : 'young';
  }
}

function chooseSettlementTemplate(
  category: POICategory,
  age: NameAge,
  rng: FastRandom,
): SettlementTemplate {
  // Weights: [eroded-compound, compound, simplex, two-word, substrate]
  let weights: [number, number, number, number, number];
  if (category === 'capital') {
    weights = age === 'ancient'
      ? [0.34, 0.18, 0.16, 0.08, 0.24]
      : [0.32, 0.28, 0.14, 0.08, 0.18];
  } else if (category === 'castle') {
    weights = [0.26, 0.22, 0.14, 0.18, 0.20];
  } else if (category === 'port') {
    weights = [0.30, 0.22, 0.14, 0.26, 0.08];
  } else if (category === 'village') {
    weights = age === 'young'
      ? [0.26, 0.20, 0.20, 0.26, 0.08]
      : [0.34, 0.16, 0.24, 0.18, 0.08];
  } else {
    // 'town' and general settlements
    weights = age === 'ancient'
      ? [0.38, 0.14, 0.24, 0.12, 0.12]
      : age === 'young'
        ? [0.24, 0.28, 0.16, 0.24, 0.08]
        : [0.35, 0.20, 0.20, 0.15, 0.10];
  }

  const roll = rng.next();
  const templates: readonly SettlementTemplate[] = [
    'eroded-compound',
    'compound',
    'simplex',
    'two-word',
    'substrate',
  ];
  let acc = 0;
  for (let i = 0; i < weights.length; i++) {
    acc += weights[i];
    if (roll < acc) return templates[i];
  }
  return 'eroded-compound';
}

function buildCompoundParts(
  terrain: TerrainKind,
  climate: NameClimate | undefined,
  rng: FastRandom,
): { specific: string; generic: string } {
  const lex = TERRAIN_LEXICONS[terrain];

  let specific = pick(lex.specifics, rng);
  if (climate === 'cold' && rng.next() < 0.28) {
    specific = pick(COLD_SPECIFICS, rng);
  } else if (climate === 'warm' && rng.next() < 0.24) {
    specific = pick(WARM_SPECIFICS, rng);
  }

  let generic = pick(lex.generics, rng);
  if (climate === 'cold' && rng.next() < 0.22) {
    generic = pick(COLD_GENERICS, rng);
  }

  // Avoid tautological compounds like "Fordford", "Miremire", "Tarntern"
  let guard = 0;
  while (
    guard < 6
    && (
      specific.toLowerCase() === generic.toLowerCase()
      || specific.toLowerCase().endsWith(generic.toLowerCase())
      || generic.toLowerCase().startsWith(specific.toLowerCase())
    )
  ) {
    generic = pick(lex.generics, rng);
    guard++;
  }

  return { specific, generic };
}

function buildTwoWordSettlement(
  category: POICategory,
  terrain: TerrainKind,
  rng: FastRandom,
): string {
  const lex = TERRAIN_LEXICONS[terrain];
  const style = rng.next();

  if (category === 'port' && style < 0.55) {
    const base = rng.next() < 0.55 ? pick(SUBSTRATE_ROOTS, rng) : pick(lex.simplexes, rng);
    const prefix = rng.next() < 0.72 ? 'Port' : pick(['Cape', 'Point'], rng);
    return `${prefix} ${base}`;
  }

  if (category === 'castle' && style < 0.5) {
    const base = rng.next() < 0.55 ? pick(SUBSTRATE_ROOTS, rng) : pick(lex.simplexes, rng);
    return `${pick(['Fort', 'Keep', 'High'], rng)} ${base}`;
  }

  if (style < 0.42) {
    // Topographical modifier + feature (e.g. "High Tor", "East Reach", "Old Pike")
    const mod = pick(lex.twoWordModifiers, rng);
    let feat = pick(lex.twoWordFeatures, rng);
    if (mod.toLowerCase() === feat.toLowerCase()) {
      feat = lex.twoWordFeatures[0];
    }
    return `${mod} ${feat}`;
  }

  if (style < 0.74) {
    // Eponymous / founder possessive (e.g. "Garrow's Rest", "Tern's Landing")
    const founder = pick(FOUNDER_NAMES, rng);
    const feat = pick(lex.eponymGenerics, rng);
    return `${founder}'s ${feat}`;
  }

  if (style < 0.90) {
    // Patron saint (e.g. "St. Wren", "St. Alder")
    return `St. ${pick(SAINT_NAMES, rng)}`;
  }

  // Coastal / river / upland directional + simplex (e.g. "Port Merrow", "Old Keld")
  const prefix = terrain === 'coastal'
    ? pick(['Port', 'Cape', 'Old', 'East'], rng)
    : pick(['Old', 'High', 'New', 'Upper', 'Lower'], rng);
  return `${prefix} ${pick(lex.simplexes, rng)}`;
}

function buildSubstrateSettlement(
  category: POICategory,
  terrain: TerrainKind,
  rng: FastRandom,
): string {
  const lex = TERRAIN_LEXICONS[terrain];
  const root = pick(SUBSTRATE_ROOTS, rng);

  // Castles, capitals, and ~55% of substrate towns carry a prefix like "Caer Valdrin"
  const usePrefix = category === 'castle'
    ? rng.next() < 0.75
    : category === 'capital'
      ? rng.next() < 0.55
      : rng.next() < 0.5;

  if (usePrefix) {
    const prefix = category === 'castle'
      ? pick(['Caer', 'Dun', 'Pen'], rng)
      : pick(lex.substratePrefixes, rng);
    return `${prefix} ${root}`;
  }

  // Otherwise a standalone ancient non-English root (e.g. "Vaelen", "Morven", "Osteria")
  return root;
}

function buildSimplexSettlement(
  terrain: TerrainKind,
  climate: NameClimate | undefined,
  rng: FastRandom,
): string {
  const lex = TERRAIN_LEXICONS[terrain];
  // Mix bare micro-topographical simplexes (Gelling & Cole) with deeply eroded
  // ancient compounds clipped to a single compact root.
  if (rng.next() < 0.65) {
    return pick(lex.simplexes, rng);
  }
  const { specific, generic } = buildCompoundParts(terrain, climate, rng);
  return erodeCompound(specific, generic, 3, Math.floor(rng.next() * 1e9));
}

function generateSingleName(
  category: POICategory,
  seed: number,
  env?: NameEnvironment,
): GeneratedNameInfo {
  const rng = new FastRandom(seed);
  const terrain = chooseTerrain(category, env, rng);
  const age = chooseAge(category, env, rng);

  // Settlement categories use the full 5-template toponymic model
  if (
    category === 'capital'
    || category === 'castle'
    || category === 'town'
    || category === 'village'
    || category === 'port'
  ) {
    const template = chooseSettlementTemplate(category, age, rng);
    if (template === 'compound') {
      const { specific, generic } = buildCompoundParts(terrain, env?.climate, rng);
      return {
        name: capitalizeWord(specific + generic.toLowerCase()),
        template,
        age,
        terrain,
      };
    }
    if (template === 'eroded-compound') {
      const { specific, generic } = buildCompoundParts(terrain, env?.climate, rng);
      const protoForm = capitalizeWord(specific + generic.toLowerCase());
      const passes = age === 'ancient' ? 3 : age === 'middle' ? 2 : 1;
      const eroded = erodeCompound(specific, generic, passes, seed ^ 0x5bd1e995);
      return {
        name: eroded,
        protoForm: eroded !== protoForm ? protoForm : undefined,
        template,
        age,
        terrain,
      };
    }
    if (template === 'simplex') {
      return {
        name: buildSimplexSettlement(terrain, env?.climate, rng),
        template,
        age,
        terrain,
      };
    }
    if (template === 'two-word') {
      return {
        name: capitalizeName(buildTwoWordSettlement(category, terrain, rng)),
        template,
        age,
        terrain,
      };
    }
    return {
      name: capitalizeName(buildSubstrateSettlement(category, terrain, rng)),
      template,
      age,
      terrain,
    };
  }

  // Non-settlement landmarks & map labels
  const elven = `${pick(ELVEN_PARTS_1, rng)}${pick(ELVEN_PARTS_2, rng)}`;
  const dwarven = `${pick(DWARVEN_PARTS_1, rng)}${pick(DWARVEN_PARTS_2, rng)}`;
  const { specific, generic } = buildCompoundParts(terrain, env?.climate, rng);
  const erodedBase = erodeCompound(specific, generic, age === 'ancient' ? 2 : 1, seed ^ 0x27d4eb2d);
  const subRoot = pick(SUBSTRATE_ROOTS, rng);
  const simplex = pick(TERRAIN_LEXICONS[terrain].simplexes, rng);

  let name: string;
  switch (category) {
    case 'tower':
      name = rng.next() < 0.45
        ? `${pick(['Spire', 'Tower', 'Watch'], rng)} of ${elven}`
        : `${pick(['High', 'Old', 'Grey', 'White'], rng)} ${pick(['Spire', 'Beacon', 'Tor', 'Watch'], rng)}`;
      break;
    case 'shrine':
      name = rng.next() < 0.45
        ? `Shrine of ${pick([elven, `St. ${pick(SAINT_NAMES, rng)}`], rng)}`
        : `${subRoot} ${pick(['Sanctum', 'Cairn', 'Altar', 'Grove'], rng)}`;
      break;
    case 'ruins':
      name = rng.next() < 0.5
        ? `Ruins of ${pick([erodedBase, subRoot, `Caer ${subRoot}`], rng)}`
        : `Old ${pick([erodedBase, subRoot], rng)}`;
      break;
    case 'dungeon':
      name = rng.next() < 0.5
        ? `${pick(['Depths', 'Vaults', 'Barrows'], rng)} of ${pick([subRoot, dwarven], rng)}`
        : `${erodedBase} ${pick(['Barrow', 'Crypt', 'Deep'], rng)}`;
      break;
    case 'cave':
      name = rng.next() < 0.5
        ? `${pick([dwarven, simplex, subRoot], rng)} ${pick(['Cavern', 'Grotto', 'Hollow'], rng)}`
        : `${pick(FOUNDER_NAMES, rng)}'s ${pick(['Cleft', 'Hollow', 'Cave'], rng)}`;
      break;
    case 'mine':
      name = rng.next() < 0.5
        ? `${pick([dwarven, erodedBase], rng)} ${pick(['Delve', 'Mines', 'Pits'], rng)}`
        : `${specific} ${pick(['Workings', 'Lode', 'Delve'], rng)}`;
      break;
    case 'dragon':
      name = rng.next() < 0.5
        ? `${pick([erodedBase, subRoot], rng)} ${pick(['Roost', 'Aerie', 'Peak'], rng)}`
        : `${specific} Wyrm's ${pick(['Crag', 'Roost', 'Tor'], rng)}`;
      break;
    case 'mountain_label':
      name = rng.next() < 0.5
        ? `${pick([erodedBase, subRoot], rng)} ${pick(['Mountains', 'Peaks', 'Crags', 'Fells'], rng)}`
        : `The ${specific} ${pick(['Spine', 'Range', 'Heights', 'Scars'], rng)}`;
      break;
    case 'sea_label':
      name = rng.next() < 0.5
        ? `Sea of ${pick([subRoot, simplex], rng)}`
        : `The ${pick([specific, erodedBase], rng)} ${pick(['Reach', 'Sound', 'Deep', 'Bay'], rng)}`;
      break;
    case 'region_label':
      name = rng.next() < 0.5
        ? `The ${pick([specific, erodedBase], rng)} ${pick(['Marches', 'Wolds', 'Wilds', 'Reaches', 'Weald'], rng)}`
        : `${subRoot} ${pick(['Vale', 'Shire', 'March', 'Reach'], rng)}`;
      break;
    default:
      name = erodedBase;
      break;
  }

  return {
    name: capitalizeName(name),
    template: 'two-word',
    age,
    terrain,
  };
}

function normalizedStem(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/^(port|cape|point|fort|keep|st\.|caer|dun|pen|aber|llan|tre|old|new|high|low|east|west|north|south|upper|lower|great|little|the)\s+/i, '')
    .replace(/[^a-z]/g, '');
  return cleaned.slice(0, Math.min(4, cleaned.length));
}

function conflictsWithExisting(candidate: string, existingNames?: readonly string[]): boolean {
  if (!existingNames || existingNames.length === 0) return false;
  const lower = candidate.toLowerCase();
  const stem = normalizedStem(candidate);
  for (const existing of existingNames) {
    if (existing.toLowerCase() === lower) return true;
    if (stem.length >= 4 && normalizedStem(existing) === stem) return true;
  }
  return false;
}

/**
 * Generates a settlement or POI name along with its etymology metadata
 * (proto-form if phonetically eroded, template, age, and primary terrain).
 */
export function generateSettlementEtymology(
  category: POICategory,
  seed: number,
  env?: NameEnvironment,
): GeneratedNameInfo {
  const maxAttempts = env?.existingNames?.length ? 16 : 1;
  let result = generateSingleName(category, seed, env);
  for (let attempt = 1; attempt < maxAttempts; attempt++) {
    if (!conflictsWithExisting(result.name, env?.existingNames)) break;
    result = generateSingleName(category, (seed + Math.imul(attempt, 2654435761)) >>> 0, env);
  }
  return result;
}

export function generateRealmTitle(seed: number): { title: string; subtitle: string; author: string } {
  const rng = new FastRandom(seed);
  const info = generateSettlementEtymology('capital', seed ^ 0x9e3779b9, {
    terrains: [pick(ALL_TERRAINS, rng)],
  });
  const title = `The Realm of ${info.name}`;
  const subtitle = pick(TITLE_EPITHETS, rng);
  const author = `Cartographer ${pick([
    'Aldous Vance',
    'Maren of Oster',
    'Master Thorin Stonebrow',
    'Archivist Corin Keld',
    'Sylas of Silthaven',
  ], rng)}`;

  return { title, subtitle, author };
}

export function generatePOIName(
  category: POICategory,
  seed: number,
  env?: NameEnvironment,
): string {
  return generateSettlementEtymology(category, seed, env).name;
}
