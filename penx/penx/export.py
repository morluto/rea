"""Pen's `Export` operation: `JBe` in Pen 2.0.0's executor (node_modules/@ha/headless/dist/preview-process.mjs
and the editor bundle), on the plain JSON document.

- Formats `e9`: png, jpeg, webp, pdf, svg, html-tailwind, html-css. Defaults: scale 2, includeHtmlScaffold
  true, includeLayerNames true, includeLayerIds false.
- Nodes: each requested node stands for `n1(node)`, a page's children or the node itself.
- html-*: one file at `outputPath` with every root (`CQ`): siblings that overlap an exported frame join it
  (`gNe`), the body background is the nearest common ancestor frame's first enabled fill when it is an
  opaque, normally blended solid colour (`rNe`), one root is the export root (`_Ne`, with a transform
  wrapper when rotated or flipped), several share a positioned wrapper (`yNe`). Elements come from penx's
  port of `exportCode` (render/html.py); serialising them, the scaffold, the Google Fonts link and the
  Prettier pass run Pen's own code from the installed app (pen.PenCode), so they match Pen byte for byte
  for the same element tree.
- png/jpeg/webp/svg: `<dir>/<node id>.<format>` per node, where <dir> is `outputPath` without trailing
  slashes; pdf: `<dir>/export.pdf`, one page per node at scale 1. Pixel size `ceil(bounds * scale)`, scaled
  down to fit 8192 (`o1`). jpeg and pdf get a white background, the others stay transparent (`r1`).
  Encoding goes through a canvas `toBlob(type, quality / 100)` as in Pen's desktop editor (`p1`).
- Relative output paths resolve against the workspace folder (`getFileURIForPath`), which is the
  document's folder unless one was chosen; each written file is reported as `Exported <decoded URI path>`.

Pen draws rasters with Skia; penx draws the exported HTML with Chromium, so pixels differ. Bounds are the
drawn element's box, not Pen's visual bounds (which include shadows). Pen's SVG is its own vector writer
(`D1`); penx's SVG wraps the HTML in a <foreignObject> and says so in a warning.
"""
from __future__ import annotations

import hashlib
import re
import tempfile
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote, urlparse

from . import codegen, export_svg, fonts
from .font_catalog import FONT_CATALOG
from .paths import local_url_path
from .render import html as H
from .render.html import layout_key
from .render.tree import expand

FORMATS = ("png", "jpeg", "webp", "pdf", "svg", "html-tailwind", "html-css")  # e9
HTML_FORMATS = ("html-tailwind", "html-css")
MIME = {"png": "image/png", "jpeg": "image/jpeg", "webp": "image/webp"}
MAX_RESOLUTION = 8192  # o1: min(8192, maxTextureSize)
FONT_FORMATS = {".woff2": ("woff2", "font/woff2"), ".woff": ("woff", "font/woff"), ".ttf": ("truetype", "font/ttf"),
                ".otf": ("opentype", "font/otf")}  # rQ


class ExportError(Exception):
    pass


@dataclass
class Exported:
    files: list[str]  # absolute paths written, in Pen's order
    lines: list[str]  # "Exported <path>" for the print output
    warnings: list[str]


# ---- nodes ----------------------------------------------------------------------------------------------

def _scene(doc: dict, base: Path | None = None):
    exp = expand(doc, base=base)
    variables = H.Variables(doc, base=base)
    return [H.build(p, None, variables.default_theme, variables) for p in exp.pages]


def find(pages: list[H.PNode], path: str) -> H.PNode | None:
    """A node by id, or by an instance path `a/b/c` (each later segment is an id among the descendants)."""
    from .render import _find  # noqa: PLC0415

    return next((hit for pg in pages for hit in [_find(pg, path)] if hit is not None), None)


def roots_of(n: H.PNode) -> list[H.PNode]:
    """`n1`: a page stands for its children."""
    return list(n.children) if n.kind == "page" else [n]


def _offset(n: H.PNode) -> tuple[float, float]:
    x = y = 0.0
    a = n.parent
    while a is not None and a.kind != "page":
        x += float(a.p.get("x") or 0.0)
        y += float(a.p.get("y") or 0.0)
        a = a.parent
    return x, y


def _laid(n: H.PNode, boxes: dict | None) -> dict | None:
    return boxes.get(layout_key(n)) if boxes else None


def position(n: H.PNode, boxes: dict | None = None) -> tuple[float, float]:
    b = _laid(n, boxes)
    if b is not None:
        return float(b["x"]), float(b["y"])
    return float(n.p.get("x") or 0.0), float(n.p.get("y") or 0.0)


def local_bounds(n: H.PNode, boxes: dict | None = None) -> tuple[float, float, float, float]:
    """`getTransformedLocalBounds`: (minX, minY, maxX, maxY) in the parent's space, from the sandbox's layout
    (`boxes`, the port of Pen's layout pass) when it has the node, else from the stored geometry."""
    b = _laid(n, boxes)
    if b is not None:
        return tuple(float(v) for v in b["local"])
    w, h = H.local_size(n)
    pts = [H.transform_point(n.p, x, y) for x, y in ((0, 0), (w, 0), (0, h), (w, h))]
    x, y = float(n.p.get("x") or 0.0), float(n.p.get("y") or 0.0)
    return (x + min(p[0] for p in pts), y + min(p[1] for p in pts),
            x + max(p[0] for p in pts), y + max(p[1] for p in pts))


def world_bounds(n: H.PNode, boxes: dict | None = None) -> tuple[float, float, float, float]:
    """`getVisualWorldBounds` without effects (unverified: Pen adds shadow and stroke outsets)."""
    laid = _laid(n, boxes)
    if laid is not None and laid.get("world"):
        return tuple(float(v) for v in laid["world"])
    ox, oy = _offset(n)
    a, b, c, d = local_bounds(n)
    return a + ox, b + oy, c + ox, d + oy


def _intersects(a, b) -> bool:
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def with_overlapping(nodes: list[H.PNode], boxes: dict | None = None) -> list[H.PNode]:
    """`gNe`: enabled siblings that overlap an exported frame are exported with it, in their parent's order."""
    if not nodes:
        return nodes
    chosen = {id(n) for n in nodes}
    extra: dict[int, H.PNode] = {}
    for n in nodes:
        if n.kind != "frame" or n.parent is None:
            continue
        box = world_bounds(n, boxes)
        for s in n.parent.children:
            if id(s) in chosen or id(s) in extra or not s.p["enabled"]:
                continue
            if _intersects(box, world_bounds(s, boxes)):
                extra[id(s)] = s
    if not extra:
        return nodes
    parents, seen_parents = [], set()
    for n in [*nodes, *extra.values()]:
        if n.parent is not None and id(n.parent) not in seen_parents:
            seen_parents.add(id(n.parent))
            parents.append(n.parent)
    out, seen = [], set()
    for p in parents:
        for c in p.children:
            if (id(c) in chosen or id(c) in extra) and id(c) not in seen:
                out.append(c)
                seen.add(id(c))
    out += [n for n in nodes if id(n) not in seen]
    return out


def body_background(nodes: list[H.PNode]) -> str | None:
    """`rNe`: from the nearest common ancestor (or the node itself) up, the first frame whose first enabled
    fill is an opaque solid colour with normal blending."""
    def contains(a, n):
        while n is not None:
            if n is a:
                return True
            n = n.parent
        return False

    t = nodes[0] if nodes else None
    while t is not None and not all(contains(t, n) for n in nodes):
        t = t.parent
    while t is not None:
        if t.kind == "frame":
            f = next((f for f in t.p.get("fills") or [] if f.get("enabled")), None)
            if f is not None and f.get("type") == "color" and f.get("blendMode") in (None, "normal"):
                c = H.rgba(f.get("color") or "")
                if c is not None and c[3] >= 255:
                    return f["color"]
        t = t.parent
    return None


# ---- element tree (CQ: _Ne / yNe) ----------------------------------------------------------------------

def write_roots(w: H.Writer, roots: list[H.PNode], boxes: dict | None = None) -> None:
    if len(roots) == 1:  # _Ne
        n = roots[0]
        if not n.p["enabled"]:
            return
        w.export_root = n
        if w.needs_transform_wrapper(n):
            w.transform_wrapper(n, flex_item=False)
        else:
            w.export(n)
        return
    nodes = [n for n in roots if n.p["enabled"]]  # yNe
    if not nodes:
        return
    bs = [local_bounds(n, boxes) for n in nodes]
    minx, miny = min(b[0] for b in bs), min(b[1] for b in bs)
    maxx, maxy = max(b[2] for b in bs), max(b[3] for b in bs)

    def kids():
        for n in nodes:
            x, y = position(n, boxes)
            w.with_position(n, x - minx, y - miny, lambda n=n: w.export(n))

    w.element("div", {"position": "relative", "width": H.px(maxx - minx), "height": H.px(maxy - miny)},
              children=kids)


def pen_tree(e: H.El) -> dict:
    """penx's element -> the object Pen's writer emits (`{tag, attributes, style, text, innerHtml, children}`)."""
    out: dict = {"tag": e.tag}
    if e.attrs:
        out["attributes"] = {k: v for k, v in e.attrs.items() if v is not None}
    if e.style:
        out["style"] = {k: v for k, v in e.style.items() if v is not None}
    if e.text is not None:
        out["text"] = e.text
    if e.inner is not None:
        out["innerHtml"] = e.inner
    if e.children:
        out["children"] = [pen_tree(c) for c in e.children]
    return out


# ---- fonts (Pen's font manager: matchFont, registerFontUsage, NMe) --------------------------------------

def match_font(records: list[dict], family: str, weight: int, italic: bool):
    """`URe.matchFont`: the family by lower-case name, then the closest weight, preferring the right slant."""
    rec = next((r for r in records if isinstance(r, dict) and str(r.get("name", "")).lower() == family.lower()),
               None)
    if rec is None:
        return None
    best, dist, slant_found = 0, float("inf"), False
    for i, st in enumerate(rec.get("styles") or []):
        it, wt = bool(st.get("italic", False)), st.get("weight", 400)
        if it != italic and slant_found:
            continue
        d = abs(wt - weight)
        if it == italic:
            if not slant_found or d < dist:
                slant_found, dist, best = True, d, i
        elif d < dist:
            dist, best = d, i
    return rec, best


def font_usages(writer_usages, doc_fonts: list, index: list[dict]) -> list[dict]:
    """Text nodes' `textParagraph.font`: the document's fonts first, then Pen's built-in index."""
    out = []
    for family, weight, style in writer_usages:
        if not family:
            continue
        w, italic = H.font_weight(weight), style == "italic"
        hit, custom = match_font(doc_fonts, family, w, italic), True
        if hit is None:
            hit, custom = match_font(index, family, w, italic), False
        if hit is None:
            continue
        rec, i = hit
        out.append({"key": f"{rec['name']}-{i}", "isCustomFont": custom, "font": rec, "styleIndex": i})
    return out


def font_face_css(usages: list[dict], asset_url) -> str | None:
    """`NMe` + `FMe` for the document's own fonts (relative asset mode: the url, rebased like images).
    unverified: Python's sort stands in for `localeCompare` on family names."""
    seen: dict[tuple, tuple] = {}
    for u in usages:
        st = (u["font"].get("styles") or [None] * (u["styleIndex"] + 1))[u["styleIndex"]]
        if not u["isCustomFont"] or not isinstance(st, dict) or not st.get("url"):
            continue
        seen.setdefault((u["font"]["name"].lower(), u["styleIndex"]), (u["font"], u["styleIndex"]))
    faces = []
    for rec, i in sorted(seen.values(), key=lambda v: (v[0]["name"].casefold(), v[1])):
        st = rec["styles"][i]
        src = asset_url(st["url"])
        if not src:
            continue
        ext = next((e for e in FONT_FORMATS if src.split("?")[0].lower().endswith(e)), ".woff2")
        lines = [f"  font-family: {fonts.css_family(rec['name'])};",
                 f'  src: url("{src.replace(chr(92), chr(92) * 2).replace(chr(34), chr(92) + chr(34))}") '
                 f'format("{FONT_FORMATS[ext][0]}");', "  font-display: swap;"]
        axis = next((a for a in st.get("axes") or [] if a.get("tag") == "wght"), None)
        if axis and axis.get("start") is not None and axis.get("end") is not None:
            lines.append(f"  font-weight: {axis['start']} {axis['end']};")
        elif st.get("weight") is not None:
            lines.append(f"  font-weight: {st['weight']};")
        if st.get("italic"):
            lines.append("  font-style: italic;")
        faces.append("@font-face {\n" + "\n".join(lines) + "\n}")
    return "\n\n".join(faces) or None


# ---- the operation ------------------------------------------------------------------------------------

class Exporter:
    def __init__(self, doc: dict, doc_path: Path, workspace: Path | None, runtime=None, code_factory=None,
                 boxes: dict | None = None):
        self.doc = doc
        self.boxes = boxes  # the shared layout of the document (`layoutBoxes`), keyed by layout_key
        self.doc_path = doc_path
        self.workspace = workspace or doc_path.parent
        self.runtime = runtime
        self.code_factory = code_factory  # optional legacy hook kept for signature compatibility
        self.pages = _scene(doc, self.doc_path.parent)
        if self.boxes is None:
            from .layout import compute_layout  # noqa: PLC0415

            self.boxes = compute_layout(doc, base=self.doc_path.parent, pages=self.pages)

    def target(self, path: str) -> Path:
        """`getFileURIForPath`: relative paths join the workspace folder."""
        p = Path(path)
        return p if p.is_absolute() else self.workspace / p

    def node(self, path: str) -> H.PNode:
        n = find(self.pages, path)
        if n is None:
            raise ExportError(f"Failed to find a node with id {path}")
        return n

    def run(self, nodes: list[dict], fmt: str, output: str, options: dict) -> Exported:
        found = [(x["id"], self.node(x["path"])) for x in nodes]
        files: list[tuple[str, bytes]] = []
        warnings: list[str] = []
        packaged: list[str] = []
        if fmt in HTML_FORMATS:
            roots = [r for _, n in found for r in roots_of(n)]
            code, warnings = self.code_export(roots, fmt, options)
            target = self.target(output)
            if options.get("packageAssets"):
                code, packaged = package_assets(code, self.doc_path.parent, target.parent)
            files.append((output, code.encode("utf-8")))
        else:
            folder = re.sub(r"/+$", "", output)
            if fmt == "pdf":
                files.append((f"{folder}/export.pdf", self.pdf([n for _, n in found])))
            else:
                scale = float(options.get("scale", 2))
                for nid, n in found:
                    data, more = self.image(
                        roots_of(n), fmt, scale, options.get("quality"),
                        layer_ids=bool(options.get("includeLayerIds", False)),
                        layer_names=bool(options.get("includeLayerNames", True)),
                    )
                    files.append((f"{folder}/{nid}.{fmt}", data))
                    warnings += [w for w in more if w not in warnings]
        written, lines = [], []
        for path, data in files:
            target = self.target(path)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            absolute = Path(target).resolve() if not target.is_absolute() else target
            written.append(str(absolute))
            lines.append("Exported " + unquote(urlparse(absolute.as_uri()).path))  # Jn: decodedPath
        written.extend(packaged)
        return Exported(written, lines, warnings)

    # -- html --
    def writer(self, **kw) -> H.Writer:
        return H.Writer(self.doc_path.parent, boxes=self.boxes, **kw)

    def code_export(self, roots: list[H.PNode], fmt: str, options: dict) -> tuple[str, list[str]]:
        roots = with_overlapping(roots, self.boxes)
        opts = {"includeHtmlScaffold": options.get("includeHtmlScaffold", True), "centerHtmlBodyContents": False,
                "includeLayerNames": options.get("includeLayerNames", True),
                "includeLayerIds": options.get("includeLayerIds", False), "assetExportMode": "relative"}
        w = self.writer(layer_ids=opts["includeLayerIds"], layer_names=opts["includeLayerNames"],
                        asset_mode="relative")
        write_roots(w, roots, self.boxes)
        doc_fonts = fonts.grouped(self.doc.get("fonts"))  # the file's flat records, grouped as Pen reads them
        usages = font_usages(w.font_usages, doc_fonts, FONT_CATALOG)
        faces = font_face_css(usages, lambda url: w.asset_url(url))
        text = codegen.finalize(fmt, [pen_tree(e) for e in w.roots], opts, body_background(roots), usages, faces)
        return text, _penx_warnings(w)

    # -- pixels & vector SVG --
    def page_html(self, roots: list[H.PNode], background: str, embed: bool = False,
                  include_visual_bounds: bool = False) -> tuple[str, H.Writer]:
        w = self.writer(layer_ids=False, layer_names=False, asset_mode="embed" if embed else "absolute")
        write_roots(w, roots, self.boxes)
        body = "\n".join(H.emit(e, 2) for e in w.roots)
        faces = fonts.style_text(fonts.style_face_css(fonts.grouped(self.doc.get("fonts")), w.asset_url) or "")
        pad_css = ""
        if include_visual_bounds:
            ol, ot, or_, ob = export_svg.visual_outsets(roots)
            if any((ol, ot, or_, ob)):
                pad_css = f" padding: {ot}px {or_}px {ob}px {ol}px;"
        return (f"<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<style>\n{faces}\n"
                f"  html, body {{ margin: 0; padding: 0; background: {background}; }}\n"
                f"  .penx-canvas {{ display: inline-block; vertical-align: top;{pad_css} }}\n"
                f"  *, ::before, ::after {{ box-sizing: border-box; }}\n</style>\n</head>\n<body>\n"
                f"<div class=\"penx-canvas\">\n{body}\n</div>\n</body>\n</html>\n"), w

    def image(self, roots, fmt: str, scale: float, quality, *,
              layer_ids: bool = False, layer_names: bool = True) -> tuple[bytes, list[str]]:
        if fmt == "svg":
            data = export_svg.render_svg(
                roots, self.boxes, doc_dir=self.doc_path.parent, doc_fonts=self.doc.get("fonts"),
                layer_ids=layer_ids, layer_names=layer_names,
            )
            return data, []
        with tempfile.TemporaryDirectory(prefix="penx-export-") as tmp:
            html, w = self.page_html(roots, "transparent", embed=False, include_visual_bounds=True)
            page = Path(tmp) / "page.html"
            page.write_text(html, encoding="utf-8")
            data = self.runtime.raster(page, scale, MIME[fmt], quality,
                                       "#ffffff" if fmt == "jpeg" else None, MAX_RESOLUTION)
        return data, _penx_warnings(w)

    def pdf(self, nodes: list[H.PNode]) -> bytes:
        with tempfile.TemporaryDirectory(prefix="penx-export-") as tmp:
            pages = []
            for i, n in enumerate(nodes):
                html, _ = self.page_html(roots_of(n), "#ffffff")
                path = Path(tmp) / f"page-{i}.html"
                path.write_text(html, encoding="utf-8")
                pages.append(path)
            return self.runtime.pdf(pages)


_ASSET_URL_RE = re.compile(r"""url\(\s*(['"]?)([^)'"]+)\1\s*\)""", re.I)
_SRC_ATTR_RE = re.compile(r"""\bsrc=(['"])([^'"]+)\1""", re.I)


def package_assets(html_text: str, doc_dir: Path, output_dir: Path) -> tuple[str, list[str]]:
    """Copy local assets referenced by exported HTML into `<output_dir>/assets/` and rewrite URLs.

    Never reads UNC/network paths or remote URLs. Returns `(rewritten_html, copied_absolute_paths)`.
    """
    assets_dir = output_dir / "assets"
    mapping: dict[str, str] = {}
    copied: list[str] = []
    used_names: dict[str, bytes] = {}

    def resolve_and_copy(raw: str) -> str:
        s = raw.strip()
        if not s or s.startswith(("data:", "http://", "https://", "//", "#")):
            return raw
        if s in mapping:
            return mapping[s]
        src = local_url_path(s, base=doc_dir)
        if src is None or not src.is_file():
            return raw
        data = src.read_bytes()
        name = src.name
        if name in used_names and used_names[name] != data:
            digest = hashlib.sha1(data).hexdigest()[:8]
            name = f"{src.stem}-{digest}{src.suffix}"
        assets_dir.mkdir(parents=True, exist_ok=True)
        dest = assets_dir / name
        if name not in used_names:
            dest.write_bytes(data)
            used_names[name] = data
            copied.append(str(dest.resolve()))
        rel = f"assets/{name}"
        mapping[s] = rel
        return rel

    def repl_url(m: re.Match) -> str:
        quote_ch, raw = m.group(1), m.group(2)
        new = resolve_and_copy(raw)
        return f"url({quote_ch}{new}{quote_ch})"

    def repl_src(m: re.Match) -> str:
        quote_ch, raw = m.group(1), m.group(2)
        new = resolve_and_copy(raw)
        return f"src={quote_ch}{new}{quote_ch}"

    rewritten = _ASSET_URL_RE.sub(repl_url, html_text)
    rewritten = _SRC_ATTR_RE.sub(repl_src, rewritten)
    return rewritten, copied


def _penx_warnings(w: H.Writer) -> list[str]:
    reasons = sorted({u["reason"].split(":")[0] for u in w.unresolved_list})
    if not reasons:
        return []
    return [f"penx drew {len(w.unresolved_nodes)} node(s) differently from Pen ({', '.join(reasons)})"]


__all__ = ["Exporter", "ExportError", "Exported", "FORMATS", "find", "package_assets"]
