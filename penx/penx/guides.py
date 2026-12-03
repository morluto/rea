"""Clean-room built-in PenX agent guides and skill documentation (roadmap M4).

Replaces reading `out/skills/pen-dev/` from a Pen installation so `read_skill` and
`start_task` work out of the box with zero Pen app dependency.
"""
from __future__ import annotations

import posixpath
import re


class GuideError(Exception):
    """Invalid or missing built-in guide path."""


_SKILL_MD = """\
# PenX Design & Canvas Skill

PenX is a local-first engine for reading, creating, editing, validating, previewing, and exporting `.pen` design documents (schema v2.26) without requiring any cloud account or external desktop editor.

## Workflow
1. Call `get_app_state` to inspect the active document, pages, top-level nodes, and selected nodes.
2. Load `pen-schema.md` and `execute.md` before mutating a document.
3. Call `get_style` when establishing a new visual direction, typography pairing, and color palette.
4. Make cohesive edits in `execute`, verify with `TakeScreenshot`, and call `save` when finished.

## Quick Reference
- `pen-schema.md` — Document JSON v2.26 structure, node types, layout, fills, strokes, variables, themes, components, variants, slots.
- `execute.md` — JavaScript sandbox API (`Get`, `Insert`, `Update`, `Delete`, `Copy`, `Move`, `Replace`, `Export`, `TakeScreenshot`, `FindEmptySpace`, `GetVariables`, `SetVariables`, `Print`).
- `generate.md` — Asset creation guidelines and local image workflow.
- `code-website.md` — Exporting HTML/CSS, Tailwind, and translating designs into web code.
- `whiteboard.md` — Freeform diagramming, sticky notes, flows, and connectors.
- `sitemap.md` — Information architecture and multi-page site maps.
- `scripts-and-shaders.md` — Document script nodes (never auto-executed by PenX) and shader policies.
- `competitive-research.md` — Capturing local pages and structuring visual comparisons.
- `pr-review.md` — Visual diffing and design review checklists.
- `recruiting-profiles.md` — Structured profile card layouts.
- `travel-plan.md` — Itinerary boards and timeline layouts.
- `guide/design-system.md` — Tokens, themes, reusable components, variants, and slots.
- `guide/components.md` — Component architecture and instance overrides.
- `guide/landing-page.md` — Landing page composition, hierarchy, and rhythm.
- `guide/web-app.md` — Dashboards, sidebars, toolbars, and dense UI surfaces.
- `guide/mobile-app.md` — Mobile viewports, touch targets, safe areas, and navigation bars.
- `guide/make-website-responsive.md` — Multi-breakpoint adaptation (375px / 768px / 1280px).
- `guide/tailwind.md` — Mapping `.pen` auto-layout and tokens to Tailwind utilities.
- `guide/code.md` — Code-ready layering, naming, and export hygiene.
- `guide/charts.md` — Vector data visualization patterns.
- `guide/table.md` — Auto-layout data tables and sticky headers.
- `guide/slides.md` — 16:9 presentation deck layout patterns.
- `guide/add-stacked-animations.md` — Layer ordering for motion-ready exports.
- `guide/whiteboard-example.md` — Example whiteboard structure.
"""

_PEN_SCHEMA_MD = """\
# Pen Document Schema (v2.26)

## Root Object
- `version`: `"2.26"` (PenX also migrates legacy `1.0` through `2.25` in memory).
- `children`: Array of `page` nodes (`{id, type: "page", name, children: [...]}`).
- `variables`: Optional map of named design tokens (`color`, `number`, `string`, `boolean`) supporting single values or themed arrays `[{value, theme: {axis: val}}]`.
- `themes`: Optional map of theme axes to allowed values, e.g. `{"mode": ["light", "dark"]}`.
- `imports`: Optional map of local library aliases to relative `.pen` file paths (network/UNC paths are refused).
- `fonts`: Optional list of document-local font descriptors.

## Node Types
- `page`: Top-level canvas page containing frames and shapes.
- `frame`: Container supporting auto-layout (`layout: "horizontal" | "vertical" | "none"`), `gap`, `padding`, `alignItems`, `justifyContent`, `clip`, `cornerRadius`, `fill`, `stroke`, `effect`, `children`, `slot`.
- `group`: Lightweight wrapper grouping positioned children.
- `rectangle`, `ellipse`, `line`, `polygon`, `path`: Vector shapes (`geometry` SVG path data for `path`, `polygonCount` for `polygon`).
- `text`: Typography node (`content`, `fontFamily`, `fontSize`, `fontWeight`, `fontStyle`, `lineHeight`, `letterSpacing`, `textAlign`, `textAlignVertical`, `textGrowth`, `underline`, `strikethrough`, `href`).
- `icon`: Icon glyph (`library`: `lucide` | `phosphor` | `material` | `feather`, `icon`, `weight`, `fill`).
- `ref`: Component instance referencing `ref: "<id>"` or `"<alias>:<id>"`, with optional `variant` map (`{axis: value}`), `descendants` override map, and `theme` override.
- `variants`: Component set (`reusable: {axis: [val1, val2]}`) with variant children matching axis values.
- `browser`, `note`, `prompt`, `context`, `script`: Specialized canvas nodes (`script` nodes are never auto-executed).

## Sizing & Layout
- `width` / `height`: Fixed number (px), `"fit_content"`, `"fit_content(N)"`, `"fill_container"`, or `"fill_container(N)"`.
- Constraints: `minWidth`, `maxWidth`, `minHeight`, `maxHeight`, `layoutIncludeStroke`.
- Auto-layout: `layout: "horizontal" | "vertical"`, `gap` (px), `padding` (number or `[v, h]` or `[t, r, b, l]`), `alignItems` (`start` | `center` | `end` | `stretch`), `justifyContent` (`start` | `center` | `end` | `space_between` | `space_around`).

## Appearance
- `fill`: Solid hex/rgba string, variable ref `"$token"`, or fill object / array of `{type: "color" | "gradient" | "image" | "mesh_gradient", ...}`.
- Stroke (flat v2.26 fields): `stroke` (fill string/object/array), `strokeWidth` (number or `{top, right, bottom, left}`), `strokeAlignment` (`"inner" | "center" | "outer"`), `strokeLinecap` (`"butt" | "round" | "square"`), `strokeLinejoin` (`"miter" | "bevel" | "round"`), `strokeDash` (number array).
- `effect`: `{type: "shadow" | "blur" | "background_blur", ...}` or list of effects.
- `opacity`: `0` to `1`; `rotation`: degrees; `flipX`/`flipY`: booleans; `blendMode`: CSS blend mode.
"""

_EXECUTE_MD = """\
# PenX `execute` Sandbox API

The `execute` tool runs a JavaScript snippet against the open `.pen` document inside an isolated worker. Failed calls roll back all document changes and new globals atomically.

## Document Mutation Helpers
- `Insert(parentId, nodeSpec, index?)` — Insert a new node (returns created node id).
- `Update(nodeId, patch)` — Merge updated properties onto an existing node.
- `Delete(nodeId)` — Remove a node from its parent.
- `Copy(nodeId, targetParentId, patch?)` — Duplicate a subtree under a target parent.
- `Move(nodeId, targetParentId, index?)` — Reparent or reorder a node.
- `Replace(nodeId, nodeSpec)` — Replace an existing node with a new spec.

## Query & Layout Helpers
- `Get(nodeId, visitor?)` — Inspect a node (or traverse with a visitor callback to search/filter nodes in bulk).
- `FindEmptySpace(pageId, {width, height, padding, direction})` — Compute non-overlapping placement coordinates.
- `GetVariables()` / `SetVariables(vars, {replace})` — Read or update design tokens and themes.
- `Print(value)` — Return structured text output in the tool response.

## Verification & Export
- `TakeScreenshot(nodeId, {scale})` — Render the node/page and attach an image for visual inspection.
- `Export(nodeIds, format, outputPath, options)` — Export to `png`, `jpeg`, `webp`, `svg`, `pdf`, `html-css`, or `html-tailwind`.

## Best Practices
- Batch related inserts/updates into one `execute` call rather than dozens of tiny edits.
- Use `FindEmptySpace` when placing new top-level screens on a page.
- Call `TakeScreenshot` after major visual changes to verify alignment, wrapping, and contrast.
"""

_GUIDES: dict[str, str] = {
    "SKILL.md": _SKILL_MD,
    "pen-schema.md": _PEN_SCHEMA_MD,
    "execute.md": _EXECUTE_MD,
    "generate.md": (
        "# Local Image & Asset Workflow\n\n"
        "PenX runs strictly locally with no cloud image generator. Place PNG, JPEG, WebP, or SVG assets "
        "in the document's folder (e.g. `assets/hero.png`) and reference them via relative paths in `fill`: "
        "`{type: \"image\", url: \"assets/hero.png\", mode: \"cover\"}`.\n"
        "Use `mode: \"cover\"` for photos, `\"contain\"` for logos/screenshots, and optional `transform` "
        "affine crop matrices `[a, b, c, d, tx, ty]` for focal framing.\n"
    ),
    "code-website.md": (
        "# Exporting Websites & Clean HTML/CSS/Tailwind\n\n"
        "- Name semantic frames clearly (`Header`, `Hero`, `FeatureGrid`, `Footer`) so exported `data-pencil-name` "
        "attributes map directly to code sections.\n"
        "- Use auto-layout (`horizontal`/`vertical`) with explicit `gap` and `padding` instead of manual `x`/`y` "
        "coordinates inside content containers.\n"
        "- Export with `penx export doc.pen -f html-css` or `-f html-tailwind` (add `--package-assets` to copy "
        "referenced local images and fonts beside the output).\n"
    ),
    "whiteboard.md": (
        "# Whiteboard & Diagramming Guide\n\n"
        "- Group ideas into labeled container frames with soft neutral backgrounds and 16–24px padding.\n"
        "- Use `note` or colored `frame` cards for sticky notes and `line` / `path` nodes with arrowheads for flows.\n"
        "- Keep text at 14–18px for readability at canvas overview zoom.\n"
    ),
    "sitemap.md": (
        "# Information Architecture & Sitemaps\n\n"
        "- Represent each route as a compact card (`width: 220`, `layout: \"vertical\"`, route label + key modules).\n"
        "- Arrange hierarchy top-down (`vertical` tiers of `horizontal` sibling rows) with consistent 32px column gaps.\n"
    ),
    "scripts-and-shaders.md": (
        "# Script & Shader Nodes Policy\n\n"
        "- PenX preserves `script` and `shader` node metadata across round-trips without data loss.\n"
        "- For local security, PenX **never auto-executes** document scripts during render, preview, export, or validation.\n"
        "- Prefer standard gradients (`linear`, `radial`, `angular`), `mesh_gradient`, and vector `path` geometry for portable visuals.\n"
    ),
    "competitive-research.md": (
        "# Local Capture & Visual Comparison\n\n"
        "- Use the `browser` tool (`load-page`, `screenshot-to-canvas`, `import-to-canvas`) on local `file:` or "
        "`localhost` pages to collect reference snapshots side by side.\n"
        "- Annotate key UX patterns with callout frames and structured comparison matrices.\n"
    ),
    "pr-review.md": (
        "# Design & PR Review Checklist\n\n"
        "1. Run `penx validate --strict` to verify zero schema/reference/import errors.\n"
        "2. Run `penx lint` to catch text clipping/overflow, WCAG contrast failures, and raw un-tokenized colors.\n"
        "3. Run `penx diff old.pen new.pen` and capture before/after screenshots to review visual diffs.\n"
    ),
    "recruiting-profiles.md": (
        "# Structured Profile Cards\n\n"
        "- Use a reusable `ProfileCard` component with `avatar` image fill, name/role stack, metric badges, and a "
        "`slot` for custom notes.\n"
    ),
    "travel-plan.md": (
        "# Travel Plan & Timeline Layouts\n\n"
        "- Organize days as vertical columns (`layout: \"vertical\"`, `gap: 12`) inside a horizontal board frame.\n"
        "- Use consistent time badges, location titles, and category color tokens.\n"
    ),
    "guide/design-system.md": (
        "# Design System Guide\n\n"
        "- Define semantic color, spacing, and typography tokens under root `variables` with multi-axis `themes` "
        "(e.g., `mode: [\"light\", \"dark\"]`).\n"
        "- Mark canonical building blocks `reusable: true` and group states/sizes in `variants` component sets.\n"
        "- Share tokens and components across documents with local `imports` and export CSS/JSON via `penx tokens`.\n"
    ),
    "guide/components.md": (
        "# Reusable Components, Variants & Slots\n\n"
        "- Set `reusable: true` on a master frame to instantiate it anywhere via `{type: \"ref\", ref: \"<id>\"}`.\n"
        "- Override specific descendant text or styles with `descendants: {\"childId\": {content: \"...\"}}`.\n"
        "- Use `variants` nodes (`reusable: {size: [\"sm\", \"md\", \"lg\"]}`) for multi-axis component matrices.\n"
        "- Declare `slot: [\"...\"]` on container frames where instances accept arbitrary nested children.\n"
    ),
    "guide/landing-page.md": (
        "# Landing Page Guide\n\n"
        "- Build desktop frames at `1440px` width (or `1280px`) with `layout: \"vertical\"`, `height: \"fit_content\"`.\n"
        "- Establish clear section rhythm: Navigation -> Hero (strong typographic focal point + single primary CTA) -> "
        "Social Proof / Metrics -> Feature Showcase -> Pricing/Comparison -> CTA Banner -> Footer.\n"
        "- Maintain generous vertical whitespace (80–120px section padding) and a max reading width of 60–72ch.\n"
    ),
    "guide/web-app.md": (
        "# Web Application & Dashboard Guide\n\n"
        "- Structure shells as a `horizontal` root frame (`Sidebar` fixed 240–260px + `Main` `fill_container`).\n"
        "- Inside `Main`, stack a fixed-height `Topbar` (56–64px) over a scrollable `Content` area with 24px padding.\n"
        "- Reserve strong accent colors for active states and primary actions; keep surfaces calm with subtle 1px borders.\n"
    ),
    "guide/mobile-app.md": (
        "# Mobile Application Guide\n\n"
        "- Design at `390x844` (or `375x812`) with top status-bar clearance (`44–54px`) and bottom home-indicator "
        "safe area (`34px`).\n"
        "- Keep interactive touch targets at least `44x44px` and body copy at `15–17px` with `1.4–1.5` line-height.\n"
    ),
    "guide/make-website-responsive.md": (
        "# Responsive Breakpoint Guide\n\n"
        "- Create sibling top-level frames for Mobile (`375px`), Tablet (`768px`), and Desktop (`1280px` / `1440px`).\n"
        "- Prefer `fill_container` widths and `fit_content` heights so text wraps cleanly without horizontal overflow.\n"
        "- Verify across breakpoints with `penx shot --widths 375,768,1280` or the interactive viewer's responsive mode.\n"
    ),
    "guide/tailwind.md": (
        "# Tailwind Export Best Practices\n\n"
        "- Use standard 4px spacing increments (`4, 8, 12, 16, 20, 24, 32, 40, 48, 64`) and clean radius tokens.\n"
        "- Export with `Export([pageId], \"html-tailwind\", \"out.html\")` or `penx export doc.pen -f html-tailwind`.\n"
    ),
    "guide/code.md": (
        "# Code-Ready Layer Hygiene\n\n"
        "- Avoid empty wrapper frames and redundant absolute positioning when auto-layout expresses the same intent.\n"
        "- Bind fills, text colors, and spacing to document `variables` so generated CSS/tokens stay maintainable.\n"
    ),
    "guide/charts.md": (
        "# Data Visualization & Charts Guide\n\n"
        "- Draw clean vector bars with auto-layout frames, and smooth line/area/donut charts with SVG `path` geometry.\n"
        "- Pair tabular numeric labels (`fontSize: 11–12`) with clear gridlines (`1px` muted border stroke) and legends.\n"
    ),
    "guide/table.md": (
        "# Auto-Layout Data Tables\n\n"
        "- Model tables as a `vertical` frame containing a `HeaderRow` and repeated `DataRow` horizontal frames.\n"
        "- Assign consistent column widths (fixed px for IDs/actions, `fill_container` for primary text columns) so "
        "cells stay vertically aligned across rows.\n"
    ),
    "guide/slides.md": (
        "# Presentation Deck Guide (16:9)\n\n"
        "- Use `1920x1080` (or `1280x720`) frames with `clip: true` and generous 72–96px outer margins.\n"
        "- Limit each slide to one core message, high-contrast display headings (`48–72px`), and concise bullet lists.\n"
        "- Export all slides at once to a multi-page PDF with `penx export deck.pen -f pdf --all-pages`.\n"
    ),
    "guide/add-stacked-animations.md": (
        "# Stacked Layers & Motion Prep\n\n"
        "- Keep animated foreground elements as distinct sibling layers with explicit `data-pencil-name` labels and "
        "neutral default transforms so CSS transitions or keyframes target them cleanly.\n"
    ),
    "guide/whiteboard-example.md": (
        "# Whiteboard Example Layout\n\n"
        "- Top banner: Goal & Key Questions (`width: 960`, `fill: #F8FAFC`).\n"
        "- Three horizontal columns: `Discover`, `Define`, `Deliver`, each `width: 300`, `layout: \"vertical\"`, `gap: 12`.\n"
    ),
}


def list_guides() -> list[str]:
    return sorted(_GUIDES)


def read_guide(rel_path: str | None = None) -> str:
    """Read a clean-room built-in PenX guide with strict path validation."""
    raw = "SKILL.md" if rel_path is None else str(rel_path)
    norm_raw = raw.replace("\\", "/")
    if norm_raw == "" or norm_raw in (".", "./"):
        raise GuideError("EISDIR: skill path points to a directory")
    if norm_raw.startswith("/") or re.match(r"^[a-zA-Z]:", norm_raw):
        raise GuideError(f"Invalid skill path: {raw}")
    joined = posixpath.normpath(norm_raw)
    if joined == "." or joined == "guide":
        raise GuideError(f"EISDIR: {raw} is a directory")
    if joined == ".." or joined.startswith("../"):
        raise GuideError(f"Invalid skill path: {raw}")
    if joined not in _GUIDES:
        raise GuideError(f"ENOENT: skill file not found: {raw}")
    return _GUIDES[joined]


__all__ = ["GuideError", "list_guides", "read_guide"]
