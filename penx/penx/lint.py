"""Design quality linter for `.pen` documents (roadmap M7).

Audits:
- Overflow & clipping (`lint.overflow`, `lint.zero-size`) using PenX's shared layout engine;
- WCAG 2.1 AA text color contrast (`lint.contrast-aa`) with alpha-composited ancestor backgrounds;
- Token & style consistency (`lint.raw-color-token`, `lint.spacing-inconsistent`, `lint.unnamed-layer`).
"""
from __future__ import annotations

import re
from collections import Counter
from dataclasses import asdict, dataclass
from pathlib import Path

from .layout import compute_layout
from .render import html as H
from .render.tree import expand


@dataclass(frozen=True)
class LintFinding:
    code: str
    severity: str  # "error" | "warning" | "info"
    node_id: str
    page_id: str
    message: str
    details: dict | None = None

    def as_dict(self) -> dict:
        d = asdict(self)
        if d["details"] is None:
            del d["details"]
        return d


# ---- WCAG 2.1 Color Contrast Math -----------------------------------------------------------------------

def _parse_rgba(color: str) -> tuple[float, float, float, float] | None:
    if not isinstance(color, str):
        return None
    s = color.strip()
    if s.startswith("#"):
        h = s[1:]
        try:
            if len(h) == 3:
                r, g, b = (int(c * 2, 16) for c in h)
                return r / 255.0, g / 255.0, b / 255.0, 1.0
            if len(h) == 4:
                r, g, b, a = (int(c * 2, 16) for c in h)
                return r / 255.0, g / 255.0, b / 255.0, a / 255.0
            if len(h) == 6:
                return int(h[0:2], 16) / 255.0, int(h[2:4], 16) / 255.0, int(h[4:6], 16) / 255.0, 1.0
            if len(h) == 8:
                return (int(h[0:2], 16) / 255.0, int(h[2:4], 16) / 255.0,
                        int(h[4:6], 16) / 255.0, int(h[6:8], 16) / 255.0)
        except ValueError:
            return None
        return None
    m = re.match(r"rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)", s)
    if m:
        r, g, b = float(m.group(1)) / 255.0, float(m.group(2)) / 255.0, float(m.group(3)) / 255.0
        a_raw = m.group(4)
        a = 1.0 if a_raw is None else (float(a_raw[:-1]) / 100.0 if a_raw.endswith("%") else float(a_raw))
        return max(0.0, min(1.0, r)), max(0.0, min(1.0, g)), max(0.0, min(1.0, b)), max(0.0, min(1.0, a))
    return None


def _composite(fg: tuple[float, float, float, float],
               bg: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    fr, fg_, fb, fa = fg
    br, bg_, bb, ba = bg
    out_a = fa + ba * (1.0 - fa)
    if out_a <= 1e-9:
        return (1.0, 1.0, 1.0, 0.0)
    r = (fr * fa + br * ba * (1.0 - fa)) / out_a
    g = (fg_ * fa + bg_ * ba * (1.0 - fa)) / out_a
    b = (fb * fa + bb * ba * (1.0 - fa)) / out_a
    return (r, g, b, out_a)


def _linearize(c: float) -> float:
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def relative_luminance(rgb: tuple[float, float, float]) -> float:
    return 0.2126 * _linearize(rgb[0]) + 0.7152 * _linearize(rgb[1]) + 0.0722 * _linearize(rgb[2])


def contrast_ratio(fg_color: str, bg_color: str) -> float | None:
    fg = _parse_rgba(fg_color)
    bg = _parse_rgba(bg_color)
    if fg is None or bg is None:
        return None
    eff_bg = _composite(bg, (1.0, 1.0, 1.0, 1.0))
    eff_fg = _composite(fg, eff_bg)
    l1 = relative_luminance(eff_fg[:3])
    l2 = relative_luminance(eff_bg[:3])
    hi, lo = max(l1, l2), min(l1, l2)
    return (hi + 0.05) / (lo + 0.05)


def _to_hex(rgba: tuple[float, float, float, float]) -> str:
    return f"#{int(round(rgba[0]*255)):02x}{int(round(rgba[1]*255)):02x}{int(round(rgba[2]*255)):02x}"


def _norm_hex(color: str) -> str | None:
    c = _parse_rgba(color)
    if c is None:
        return None
    return _to_hex(c) if c[3] >= 0.999 else f"{_to_hex(c)}{int(round(c[3]*255)):02x}"


# ---- Linter Core ----------------------------------------------------------------------------------------

def _color_tokens(doc: dict) -> dict[str, list[str]]:
    """Map normalized hex color -> list of `$variableName` tokens defined in the document."""
    out: dict[str, list[str]] = {}
    variables = doc.get("variables")
    if not isinstance(variables, dict):
        return out
    for name, spec in variables.items():
        if not isinstance(spec, dict) or spec.get("type") != "color":
            continue
        val = spec.get("value")
        candidates: list[str] = []
        if isinstance(val, str):
            candidates.append(val)
        elif isinstance(val, list):
            for entry in val:
                if isinstance(entry, dict) and isinstance(entry.get("value"), str):
                    candidates.append(entry["value"])
        for raw in candidates:
            nh = _norm_hex(raw)
            if nh:
                out.setdefault(nh, [])
                tok = f"${name}"
                if tok not in out[nh]:
                    out[nh].append(tok)
    return out


def lint_document(doc: dict, *, base: Path | None = None, page: str | None = None,
                  strict: bool = False) -> list[LintFinding]:
    """Run overflow/clipping, WCAG 2.1 contrast, and token/style consistency audits on `doc`."""
    findings: list[LintFinding] = []
    exp = expand(doc, base=base)
    variables = H.Variables(doc, base=base)
    pnodes = [H.build(p, None, variables.default_theme, variables) for p in exp.pages]
    boxes = compute_layout(doc, base=base, pages=pnodes)
    color_tokens = _color_tokens(doc)

    # Filter pages if requested
    selected_pages = pnodes
    if page is not None:
        selected_pages = [
            pg for i, pg in enumerate(pnodes)
            if str(i) == str(page) or pg.r.id == page or pg.p.get("name") == page
        ]

    # 1. Overflow, zero-size, WCAG contrast on laid-out expanded tree
    def walk_visual(n: H.PNode, page_id: str, bg: tuple[float, float, float, float]) -> None:
        if not n.p.get("enabled", True):
            return
        nid = n.r.id or ""
        node_opacity = float(n.p.get("opacity") if n.p.get("opacity") is not None else 1.0)

        # Compute effective background for children
        cur_bg = bg
        if n.kind in ("frame", "rectangle", "ellipse", "polygon"):
            for f in n.p.get("fills") or []:
                if f.get("enabled", True) and f.get("type") == "color":
                    c = _parse_rgba(f.get("color") or "")
                    if c is not None:
                        cur_bg = _composite((c[0], c[1], c[2], c[3] * node_opacity), cur_bg)

        box = boxes.get(H.layout_key(n))
        w = float(box["width"]) if box else float(n.p.get("width") or 0.0)
        h = float(box["height"]) if box else float(n.p.get("height") or 0.0)

        # Zero-size collapse check on visible non-empty containers
        if n.kind == "frame" and n.children and (w <= 0.0 or h <= 0.0):
            findings.append(LintFinding(
                "lint.zero-size", "warning", nid, page_id,
                f"Frame '{n.p.get('name') or nid}' collapsed to {w:g}x{h:g}px while containing {len(n.children)} child(ren).",
                {"width": round(w, 2), "height": round(h, 2)},
            ))

        # Clipped overflow check on children
        if n.kind == "frame" and n.p.get("clip") and box is not None:
            for child in n.children:
                if not child.p.get("enabled", True):
                    continue
                cbox = boxes.get(H.layout_key(child))
                if not cbox:
                    continue
                cx, cy, cw, ch = float(cbox["x"]), float(cbox["y"]), float(cbox["width"]), float(cbox["height"])
                over_r = (cx + cw) - w
                over_b = (cy + ch) - h
                over_l = -cx
                over_t = -cy
                worst = max(over_r, over_b, over_l, over_t)
                if worst > 1.0:
                    cid = child.r.id or ""
                    findings.append(LintFinding(
                        "lint.overflow", "warning", cid, page_id,
                        f"Node '{child.p.get('name') or cid}' overflows clipped parent '{n.p.get('name') or nid}' "
                        f"by {worst:.1f}px (child {cx:.1f},{cy:.1f} {cw:.1f}x{ch:.1f} inside {w:.1f}x{h:.1f}).",
                        {"parentId": nid, "overflowPx": round(worst, 2)},
                    ))

        # WCAG 2.1 AA contrast check on text nodes
        if n.kind == "text" and (n.p.get("content") or "").strip():
            fills = [f for f in (n.p.get("fills") or []) if f.get("enabled", True) and f.get("type") == "color"]
            if fills:
                fg_raw = _parse_rgba(fills[0].get("color") or "")
                if fg_raw is not None:
                    eff_fg = _composite((fg_raw[0], fg_raw[1], fg_raw[2], fg_raw[3] * node_opacity), cur_bg)
                    l1 = relative_luminance(eff_fg[:3])
                    l2 = relative_luminance(cur_bg[:3])
                    ratio = (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)
                    fsize = float(n.p.get("fontSize") or 14.0)
                    fweight = H.font_weight(n.p.get("fontWeight"))
                    is_large = fsize >= 24.0 or (fsize >= 18.66 and fweight >= 700)
                    threshold = 3.0 if is_large else 4.5
                    if ratio < threshold:
                        findings.append(LintFinding(
                            "lint.contrast-aa", "error", nid, page_id,
                            f"Text '{(n.p.get('content') or '')[:30]}' has WCAG contrast {ratio:.2f}:1 "
                            f"(needs >= {threshold:.1f}:1 AA; fg {_to_hex(eff_fg)} on bg {_to_hex(cur_bg)}).",
                            {"ratio": round(ratio, 2), "required": threshold,
                             "fg": _to_hex(eff_fg), "bg": _to_hex(cur_bg), "fontSize": fsize},
                        ))

        for c in n.children:
            walk_visual(c, page_id, cur_bg)

    for pg in selected_pages:
        walk_visual(pg, pg.r.id or "", (1.0, 1.0, 1.0, 1.0))

    # 2. Token & style consistency checks on raw document JSON (so `$token` bindings vs raw literals are visible!)
    raw_pages = [p for p in (doc.get("children") or []) if isinstance(p, dict) and p.get("type") == "page"]
    if page is not None:
        raw_pages = [
            p for i, p in enumerate(raw_pages)
            if str(i) == str(page) or p.get("id") == page or p.get("name") == page
        ]

    def walk_raw(node: dict, page_id: str, depth: int) -> None:
        if node.get("enabled") is False:
            return
        nid = str(node.get("id") or "")
        # Raw color literal matching an existing color token
        if color_tokens:
            def check_color_val(val, prop_name: str) -> None:
                if isinstance(val, str) and not val.startswith("$"):
                    nh = _norm_hex(val)
                    if nh and nh in color_tokens:
                        findings.append(LintFinding(
                            "lint.raw-color-token", "warning", nid, page_id,
                            f"Raw {prop_name} color {val} matches existing token {', '.join(color_tokens[nh])}; "
                            "bind the variable instead.",
                            {"property": prop_name, "value": val, "suggestedTokens": color_tokens[nh]},
                        ))
                elif isinstance(val, dict):
                    if val.get("type") == "color":
                        check_color_val(val.get("color"), prop_name)
                elif isinstance(val, list):
                    for item in val:
                        check_color_val(item, prop_name)

            check_color_val(node.get("fill"), "fill")
            check_color_val(node.get("stroke"), "stroke")

        # Inconsistent gap spacing among sibling auto-layout frames
        kids = [c for c in (node.get("children") or []) if isinstance(c, dict) and c.get("enabled") is not False]
        gaps = [float(c["gap"]) for c in kids if c.get("type") == "frame" and isinstance(c.get("gap"), (int, float))
                and c["gap"] > 0]
        if len(gaps) >= 3:
            counts = Counter(gaps)
            dominant, dom_n = counts.most_common(1)[0]
            if dom_n >= 2 and len(counts) > 1:
                for c in kids:
                    g = c.get("gap")
                    if isinstance(g, (int, float)) and g > 0 and float(g) != dominant and abs(float(g) - dominant) <= 4:
                        cid = str(c.get("id") or "")
                        findings.append(LintFinding(
                            "lint.spacing-inconsistent", "info", cid, page_id,
                            f"Frame '{c.get('name') or cid}' uses gap={g:g}px while {dom_n} sibling frame(s) use {dominant:g}px.",
                            {"gap": g, "siblingGap": dominant},
                        ))

        if strict and depth == 1 and node.get("type") == "frame" and not str(node.get("name") or "").strip():
            findings.append(LintFinding(
                "lint.unnamed-layer", "info", nid, page_id,
                f"Top-level frame '{nid}' has no semantic name.",
            ))

        for c in kids:
            walk_raw(c, page_id, depth + 1)

    for rp in raw_pages:
        pid = str(rp.get("id") or "")
        for c in rp.get("children") or []:
            if isinstance(c, dict):
                walk_raw(c, pid, 1)

    return findings


def summarize(findings: list[LintFinding]) -> dict:
    counts = {"error": 0, "warning": 0, "info": 0}
    by_code: Counter = Counter()
    for f in findings:
        counts[f.severity] = counts.get(f.severity, 0) + 1
        by_code[f.code] += 1
    return {"total": len(findings), "counts": counts, "byCode": dict(by_code)}


__all__ = ["LintFinding", "contrast_ratio", "lint_document", "relative_luminance", "summarize"]
