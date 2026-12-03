# PenX 1.0 Developer Guide

## Architecture Overview

PenX is structured in clean inward-flowing layers with zero Pen application dependency:

1. **Document Model & Persistence** (`penio.py`, `schema.py`, `migrate.py`, `model.py`, `check.py`, `patch.py`, `imports.py`, `repair.py`, `session.py`):
   - Loads v1.0 through v2.26 `.pen` documents, preserves unknown keys, validates schema & references, resolves local imports with cycle detection, and manages undo/redo/conflict/recovery sessions.
2. **Shared Layout Engine** (`layout.py`, `fonts.py`, `font_catalog.py`):
   - Pure-Python port of Pen's auto-layout flexbox pass (`Jz`), OpenType/TrueType/variable-font (`fvar`/`HVAR`) & `GPOS`/`kern` text measurement with 47-font Noto fallback, and `LayoutCache` incremental dirty-subtree hashing.
3. **Rendering & 7-Format Export** (`render/tree.py`, `render/props.py`, `render/html.py`, `render/stroke.py`, `render/mesh.py`, `render/svgpath.py`, `codegen.py`, `export_svg.py`, `export.py`):
   - Variant/slot/instance expansion, pure-Python Skia-exact stroke-to-outline expansion (`stroke_to_outline`), pure-Python HTML/CSS & Tailwind v4 serializer, pure-vector SVG writer (zero `<foreignObject>`), visual-bounds raster PNG/JPEG/WebP, multi-page PDF, and `--package-assets`.
4. **Quality, Design Systems & Interactive Authoring** (`lint.py`, `geometry.py`, `editor_ops.py`, `design_system.py`, `settings.py`, `preview.py`, `studio.py`):
   - Overflow/WCAG contrast/token linter, exact planar 2D polygon boolean ops (`union`/`subtract`/`intersect`/`exclude`), atomic editor commands, multi-document library synchronization, W3C tokens & CSS/docs exporter, interactive loopback Viewer & multi-tab Studio.
5. **MCP Server & Local Browser Tool** (`serve.py`, `lifecycle.py`, `guides.py`, `styles.py`, `tools/app.py`, `tools/execute.py`, `tools/browser.py`, `tools/page_api.js`, `tools/dom_import.py`):
   - Clean-room built-in guides (25 docs), style archetypes, selection-scoped editing, staged diff review (`approve`/`reject`), multi-canvas switching, and local-only DOM capture/import.

## Running Tests & Verification

```powershell
# Full test suite
python -m pytest tests -q -rs

# Focused milestone suites
python -m pytest tests/test_m0_matrix_mcp.py tests/test_m1_document_model.py tests/test_m2_layout.py tests/test_m3_rendering.py tests/test_m4_standalone.py tests/test_m5_export.py tests/test_m6b_viewer.py tests/test_m7_ai_integration.py tests/test_m8_editor.py tests/test_m9_design_system.py tests/test_m10_productization.py -q -rs

# Regenerate feature matrix
python -m penx matrix -o docs/feature-matrix.md

# Large-document performance benchmark
python -m penx benchmark --sizes 1000,10000,50000 -o docs/performance.md
```

## Platform Verification Scope

- **Windows (x64, Python 3.14)**: Fully verified across all unit, integration, Chromium Playwright, Pillow, PyMuPDF, isolated venv offline install, and 1k/10k/50k benchmarks.
- **macOS & Linux**: Pure-Python code paths (`validate`, `render`, `layout`, `export` for `svg`/`html-css`/`html-tailwind`, `lint`, `tokens`, `sync`, `studio`, `serve`) use portable `pathlib`/stdlib APIs, and `file_assoc.py` explicitly guards `win32` registry calls; however, native macOS and Linux runtime execution and font fallback parity have **not** been directly measured in this environment.
