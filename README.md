<div align="center">

# Hatchlas

**Turn a real-world heightmap into a hand-drawn fantasy mountain map, right in your browser.**

[![Live demo](https://img.shields.io/badge/demo-hatchlas.pages.dev-0284c7?style=flat-square)](https://hatchlas.pages.dev)
[![License: AGPL v3+](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue?style=flat-square)](LICENSE)
[![Discord](https://img.shields.io/badge/chat-Discord-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/kQXYVgmMp3)
[![GitHub Sponsors](https://img.shields.io/badge/sponsor-GitHub-ea4aaa?style=flat-square&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/timvandingenen1993)
[![Ko-fi](https://img.shields.io/badge/support-Ko--fi-ff5e5b?style=flat-square&logo=kofi&logoColor=white)](https://ko-fi.com/timvandingenen1993)

[**Try it live**](https://hatchlas.pages.dev) · [Features](#features) · [Town maps](#town-maps) · [Getting started](#getting-started) · [Support](#support-the-project) · [Discord](https://discord.gg/kQXYVgmMp3)

![Illustrated regional fantasy map with snow-capped mountains, forested valleys, farmland, settlements, sandy coastlines and ocean waves](screenshots/range-overview.jpg)

</div>

## About

Load a heightmap (PNG or GeoTIFF) and Hatchlas works out rivers, lakes, snow lines and biomes (including deserts, dry steppe and sandy coasts) from the terrain. It then paints the result as an illustrated map, with inked mountain faces, watercolor rivers and shorelines, forest stands, wetlands, coastal dunes, settlements, roads, farmland and wash colors.

Every settlement can also be opened as its own town map, with streets, houses, walls and harbours laid out on the same terrain.

Everything runs client-side. There is nothing to install, and your heightmaps never leave your machine. A desktop browser works best.

> [!NOTE]
> The style is visually inspired by Mike Schley's regional maps. No artwork from his maps is included, and this project is not affiliated with or endorsed by him or any publisher.

## Gallery

One region at two scales: the regional map, and the towns on it opened as their own town maps. Click an image for the full-size WebP.

<table>
  <tr>
    <td width="50%"><a href="screenshots/silthaven-region.webp?raw=true"><img src="screenshots/silthaven-region-preview.jpg" alt="Regional map around Silthaven: a river delta, farmland, forests and a highway along a shallow bay"></a></td>
    <td width="50%"><a href="screenshots/silthaven-town.webp?raw=true"><img src="screenshots/silthaven-town-preview.jpg" alt="Town map of Silthaven: a walled port city with red blocks, piers, a keep and named districts, with a river running through it"></a></td>
  </tr>
  <tr>
    <td align="center"><sub>Silthaven on the regional map</sub></td>
    <td align="center"><sub>Silthaven town map: port city</sub></td>
  </tr>
  <tr>
    <td width="50%"><a href="screenshots/kelderhold-region.webp?raw=true"><img src="screenshots/kelderhold-region-preview.jpg" alt="Regional map around Kelderhold: a highway junction below snow-capped mountain ranges"></a></td>
    <td width="50%"><a href="screenshots/kelderhold-town.webp?raw=true"><img src="screenshots/kelderhold-town-preview.jpg" alt="Town map of Kelderhold: a walled town where two rivers meet, with a keep, gatehouses and fields between wooded hills"></a></td>
  </tr>
  <tr>
    <td align="center"><sub>Kelderhold on the regional map</sub></td>
    <td align="center"><sub>Kelderhold town map: mountain river town</sub></td>
  </tr>
  <tr>
    <td width="50%"><a href="screenshots/oster-region.webp?raw=true"><img src="screenshots/oster-region-preview.jpg" alt="Regional map around Oster: a harbour on a sandy coast, with a highway climbing inland through the hills"></a></td>
    <td width="50%"><a href="screenshots/oster-town.webp?raw=true"><img src="screenshots/oster-town-preview.jpg" alt="Town map of Oster: a walled harbour town in a river bend at the sea, with piers, small islands and a bridge"></a></td>
  </tr>
  <tr>
    <td align="center"><sub>Oster on the regional map</sub></td>
    <td align="center"><sub>Oster town map: harbour at a river mouth</sub></td>
  </tr>
</table>

### Villages and a castle

Villages get separate houses along their lanes, with fields, hedgerows and jetties around them.

<table>
  <tr>
    <td width="50%"><a href="screenshots/redham.webp?raw=true"><img src="screenshots/redham-preview.jpg" alt="Town map of Redham: a small village on a lake shore with jetties, lanes and hedged fields"></a></td>
    <td width="50%"><a href="screenshots/bram.webp?raw=true"><img src="screenshots/bram-preview.jpg" alt="Town map of Bram: a fishing village on a headland with sandy beaches, low cliffs and jetties"></a></td>
  </tr>
  <tr>
    <td align="center"><sub>Redham: lakeside village</sub></td>
    <td align="center"><sub>Bram: fishing village on a headland</sub></td>
  </tr>
  <tr>
    <td width="50%"><a href="screenshots/otridge.webp?raw=true"><img src="screenshots/otridge-preview.jpg" alt="Town map of Otridge: a village where a road follows the shore of a lake"></a></td>
    <td width="50%"><a href="screenshots/terns-landing.webp?raw=true"><img src="screenshots/terns-landing-preview.jpg" alt="Town map of Tern's Landing: a coastal village with a few lanes, fields and jetties"></a></td>
  </tr>
  <tr>
    <td align="center"><sub>Otridge: village on a lake road</sub></td>
    <td align="center"><sub>Tern's Landing: coastal village</sub></td>
  </tr>
  <tr>
    <td colspan="2"><a href="screenshots/caer-valdrin.webp?raw=true"><img src="screenshots/caer-valdrin-preview.jpg" alt="Town map of Caer Valdrin: a walled castle town on a pass between hatched, wooded hills"></a></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub>Caer Valdrin: castle on a mountain pass</sub></td>
  </tr>
</table>

**Full resolution:** [16K regional map (15350×15336, 29 MB WebP)](screenshots/export-16k.webp) · [Silthaven town map (10.2 MB)](screenshots/silthaven-town.webp?raw=true) · [Kelderhold town map (8.8 MB)](screenshots/kelderhold-town.webp?raw=true) · [Oster town map (8.3 MB)](screenshots/oster-town.webp?raw=true)

### More example maps

All rendered directly from real-world elevation data with no manual painting:

<table>
  <tr>
    <td width="25%"><a href="screenshots/example-crater-lake.webp?raw=true"><img src="screenshots/example-crater-lake-preview.jpg" alt="Crater Lake and the Oregon Cascades with a snowy volcanic spine and a dry side to the east"></a></td>
    <td width="25%"><a href="screenshots/example-fiordland.webp?raw=true"><img src="screenshots/example-fiordland-preview.jpg" alt="Lake Hauroko and the Fiordland south coast with glacial mountains, rainforest and a stepped bay"></a></td>
    <td width="25%"><a href="screenshots/example-ruapehu.webp?raw=true"><img src="screenshots/example-ruapehu-preview.jpg" alt="Central North Island and Mt. Ruapehu with snow-capped volcanoes, forest, river valleys and a sweeping coast"></a></td>
    <td width="25%"><a href="screenshots/example-namib.webp?raw=true"><img src="screenshots/example-namib-preview.jpg" alt="Namib sand sea with long dune ridges, a dry valley leading to salt pans and rocky mountains to the east"></a></td>
  </tr>
  <tr>
    <td align="center"><sub>Crater Lake &amp; Oregon Cascades</sub></td>
    <td align="center"><sub>Lake Hauroko &amp; Fiordland</sub></td>
    <td align="center"><sub>Central North Island &amp; Mt. Ruapehu</sub></td>
    <td align="center"><sub>Namib sand sea</sub></td>
  </tr>
</table>

### The editor

![The Hatchlas editor: regional map canvas in the middle, layer tabs at the top and terrain settings on the right](screenshots/app-interface.jpg)

## Features

| Feature | Details |
|---|---|
| **Heightmap in, map out** | 16-bit PNG, or single-band uncompressed TIFF/GeoTIFF, plus built-in worldwide terrain fetching. A sample regional New Zealand DEM is bundled. |
| **Terrain analysis** | Drainage, river order, floodplain silt, lakes, slope, snow line, orographic rainfall and biomes, all derived from the elevation data. Biomes follow Holdridge life zones. Each layer can be inspected. |
| **Illustrated mountains** | Ridge-aware mountain faces with ink lines, hatching, snow and wash, plus a tilted full-terrain camera view. |
| **Water &amp; ocean** | Watercolor-shaded rivers with flowing current lines, lakes with lines that follow the shore, sandy riverbanks, stepped coastal bathymetry, wetland pools, coastal foam and ocean waves in white and ink. |
| **Vegetation &amp; farmland** | Forest stands, shrubs and reeds placed by biome suitability, plus settlement-driven bocage farmland with curved-furrow fields, sunlit pastures and hedgerow trees. |
| **Deserts &amp; sandy coasts** | Procedural pen-and-ink dunes for sand deserts and sandy coastlines, with adjustable spacing, crest shape, shading and ripples. Rocky deserts use flow-line marks. |
| **Settlements &amp; roads** | Place settlements and route terrain-aware roads across passes and valleys. Smaller roads join larger ones nearby and share their bridges. Labels and road styles are customizable, and suggested names fit the landscape. |
| **Town maps** | Open any settlement, from hamlet to walled city, as a detailed map of its own. See [Town maps](#town-maps). |
| **Contours and palettes** | Contour lines with index lines, and several relief palettes. |
| **High-resolution export** | PNG up to 16K, optionally as 4 parts or a selected region. |
| **Optional WebGPU** | Speeds up terrain preparation and tile rendering when your browser supports it. Everything works without it. |

## Town maps

A town map zooms in on one settlement of the regional map, showing an area about 1 km across for a hamlet and up to 4.2 km for a city.

1. Select a town on the regional map with **Select and move** (`V`), or place a new one with **Place town** (`T`).
2. In the **Structures** tab, choose **Open town map**.
3. Adjust the town, then export it like any other map, up to 16K. **Region map** in the top bar takes you back.

How the town is made:

- **Terrain:** the land around the town is cut from your heightmap and refined with smaller hills, gullies and streams. Larger rivers and the coast follow the regional map.
- **Layout:** the town grows over the easiest ground. The roads on your regional map become its main streets, with gatehouses where they pass through the wall, bridges over rivers, a clearing where they cross a forest and piers near the houses along the shore.
- **Landscape:** steep slopes are hatched like the mountains on the regional map, and small cliffs, beaches, hedgerows and curved field furrows follow the ground.
- **Buildings:** cities, walled towns and castles get blocks of houses, parks, and landmarks such as churches, guildhalls and granaries. Cities and walled towns also have named districts. Villages and hamlets get separate houses along their lanes, laid out to suit the place: along a shore, around a green, at a crossroads or through a valley.

You can change the layout seed, town size, block size, street width, walls, keep, landmarks, greenery, colors and names. Town maps keep their own settings, so nothing you do there changes the regional map.

## Getting started

### Prerequisites

- [Node.js](https://nodejs.org/) 20.19 or newer

### Run locally

```bash
git clone https://github.com/timvandingenen1993/Hatchlas.git
cd Hatchlas
npm install
npm run dev
```

Open the address Vite prints (usually http://localhost:5173). Mountain Studio loads with the sample heightmap. Use the file picker to load your own.

### Scripts

| Command | Description |
|---|---|
| `npm run dev` | Start the Vite dev server |
| `npm run build` | Type-check and build for production into `dist/` |
| `npm run preview` | Serve the production build locally |
| `npm run typecheck` | Type-check only |
| `npm run lint` | Lint with oxlint |
| `npm test -- <file>` | Run one test file (see [Testing](#testing)) |

### Dev pages

Used while tuning the artwork: `/forest-lab`, `/forest-props` and `/pool-lab`.

## Using your maps

Maps, heightmaps and other files you export are **yours**. Use them for anything, including commercial projects, with no attribution needed. The source code itself is licensed under the AGPL-3.0 (see [License](#license)).

## Architecture

Built with React 19, TypeScript and Vite, styled with Tailwind. Rendering is plain Canvas 2D plus optional WebGPU. Heavy work (previews and exports) runs in Web Workers so the UI stays responsive.

```
src/
├── components/   UI, including MountainDetailStudio (the app) and the dev lab pages
├── rendering/    Mountain, water and vegetation renderers, workers and the export pipeline
├── terrain/      Heightmap processing: DEM loading, drainage, biomes
├── structures/   Settlements, roads and road routing on the regional map
├── townmap/      Town maps: refined terrain, town layout, landmarks and names
└── assets/       SVG props and the bundled sample heightmaps
tests/            Vitest suite
```

Each source file starts with a short comment describing what it does.

## Testing

This is a personal project, so validate the thing you changed. Start with one test file, and do a visual check for appearance changes.

```bash
npm test -- tests/mountainBaseDEM.test.ts
npm test -- tests/mountainBaseDEM.test.ts -t "test name"
```

| Command | Runs |
|---|---|
| `npm test` | Nothing. Prints usage and exits |
| `npm run test:changed` | Tests affected by uncommitted changes (can be many) |
| `npm run test:full` | The whole suite |

## Contributing

Issues and pull requests are welcome. This is a one-person hobby project, so replies may be slow.

Questions, ideas or maps to show? Join the [Discord server](https://discord.gg/kQXYVgmMp3).

By contributing, you agree that your contribution is licensed under the AGPL-3.0, with the export permission described in [NOTICE.md](NOTICE.md).

## Support the project

If Hatchlas saved you time, you can sponsor development:

- [GitHub Sponsors](https://github.com/sponsors/timvandingenen1993)
- [Ko-fi](https://ko-fi.com/timvandingenen1993)

## License

Licensed under the [GNU Affero General Public License v3.0 or later](LICENSE), with an additional permission: files you generate with the app are not covered by it. See [NOTICE.md](NOTICE.md) for details, third-party credits and data attribution.

## Acknowledgements

Elevation data contains data sourced from the [LINZ Data Service](https://data.linz.govt.nz/), licensed for reuse under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The maps under [More example maps](#more-example-maps) use elevation tiles from [Mapterhorn](https://mapterhorn.com/attribution): Copernicus DEM GLO-30, © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018, provided under COPERNICUS by the European Union and ESA.
