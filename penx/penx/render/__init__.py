"""Render a document page (or one node) to a standalone HTML file, Pen-export style.

    result = render(doc, base=Path(doc_dir), page=None, node=None, fit="width")
    result.html, result.report

The report separates what penx could not draw the way Pen does (`unresolved`, per drawn node occurrence)
from what Pen's own code export leaves out too (`dropped`) and visual approximations (`approximations`).
"""
from __future__ import annotations

import html as _html
import re
from dataclasses import dataclass
from pathlib import Path

from .. import fonts as _fonts
from . import html as H
from .tree import expand

FONT_SUFFIXES = (".woff2", ".woff", ".ttf", ".otf")
_WEIGHT_TOKENS = (("extralight", "200"), ("ultralight", "200"), ("semibold", "600"), ("demibold", "600"),
                  ("extrabold", "800"), ("ultrabold", "800"), ("thin", "100"), ("light", "300"),
                  ("regular", "400"), ("medium", "500"), ("bold", "700"), ("black", "900"), ("heavy", "900"))
FIT_SCRIPT = """(function () {
  var c = document.querySelector('.penx-canvas');
  function fit() {
    c.style.zoom = '';
    var w = c.scrollWidth, vw = document.documentElement.clientWidth;
    var s = w > vw ? Math.floor(vw / w * 1000) / 1000 : 1;
    c.style.zoom = s < 1 ? String(s) : '';
    document.documentElement.dataset.penxScale = String(s);
  }
  addEventListener('resize', fit);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit);
  fit();
})();"""


class RenderError(ValueError):
    pass


@dataclass
class Result:
    html: str
    report: dict


def _pick_page(pages, page):
    if not pages:
        raise RenderError("the document has no pages")
    if page is None:
        return pages[0]
    if isinstance(page, str) and page.isdigit() and int(page) < len(pages):
        return pages[int(page)]
    for p in pages:
        if page in (p.r.id, p.p.get("name")):
            return p
    raise RenderError(f"no page {page!r} (pages: {', '.join(repr(p.p.get('name') or p.r.id) for p in pages)})")


def _find(n: H.PNode, node_id: str):
    """A node by id, or an instance path `a/b` (each later id is looked up among the previous node's
    descendants, as in Pen's node paths)."""
    first, _, rest = node_id.partition("/")
    hit = _by_id(n, first)
    for seg in rest.split("/") if rest else []:
        if hit is None:
            return None
        hit = next((d for c in hit.children for d in [_by_id(c, seg)] if d is not None), None)
    return hit


def _by_id(n: H.PNode, node_id: str):
    if n.r.id == node_id:
        return n
    for c in n.children:
        f = _by_id(c, node_id)
        if f is not None:
            return f
    return None


_STYLE_WORDS = sorted({t for t, _ in _WEIGHT_TOKENS} | {"italic", "oblique", "variable", "vf", "font", "wght",
                                                          "opsz", "book", "normal", "roman"}, key=len, reverse=True)
_STYLE_REST = re.compile("|".join(_STYLE_WORDS) + r"|\d+(?:pt)?")


def _is_family_file(stem: str, key: str) -> bool:
    """Whether a font file's name is family `key` (lower case, without spaces or dashes) followed only by style
    words: `Inter-Bold`, `InterVariable`, `Inter[wght]` and `Inter-Italic-VariableFont_opsz,wght` are Inter;
    `InterTight-Regular` is not. A variable font's axis list (any tags) counts as a style word."""
    low = re.sub(r"\[[^\]]*\]", "", stem.lower())
    low = re.sub(r"variablefont(?:_[a-z0-9,]*)?", "variable", low)
    low = re.sub(r"[\s_,-]", "", low)
    return low.startswith(key) and not _STYLE_REST.sub("", low[len(key):])


def _font_weight_style(stem: str) -> tuple[str, str]:
    low = stem.lower()
    style = "italic" if "italic" in low else "normal"
    if "-vf" in low or "variable" in low:
        return "100 950", style
    for tok, w in _WEIGHT_TOKENS:
        if tok in low:
            return w, style
    return "100 950", style


def _font_faces(families: set[str], font_dir: Path | None, doc_fonts: list | None = None,
                asset_url=None) -> tuple[str, dict]:
    found: dict[str, str | None] = {f: None for f in sorted(families)}
    css = []
    if doc_fonts and asset_url is not None:
        grouped = _fonts.grouped(doc_fonts)
        doc_css = _fonts.style_face_css(grouped, asset_url)
        if doc_css:
            css.append(doc_css)
            by_name = {r["name"].lower(): r for r in grouped}
            for fam in found:
                rec = by_name.get(fam.lower())
                if rec and rec.get("styles"):
                    found[fam] = asset_url(rec["styles"][0]["url"])
    if font_dir is not None:
        files = sorted((p for p in font_dir.iterdir() if p.suffix.lower() in FONT_SUFFIXES), key=lambda p: p.name)
        for fam in found:
            key = re.sub(r"[\s_-]", "", fam.lower())
            for p in files:
                if _is_family_file(p.stem, key):
                    found[fam] = found[fam] or str(p)
                    weight, style = _font_weight_style(p.stem)
                    css.append(f"@font-face {{ font-family: {H.quote_family(fam)}; src: url('{p.resolve().as_uri()}'); "
                               f"font-weight: {weight}; font-style: {style}; font-display: block; }}")
    return "\n".join(css), found


def render(doc: dict, base: Path | None = None, page=None, node: str | None = None, fit: str = "width",
           font_dir: Path | None = None, title: str | None = None, boxes: dict | None = None,
           assets: str = "absolute", *, use_layout: bool = False,
           viewport: tuple[float, float, float, float] | None = None) -> Result:
    """`assets`: how local image and font urls are written, "absolute" (file: URLs) or "embed" (data: URLs, for a
    page that may not load files). When `use_layout` is True and `boxes` is None, runs PenX's shared Python
    layout engine (with `font_dir` and document fonts) before drawing. When `viewport=(x, y, w, h)` is given,
    off-screen top-level subtrees are culled for fast partial rendering of large documents."""
    exp = expand(doc, base=base)
    variables = H.Variables(doc, base=base)
    # Fast viewport pre-culling: skip H.build on off-screen top-level roots when boxes & viewport are provided
    culled = 0
    if viewport is not None and node is None and boxes is not None and not use_layout:
        vx, vy, vw, vh = viewport
        # Pick target RNode page first
        rpages = exp.pages
        if not rpages:
            raise RenderError("the document has no pages")
        if page is None:
            rpg = rpages[0]
        elif isinstance(page, str) and page.isdigit() and int(page) < len(rpages):
            rpg = rpages[int(page)]
        else:
            rpg = next((p for p in rpages if page in (p.id, p.data.get("name"))), None)
            if rpg is None:
                raise RenderError(f"no page {page!r}")
        vis_children = []
        ox = oy = float("inf")
        for rc in rpg.children:
            if rc.data.get("enabled") is False or rc.data.get("type") == "note":
                continue
            b = boxes.get(rc.id)
            cx = float(b["x"]) if b else float(rc.data.get("x") or 0.0)
            cy = float(b["y"]) if b else float(rc.data.get("y") or 0.0)
            cw = float(b["width"]) if b else float(rc.data.get("width") if isinstance(rc.data.get("width"), (int, float)) else 0.0)
            ch = float(b["height"]) if b else float(rc.data.get("height") if isinstance(rc.data.get("height"), (int, float)) else 0.0)
            ox, oy = min(ox, cx), min(oy, cy)
            if cx + max(1.0, cw) >= vx and cx <= vx + vw and cy + max(1.0, ch) >= vy and cy <= vy + vh:
                vis_children.append(rc)
            else:
                culled += 1
        if ox == float("inf"):
            ox = oy = 0.0
        from dataclasses import replace as _dc_replace  # noqa: PLC0415

        shallow_pg = _dc_replace(rpg, children=vis_children)
        pages = [
            H.build(shallow_pg if p is rpg else _dc_replace(p, children=[]),
                    None, variables.default_theme, variables)
            for p in rpages
        ]
        pg = pages[rpages.index(rpg)]
        w = H.Writer(base, boxes=boxes, asset_mode=assets)
        canvas = H.El("div", {"class": "penx-canvas", "data-pencil-page": pg.r.id})
        w.roots.append(canvas)
        w.stack.append(canvas)
        roots = [c for c in pg.children if c.p["enabled"] and c.kind != "note"]
    else:
        pages = [H.build(p, None, variables.default_theme, variables) for p in exp.pages]
        if use_layout and boxes is None:
            from ..layout import compute_layout  # noqa: PLC0415

            boxes = compute_layout(doc, base=base, font_dir=font_dir, pages=pages)
        pg = _pick_page(pages, page)
        w = H.Writer(base, boxes=boxes, asset_mode=assets)
        canvas = H.El("div", {"class": "penx-canvas", "data-pencil-page": pg.r.id})
        w.roots.append(canvas)
        w.stack.append(canvas)
        if node is not None:
            target = None
            for p in pages:
                target = _find(p, node)
                if target is not None:
                    break
            if target is None:
                raise RenderError(f"no node with id {node!r}")
            roots = [target]
            ox = oy = 0.0
        else:
            all_roots = [c for c in pg.children if c.p["enabled"] and c.kind != "note"]
            ox = min((c.p["x"] for c in all_roots), default=0.0)
            oy = min((c.p["y"] for c in all_roots), default=0.0)
            if viewport is not None:
                vx, vy, vw, vh = viewport
                roots = []
                for c in all_roots:
                    b = boxes.get(H.layout_key(c)) if boxes else None
                    cx = float(b["x"]) if b else float(c.p["x"])
                    cy = float(b["y"]) if b else float(c.p["y"])
                    cw = float(b["width"]) if b else float(c.p["width"] or 0)
                    ch = float(b["height"]) if b else float(c.p["height"] or 0)
                    if cx + max(1.0, cw) >= vx and cx <= vx + vw and cy + max(1.0, ch) >= vy and cy <= vy + vh:
                        roots.append(c)
                    else:
                        culled += 1
            else:
                roots = all_roots
            for c in pg.children:
                if c.p["enabled"] and c.kind == "note":
                    w.note(w.dropped, c, "Pen's code export omits notes")
    for c in roots:
        dx, dy = (0.0, 0.0) if node is not None else (c.p["x"] - ox, c.p["y"] - oy)
        cell = w.element("div", {"marginLeft": H.px(dx), "marginTop": H.px(dy)}, {"class": "penx-root"})
        w.stack.append(cell)
        w.export_root = c
        try:
            w.export(c)
        finally:
            w.stack.pop()
    w.stack.pop()
    faces, fonts = _font_faces(w.fonts, font_dir, doc.get("fonts"), w.asset_url)
    faces = _fonts.style_text(faces)
    body = "\n".join(H.emit(e, 1) for e in w.roots)
    name = title or (node if node else (pg.p.get("name") or pg.r.id or "page"))
    script = f"\n  <script>\n{FIT_SCRIPT}\n  </script>" if fit == "width" else ""
    out = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="generator" content="penx">
  <title>{_html.escape(str(name))}</title>
  <style>
{faces}
    html, body {{ margin: 0; padding: 0; background: #ffffff; }}
    .penx-canvas {{ display: grid; width: max-content; justify-items: start; align-items: start; }}
    .penx-root {{ grid-area: 1 / 1; }}
  </style>
</head>
<body>
{body}{script}
</body>
</html>
"""
    elements = sum(1 for _ in _walk(w.roots)) - 1 - len(roots)
    report = {
        "page": {"id": pg.r.id, "name": pg.p.get("name"), "index": pages.index(pg), "count": len(pages)},
        "pages": [{"id": p.r.id, "name": p.p.get("name")} for p in pages],
        "node": node,
        "culledRoots": culled,
        "elements": elements,
        "unresolved": w.unresolved_list,
        "unresolvedNodes": len(w.unresolved_nodes),
        "dropped": w.dropped,
        "approximations": _count(w.approximations),
        "warnings": exp.warnings,
        "fonts": fonts,
        "images": sorted(set(w.images)),
    }
    return Result(out, report)


def _walk(els):
    for e in els:
        yield e
        yield from _walk(e.children)


def _count(items):
    out: dict[str, int] = {}
    for a in items:
        out[a["reason"]] = out.get(a["reason"], 0) + 1
    return [{"reason": k, "count": v} for k, v in sorted(out.items(), key=lambda kv: -kv[1])]
