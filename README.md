<div align="center">

# Hatchlas

**Turn a real-world heightmap into a hand-drawn fantasy mountain map, right in your browser.**

[![Live demo](https://img.shields.io/badge/demo-hatchlas.pages.dev-0284c7?style=flat-square)](https://hatchlas.pages.dev)
[![License: AGPL v3+](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue?style=flat-square)](LICENSE)
[![GitHub Sponsors](https://img.shields.io/badge/sponsor-GitHub-ea4aaa?style=flat-square&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/timvandingenen1993)
[![Ko-fi](https://img.shields.io/badge/support-Ko--fi-ff5e5b?style=flat-square&logo=kofi&logoColor=white)](https://ko-fi.com/timvandingenen1993)

[**Try it live**](https://hatchlas.pages.dev) · [Features](#features) · [Getting started](#getting-started) · [Support](#support-the-project)

![Illustrated regional fantasy map with snow-capped mountains, forested valleys, farmland, settlements, sandy coastlines and ocean waves](screenshots/range-overview.jpg)

</div>

## About

Load a heightmap (PNG or GeoTIFF) and Hatchlas works out rivers, lakes, snow lines and biomes (including deserts, dry steppe and sandy coasts) from the terrain. It then paints the result as an illustrated map, with inked mountain faces, watercolor rivers and shorelines, forest stands, wetlands, coastal dunes, settlements, roads, farmland and wash colors.

Everything runs client-side. There is nothing to install, and your heightmaps never leave your machine. A desktop browser works best.

> [!NOTE]
> The style is visually inspired by Mike Schley's regional maps. No artwork from his maps is included, and this project is not affiliated with or endorsed by him or any publisher.

## Gallery

<table>
  <tr>
    <td width="25%"><img src="screenshots/mountain-valley.jpg" alt="Snow-capped mountain valleys, glacial lake, pine forests and road junctions"></td>
    <td width="25%"><img src="screenshots/river-plain.jpg" alt="Watercolor rivers, bocage farmland, pastures, hedgerows and coastal settlements"></td>
    <td width="25%"><img src="screenshots/coast-closeup.jpg" alt="Sandy dune spit, stepped bathymetry, hand-inked coastal ripples and ocean waves"></td>
    <td width="25%"><img src="screenshots/desert-dunes.jpg" alt="Procedural pen-and-ink dunes in a desert basin beside a green, rain-fed mountain range"></td>
  </tr>
  <tr>
    <td align="center"><sub>Mountain valley</sub></td>
    <td align="center"><sub>Rivers &amp; farmland</sub></td>
    <td align="center"><sub>Coast &amp; ocean waves</sub></td>
    <td align="center"><sub>Desert dunes</sub></td>
  </tr>
</table>

**Full resolution:** [16K export (15836×16380, 20 MB WebP)](screenshots/export-16k.webp)

### More example maps

All rendered directly from real-world elevation data with no manual painting:

<table>
  <tr>
    <td width="33%"><img src="screenshots/example-crater-lake.jpg" alt="Crater Lake and the Oregon Cascades rendered with a snowy volcanic spine and east-side rain shadow"></td>
    <td width="33%"><img src="screenshots/example-fiordland.jpg" alt="Lake Hauroko and Fiordland South Coast with glacial mountains, rainforest and stepped bay bathymetry"></td>
    <td width="33%"><img src="screenshots/example-ruapehu.jpg" alt="Central North Island and Mt. Ruapehu with snow-capped volcanic peaks, river valleys and sweeping coast"></td>
  </tr>
  <tr>
    <td align="center"><sub>Crater Lake &amp; Oregon Cascades</sub></td>
    <td align="center"><sub>Lake Hauroko &amp; Fiordland</sub></td>
    <td align="center"><sub>Central North Island &amp; Mt. Ruapehu</sub></td>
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
| **Water &amp; ocean** | Watercolor-shaded rivers and lakes with broken current ripples, sandy riverbanks, stepped coastal bathymetry, wetland pools and high-contrast inked ocean waves. |
| **Vegetation &amp; farmland** | Forest stands, shrubs and reeds placed by biome suitability, plus settlement-driven bocage farmland with curved-furrow fields, sunlit pastures and hedgerow trees. |
| **Deserts &amp; sandy coasts** | Procedural pen-and-ink dunes for sand deserts and sandy coastlines, with adjustable spacing, crest shape, shading and ripples. Rocky deserts use flow-line marks. |
| **Settlements &amp; roads** | Place settlements and route terrain-aware roads across passes and valleys, with customizable map labels and road styles. |
| **Contours and palettes** | Contour lines with index lines, and several relief palettes. |
| **High-resolution export** | PNG up to 16K, optionally as 4 parts or a selected region. |
| **Optional WebGPU** | Speeds up terrain preparation and tile rendering when your browser supports it. Everything works without it. |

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

By contributing, you agree that your contribution is licensed under the AGPL-3.0, with the export permission described in [NOTICE.md](NOTICE.md).

## Support the project

If Hatchlas saved you time, you can sponsor development:

- [GitHub Sponsors](https://github.com/sponsors/timvandingenen1993)
- [Ko-fi](https://ko-fi.com/timvandingenen1993)

## License

Licensed under the [GNU Affero General Public License v3.0 or later](LICENSE), with an additional permission: files you generate with the app are not covered by it. See [NOTICE.md](NOTICE.md) for details, third-party credits and data attribution.

## Acknowledgements

Elevation data contains data sourced from the [LINZ Data Service](https://data.linz.govt.nz/), licensed for reuse under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
