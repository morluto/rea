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

import json
import re
import tempfile
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote, urlparse

from . import fonts
from .pen import PenCode, declared_before
from .render import html as H
from .render.tree import _yne, expand

FORMATS = ("png", "jpeg", "webp", "pdf", "svg", "html-tailwind", "html-css")  # e9
HTML_FORMATS = ("html-tailwind", "html-css")
MIME = {"png": "image/png", "jpeg": "image/jpeg", "webp": "image/webp"}
MAX_RESOLUTION = 8192  # o1: min(8192, maxTextureSize)
FONT_INDEX_FILE = "node_modules/@ha/fonts/dist/index.mjs"
ASSETS = "out/editor/assets/"
FONT_FORMATS = {".woff2": ("woff2", "font/woff2"), ".woff": ("woff", "font/woff"), ".ttf": ("truetype", "font/ttf"),
                ".otf": ("opentype", "font/otf")}  # rQ
CSS_GENERIC = {"cursive", "emoji", "fangsong", "fantasy", "math", "monospace", "sans-serif", "serif", "system-ui",
               "ui-monospace", "ui-rounded", "ui-sans-serif", "ui-serif"}  # tB
CSS_KEYWORDS = {"default", "inherit", "initial", "revert", "revert-layer", "unset"}  # eB


class ExportError(Exception):
    pass


@dataclass
class Exported:
    files: list[str]  # absolute paths written, in Pen's order
    lines: list[str]  # "Exported <path>" for the print output
    warnings: list[str]


# ---- nodes ----------------------------------------------------------------------------------------------

def _scene(doc: dict):
    exp = expand(doc)
    variables = H.Variables(doc)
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


def layout_key(n: H.PNode) -> str:
    """The key of `n` in the sandbox's layout boxes: its id, or `instance/key` inside an instance, where
    `instance` is the stored instance and `key` the path Pen's Pce gives the node (render/tree.py)."""
    chain = []
    a = n
    while a is not None:
        chain.append(a)
        a = a.parent
    chain.reverse()
    outer, key = None, None  # the stored instance's id, the key below it
    for p, a in zip([None] + chain, chain):
        if p is None or (outer is None and not p.r.boundary):
            continue  # stored node
        if outer is None:
            outer, key = p.r.id, a.r.id
        elif a.r.clone:
            key = f"{key}/{a.r.id}" if p.r.boundary else _yne(key, a.r.id)
        else:
            key = a.r.id
    return n.r.id if outer is None else f"{outer}/{key}"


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

def font_index(code: PenCode) -> list[dict]:
    src = code.app.text(FONT_INDEX_FILE)
    if src is None:
        raise ExportError(f"{FONT_INDEX_FILE} is missing from the Pen app")
    at = src.find("const FONT_INDEX = ")
    if at < 0:
        raise ExportError(f"FONT_INDEX is not in {FONT_INDEX_FILE}")
    value, _ = json.JSONDecoder().raw_decode(src, src.index("[", at))
    return value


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


def _css_family(name: str) -> str:
    """`rB`."""
    ident = bool(name) and name.lower() not in CSS_KEYWORDS and re.match(r"^-?[a-zA-Z_][a-zA-Z0-9_-]*$", name)
    return name if ident and name.lower() not in CSS_GENERIC else '"' + name.replace('"', '\\"') + '"'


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
        lines = [f"  font-family: {_css_family(rec['name'])};",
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


# ---- Pen's writer, formatters and Prettier, run from the installed app ----------------------------------

GLUE = "__penxCodeExport"


class PenFormatter:
    """`finalize()` of Pen's code writer with Pen's html-css / html-tailwind formatter and Prettier."""

    def __init__(self, code: PenCode):
        self.code = code
        src = code.source()
        self.writer = declared_before(src, "this.formatter=e,this.sceneManager=")
        names = {}
        for fid in HTML_FORMATS:
            m = re.search(r"([\w$]+)=\{id:\"" + re.escape(fid) + r"\",label:", src)
            names[fid] = m.group(1) if m else None
        m = re.search(r"let ([\w$]+);async function [\w$]+\(\)\{return \1\|\|\(\1=Promise\.all\(\[[\w$]+\(\(\)=>"
                      r"import\(\"\./([\w.-]+\.js)\"\).{0,80}?import\(\"\./([\w.-]+\.js)\"\)", src)
        if not (self.writer and all(names.values()) and m):
            raise ExportError("Pen's code export (writer, formatters or Prettier loader) is not in the editor bundle")
        self.cache, standalone, html = m.group(1), m.group(2), m.group(3)
        self.modules = {"standalone": code.app.text(ASSETS + standalone), "html": code.app.text(ASSETS + html)}
        if not all(self.modules.values()):
            raise ExportError("Pen's bundled Prettier is missing from the Pen app")
        code.define(GLUE, (
            f"async function {GLUE}(format, roots, options, background, usages, fontFaceCss, mods) {{\n"
            f"  const [a, b] = await Promise.all([import(mods.standalone), import(mods.html)]);\n"
            f"  {self.cache} = Promise.resolve({{format: a.format, pluginHtml: \"default\" in b ? b.default : b}});\n"
            f"  const w = new {self.writer}(format === \"html-css\" ? {names['html-css']} : "
            f"{names['html-tailwind']}, null, options, background);\n"
            f"  w.rootNodes = roots;\n"
            f"  for (const u of usages) w.registerFontUsage(u);\n"
            f"  w._fontFaceCss = fontFaceCss;\n"
            f"  return await w.finalize();\n}}"))
        code.define(self.cache, f"let {self.cache};")  # `let FG;` has no initialiser to cut out

    def finalize(self, fmt: str, roots: list[dict], options: dict, background, usages, font_faces) -> str:
        r = self.code.call(GLUE, fmt, roots, options, background, usages, font_faces, modules=self.modules)
        if not r.get("ok"):
            raise ExportError(f"Pen's code export failed: {r.get('name')}: {r.get('message')}")
        return r["value"]


# ---- the operation ------------------------------------------------------------------------------------

class Exporter:
    def __init__(self, doc: dict, doc_path: Path, workspace: Path | None, runtime, code_factory,
                 boxes: dict | None = None):
        self.doc = doc
        self.boxes = boxes  # the sandbox's layout of the document (`layoutBoxes`), keyed by layout_key
        self.doc_path = doc_path
        self.workspace = workspace or doc_path.parent
        self.runtime = runtime
        self.code_factory = code_factory  # () -> PenCode, for the code formats
        self.pages = _scene(doc)
        self._formatter: PenFormatter | None = None
        self._index: list[dict] | None = None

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
        if fmt in HTML_FORMATS:
            roots = [r for _, n in found for r in roots_of(n)]
            code, warnings = self.code_export(roots, fmt, options)
            files.append((output, code.encode("utf-8")))
        else:
            folder = re.sub(r"/+$", "", output)
            if fmt == "pdf":
                files.append((f"{folder}/export.pdf", self.pdf([n for _, n in found])))
            else:
                scale = float(options.get("scale", 2))
                for nid, n in found:
                    data, more = self.image(roots_of(n), fmt, scale, options.get("quality"))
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
        return Exported(written, lines, warnings)

    # -- html --
    def writer(self, **kw) -> H.Writer:
        return H.Writer(self.doc_path.parent, **kw)

    def code_export(self, roots: list[H.PNode], fmt: str, options: dict) -> tuple[str, list[str]]:
        roots = with_overlapping(roots, self.boxes)
        opts = {"includeHtmlScaffold": options.get("includeHtmlScaffold", True), "centerHtmlBodyContents": False,
                "includeLayerNames": options.get("includeLayerNames", True),
                "includeLayerIds": options.get("includeLayerIds", False), "assetExportMode": "relative"}
        w = self.writer(layer_ids=opts["includeLayerIds"], layer_names=opts["includeLayerNames"],
                        asset_mode="relative")
        write_roots(w, roots, self.boxes)
        code = self.code_factory()
        if self._formatter is None:
            self._formatter = PenFormatter(code)
        if self._index is None:
            self._index = font_index(code)
        doc_fonts = fonts.grouped(self.doc.get("fonts"))  # the file's flat records, grouped as Pen reads them
        usages = font_usages(w.font_usages, doc_fonts, self._index)
        faces = font_face_css(usages, lambda url: w.asset_url(url))
        text = self._formatter.finalize(fmt, [pen_tree(e) for e in w.roots], opts, body_background(roots), usages,
                                        faces)
        return text, _penx_warnings(w)

    # -- pixels --
    def page_html(self, roots: list[H.PNode], background: str, embed: bool = False) -> tuple[str, H.Writer]:
        w = self.writer(layer_ids=False, layer_names=False, asset_mode="embed" if embed else "absolute")
        write_roots(w, roots, self.boxes)
        body = "\n".join(H.emit(e, 2) for e in w.roots)
        return (f"<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<style>\n"
                f"  html, body {{ margin: 0; padding: 0; background: {background}; }}\n"
                f"  .penx-canvas {{ display: inline-block; vertical-align: top; }}\n"
                f"  *, ::before, ::after {{ box-sizing: border-box; }}\n</style>\n</head>\n<body>\n"
                f"<div class=\"penx-canvas\">\n{body}\n</div>\n</body>\n</html>\n"), w

    def image(self, roots, fmt: str, scale: float, quality) -> tuple[bytes, list[str]]:
        with tempfile.TemporaryDirectory(prefix="penx-export-") as tmp:
            html, w = self.page_html(roots, "transparent", embed=fmt == "svg")
            page = Path(tmp) / "page.html"
            page.write_text(html, encoding="utf-8")
            if fmt == "svg":
                data = self.runtime.svg(page)
                more = ["penx: the SVG holds the HTML export in a <foreignObject>; Pen writes vector shapes"]
            else:
                data = self.runtime.raster(page, scale, MIME[fmt], quality,
                                           "#ffffff" if fmt == "jpeg" else None, MAX_RESOLUTION)
                more = []
        return data, more + _penx_warnings(w)

    def pdf(self, nodes: list[H.PNode]) -> bytes:
        with tempfile.TemporaryDirectory(prefix="penx-export-") as tmp:
            pages = []
            for i, n in enumerate(nodes):
                html, _ = self.page_html(roots_of(n), "#ffffff")
                path = Path(tmp) / f"page-{i}.html"
                path.write_text(html, encoding="utf-8")
                pages.append(path)
            return self.runtime.pdf(pages)


def _penx_warnings(w: H.Writer) -> list[str]:
    reasons = sorted({u["reason"].split(":")[0] for u in w.unresolved_list})
    if not reasons:
        return []
    return [f"penx drew {len(w.unresolved_nodes)} node(s) differently from Pen ({', '.join(reasons)})"]


__all__ = ["Exporter", "ExportError", "Exported", "FORMATS", "find"]
