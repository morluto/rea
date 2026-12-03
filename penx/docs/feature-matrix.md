# PenX Feature Support Matrix

Total 45 · supported 43 · approximate 1 · unsupported 1 · unverified 0

## Document Model

| ID | Feature | Status | Milestone | Notes | Evidence |
| --- | --- | --- | --- | --- | --- |
| `doc.schema-2.26` | Schema 2.26 load, validate, inspect, diff, apply | **supported** | M0 | Pen 2.0.0 $mn validator + identity/reference/cycle/variable/coord checks | tests/test_validate.py, tests/test_patch.py, tests/conformance/ |
| `doc.migrate-2.0-2.26` | Schema migrations 2.0 -> 2.26 | **supported** | M0 | Ported Pen Fit steps L3n..c5n | tests/conformance/ |
| `doc.migrate-1.0` | Schema 1.0 -> 2.0 -> 2.26 conversion | **supported** | M1 | Ported Pen O3n/oge legacy node & connection converter | tests/test_m1_document_model.py, tests/test_penio.py |
| `doc.unknown-props` | Preserve unknown properties on round-trip | **supported** | M1 | Unknown keys emit warning and remain in JSON across load/edit/save | tests/test_m1_document_model.py, tests/test_patch.py |
| `doc.corrupt-recovery` | Corrupt file salvage & repair mode | **supported** | M1 | penx repair salvages BOM/comments/trailing commas/truncation/pages/IDs with backup | tests/test_m1_document_model.py |
| `doc.imports` | External .pen imports (components & variables) | **supported** | M1 | Local relative imports with cycle detection, UNC block, alias:id & $alias:var resolution | tests/test_m1_document_model.py |
| `doc.variants-slots` | Component variants selection & slot overrides | **supported** | M1 | Pen kv/QX/Rst variant resolution + slot targets & child overrides | tests/test_m1_document_model.py |
| `doc.save-conflict-history` | Save conflict detection & recovery history | **supported** | M1 | SHA-256 disk conflict check, undo/redo history, PenX recovery snapshots | tests/test_m1_document_model.py |

## Nodes

| ID | Feature | Status | Milestone | Notes | Evidence |
| --- | --- | --- | --- | --- | --- |
| `node.page-frame-group` | page, frame, group containers | **supported** | M0 | Expanded and rendered with Pen export parity | tests/test_render.py |
| `node.shapes` | rectangle, ellipse (arc/ring), polygon, line, path | **supported** | M0 | CSS box and SVG paths with Bezier arcs and rounded polygons | tests/test_render.py |
| `node.text` | text (auto, fixed-width, fixed-width-height) | **supported** | M0 | Line breaks, alignment, variable bindings | tests/test_compare.py |
| `node.text-styled-runs` | Text partial styled runs (array content) & underline/strikethrough/href | **supported** | M3 | Renders per-run spans/safe links, underline, strikethrough & measures per-run layout | tests/test_m3_rendering.py |
| `node.icon` | icon nodes (Lucide, Feather, Material Symbols, Phosphor) | **supported** | M3 | Extracts vector glyph <path> outline via fontTools when installed; SVG <text> fallback | tests/test_m3_rendering.py, tests/test_render.py |
| `node.ref` | Component instances (ref) & nested descendants overrides | **supported** | M0 | Matches Pen Pce/getNodeByPath expansion | tests/test_render.py |
| `node.note` | Sticky note nodes | **supported** | M0 | Validated and omitted from code export like Pen | tests/test_render.py |
| `node.browser` | Canvas browser nodes (local pages only) | **supported** | M0 | Local file/loopback only; remote requests blocked | tests/test_browser.py |
| `node.script` | Script nodes (security policy: no auto-execution) | **unsupported** | M3 | Explicit policy: never auto-executed; reported per-node as script.policy-no-auto-exec | tests/test_m3_rendering.py |

## Visuals

| ID | Feature | Status | Milestone | Notes | Evidence |
| --- | --- | --- | --- | --- | --- |
| `fill.color-gradient` | Solid color, linear/radial/angular gradients, blend modes | **supported** | M0 | CSS + real SVG <linearGradient>/<radialGradient> defs + all 18 blend modes | tests/test_m3_rendering.py, tests/test_report.py |
| `fill.image` | Image fills (cover, contain, stretch, opacity) | **supported** | M0 | Local/relative/embedded URLs; UNC/network shares blocked | tests/test_report.py |
| `fill.image-transform` | Image fill 2D affine crop transform | **supported** | M3 | Applies CSS matrix(a,b,c,d,tx*w,ty*h) inside clipped layer | tests/test_m3_rendering.py |
| `fill.mesh-shader` | Mesh gradient & GLSL shader fills | **approximate** | M3 | Mesh rendered as smooth bilinear PNG data URI; shaders reported unresolved by policy | tests/test_m3_rendering.py |
| `stroke.css` | CSS box strokes (uniform, per-side, inner/center/outer, dash) | **supported** | M0 | Matches Pen HSe stroke CSS | tests/test_compare.py |
| `stroke.svg-outline` | SVG vector stroke-to-outline path expansion & inner/outer align | **supported** | M3 | Pure-Python stroke_to_outline (caps/joins/align/dash, Q arcs, zero Pen wasm) | tests/test_m3_rendering.py |
| `effect.shadow-blur` | Outer/inner shadow, layer blur, backdrop blur | **supported** | M0 | Matches Pen drop-shadow/box-shadow/filter/backdropFilter | tests/test_report.py |

## Layout

| ID | Feature | Status | Milestone | Notes | Evidence |
| --- | --- | --- | --- | --- | --- |
| `layout.flexbox` | Auto-layout flexbox (direction, gap, padding, justify, align) | **supported** | M2 | Shared pure-Python Jz layout pass matches Pen Export boxes on 4 baselines | tests/test_m2_layout.py, tests/test_report.py |
| `layout.shared-fast` | Fast shared layout engine across render/shot/view/execute/Export | **supported** | M2 | Default render/shot/view/execute/Export all share penx.layout (0ms Chromium startup) | tests/test_m2_layout.py, tests/test_report.py |
| `layout.font-dir` | Custom --font-dir metrics during layout pass | **supported** | M2 | FontResolver reads OpenType/TrueType/variable font metrics from --font-dir and doc fonts | tests/test_m2_layout.py, tests/test_report.py |
| `layout.cjk-variable-fonts` | Hangul/CJK wrapping, Noto fallback & variable font metrics | **supported** | M2 | Noto 47 fallback, unrounded line box, HVAR variable font wght deltas, CJK wrapping | tests/test_m2_layout.py |
| `layout.incremental` | Partial/incremental layout recalculation for large documents | **supported** | M2 | LayoutCache hashes top-level subtrees and reuses unchanged boxes on edits | tests/test_m2_layout.py |

## Export

| ID | Feature | Status | Milestone | Notes | Evidence |
| --- | --- | --- | --- | --- | --- |
| `export.html-css` | HTML/CSS code export | **supported** | M4 | Pure-Python penx.codegen + built-in Google Fonts catalog (zero Pen app / Playwright) | tests/test_m4_standalone.py, tests/test_compare.py, tests/test_report.py |
| `export.html-tailwind` | HTML/Tailwind code export | **supported** | M4 | Pure-Python CSS-to-Tailwind v4 utility serializer & scaffold (zero Pen app / Playwright) | tests/test_m4_standalone.py, tests/test_app_tools.py |
| `export.raster` | PNG, JPEG, WebP raster export with visual bounds, scale & quality | **supported** | M5 | Unclipped shadow/stroke visual bounds, alpha PNG/WebP, opaque JPEG, scale clamp & penx export CLI | tests/test_m5_export.py, tests/test_serve.py |
| `export.svg` | True vector SVG export (no <foreignObject>) | **supported** | M5 | Pure-Python vector SVG writer (defs/gradients/filters/clipPath/text/tspan/stroke outlines, zero foreignObject) | tests/test_m5_export.py |
| `export.pdf` | Multi-page PDF export | **supported** | M5 | Exact per-page dimensions, crisp vector text, verified by PyMuPDF reopen audit & --all-pages CLI | tests/test_m5_export.py, tests/test_serve.py |
| `export.batch-package` | Batch multi-page/node export & local asset packaging | **supported** | M5 | penx export --all-pages / --node / --package-assets (UNC/network shares refused) | tests/test_m5_export.py |

## Independence

| ID | Feature | Status | Milestone | Notes | Evidence |
| --- | --- | --- | --- | --- | --- |
| `standalone.no-pen-app` | Zero Pen app / snapshot dependency on all core paths | **supported** | M4 | Built-in guides, styles, codegen, font catalog, browser page API & DOM importer + THIRD_PARTY_NOTICES.md | tests/test_m4_standalone.py, tests/test_browser.py |

## MCP

| ID | Feature | Status | Milestone | Notes | Evidence |
| --- | --- | --- | --- | --- | --- |
| `mcp.core-tools` | execute, save, get_app_state, open_canvas, start_task | **supported** | M0 | JSON-RPC 2.0 stdio server with Pen tool schemas | tests/test_serve.py |
| `mcp.skills-styles` | read_skill & get_style standalone built-in guides/styles | **supported** | M4 | Clean-room built-in penx.guides (25 docs) & penx.styles (6 archetypes); optional --pen-app override | tests/test_m4_standalone.py, tests/test_app_tools.py |
| `mcp.selection-review` | Live viewer selection/viewport sync, multi-canvas & AI diff approve/reject | **supported** | M7 | Preview<->App live selection/viewport/active-page sync, --selection-only subtree lock, multi-canvas switching, --review staged diff approve/reject | tests/test_m7_ai_integration.py |
| `mcp.design-lint` | Overflow, WCAG contrast & token consistency audit | **supported** | M7 | penx lint CLI & penx.lint: clipped overflow, zero-size collapse, WCAG 2.1 AA contrast, raw-color token & sibling gap consistency | tests/test_m7_ai_integration.py |

## Viewer & Editor

| ID | Feature | Status | Milestone | Notes | Evidence |
| --- | --- | --- | --- | --- | --- |
| `ui.preview-readonly` | M6a read-only live preview (file watch & MCP preview) | **supported** | M6a | Page switch, zoom/scroll preserve, paced loopback responses | tests/test_preview.py |
| `ui.viewer-interactive` | M6b layers, inspector, selection, pan/zoom, responsive, drag-drop | **supported** | M6b | Layer tree + search, property inspector, canvas click/hover overlay, pan/zoom preserve, 375/768/1280 responsive compare & read-only drop | tests/test_m6b_viewer.py, tests/test_preview.py |
| `ui.canvas-editor` | M8 full canvas editor (tools, multi-select, align, boolean, undo/redo) | **supported** | M8 | penx studio/edit interactive editor, 2D boolean ops (union/subtract/intersect/exclude), align/distribute/snap, group/mask, undo/redo/save | tests/test_m8_editor.py |

## Design System

| ID | Feature | Status | Milestone | Notes | Evidence |
| --- | --- | --- | --- | --- | --- |
| `ds.system-sync` | M9 component/variant/slot editor, tokens/themes, library sync & export | **supported** | M9 | make/instantiate/detach/push/reset components, variants & slots CRUD, variables/themes, penx sync multi-doc library reconciliation, penx tokens (W3C JSON, CSS vars, MD/HTML docs) | tests/test_m9_design_system.py |

## Packaging

| ID | Feature | Status | Milestone | Notes | Evidence |
| --- | --- | --- | --- | --- | --- |
| `pkg.v1-windows` | M10 Windows package, offline install, tabs, settings, recovery, 50k bench | **supported** | M10 | pyproject.toml v1.0.0, PyInstaller spec, offline wheelhouse installer, HKCU install-assoc with backup, multi-tab Studio, SettingsStore, McpLifecycle, 1k/10k/50k benchmarks (Windows verified; macOS/Linux unverified) | tests/test_m10_productization.py, docs/performance.md |
