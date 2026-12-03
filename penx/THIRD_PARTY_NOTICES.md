# Third-Party Notices & Resource Provenance

PenX is a clean-room, local-only `.pen` engine and editor. It ships zero proprietary binaries, bundles, or assets from Pen (`pen.dev`). All external icon tables, font metadata, and optional runtime libraries used or referenced by PenX are documented below.

## Bundled Data & Clean-Room Tables

| Resource | File | Upstream Project | License | Notes |
| --- | --- | --- | --- | --- |
| Lucide icon paths | `penx/render/icons.json` | [Lucide Icons](https://lucide.dev) | ISC License | SVG path definitions for `lucide` `icon_font` glyphs. |
| Phosphor icon paths | `penx/render/icons.json` | [Phosphor Icons](https://phosphoricons.com) | MIT License | SVG path definitions for `phosphor` `icon_font` glyphs. |
| Material Symbols glyphs | `penx/render/icons.json` | [Google Material Symbols](https://fonts.google.com/icons) | Apache License 2.0 | Codepoint/path metadata for `material` `icon_font` glyphs. |
| Feather icon paths | `penx/render/icons.json` | [Feather Icons](https://feathericons.com) | MIT License | SVG path definitions for `feather` `icon_font` glyphs. |
| Google Fonts catalog | `penx/font_catalog.py` | [Google Fonts](https://fonts.google.com) | Apache 2.0 / SIL OFL 1.1 (fonts themselves are NOT bundled) | Family names, weight axes, and stylesheet URL construction metadata only. No font binaries are redistributed. |
| Built-in guides & styles | `penx/guides.py`, `penx/styles.py` | PenX original clean-room content | MIT (PenX) | Authored specifically for PenX's local workflow and schema v2.26. |

## Optional Python Runtime Dependencies

| Package | Role in PenX | License |
| --- | --- | --- |
| `fontTools` | OpenType/TrueType glyph metrics, variable-font `HVAR`/`fvar`, `GPOS`/`kern` kerning, and `SVGPathPen` outline extraction | MIT License |
| `Pillow` | PNG/JPEG/WebP raster verification, mesh gradient encoding, pixel diff image generation | MIT-CMU License |
| `Playwright` | Optional Chromium rasterization (`shot`, raster/PDF export), JS sandbox execution (`execute`), and local `browser` capture | Apache License 2.0 |
| `PyMuPDF` (`fitz`) | Optional PDF inspection and verification in tests | AGPL-3.0 / Commercial (used only as an optional test/verification tool, not bundled into PenX runtime) |
| `pytest` | Test runner (development only) | MIT License |

## Optional Pen Reference Comparison (`--pen-app` / `--pen-exports` / `--pen-mcp`)

PenX requires **no** Pen installation for any core command (`validate`, `inspect`, `diff`, `apply`, `repair`, `render`, `shot`, `export`, `view`, `studio`, `serve`, `lint`, `tokens`, `sync`, `fixture`, `matrix`, `report`, `benchmark`). When a user explicitly supplies their own local Pen export folder or snapshot path via `--pen-exports`, `--pen-mcp`, or `--pen-app`, PenX reads those files strictly read-only to compute compatibility reports and never modifies, redistributes, or executes the Pen application.
