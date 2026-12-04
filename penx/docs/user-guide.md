# PenX 1.0 User Guide

PenX is a local-first toolset for authoring, editing, validating, auditing, previewing, and exporting `.pen` (schema v2.26) design documents without requiring the Pen desktop app, any cloud account, or external network access.

## Installation (Windows / Offline)

PenX ships with standard Python packaging (`pyproject.toml`) and an offline Windows installation workflow:

```powershell
# Online or local editable install
python -m pip install -e .

# Build an offline wheelhouse for air-gapped Windows machines
python packaging/build_wheelhouse.py -o wheelhouse

# Install cleanly into an isolated venv with --no-index
powershell -ExecutionPolicy Bypass -File packaging/install_offline.ps1 -Wheelhouse .\wheelhouse
```

Optional extras:
- `penx[fonts]`: `fontTools` for OpenType/TrueType/variable-font glyph metrics, GPOS kerning, and vector icon path extraction.
- `penx[imaging]`: `Pillow` for pixel diff generation and mesh gradient rasterization.
- `penx[browser]`: `Playwright` for headless Chromium raster/PDF export, JS sandbox `execute`, and local `browser` capture.
- `penx[desktop]`: `pywebview` for PenX Desktop (`penx desktop` / `penx-desktop`), which renders with the system Microsoft Edge WebView2 runtime on Windows.

### PenX Desktop (standalone window)

`penx desktop` opens the Studio editor in its own window. The page loads from memory and calls the editor in process, so nothing listens on a port. Open and create documents with the 새 파일/열기 buttons (Ctrl+N / Ctrl+O) or the recent-files list; closing with unsaved changes asks first. To build a windowed `penx-desktop.exe` with PyInstaller:

```powershell
pyinstaller packaging/penx-desktop.spec
```

Then `penx install-assoc --executable <path>\penx-desktop.exe` opens `.pen` files in it on double-click.

### Optional Windows `.pen` File Association

Preview planned per-user HKCU registry keys first (read-only by default):

```powershell
python -m penx install-assoc --dry-run
```

Apply only when you explicitly approve (creates a JSON backup under `%USERPROFILE%\.penx\backups\`):

```powershell
python -m penx install-assoc --yes
```

## Core CLI Commands

| Command | Purpose |
| --- | --- |
| `penx validate FILE.pen [--strict] [--json]` | Validate `.pen` schema, references, cycles, variables, and imports |
| `penx inspect FILE.pen [--tree] [--node ID]` | Summarize pages, nodes, tokens, reusable components, and encoding |
| `penx diff OLD.pen NEW.pen` | Produce deterministic JSON patch diff |
| `penx apply FILE.pen PATCH.json [--dry-run]` | Apply JSON patch safely with validation gate and `.bak-N` backup |
| `penx repair FILE.pen [-o OUT.pen] [--dry-run]` | Salvage damaged JSON/BOM/comments/truncation or migrate v1.0 legacy files |
| `penx render FILE.pen [-o OUT.html] [--no-layout]` | Render HTML using PenX's shared pure-Python layout engine (`--font-dir` supported) |
| `penx export FILE.pen -f FORMAT -o OUT` | Export `png`, `jpeg`, `webp`, true vector `svg`, multi-page `pdf`, `html-css`, `html-tailwind` (`--all-pages`, `--node`, `--package-assets`) |
| `penx shot FILE.pen [--widths 375,768,1280]` | Capture offline multi-width screenshots and detect horizontal scroll |
| `penx lint FILE.pen [--strict] [--json]` | Audit clipped overflow, WCAG 2.1 AA contrast, raw colors vs tokens, and spacing |
| `penx tokens FILE.pen -o OUT_DIR` | Export W3C `tokens.json`, CSS custom properties `tokens.css`, `design-system.md`, and `design-system.html` |
| `penx sync FILE.pen [--dry-run]` | Sync external imported `.pen` libraries while preserving instance overrides & themes |
| `penx view FILE.pen` | Open the read-only interactive viewer (layers, inspector, pan/zoom, responsive compare, drag-drop) |
| `penx studio FILE.pen [FILE2.pen ...] [--new]` | Open the multi-tab interactive PenX Studio canvas editor (`edit` alias) |
| `penx desktop [FILE.pen ...] [--new] [--debug]` | Open PenX Studio in a standalone desktop window with no local server (`app` alias; needs `penx[desktop]`) |
| `penx serve [FILE.pen] [--preview] [--selection-only] [--review]` | Run the local MCP server on stdio for AI agent collaboration |
| `penx mcp-config [--client claude\|cursor\|codex\|antigravity]` | Print ready-to-paste MCP client configuration JSON |
| `penx report FILES... -o OUT_DIR` | Generate compatibility reports (`report.json`, `report.md`, `feature-matrix.md`) |
| `penx matrix [-o FILE]` | Export the PenX feature support matrix |
| `penx benchmark [--sizes 1000,10000,50000]` | Run large-document performance benchmarks |

## Security & Data Safety Guarantees
- **Read-only operations never mutate input files**: `validate`, `inspect`, `render`, `shot`, `export`, `lint`, `tokens`, `view`, and `report` never alter `.pen` files.
- **Atomic writes with backups & conflict checks**: Edits write via temporary file + `os.replace`, keep `.bak-N` backups, detect external disk modifications via SHA-256, and maintain crash-recovery snapshots under `~/.penx/recovery/`.
- **Strict local boundary**: UNC paths, network shares, and remote URLs are refused for imports, assets, browser capture, and rendering. Document `script` nodes are never auto-executed.
