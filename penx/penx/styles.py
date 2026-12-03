"""Clean-room built-in PenX visual style guide and archetype library (roadmap M4).

Replaces running Pen's bundled `get_style` function via `PenCode` so AI agents can query
curated visual systems, typography pairings, color palettes, and layout metrics with zero
Pen installation and zero Playwright startup.
"""
from __future__ import annotations

from dataclasses import dataclass


class StyleError(Exception):
    """Invalid style name or missing/invalid style parameters."""


@dataclass(frozen=True)
class StyleArchetype:
    name: str
    summary: str
    options: dict[str, tuple[str, ...]]
    palettes: dict[str, dict[str, str]]
    roundness: str
    spacing: str
    borders: str
    principles: tuple[str, ...]


_STYLES: tuple[StyleArchetype, ...] = (
    StyleArchetype(
        name="Editorial Swiss",
        summary="High-contrast Swiss grid typography, generous negative space, crisp 1px rules, and sharp corners.",
        options={
            "colorPalette": ("Minimal Ink", "Warm Newsprint", "Cobalt Accent"),
            "headings": ("Instrument Serif", "Space Grotesk", "Anton"),
            "body": ("Inter", "IBM Plex Sans"),
            "data": ("JetBrains Mono", "IBM Plex Mono"),
            "decorativeImagery": ("Editorial Photography", "Architectural Linework", "None"),
        },
        palettes={
            "Minimal Ink": {"bg": "#FFFFFF", "surface": "#F7F7F5", "text": "#111111", "muted": "#666666", "accent": "#E63946", "border": "#E2E2DE"},
            "Warm Newsprint": {"bg": "#FAF8F3", "surface": "#F1EDE4", "text": "#1A1816", "muted": "#6E675F", "accent": "#C84B31", "border": "#DFD9CE"},
            "Cobalt Accent": {"bg": "#FFFFFF", "surface": "#F4F6FA", "text": "#0F172A", "muted": "#52607A", "accent": "#1D4ED8", "border": "#DCE3EE"},
        },
        roundness="rounded.none: 0\nrounded.sm: 2\nrounded.md: 4\nrounded.pill: 9999",
        spacing="grid: 12-column, 24px gutter\nsection.y: 96px\ncard.pad: 24px\nstack.gap: 16px",
        borders="hairline: 1px solid border\nshadow: none (rely on contrast and 1px dividers)",
        principles=(
            "Anchor each viewport with one decisive typographic focal point.",
            "Keep chrome quiet: hairline 1px dividers instead of heavy drop shadows.",
            "Align metadata and captions on a strict tabular baseline.",
        ),
    ),
    StyleArchetype(
        name="Minimal Daylight",
        summary="Calm, bright product UI with crisp zinc neutrals, gentle 8–12px radii, and focused primary accents.",
        options={
            "colorPalette": ("Zinc Crisp", "Slate Breeze", "Stone Calm"),
            "headings": ("Inter", "Plus Jakarta Sans", "Geist"),
            "body": ("Inter", "DM Sans"),
            "data": ("Geist Mono", "JetBrains Mono"),
            "decorativeImagery": ("Product UI Screenshots", "Subtle Mesh Tint", "None"),
        },
        palettes={
            "Zinc Crisp": {"bg": "#FFFFFF", "surface": "#FAFAFA", "text": "#09090B", "muted": "#71717A", "accent": "#18181B", "border": "#E4E4E7"},
            "Slate Breeze": {"bg": "#F8FAFC", "surface": "#FFFFFF", "text": "#0F172A", "muted": "#64748B", "accent": "#2563EB", "border": "#E2E8F0"},
            "Stone Calm": {"bg": "#FAFAF9", "surface": "#FFFFFF", "text": "#1C1917", "muted": "#78716C", "accent": "#0D9488", "border": "#E7E5E4"},
        },
        roundness="rounded.sm: 6\nrounded.md: 10\nrounded.lg: 16\nrounded.pill: 9999",
        spacing="grid: 8px rhythm\nsection.y: 72px\ncard.pad: 20px\ncontrol.h: 40px",
        borders="card: 1px solid border + subtle elevation (0 1px 2px rgba(0,0,0,0.05))",
        principles=(
            "Prioritize scannable hierarchy with clear 400/500/600 weight contrast.",
            "Use one primary filled button per region; make secondary actions subtle bordered.",
            "Maintain WCAG AA contrast (>= 4.5:1) for all body and label text.",
        ),
    ),
    StyleArchetype(
        name="Obsidian Dev",
        summary="Precision dark developer-tool aesthetic with layered charcoal surfaces, monospace data, and crisp luminous accents.",
        options={
            "colorPalette": ("Carbon Cyan", "Graphite Amber", "Midnight Violet"),
            "headings": ("Geist", "Space Grotesk", "Inter"),
            "body": ("Inter", "IBM Plex Sans"),
            "data": ("JetBrains Mono", "Geist Mono", "Fira Code"),
            "decorativeImagery": ("Code & Terminal UI", "Subtle Grid Glow", "None"),
        },
        palettes={
            "Carbon Cyan": {"bg": "#090B10", "surface": "#111520", "text": "#F1F5F9", "muted": "#94A3B8", "accent": "#38BDF8", "border": "#1E293B"},
            "Graphite Amber": {"bg": "#0D0D0F", "surface": "#16161A", "text": "#F4F4F5", "muted": "#A1A1AA", "accent": "#F59E0B", "border": "#27272A"},
            "Midnight Violet": {"bg": "#0B0A12", "surface": "#141221", "text": "#F5F3FF", "muted": "#A5A1C2", "accent": "#A78BFA", "border": "#272343"},
        },
        roundness="rounded.sm: 6\nrounded.md: 8\nrounded.lg: 12\nrounded.pill: 9999",
        spacing="grid: 4px/8px dense precision\nsection.y: 80px\ncard.pad: 20px\npanel.gap: 12px",
        borders="surface: 1px solid border with faint top specular highlight",
        principles=(
            "Separate depth with subtle surface luminance steps (#09 -> #11 -> #18) rather than opaque drop shadows.",
            "Use monospace fonts for metrics, paths, shortcuts, and status tags.",
            "Keep accent saturation concentrated on focal indicators and primary CTAs.",
        ),
    ),
    StyleArchetype(
        name="Warm Atelier",
        summary="Tactile craft brand direction combining warm paper neutrals, editorial serif headlines, and earthy pigments.",
        options={
            "colorPalette": ("Terracotta Cream", "Espresso Linen", "Sage Parchment"),
            "headings": ("Fraunces", "Playfair Display", "Instrument Serif"),
            "body": ("Plus Jakarta Sans", "Work Sans", "Inter"),
            "data": ("IBM Plex Mono", "DM Mono"),
            "decorativeImagery": ("Warm Natural Photography", "Organic Paper Texture", "None"),
        },
        palettes={
            "Terracotta Cream": {"bg": "#FBF7F2", "surface": "#F4ECE1", "text": "#261E18", "muted": "#756558", "accent": "#C25934", "border": "#E5D9CA"},
            "Espresso Linen": {"bg": "#F8F5F0", "surface": "#EFE9DF", "text": "#1F1A17", "muted": "#6B625B", "accent": "#6F4E37", "border": "#DDD4C7"},
            "Sage Parchment": {"bg": "#F6F7F2", "surface": "#ECEEE4", "text": "#1E241C", "muted": "#5E685A", "accent": "#4A6B53", "border": "#D8DDD0"},
        },
        roundness="rounded.sm: 8\nrounded.md: 14\nrounded.lg: 24\nrounded.pill: 9999",
        spacing="grid: generous airy spacing\nsection.y: 104px\ncard.pad: 28px\nstack.gap: 20px",
        borders="soft hairline 1px borders; avoid harsh black (#000000)",
        principles=(
            "Pair expressive display serifs with quiet humanist sans-serif body text.",
            "Let full-bleed warm photography breathe alongside structured copy blocks.",
            "Use deep warm ink (#261E18) instead of pure black for softer readability.",
        ),
    ),
    StyleArchetype(
        name="Neo Brutalist",
        summary="Unapologetic bold outlines, solid offset shadows, saturated primary blocks, and kinetic display type.",
        options={
            "colorPalette": ("Poster Yellow", "Electric Cobalt", "Acid Mint"),
            "headings": ("Syne", "Space Grotesk", "Bricolage Grotesque"),
            "body": ("Space Grotesk", "Work Sans", "Inter"),
            "data": ("Space Mono", "JetBrains Mono"),
            "decorativeImagery": ("Bold Vector Stickers", "Duotone Photography", "None"),
        },
        palettes={
            "Poster Yellow": {"bg": "#FFFDF5", "surface": "#FFE600", "text": "#000000", "muted": "#3F3F46", "accent": "#FF4D4D", "border": "#000000"},
            "Electric Cobalt": {"bg": "#F5F7FF", "surface": "#FFFFFF", "text": "#000000", "muted": "#334155", "accent": "#2563EB", "border": "#000000"},
            "Acid Mint": {"bg": "#F4FFF8", "surface": "#A7F3D0", "text": "#000000", "muted": "#374151", "accent": "#8B5CF6", "border": "#000000"},
        },
        roundness="rounded.none: 0\nrounded.sm: 4\nrounded.md: 8\nrounded.pill: 9999",
        spacing="grid: chunky modular blocks\nsection.y: 64px\ncard.pad: 24px\nstack.gap: 16px",
        borders="frame: 2px solid #000000 + hard offset shadow (4px 4px 0 #000000)",
        principles=(
            "Keep outlines bold (2px solid black) and shadows zero-blur hard offsets.",
            "Balance saturated accent cards against plenty of off-white canvas breathing room.",
            "Use tight uppercase tracking on badges and loud display headings.",
        ),
    ),
    StyleArchetype(
        name="Nordic SaaS",
        summary="Clean enterprise SaaS clarity with crisp typography, calm blue-gray surfaces, and high data density legibility.",
        options={
            "colorPalette": ("Fjord Blue", "Arctic Emerald", "Graphite Sky"),
            "headings": ("Plus Jakarta Sans", "Manrope", "Inter"),
            "body": ("Inter", "Public Sans"),
            "data": ("JetBrains Mono", "IBM Plex Mono"),
            "decorativeImagery": ("Dashboard Preview", "Clean Isometric Icons", "None"),
        },
        palettes={
            "Fjord Blue": {"bg": "#F8FAFC", "surface": "#FFFFFF", "text": "#0F172A", "muted": "#475569", "accent": "#0284C7", "border": "#CBD5E1"},
            "Arctic Emerald": {"bg": "#F8FAF9", "surface": "#FFFFFF", "text": "#0F1F1A", "muted": "#4B5E57", "accent": "#059669", "border": "#D1DDD8"},
            "Graphite Sky": {"bg": "#F4F6F9", "surface": "#FFFFFF", "text": "#111827", "muted": "#4B5563", "accent": "#4F46E5", "border": "#D8DEE9"},
        },
        roundness="rounded.sm: 6\nrounded.md: 8\nrounded.lg: 12\nrounded.pill: 9999",
        spacing="grid: 12-col fluid\nsection.y: 80px\ncard.pad: 24px\ntable.row: 44px",
        borders="1px solid border + soft elevation (0 4px 12px rgba(15,23,42,0.06))",
        principles=(
            "Keep KPI numbers prominent and tabular, paired with muted trend captions.",
            "Separate navigation chrome from primary work surfaces cleanly.",
            "Design every data table and form state with accessible focus and contrast.",
        ),
    ),
)

_BY_NAME: dict[str, StyleArchetype] = {s.name: s for s in _STYLES}
_BY_LOWER: dict[str, StyleArchetype] = {s.name.lower(): s for s in _STYLES}


def list_styles() -> list[str]:
    return [s.name for s in _STYLES]


def get_style(args: dict | None = None) -> str:
    """Resolve `get_style` in Pen's progressive 3-step MCP format, 100% locally."""
    args = args or {}
    name = args.get("name")
    if not name:
        lines = [
            "# Available Styles",
            "",
            "Call get_style again with a style name",
            "",
            "## Styles",
            "",
        ]
        for s in _STYLES:
            lines.append(f'- "{s.name}": {s.summary}')
        return "\n".join(lines)

    style = _BY_NAME.get(str(name)) or _BY_LOWER.get(str(name).strip().lower())
    if style is None:
        valid = ", ".join(s.name for s in _STYLES)
        raise StyleError(f'Unknown style: "{name}". Valid names: {valid}')

    params = args.get("params")
    if not isinstance(params, dict) or not params:
        lines = [
            "## Required arguments",
            "",
            "Call get_style again and fill in all arguments from the options below:",
            "",
        ]
        for key, choices in style.options.items():
            lines.append(f'"{key}":')
            for c in choices:
                lines.append(f'  - "{c}"')
            lines.append("")
        return "\n".join(lines).rstrip()

    resolved: dict[str, str] = {}
    for key, choices in style.options.items():
        val = params.get(key)
        if val is None or str(val) not in choices:
            resolved[key] = choices[0]
        else:
            resolved[key] = str(val)

    palette_name = resolved["colorPalette"]
    pal = style.palettes[palette_name]
    lines = [
        f"# Style: {style.name}",
        "",
        style.summary,
        "",
        "## Typography",
        "",
        f"headings: {resolved['headings']}",
        f"body: {resolved['body']}",
        f"captions: {resolved['body']}",
        f"data: {resolved['data']}",
        "",
        f"## Color Palette ({palette_name})",
        "",
        "```yaml",
        *(f"color.{k}: {v}" for k, v in pal.items()),
        "```",
        "",
        "## roundness",
        "",
        "```yaml",
        style.roundness,
        "```",
        "",
        "## Spacing & Grid",
        "",
        "```yaml",
        style.spacing,
        "```",
        "",
        "## Borders & Elevation",
        "",
        style.borders,
        "",
        "## Imagery",
        "",
        f"decorativeImagery: {resolved['decorativeImagery']}",
        "",
        "## Principles",
        "",
        *(f"- {p}" for p in style.principles),
    ]
    return "\n".join(lines)


__all__ = ["StyleArchetype", "StyleError", "get_style", "list_styles"]
