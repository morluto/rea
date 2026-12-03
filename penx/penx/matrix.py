"""Feature support matrix for PenX (roadmap M0).

Tracks every .pen 2.26 feature, rendering/export capability, MCP tool, viewer/editor
capability, and platform target with explicit status:
- supported: implemented and verified by automated tests;
- approximate: implemented with known fidelity gap documented in notes;
- unsupported: intentionally omitted or not yet implemented;
- unverified: implemented or partially ported without verification against Pen 2.0.0.
"""
from __future__ import annotations

from collections import Counter
from dataclasses import asdict, dataclass

STATUSES = ("supported", "approximate", "unsupported", "unverified")


@dataclass(frozen=True)
class Feature:
    id: str
    category: str
    feature: str
    status: str
    milestone: str
    notes: str = ""
    evidence: str = ""

    def as_dict(self) -> dict:
        return asdict(self)


# Kept synchronized with implemented and verified capabilities at every milestone.
FEATURES: tuple[Feature, ...] = (
    # ---- Document Format & Migrations ----
    Feature("doc.schema-2.26", "Document Model", "Schema 2.26 load, validate, inspect, diff, apply",
            "supported", "M0", "Pen 2.0.0 $mn validator + identity/reference/cycle/variable/coord checks",
            "tests/test_validate.py, tests/test_patch.py, tests/conformance/"),
    Feature("doc.migrate-2.0-2.26", "Document Model", "Schema migrations 2.0 -> 2.26",
            "supported", "M0", "Ported Pen Fit steps L3n..c5n", "tests/conformance/"),
    Feature("doc.migrate-1.0", "Document Model", "Schema 1.0 -> 2.0 -> 2.26 conversion",
            "supported", "M1", "Ported Pen O3n/oge legacy node & connection converter",
            "tests/test_m1_document_model.py, tests/test_penio.py"),
    Feature("doc.unknown-props", "Document Model", "Preserve unknown properties on round-trip",
            "supported", "M1", "Unknown keys emit warning and remain in JSON across load/edit/save",
            "tests/test_m1_document_model.py, tests/test_patch.py"),
    Feature("doc.corrupt-recovery", "Document Model", "Corrupt file salvage & repair mode",
            "supported", "M1", "penx repair salvages BOM/comments/trailing commas/truncation/pages/IDs with backup",
            "tests/test_m1_document_model.py"),
    Feature("doc.imports", "Document Model", "External .pen imports (components & variables)",
            "supported", "M1", "Local relative imports with cycle detection, UNC block, alias:id & $alias:var resolution",
            "tests/test_m1_document_model.py"),
    Feature("doc.variants-slots", "Document Model", "Component variants selection & slot overrides",
            "supported", "M1", "Pen kv/QX/Rst variant resolution + slot targets & child overrides",
            "tests/test_m1_document_model.py"),
    Feature("doc.save-conflict-history", "Document Model", "Save conflict detection & recovery history",
            "supported", "M1", "SHA-256 disk conflict check, undo/redo history, PenX recovery snapshots",
            "tests/test_m1_document_model.py"),

    # ---- Nodes & Components ----
    Feature("node.page-frame-group", "Nodes", "page, frame, group containers",
            "supported", "M0", "Expanded and rendered with Pen export parity", "tests/test_render.py"),
    Feature("node.shapes", "Nodes", "rectangle, ellipse (arc/ring), polygon, line, path",
            "supported", "M0", "CSS box and SVG paths with Bezier arcs and rounded polygons", "tests/test_render.py"),
    Feature("node.text", "Nodes", "text (auto, fixed-width, fixed-width-height)",
            "supported", "M0", "Line breaks, alignment, variable bindings", "tests/test_compare.py"),
    Feature("node.text-styled-runs", "Nodes", "Text partial styled runs (array content) & underline/strikethrough/href",
            "supported", "M3", "Renders per-run spans/safe links, underline, strikethrough & measures per-run layout",
            "tests/test_m3_rendering.py"),
    Feature("node.icon", "Nodes", "icon nodes (Lucide, Feather, Material Symbols, Phosphor)",
            "supported", "M3", "Extracts vector glyph <path> outline via fontTools when installed; SVG <text> fallback",
            "tests/test_m3_rendering.py, tests/test_render.py"),
    Feature("node.ref", "Nodes", "Component instances (ref) & nested descendants overrides",
            "supported", "M0", "Matches Pen Pce/getNodeByPath expansion", "tests/test_render.py"),
    Feature("node.note", "Nodes", "Sticky note nodes",
            "supported", "M0", "Validated and omitted from code export like Pen", "tests/test_render.py"),
    Feature("node.browser", "Nodes", "Canvas browser nodes (local pages only)",
            "supported", "M0", "Local file/loopback only; remote requests blocked", "tests/test_browser.py"),
    Feature("node.script", "Nodes", "Script nodes (security policy: no auto-execution)",
            "unsupported", "M3", "Explicit policy: never auto-executed; reported per-node as script.policy-no-auto-exec",
            "tests/test_m3_rendering.py"),

    # ---- Fills, Strokes & Effects ----
    Feature("fill.color-gradient", "Visuals", "Solid color, linear/radial/angular gradients, blend modes",
            "supported", "M0", "CSS + real SVG <linearGradient>/<radialGradient> defs + all 18 blend modes",
            "tests/test_m3_rendering.py, tests/test_report.py"),
    Feature("fill.image", "Visuals", "Image fills (cover, contain, stretch, opacity)",
            "supported", "M0", "Local/relative/embedded URLs; UNC/network shares blocked", "tests/test_report.py"),
    Feature("fill.image-transform", "Visuals", "Image fill 2D affine crop transform",
            "supported", "M3", "Applies CSS matrix(a,b,c,d,tx*w,ty*h) inside clipped layer",
            "tests/test_m3_rendering.py"),
    Feature("fill.mesh-shader", "Visuals", "Mesh gradient & GLSL shader fills",
            "approximate", "M3", "Mesh rendered as smooth bilinear PNG data URI; shaders reported unresolved by policy",
            "tests/test_m3_rendering.py"),
    Feature("stroke.css", "Visuals", "CSS box strokes (uniform, per-side, inner/center/outer, dash)",
            "supported", "M0", "Matches Pen HSe stroke CSS", "tests/test_compare.py"),
    Feature("stroke.svg-outline", "Visuals", "SVG vector stroke-to-outline path expansion & inner/outer align",
            "supported", "M3", "Pure-Python stroke_to_outline (caps/joins/align/dash, Q arcs, zero Pen wasm)",
            "tests/test_m3_rendering.py"),
    Feature("effect.shadow-blur", "Visuals", "Outer/inner shadow, layer blur, backdrop blur",
            "supported", "M0", "Matches Pen drop-shadow/box-shadow/filter/backdropFilter", "tests/test_report.py"),

    # ---- Layout & Typography ----
    Feature("layout.flexbox", "Layout", "Auto-layout flexbox (direction, gap, padding, justify, align)",
            "supported", "M2", "Shared pure-Python Jz layout pass matches Pen Export boxes on 4 baselines",
            "tests/test_m2_layout.py, tests/test_report.py"),
    Feature("layout.shared-fast", "Layout", "Fast shared layout engine across render/shot/view/execute/Export",
            "supported", "M2", "Default render/shot/view/execute/Export all share penx.layout (0ms Chromium startup)",
            "tests/test_m2_layout.py, tests/test_report.py"),
    Feature("layout.font-dir", "Layout", "Custom --font-dir metrics during layout pass",
            "supported", "M2", "FontResolver reads OpenType/TrueType/variable font metrics from --font-dir and doc fonts",
            "tests/test_m2_layout.py, tests/test_report.py"),
    Feature("layout.cjk-variable-fonts", "Layout", "Hangul/CJK wrapping, Noto fallback & variable font metrics",
            "supported", "M2", "Noto 47 fallback, unrounded line box, HVAR variable font wght deltas, CJK wrapping",
            "tests/test_m2_layout.py"),
    Feature("layout.incremental", "Layout", "Partial/incremental layout recalculation for large documents",
            "supported", "M2", "LayoutCache hashes top-level subtrees and reuses unchanged boxes on edits",
            "tests/test_m2_layout.py"),

    # ---- Export ----
    Feature("export.html-css", "Export", "HTML/CSS code export",
            "supported", "M4", "Pure-Python penx.codegen + built-in Google Fonts catalog (zero Pen app / Playwright)",
            "tests/test_m4_standalone.py, tests/test_compare.py, tests/test_report.py"),
    Feature("export.html-tailwind", "Export", "HTML/Tailwind code export",
            "supported", "M4", "Pure-Python CSS-to-Tailwind v4 utility serializer & scaffold (zero Pen app / Playwright)",
            "tests/test_m4_standalone.py, tests/test_app_tools.py"),
    Feature("export.raster", "Export", "PNG, JPEG, WebP raster export with visual bounds, scale & quality",
            "supported", "M5", "Unclipped shadow/stroke visual bounds, alpha PNG/WebP, opaque JPEG, scale clamp & penx export CLI",
            "tests/test_m5_export.py, tests/test_serve.py"),
    Feature("export.svg", "Export", "True vector SVG export (no <foreignObject>)",
            "supported", "M5", "Pure-Python vector SVG writer (defs/gradients/filters/clipPath/text/tspan/stroke outlines, zero foreignObject)",
            "tests/test_m5_export.py"),
    Feature("export.pdf", "Export", "Multi-page PDF export",
            "supported", "M5", "Exact per-page dimensions, crisp vector text, verified by PyMuPDF reopen audit & --all-pages CLI",
            "tests/test_m5_export.py, tests/test_serve.py"),
    Feature("export.batch-package", "Export", "Batch multi-page/node export & local asset packaging",
            "supported", "M5", "penx export --all-pages / --node / --package-assets (UNC/network shares refused)",
            "tests/test_m5_export.py"),

    # ---- Pen Independence ----
    Feature("standalone.no-pen-app", "Independence", "Zero Pen app / snapshot dependency on all core paths",
            "supported", "M4", "Built-in guides, styles, codegen, font catalog, browser page API & DOM importer + THIRD_PARTY_NOTICES.md",
            "tests/test_m4_standalone.py, tests/test_browser.py"),

    # ---- MCP & AI Integration ----
    Feature("mcp.core-tools", "MCP", "execute, save, get_app_state, open_canvas, start_task",
            "supported", "M0", "JSON-RPC 2.0 stdio server with Pen tool schemas", "tests/test_serve.py"),
    Feature("mcp.skills-styles", "MCP", "read_skill & get_style standalone built-in guides/styles",
            "supported", "M4", "Clean-room built-in penx.guides (25 docs) & penx.styles (6 archetypes); optional --pen-app override",
            "tests/test_m4_standalone.py, tests/test_app_tools.py"),
    Feature("mcp.selection-review", "MCP", "Live viewer selection/viewport sync, multi-canvas & AI diff approve/reject",
            "supported", "M7", "Preview<->App live selection/viewport/active-page sync, --selection-only subtree lock, multi-canvas switching, --review staged diff approve/reject",
            "tests/test_m7_ai_integration.py"),
    Feature("mcp.design-lint", "MCP", "Overflow, WCAG contrast & token consistency audit",
            "supported", "M7", "penx lint CLI & penx.lint: clipped overflow, zero-size collapse, WCAG 2.1 AA contrast, raw-color token & sibling gap consistency",
            "tests/test_m7_ai_integration.py"),

    # ---- Viewer, Editor, Design System, Packaging ----
    Feature("ui.preview-readonly", "Viewer & Editor", "M6a read-only live preview (file watch & MCP preview)",
            "supported", "M6a", "Page switch, zoom/scroll preserve, paced loopback responses", "tests/test_preview.py"),
    Feature("ui.viewer-interactive", "Viewer & Editor", "M6b layers, inspector, selection, pan/zoom, responsive, drag-drop",
            "supported", "M6b", "Layer tree + search, property inspector, canvas click/hover overlay, pan/zoom preserve, 375/768/1280 responsive compare & read-only drop",
            "tests/test_m6b_viewer.py, tests/test_preview.py"),
    Feature("ui.canvas-editor", "Viewer & Editor", "M8 full canvas editor (tools, multi-select, align, boolean, undo/redo)",
            "supported", "M8", "penx studio/edit interactive editor, 2D boolean ops (union/subtract/intersect/exclude), align/distribute/snap, group/mask, undo/redo/save",
            "tests/test_m8_editor.py"),
    Feature("ds.system-sync", "Design System", "M9 component/variant/slot editor, tokens/themes, library sync & export",
            "supported", "M9", "make/instantiate/detach/push/reset components, variants & slots CRUD, variables/themes, penx sync multi-doc library reconciliation, penx tokens (W3C JSON, CSS vars, MD/HTML docs)",
            "tests/test_m9_design_system.py"),
    Feature("pkg.v1-windows", "Packaging", "M10 Windows package, offline install, tabs, settings, recovery, 50k bench",
            "supported", "M10", "pyproject.toml v1.0.0, PyInstaller spec, offline wheelhouse installer, HKCU install-assoc with backup, multi-tab Studio, SettingsStore, McpLifecycle, 1k/10k/50k benchmarks (Windows verified; macOS/Linux unverified)",
            "tests/test_m10_productization.py, docs/performance.md"),
)


def summary(features: tuple[Feature, ...] = FEATURES) -> dict:
    counts = {s: 0 for s in STATUSES}
    by_milestone: dict[str, Counter] = {}
    for f in features:
        counts[f.status] = counts.get(f.status, 0) + 1
        by_milestone.setdefault(f.milestone, Counter())[f.status] += 1
    return {
        "total": len(features),
        "counts": counts,
        "byMilestone": {m: dict(c) for m, c in by_milestone.items()},
    }


def as_dict(features: tuple[Feature, ...] = FEATURES) -> dict:
    return {
        "summary": summary(features),
        "features": [f.as_dict() for f in features],
    }


def markdown(features: tuple[Feature, ...] = FEATURES) -> str:
    s = summary(features)
    c = s["counts"]
    lines = [
        "# PenX Feature Support Matrix",
        "",
        f"Total {s['total']} · supported {c['supported']} · approximate {c['approximate']} · "
        f"unsupported {c['unsupported']} · unverified {c['unverified']}",
        "",
    ]
    categories: list[str] = []
    for f in features:
        if f.category not in categories:
            categories.append(f.category)
    for cat in categories:
        lines += [
            f"## {cat}",
            "",
            "| ID | Feature | Status | Milestone | Notes | Evidence |",
            "| --- | --- | --- | --- | --- | --- |",
        ]
        for f in features:
            if f.category != cat:
                continue
            notes = f.notes.replace("|", "/")
            ev = f.evidence.replace("|", "/")
            lines.append(f"| `{f.id}` | {f.feature} | **{f.status}** | {f.milestone} | {notes} | {ev} |")
        lines.append("")
    return "\n".join(lines)


__all__ = ["Feature", "FEATURES", "STATUSES", "summary", "as_dict", "markdown"]
