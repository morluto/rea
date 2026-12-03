"""HTML/CSS for a page or node, ported from Pen's own code export (`exportCode` on each scene node class and
the writer that collects elements, in the editor bundle).

Pen computes some values from its live scene (text measurement, layout results, raster previews). penx has
no Skia, so:
- sizes come from the document: a `fit_content` box Pen considers fixed uses its stored fallback size, as
  Pen does, and everything else is left to the browser's flexbox, like Pen's export;
- path, line and icon nodes are SVG built from the geometry/glyph, not Skia outlines;
- fills Pen rasterises (mesh gradients, shaders) and nodes Pen cannot draw are reported as unresolved.

Every element carries `data-pencil-id` (Pen's `includeLayerIds` export option).
"""
from __future__ import annotations

import base64
import html
import json
import math
import mimetypes
import posixpath
import re
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import quote, unquote, urlparse

from ..fonts import css_family as quote_family
from ..imports import ImportRegistry
from ..jsval import number_to_string
from ..paths import local_file, network_file_url, network_path, safe_href as _safe_href
from . import props as P
from . import svgpath
from .mesh import mesh_gradient_data_uri
from .stroke import stroke_to_outline
from .tree import RNode, _yne

ICONS = json.loads((Path(__file__).with_name("icons.json")).read_text(encoding="utf-8"))
BOX, BOX_WITH_CHILDREN, SILHOUETTE = 0, 1, 2


def oi(x: float) -> float:
    return round(x * 1000) / 1000


def num(x: float) -> str:
    return number_to_string(oi(x) + 0.0)


def attr(value) -> str:
    """A document value written into an SVG attribute by hand (`emit` escapes element attributes itself)."""
    return html.escape(str(value), quote=True)


def px(x: float) -> str:
    return f"{num(x)}px"


def pct(x: float) -> str:
    return f"{num(x * 100)}%"


# ---------- colours ----------

def rgba(c: str) -> tuple[int, int, int, int] | None:
    s = c[1:] if c.startswith("#") else c
    try:
        if len(s) in (3, 4):
            v = [int(ch, 16) * 17 for ch in s]
            return v[0], v[1], v[2], v[3] if len(s) == 4 else 255
        if len(s) in (6, 8):
            return int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16), int(s[6:8], 16) if len(s) == 8 else 255
    except ValueError:
        return None
    return None


def with_alpha(c: str, f: float) -> str:
    """`G9`: scale a colour's alpha."""
    if f >= 1:
        return c
    v = rgba(c)
    if v is None:
        return c
    return "#%02x%02x%02x%02x" % (v[0], v[1], v[2], round(v[3] * f))


def visible(fills) -> bool:
    return any(f.get("enabled") for f in fills or [])


# ---------- variables ----------

class Variables:
    """Theme-aware variable values (local and imported): the last value whose theme entries all match the
    node's effective theme."""

    def __init__(self, doc: dict, base: Path | None = None, *, _registry: ImportRegistry | None = None):
        v = doc.get("variables")
        self.vars = v if isinstance(v, dict) else {}
        self.registry = _registry if _registry is not None else ImportRegistry(doc, base)
        th = doc.get("themes")
        self.default_theme = {k: vals[0] for k, vals in th.items() if isinstance(vals, list) and vals} \
            if isinstance(th, dict) else {}

    def value(self, name: str, kind: str, theme: dict, seen=(), prefix: str = ""):
        if prefix and ":" not in name:
            qualified = prefix + name
            res = self.value(qualified, kind, theme, seen, prefix="")
            if res is not None:
                return res
        if name in seen:
            return None
        var = self.vars.get(name)
        eff_theme = theme
        owner_prefix = ""
        if not isinstance(var, dict) and ":" in name:
            ext = self.registry.resolve_variable(name)
            if ext is not None:
                var, ext_themes, _ = ext
                ext_defaults = {k: vals[0] for k, vals in ext_themes.items() if isinstance(vals, list) and vals}
                eff_theme = {**ext_defaults, **theme}
                owner_prefix = name.rsplit(":", 1)[0] + ":"
        if not isinstance(var, dict) or var.get("type") != kind:
            return None
        val = var.get("value")
        if isinstance(val, list):
            chosen = None
            for entry in reversed(val):
                if not isinstance(entry, dict):
                    continue
                t = entry.get("theme")
                if not isinstance(t, dict) or all(eff_theme.get(k) == v for k, v in t.items()):
                    chosen = entry.get("value")
                    break
            val = chosen if chosen is not None else {"boolean": False, "number": 0, "color": "#000000",
                                                     "string": ""}.get(kind)
        if isinstance(val, str) and val.startswith("$"):
            target = val[1:]
            if owner_prefix and ":" not in target:
                target = owner_prefix + target
            return self.value(target, kind, eff_theme, seen + (name,))
        return val


# ---------- scene ----------

@dataclass
class PNode:
    r: RNode
    p: dict
    parent: "PNode | None"
    children: list["PNode"] = field(default_factory=list)
    reasons: list[str] = field(default_factory=list)  # why Pen's drawing of this node cannot be reproduced

    @property
    def kind(self) -> str:
        return self.p["kind"]

    def has_layout(self) -> bool:
        return self.p.get("layoutMode", "none") != "none"

    def affects_layout(self) -> bool:
        return self.p["enabled"] and self.p["layoutPosition"] == "auto"

    def in_layout(self) -> bool:
        return self.parent is not None and self.parent.has_layout() and self.affects_layout()

    def has_fixed_size(self, horizontal: bool) -> bool:
        s = self.p["hSizing" if horizontal else "vSizing"]
        if s == "fixed":
            return True
        if s == "fill":
            return not self.in_layout()
        if self.has_layout():
            key = "hSizing" if horizontal else "vSizing"
            return all(c.p[key] == "fill" for c in self.children if c.affects_layout())
        return True


def build(r: RNode, parent: PNode | None, theme: dict, variables: Variables) -> PNode:
    """Effective theme = the parent's with this node's own entries on top (`computeEffectiveTheme`)."""
    own = r.data.get("theme")
    eff = {**theme, **{k: v for k, v in own.items() if isinstance(v, str)}} if isinstance(own, dict) and own else theme
    p, unbound, problems = P.convert(r.data, lambda name, kind: variables.value(name, kind, eff, prefix=r.import_prefix))
    n = PNode(r, p, parent)
    n.reasons = list(r.problems) + problems + [f"variable.unbound: ${u}" for u in unbound]
    n.children = [build(c, n, eff, variables) for c in r.children]
    return n


# ---------- output ----------

@dataclass
class El:
    tag: str
    attrs: dict = field(default_factory=dict)
    style: dict = field(default_factory=dict)
    text: str | None = None
    children: list = field(default_factory=list)
    inner: str | None = None
    isolate: bool = True


def css_name(k: str) -> str:
    if k.startswith("Webkit"):
        k = "-webkit-" + k[6:]
    return re.sub(r"[A-Z]", lambda m: "-" + m.group(0).lower(), k)


def css_value(v) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return num(v)
    return str(v)


def style_text(style: dict) -> str:
    return "; ".join(f"{css_name(k)}: {css_value(v)}" for k, v in style.items() if v is not None)


def text_html(t: str, indent: str) -> list[str]:
    """`YDe`/`h4n`: lines joined by <br />; runs of 2+ spaces become &nbsp;."""
    out = []
    for i, line in enumerate(t.split("\n")):
        if i > 0:
            out.append(f"{indent}<br />")
        if line:
            esc = html.escape(line, quote=False)
            out.append(indent + re.sub(r" {2,}", lambda m: "&nbsp;" * len(m.group(0)), esc))
    return out


def emit(e: El, depth: int) -> str:
    pad = "  " * depth
    attrs = dict(e.attrs)
    if e.style:
        attrs["style"] = style_text(e.style)
    a = " ".join(f'{k}="{html.escape(str(v), quote=True)}"' for k, v in attrs.items() if v is not None)
    open_ = f"<{e.tag} {a}" if a else f"<{e.tag}"
    if e.inner is not None:
        return f"{pad}{open_}>{e.inner}</{e.tag}>"
    if not e.children and e.text:
        if "\n" in e.text:
            return "\n".join([f"{pad}{open_}>", *text_html(e.text, pad + "  "), f"{pad}</{e.tag}>"])
        return f"{pad}{open_}>{html.escape(e.text, quote=False)}</{e.tag}>"
    if not e.children:
        return f"{pad}{open_}></{e.tag}>"
    lines = [f"{pad}{open_}>"]
    if e.text:
        lines += text_html(e.text, pad + "  ")
    lines += [emit(c, depth + 1) for c in e.children]
    lines.append(f"{pad}</{e.tag}>")
    return "\n".join(lines)


class Writer:
    def __init__(self, base: Path | None, layer_ids: bool = True, layer_names: bool = False,
                 asset_mode: str = "absolute", boxes: dict | None = None):
        self.base = base
        self.layer_ids = layer_ids  # Pen's export options `includeLayerIds` / `includeLayerNames`
        self.layer_names = layer_names
        # "absolute": file URIs (penx render); "relative": Pen's export mode ($B); "embed": data URIs
        self.asset_mode = asset_mode
        self.boxes = boxes
        self.silhouettes: dict = {}  # id(node) -> silhouette bounds, for this writer's sizes
        self.font_usages: list[tuple[str, object, str]] = []  # (family, fontWeight, fontStyle) per text node
        self.stack: list[El] = []
        self.roots: list[El] = []
        self.export_root: PNode | None = None
        self.override: tuple[PNode, float, float] | None = None
        self.fonts: set[str] = set()
        self.images: list[str] = []
        self.approximations: list[dict] = []
        self.dropped: list[dict] = []
        self.unresolved_list: list[dict] = []
        self.unresolved_nodes: set[int] = set()  # drawn node occurrences with at least one reason
        self._svg_def_seq: int = 0

    def _next_def_id(self, prefix: str = "g") -> str:
        self._svg_def_seq += 1
        return f"penx-{prefix}-{self._svg_def_seq}"

    # -- writer plumbing (u4n) --
    def element(self, tag, style=None, attrs=None, text=None, children=None) -> El:
        e = El(tag, attrs or {}, style or {}, text)
        (self.stack[-1].children if self.stack else self.roots).append(e)
        if children:
            self.stack.append(e)
            try:
                children()
            finally:
                self.stack.pop()
        return e

    def element_for(self, n: PNode, tag, style=None, attrs=None, text=None, children=None) -> El:
        """`elementFor`: `data-pencil-id` with includeLayerIds, `data-pencil-name` (when named) with
        includeLayerNames, then the element's own attributes."""
        a = {}
        if self.layer_ids:
            a["data-pencil-id"] = n.r.id
        if self.layer_names and n.p.get("name"):
            a["data-pencil-name"] = n.p["name"]
        a.update(attrs or {})
        return self.element(tag, style, a, text, children)

    def position_override(self, n: PNode):
        if self.override and self.override[0] is n:
            return self.override[1], self.override[2]
        return None

    def with_position(self, n: PNode, left: float, top: float, fn) -> None:
        saved = self.override
        self.override = (n, left, top)
        try:
            fn()
        finally:
            self.override = saved

    def note(self, bucket: list, n: PNode, reason: str) -> None:
        bucket.append({"id": n.r.id, "type": n.r.type, "pointer": n.r.pointer, "reason": reason})

    def mark_stacking(self, e: El) -> None:
        if any(c.style.get("position") == "absolute" for c in e.children):
            e.style.setdefault("position", "relative")
            for i, c in enumerate(e.children):
                c.style.setdefault("position", "relative")
                if c.isolate:
                    c.style["zIndex"] = i

    def export_children(self, n: PNode, dx: float = 0.0, dy: float = 0.0) -> None:
        for c in n.children:
            if c.p["enabled"]:
                self.export_child(c, dx, dy)

    def export_child(self, c: PNode, dx: float, dy: float) -> None:
        if c.in_layout():
            if self.needs_transform_wrapper(c):
                self.transform_wrapper(c)
            else:
                self.export(c)
            return
        if dx == 0 and dy == 0:
            self.export(c)
            return
        self.with_position(c, c.p["x"] - dx, c.p["y"] - dy, lambda: self.export(c))

    def size_of(self, n: PNode) -> tuple[float, float]:
        if self.boxes:
            b = self.boxes.get(layout_key(n))
            if b is not None:
                if "width" in b and "height" in b:
                    return float(b["width"]), float(b["height"])
                if b.get("local"):
                    loc = b["local"]
                    return float(loc[2]) - float(loc[0]), float(loc[3]) - float(loc[1])
        return local_size(n)

    def pos_of(self, n: PNode) -> tuple[float, float]:
        """Laid-out position in the parent when the layout pass has the node, else the stored one."""
        b = self.boxes.get(layout_key(n)) if self.boxes else None
        if b is not None and "x" in b and "y" in b:
            return float(b["x"]), float(b["y"])
        return float(n.p.get("x") or 0.0), float(n.p.get("y") or 0.0)

    def needs_transform_wrapper(self, n: PNode) -> bool:
        p = n.p
        if not rotated(p["rotation"]) and not p["flipX"] and not p["flipY"]:
            return False
        w, h = self.size_of(n)
        return w > 0 and h > 0

    def transform_wrapper(self, n: PNode, flex_item: bool = True) -> None:
        """`exportTransformWrapper`: a flex item keeps its place with `flexShrink: 0`; an export root has none."""
        w, h = self.size_of(n)
        pts = [transform_point(n.p, x, y) for x, y in ((0, 0), (w, 0), (0, h), (w, h))]
        minx, miny = min(x for x, _ in pts), min(y for _, y in pts)
        maxx, maxy = max(x for x, _ in pts), max(y for _, y in pts)
        style = {"boxSizing": "border-box", "position": "relative", "width": px(maxx - minx),
                 "height": px(maxy - miny)}
        if flex_item:
            style["flexShrink"] = 0
        self.element("div", style, children=lambda: self.with_position(n, -minx, -miny, lambda: self.export(n)))

    # -- node dispatch --
    def export(self, n: PNode) -> None:
        for reason in n.reasons:
            self.unresolved(n, reason)
        k = n.kind
        if k == "frame":
            self.frame(n)
        elif k in ("rectangle", "ellipse", "polygon", "path", "line"):
            self.shape(n)
        elif k == "text":
            self.text(n)
        elif k == "icon":
            self.icon(n)
        elif k == "group":
            self.group(n)
        elif k == "note":
            self.note(self.dropped, n, "Pen's code export omits notes")
        elif k == "script":
            self.script(n)
        else:
            self.placeholder(n)

    # -- shared style passes --
    def dc(self, s: dict, n: PNode, outline: int) -> None:
        s["boxSizing"] = "border-box"
        self.sizes(s, n)
        p = n.p
        t = []
        if rotated(p["rotation"]):
            t.append(f"rotate({num(math.degrees(p['rotation']))}deg)")
        if p["flipX"]:
            t.append("scaleX(-1)")
        if p["flipY"]:
            t.append("scaleY(-1)")
        if t:
            s["transform"] = " ".join(t)
            s["transformOrigin"] = "top left"
        if p["opacity"] != 1:
            s["opacity"] = oi(p["opacity"])
        self.effects(s, n, outline)
        on = [f for f in p.get("fills") or [] if f.get("enabled")]
        if len(on) == 1 and on[0].get("blendMode") not in (None, "normal"):
            s["mixBlendMode"] = blend(on[0]["blendMode"])

    def in_flow(self, n: PNode) -> bool:
        return n.in_layout() and not (self.override and self.override[0] is n)

    def sizes(self, s: dict, n: PNode) -> None:
        p = n.p
        inl = self.in_flow(n)
        w, h = self.size_of(n)  # Pen reads the resolved (laid-out) size
        if n.kind == "text":
            g = p["textGrowth"]
            if g in ("fixed-width", "fixed-width-height"):
                self.po(s, "width", w, p["hSizing"], n, inl)
            if g == "fixed-width-height":
                self.po(s, "height", h, p["vSizing"], n, inl)
            return
        self.po(s, "width", w, p["hSizing"], n, inl)
        self.po(s, "height", h, p["vSizing"], n, inl)

    @staticmethod
    def po(s: dict, key: str, value: float, sizing: str, n: PNode, inl: bool) -> None:
        main = inl and n.parent is not None and (
            (key == "width" and n.parent.p.get("layoutMode") == "horizontal")
            or (key == "height" and n.parent.p.get("layoutMode") == "vertical"))
        if sizing == "fixed":
            s[key] = px(value)
            if main:
                s["flexShrink"] = 0
        elif sizing == "fit":
            s[key] = px(value) if n.has_fixed_size(key == "width") else "fit-content"
            if main:
                s["flexShrink"] = 0
        else:
            if inl:
                if main:
                    s["flex"] = "1 1 0"
                else:
                    s[key] = "100%"
            else:
                s[key] = px(value)

    def fc(self, s: dict, n: PNode) -> None:
        o = self.position_override(n)
        if o:
            s["position"], s["left"], s["top"] = "absolute", px(o[0]), px(o[1])
            return
        if n is self.export_root or n.parent is None or n.in_layout():
            return
        s["position"], s["left"], s["top"] = "absolute", px(n.p["x"]), px(n.p["y"])

    def effects(self, s: dict, n: PNode, outline: int) -> None:
        box, filt, blur, back = [], [], [], []
        for e in n.p.get("effects") or []:
            if not e.get("enabled"):
                continue
            t = e["type"]
            if t == "drop":
                if outline == BOX:
                    box.append(f"{px(e['x'])} {px(e['y'])} {px(e['radius'])} {e['color']}")
                else:
                    filt.append(f"drop-shadow({px(e['x'])} {px(e['y'])} {px(e['radius'] / 2)} {e['color']})")
            elif t == "inner":
                if outline in (BOX, BOX_WITH_CHILDREN):
                    box.append(f"inset {px(e['x'])} {px(e['y'])} {px(e['radius'])} {e['color']}")
            elif t == "blur":
                blur.append(f"blur({px(e['radius'] / 2)})")
            elif t == "background_blur":
                back.append(f"blur({px(e['radius'] / 2)})")
            elif t == "shader":
                self.note(self.dropped, n, "shader effect: Pen's code export omits it")
        filt += blur
        if box:
            s["boxShadow"] = ", ".join(box)
        if filt:
            s["filter"] = " ".join(filt)
        if back:
            s["backdropFilter"] = " ".join(back)

    def layout(self, s: dict, n: PNode) -> None:
        p = n.p
        mode = p.get("layoutMode", "none")
        if mode == "none":
            return
        s["display"] = "flex"
        s["flexDirection"] = "row" if mode == "horizontal" else "column"
        s["gap"] = px(p.get("gap") or 0)
        pad = p.get("padding")
        if isinstance(pad, list):
            pad = [pad[0], pad[1], pad[2 % len(pad)], pad[3 % len(pad)]]
        elif isinstance(pad, (int, float)):
            pad = [pad] * 4
        else:
            pad = [0, 0, 0, 0]
        if any(v != 0 for v in pad):
            t, r, b, l = pad
            s["padding"] = px(t) if t == r == b == l else (f"{px(t)} {px(r)}" if t == b and r == l else
                                                           f"{px(t)} {px(r)} {px(b)} {px(l)}")
        s["justifyContent"] = {"start": "flex-start", "center": "center", "space-between": "space-between",
                               "space-around": "space-around", "end": "flex-end"}[p.get("justify", "start")]
        s["alignItems"] = {"start": "flex-start", "center": "center", "end": "flex-end"}[p.get("align", "start")]

    def background(self, s: dict, n: PNode, fills=None, w=None, h=None) -> None:
        """`gne`."""
        on = [f for f in (fills if fills is not None else n.p.get("fills") or []) if f.get("enabled")]
        if not on:
            return
        w = self.size_of(n)[0] if w is None else w
        h = self.size_of(n)[1] if h is None else h
        if any(raster_kind(f) != 0 for f in on):
            self.unresolved(n, "fill.raster: Pen rasterises this fill (mesh gradient, shader or transformed image)")
            return
        rest = list(on)
        first = rest[0]
        if first["type"] == "color":
            s["backgroundColor"] = first["color"]
            rest.pop(0)
        layers = [x for x in (self.layer(n, f, w, h) for f in reversed(rest)) if x is not None]
        if layers:
            s["backgroundImage"] = ", ".join(x["image"] for x in layers)
            s["backgroundRepeat"] = ", ".join(x["repeat"] for x in layers)
            s["backgroundSize"] = ", ".join(x["size"] for x in layers)
            if any(x.get("position") for x in layers):
                s["backgroundPosition"] = ", ".join(x.get("position") or "0% 0%" for x in layers)
        if len(on) > 1:
            modes = [blend(f.get("blendMode") or "normal") for f in reversed(on[1:] if first["type"] == "color" else on)]
            if modes and not all(m == "normal" for m in modes):
                s["backgroundBlendMode"] = ", ".join(modes)

    def layer(self, n: PNode, f: dict, w: float, h: float):
        """`uct`."""
        t = f["type"]
        if t == "color":
            return {"image": f"linear-gradient({f['color']}, {f['color']})", "repeat": "no-repeat", "size": "100% 100%"}
        if t == "image":
            url = self.image_url(n, f["url"])
            if url is None:
                return None
            size, pos = {"stretch": ("100% 100%", None), "cover": ("cover", "center"),
                         "contain": ("contain", "center")}[f["mode"]]
            return {"image": f"url('{url}')", "repeat": "no-repeat", "size": size, "position": pos}
        if t in ("linear", "radial"):
            if t == "radial" and f["rotation"] != 0:
                svg = rotated_radial_svg(f, w, h)
                return {"image": f'url("data:image/svg+xml,{quote(svg, safe="-_.!~*\'()")}")',
                        "repeat": "no-repeat", "size": "100% 100%"}
            return {"image": linear_css(f, w, h) if t == "linear" else radial_css(f, w, h), "repeat": "no-repeat",
                    "size": "100% 100%"}
        if t == "angular":
            return {"image": conic_css(f), "repeat": "no-repeat", "size": "100% 100%"}
        if t == "mesh_gradient":
            uri = mesh_gradient_data_uri(f, w, h)
            if uri is not None:
                self.note(self.approximations, n, "mesh_gradient rendered as smooth bilinear mesh")
                return {"image": f'url("{uri}")', "repeat": "no-repeat", "size": "100% 100%"}
        return None

    def image_url(self, n: PNode, url: str) -> str | None:
        if not url:
            return ""  # Pen writes `url('')` for an image fill without a url
        out = self.asset_url(url)
        self.images.append(out)
        return out.replace("'", "%27")

    def asset_url(self, url: str) -> str:
        """An image or font url in the writer's asset mode (Pen's `tV`)."""
        if self.asset_mode == "none":
            return url if url.startswith("data:") else ""
        scheme = re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", url)
        if self.asset_mode == "relative":
            return relative_asset(url, self.base) if self.base is not None else url
        if self.asset_mode == "embed":
            local = None
            if url.startswith("file:") and not network_file_url(url):
                local = file_url_path(url)
            elif not scheme and self.base is not None and not network_path(url):
                local = local_file(self.base / url)  # `//host/x` is a network path, not a relative one
            return (data_uri(local) if local is not None else None) or url
        if scheme or self.base is None:
            return url
        return (self.base / url).resolve().as_uri()

    def stroke(self, s: dict, n: PNode) -> None:
        """`HSe`."""
        p = n.p
        first = next((f for f in p.get("strokeFills") or [] if f.get("enabled")), None)
        if not first or not p.get("strokeWidth"):
            return
        w, h = self.size_of(n)
        if first["type"] == "color":
            paint = {"color": first["color"]}
        elif first["type"] in ("linear", "radial", "angular"):
            img = linear_css(first, w, h) if first["type"] == "linear" else (
                radial_css(first, w, h) if first["type"] == "radial" else conic_css(first))
            paint = {"color": "transparent", "borderImage": img}
        else:
            self.unresolved(n, f"stroke.unsupported-fill: {first['type']}")
            return
        style = dash_style(p.get("lineDash"), p.get("lineCap") or "butt")
        if style is None:
            return
        ws = [oi(x) for x in p["strokeWidth"]]
        t, r, b, l = ws
        uniform = t == r == b == l
        align = p.get("strokeAlignment") or "center"
        if align in ("center", "outside"):
            if uniform and "borderImage" not in paint:
                if t > 0:
                    s["outline"] = f"{px(t)} {style} {paint['color']}"
                    if align == "center":
                        s["outlineOffset"] = px(-t / 2)
                return
            s["boxSizing"] = "content-box"
            borders(s, ws, paint, style)
            if align == "outside":
                s["margin"] = f"{px(-t)} {px(-r)} {px(-b)} {px(-l)}"
            else:
                s["margin"] = f"{px(-t / 2)} {px(-r / 2)} {px(-b / 2)} {px(-l / 2)}"
                if p["width"]:
                    s["width"] = px(p["width"] - (l + r) / 2)
                if p["height"]:
                    s["height"] = px(p["height"] - (t + b) / 2)
            return
        if uniform:
            if t > 0:
                if "borderImage" in paint:
                    s.update(borderWidth=px(t), borderStyle=style, borderColor=paint["color"],
                             borderImage=f"{paint['borderImage']} 1")
                else:
                    s["border"] = f"{px(t)} {style} {paint['color']}"
            return
        borders(s, ws, paint, style)

    def radius(self, s: dict, n: PNode) -> None:
        cr = n.p.get("cornerRadius")
        if not cr:
            return
        a = [oi(x) for x in cr]
        if all(x == 0 for x in a):
            return
        s["borderRadius"] = px(a[0]) if all(x == a[0] for x in a) else " ".join(px(x) for x in a)

    def unresolved(self, n: PNode, reason: str) -> None:
        self.unresolved_nodes.add(id(n))
        self.note(self.unresolved_list, n, reason)

    # -- node kinds --
    def frame(self, n: PNode) -> None:
        p = n.p
        layered = layered_fills(p.get("fills"))
        outline = BOX  # only shadows read it; the walk below can cover the whole subtree
        shadowed = any(e.get("enabled") and e.get("type") in ("drop", "inner") for e in p.get("effects") or [])
        if shadowed and includes_children(n, self.size_of, self.pos_of, self.silhouettes):
            outline = BOX_WITH_CHILDREN if painted(p.get("fills")) else SILHOUETTE
        s: dict = {}
        self.dc(s, n, outline)
        self.fc(s, n)
        self.layout(s, n)
        if not layered:
            self.background(s, n)
        self.stroke(s, n)
        self.radius(s, n)
        if p.get("clip"):
            s["overflow"] = "hidden"
        if layered and "borderRadius" in s:
            s["overflow"] = "hidden"

        def kids():
            if layered:
                self.fill_layers(n, layered)
            self.export_children(n)

        e = self.element_for(n, "div", s, children=kids if (layered or n.children) else None)
        if layered:
            e.isolate = False
        self.mark_stacking(e)

    def fill_layers(self, n: PNode, fills: list) -> None:
        """`lct`: one absolutely positioned layer per fill."""
        w, h = self.size_of(n)
        for f in fills:
            s = {"position": "absolute", "top": 0, "left": 0, "width": "100%", "height": "100%"}
            if f.get("blendMode") not in (None, "normal"):
                s["mixBlendMode"] = blend(f["blendMode"])
            if f["type"] == "image":
                if f["opacityPercent"] != 100:
                    s["opacity"] = oi(f["opacityPercent"] / 100)
                url = self.image_url(n, f["url"])
                if url is None:
                    continue
                size, pos = {"stretch": ("100% 100%", None), "cover": ("cover", "center"),
                             "contain": ("contain", "center")}[f["mode"]]
                tf = f.get("transform")
                if isinstance(tf, list) and len(tf) == 6 and all(isinstance(v, (int, float)) for v in tf):
                    # Pen image.transform maps normalized [0..1] image coords into crop box [0..1].
                    a, b, c, d, tx, ty = (float(v) for v in tf)
                    s["overflow"] = "hidden"
                    inner_s = {
                        "position": "absolute", "top": 0, "left": 0, "width": "100%", "height": "100%",
                        "backgroundImage": f"url('{url}')", "backgroundRepeat": "no-repeat", "backgroundSize": size,
                        "transformOrigin": "0 0",
                        "transform": f"matrix({num(a)}, {num(b)}, {num(c)}, {num(d)}, {num(tx * w)}, {num(ty * h)})",
                    }
                    if pos:
                        inner_s["backgroundPosition"] = pos
                    self.element("div", s, children=lambda inner_s=inner_s: self.element("div", inner_s))
                    continue
                s.update(backgroundImage=f"url('{url}')", backgroundRepeat="no-repeat", backgroundSize=size)
                if pos:
                    s["backgroundPosition"] = pos
            elif f["type"] == "color":
                s["backgroundColor"] = f["color"]
            else:
                lay = self.layer(n, f, w, h)
                if lay is None:
                    continue
                s.update(backgroundImage=lay["image"], backgroundRepeat=lay["repeat"], backgroundSize=lay["size"])
                if lay.get("position"):
                    s["backgroundPosition"] = lay["position"]
            self.element("div", s)

    def shape(self, n: PNode) -> None:
        p = n.p
        if exports_as_svg(n):
            self.svg_shape(n)
            return
        w, h = self.size_of(n)
        clip = None
        if n.kind == "ellipse" and not plain_ellipse(p):
            clip = f"path('{ellipse_path(p, w, h)}')"
        elif n.kind == "polygon":
            clip = f"path('{polygon_path(p, w, h)}')"
        layered = layered_fills(p.get("fills"))
        s: dict = {}
        self.dc(s, n, BOX)
        self.fc(s, n)
        if not layered:
            self.background(s, n, w=w, h=h)
        self.stroke(s, n)
        self.radius(s, n)
        if clip:
            s["clipPath"] = clip
        elif n.kind == "ellipse":
            s["borderRadius"] = "50%"
        if layered and "clipPath" not in s and "borderRadius" in s:
            s["overflow"] = "hidden"
        e = self.element_for(n, "div", s, children=(lambda: self.fill_layers(n, layered)) if layered else None)
        if layered:
            e.isolate = False
            self.mark_stacking(e)

    def svg_element(self, n: PNode, s: dict, inner: str, extra: dict | None = None) -> None:
        """`svgElementFor`."""
        w, h = self.size_of(n)
        if w < 1:
            s["width"] = px(1)
        if h < 1:
            s["height"] = px(1)
        s["overflow"] = "visible"
        attrs = {"viewBox": f"0 0 {num(max(1, w))} {num(max(1, h))}", "preserveAspectRatio": "none"}
        attrs.update(extra or {})
        attrs["xmlns"] = "http://www.w3.org/2000/svg"
        e = self.element_for(n, "svg", s, attrs)
        e.inner = inner

    def _svg_gradient_def(self, f: dict, w: float, h: float) -> tuple[str, str] | None:
        """Build an SVG `<linearGradient>` or `<radialGradient>` def and return `(def_xml, paint_ref)`."""
        t = f["type"]
        stops = sorted(f.get("stops") or [], key=lambda st: st["position"])
        if not stops:
            return None
        gid = self._next_def_id(t[:3])
        op_f = f.get("opacityPercent", 100.0) / 100.0
        stop_xml = []
        for st in stops:
            col = st["color"]
            v = rgba(col)
            alpha = ((v[3] / 255.0) if v is not None else 1.0) * op_f
            op_attr = f' stop-opacity="{_fi(alpha)}"' if alpha < 1.0 else ""
            stop_xml.append(f'<stop offset="{_fi(st["position"])}" stop-color="{_hex6_lower(col)}"{op_attr}/>')
        if t == "linear":
            start, end, _ = gradient_points(f, max(1.0, w), max(1.0, h))
            x1, y1 = start[0] - (end[0] - start[0]), start[1] - (end[1] - start[1])
            x2, y2 = end[0], end[1]
            xml = (f'<linearGradient id="{gid}" gradientUnits="userSpaceOnUse" '
                   f'x1="{_fi(x1)}" y1="{_fi(y1)}" x2="{_fi(x2)}" y2="{_fi(y2)}">'
                   f'{"".join(stop_xml)}</linearGradient>')
            return xml, f"url(#{gid})"
        if t == "radial":
            start, end, ell = gradient_points(f, max(1.0, w), max(1.0, h))
            a = _sg(end[0] - start[0])
            b = _sg(end[1] - start[1])
            c_raw = ell[0] - start[0]
            d_raw = ell[1] - start[1]
            c = _sg(c_raw if c_raw != 0 else 1e-6)
            d = _sg(d_raw if d_raw != 0 else 1e-6)
            tx, ty = _fi(start[0]), _fi(start[1])
            xml = (f'<radialGradient id="{gid}" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" '
                   f'gradientTransform="matrix({a} {b} {c} {d} {tx} {ty})">'
                   f'{"".join(stop_xml)}</radialGradient>')
            return xml, f"url(#{gid})"
        return None

    def _svg_paint_ref(self, n: PNode, f: dict, w: float, h: float, defs: list[str], role: str) -> str | None:
        t = f["type"]
        if t == "color":
            v = rgba(f["color"])
            if v is not None and v[3] == 255:
                return f"#{v[0]:02x}{v[1]:02x}{v[2]:02x}"
            return f["color"]
        if t in ("linear", "radial"):
            gd = self._svg_gradient_def(f, w, h)
            if gd is not None:
                defs.append(gd[0])
                return gd[1]
        if t == "angular" and f.get("stops"):
            self.note(self.approximations, n, f"SVG angular gradient {role} approximated with first stop")
            return with_alpha(f["stops"][0]["color"], f.get("opacityPercent", 100.0) / 100.0)
        self.unresolved(n, f"{role}.svg-unsupported: {t}")
        return None

    def svg_shape(self, n: PNode) -> None:
        p = n.p
        s: dict = {}
        self.dc(s, n, SILHOUETTE)
        self.fc(s, n)
        sw, sh = self.size_of(n)
        w, h = max(1, sw), max(1, sh)
        sx, sy, tx, ty = 1.0, 1.0, 0.0, 0.0
        tf = ""
        if n.kind == "line":
            d = f"M0 0L{num(sw)} {num(sh)}"
        elif n.kind == "path":
            data = p.get("pathData")
            if not isinstance(data, str) or not data.strip():
                self.unresolved(n, "path.no-geometry")
                return
            vb = p.get("pathViewBox")
            try:
                box = (vb[0], vb[1], vb[0] + vb[2], vb[1] + vb[3]) if isinstance(vb, list) and len(vb) == 4 \
                    else svgpath.bounds(data)
            except svgpath.PathError as exc:
                self.unresolved(n, f"path.bad-geometry: {exc}")
                return
            d = data
            if box is not None:
                bw, bh = box[2] - box[0], box[3] - box[1]
                sx = w / bw if bw > 1e-9 else 1.0
                sy = h / bh if bh > 1e-9 else 1.0
                tx, ty = -box[0] * sx, -box[1] * sy
                tf = f' transform="matrix({num(sx)} 0 0 {num(sy)} {num(tx)} {num(ty)})"'
        elif n.kind == "ellipse":
            d = ellipse_path(p, w, h)
        else:
            d = polygon_path(p, w, h)

        defs: list[str] = []
        parts: list[str] = []
        on_fills = [f for f in p.get("fills") or [] if f.get("enabled")]
        rule = ' fill-rule="evenodd"' if p.get("fillRule") == "evenodd" else ""
        if on_fills:
            fill_ref = self._svg_paint_ref(n, on_fills[-1], w, h, defs, "fill")
            if fill_ref:
                parts.append(f'<path d="{html.escape(d)}"{tf}{rule} fill="{attr(fill_ref)}"/>')

        st = next((f for f in p.get("strokeFills") or [] if f.get("enabled")), None)
        stw = p.get("strokeWidth") or [0, 0, 0, 0]
        stroke_w = max(stw) if stw else 0.0
        if st and stroke_w > 0:
            stroke_ref = self._svg_paint_ref(n, st, w, h, defs, "stroke")
            if stroke_ref is not None:
                outline_d = stroke_to_outline(
                    d, stroke_w,
                    cap=p.get("lineCap") or "butt",
                    join=p.get("lineJoin") or "miter",
                    align=p.get("strokeAlignment") or "center",
                    dash=p.get("lineDash"),
                    sx=sx, sy=sy, tx=tx, ty=ty,
                )
                if outline_d:
                    parts.append(f'<path d="{html.escape(outline_d)}" fill="{attr(stroke_ref)}"/>')
                else:
                    # Fallback for degenerate zero-length stroke
                    parts.append(f'<path d="{html.escape(d)}"{tf} fill="none" stroke="{attr(stroke_ref)}" '
                                 f'stroke-width="{num(stroke_w)}" vector-effect="non-scaling-stroke"/>')

        if not parts:
            parts.append(f'<path d="{html.escape(d)}"{tf}{rule} fill="none"/>')
        defs_xml = f"<defs>{''.join(defs)}</defs>" if defs else ""
        self.svg_element(n, s, defs_xml + "".join(parts))

    def icon(self, n: PNode) -> None:
        p = n.p
        s: dict = {}
        self.dc(s, n, SILHOUETTE)
        self.fc(s, n)
        fam = p.get("iconFontFamily")
        name = p.get("iconFontName")
        table = ICONS["sets"].get(ICONS["families"].get(fam, ""), {})
        w, h = self.size_of(n)
        extra = {"data-icon-name": name, "data-icon-set": fam, "preserveAspectRatio": "xMidYMid meet"}
        if not fam or not name or name not in table:
            self.unresolved(n, f"icon.unknown: {name!r} is not in Pen's {fam!r} icon table")
            self.svg_element(n, s, "", extra)
            return
        cp = table[name]
        glyph = chr(cp) if cp is not None else name
        self.fonts.add(fam)
        on = [f for f in p.get("fills") or [] if f.get("enabled")]
        color = on[-1]["color"] if on and on[-1]["type"] == "color" else "#000000"
        size = min(w, h) if min(w, h) > 0 else max(w, h, 1)
        weight = p.get("iconFontWeight") or 200
        vec = _icon_glyph_outline(fam, cp, int(weight), max(1.0, w), max(1.0, h)) if cp is not None else None
        if vec:
            inner = f'<path d="{html.escape(vec)}" fill="{attr(color)}"/>'
        else:
            inner = (f'<text x="{num(max(1, w) / 2)}" y="{num(max(1, h) / 2)}" font-family="{html.escape(fam)}" '
                     f'font-size="{num(size)}" font-weight="{num(weight)}" text-anchor="middle" '
                     f'dominant-baseline="central" fill="{attr(color)}" style="font-variation-settings: &#39;wght&#39; '
                     f'{num(weight)}">{html.escape(glyph)}</text>')
        self.svg_element(n, s, inner, extra)

    def emit_masked_with_shadow(self, s: dict, emit_fn) -> None:
        """`emitMaskedWithShadow`: isolate `filter` drop-shadow on a wrapper when `maskImage` is set."""
        if "filter" in s:
            wrap = {k: s.pop(k) for k in ("position", "left", "top", "filter") if k in s}
            self.element("div", wrap, children=emit_fn)
            return
        emit_fn()

    def text(self, n: PNode) -> None:
        p = n.p
        s: dict = {}
        self.dc(s, n, SILHOUETTE)
        self.fc(s, n)
        on = [f for f in p.get("fills") or [] if f.get("enabled")]
        gradient = False
        if not on:
            s["color"] = "black"
        elif len(on) == 1 and on[0]["type"] == "color":
            s["color"] = on[0]["color"]
        else:
            self.background(s, n)
            s.update(backgroundClip="text", WebkitBackgroundClip="text", WebkitTextFillColor="transparent",
                     color="transparent")
            gradient = True
        fam = p["fontFamily"]
        self.fonts.add(fam)
        self.font_usages.append((fam, p["fontWeight"], p["fontStyle"]))
        s["fontFamily"] = f"{quote_family(fam)}, system-ui, sans-serif" if fam else "system-ui, sans-serif"
        s["fontSize"] = px(p["fontSize"])
        s["fontWeight"] = font_weight(p["fontWeight"])
        s["fontStyle"] = p["fontStyle"]
        s["letterSpacing"] = px(p["letterSpacing"])
        s["textAlign"] = p["textAlign"]
        deco = _text_decoration(p.get("underline"), p.get("strikethrough"))
        if deco:
            s["textDecoration"] = deco
        if p["textGrowth"] == "fixed-width-height" and not gradient and p["textAlignVertical"] != "top":
            s.update(display="flex", flexDirection="column",
                     justifyContent="center" if p["textAlignVertical"] == "middle" else "flex-end")
        lh = p["lineHeight"]
        s["lineHeight"] = "normal" if lh == 0 else px(js_round(lh * p["fontSize"]))
        if p["textGrowth"] in ("auto", None):
            s["whiteSpace"] = "nowrap"

        runs = p.get("runs")
        if isinstance(runs, list) and runs:
            def emit_runs():
                for run in runs:
                    rs: dict = {}
                    if run.get("fontFamily"):
                        rf = run["fontFamily"]
                        self.fonts.add(rf)
                        self.font_usages.append((rf, run.get("fontWeight") or p["fontWeight"],
                                                 run.get("fontStyle") or p["fontStyle"]))
                        rs["fontFamily"] = f"{quote_family(rf)}, system-ui, sans-serif"
                    if run.get("fontSize") is not None:
                        rs["fontSize"] = px(run["fontSize"])
                    if run.get("fontWeight") is not None:
                        rs["fontWeight"] = font_weight(run["fontWeight"])
                    if run.get("fontStyle") is not None:
                        rs["fontStyle"] = run["fontStyle"]
                    if run.get("letterSpacing") is not None:
                        rs["letterSpacing"] = px(run["letterSpacing"])
                    rdeco = _text_decoration(run.get("underline"), run.get("strikethrough"))
                    if rdeco:
                        rs["textDecoration"] = rdeco
                    rfills = [f for f in run.get("fills") or [] if f.get("enabled")]
                    if rfills and rfills[0]["type"] == "color":
                        rs["color"] = rfills[0]["color"]
                    rtext = run.get("content", "").replace("\r\n", "\n")
                    safe_url = _safe_href(run.get("href"))
                    if safe_url:
                        self.element("a", rs, {"href": safe_url, "rel": "noopener noreferrer"}, text=rtext)
                    else:
                        self.element("span", rs, text=rtext)

            if "backdropFilter" in s:
                mask = "linear-gradient(#000 0 0)"
                s.update(maskImage=mask, maskClip="text", WebkitMaskImage=mask, WebkitMaskClip="text")
                self.emit_masked_with_shadow(s, lambda: self.element_for(n, "div", s, children=emit_runs))
                return
            self.element_for(n, "div", s, children=emit_runs)
            return

        content = re.sub(r"\n+$", "", p["content"].replace("\r\n", "\n"))
        safe_url = _safe_href(p.get("href"))
        if safe_url:
            def emit_link():
                self.element("a", {"color": "inherit", "textDecoration": "inherit"},
                             {"href": safe_url, "rel": "noopener noreferrer"}, text=content)

            self.element_for(n, "div", s, children=emit_link)
            return
        if "backdropFilter" in s:
            mask = "linear-gradient(#000 0 0)"
            s.update(maskImage=mask, maskClip="text", WebkitMaskImage=mask, WebkitMaskClip="text")
            self.emit_masked_with_shadow(s, lambda: self.element_for(n, "div", s, text=content))
            return
        self.element_for(n, "div", s, text=content)

    def group(self, n: PNode) -> None:
        s: dict = {}
        self.dc(s, n, SILHOUETTE)
        self.fc(s, n)
        boxes = []
        for c in n.children:
            if not c.p["enabled"]:
                continue
            cw, ch = self.size_of(c)
            pts = [transform_point(c.p, x, y) for x, y in ((0, 0), (cw, 0), (0, ch), (cw, ch))]
            boxes.append((c.p["x"] + min(p[0] for p in pts), c.p["y"] + min(p[1] for p in pts),
                          c.p["x"] + max(p[0] for p in pts), c.p["y"] + max(p[1] for p in pts)))
        minx = min((b[0] for b in boxes), default=0.0)
        miny = min((b[1] for b in boxes), default=0.0)
        w = max((b[2] for b in boxes), default=0.0) - minx
        h = max((b[3] for b in boxes), default=0.0) - miny
        inl = n.in_layout()
        if w > 0 and not (inl and n.p["hSizing"] == "fill"):
            s["width"] = px(w)
        if h > 0 and not (inl and n.p["vSizing"] == "fill"):
            s["height"] = px(h)
        if s.get("position") == "absolute" and w > 0 and h > 0:
            o = self.position_override(n)
            ox, oy = transform_point(n.p, minx, miny)
            s["left"] = px((o[0] if o else n.p["x"]) + ox)
            s["top"] = px((o[1] if o else n.p["y"]) + oy)
        if self.boxes is None:
            self.note(self.approximations, n, "group bounds from children's stored sizes")
        e = self.element_for(n, "div", s, children=lambda: self.export_children(n, minx, miny))
        self.mark_stacking(e)

    def script(self, n: PNode) -> None:
        # Security policy (M3): never execute untrusted document scripts automatically.
        self.unresolved(n, "script.policy-no-auto-exec: penx never auto-executes document script nodes")
        s: dict = {}
        self.dc(s, n, BOX)
        self.fc(s, n)
        if n.p.get("clip"):
            s["overflow"] = "hidden"
        e = self.element_for(n, "div", s, children=lambda: self.export_children(n))
        self.mark_stacking(e)

    def placeholder(self, n: PNode) -> None:
        if n.kind not in ("broken_ref",):
            self.unresolved(n, f"type.unsupported: {n.r.type!r}")
        s: dict = {}
        self.dc(s, n, BOX)
        self.fc(s, n)
        s["outline"] = "1px dashed #ff3b30"
        s["background"] = "repeating-linear-gradient(45deg, #ff3b3014 0 6px, transparent 6px 12px)"
        self.element_for(n, "div", s, attrs={"data-penx-unresolved": "true"})


# ---------- helpers ----------

def file_url_path(url: str) -> Path:
    path = unquote(urlparse(url).path)
    if re.match(r"^/[A-Za-z]:", path):
        path = path[1:]
    return Path(path)


def data_uri(path: Path) -> str | None:
    try:
        data = path.read_bytes()
    except OSError:
        return None
    mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    return f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"


def relative_asset(url: str, folder: Path) -> str:
    """`$B` without an asset output URI (Pen's Export): relative and non-file urls stay; a file URL becomes
    relative to the document's folder, or `assets/<file name>` (`QB`) when it cannot (another drive).
    unverified: how Pen's URI class treats data: URLs here (penx keeps them)."""
    if not url.startswith("file:"):
        return url
    target = file_url_path(url)
    if target.drive.lower() != folder.drive.lower():
        name = next((s for s in reversed(urlparse(url).path.split("/")) if s), None)
        return f"assets/{unquote(name)}" if name else url
    return posixpath.relpath(target.as_posix(), folder.as_posix())


def js_round(x: float) -> float:
    return math.floor(x + 0.5)


def rotated(r: float) -> bool:
    if not r:
        return False
    t = math.pi * 2
    m = (r % t + t) % t
    return abs(m) >= 2.220446049250313e-16


def transform_point(p: dict, x: float, y: float) -> tuple[float, float]:
    if p["flipX"]:
        x = -x
    if p["flipY"]:
        y = -y
    c, s = math.cos(p["rotation"]), math.sin(p["rotation"])
    return x * c - y * s, x * s + y * c


def layout_key(n: PNode) -> str:
    """The key of `n` in the sandbox's layout boxes: its id, or `instance/key` inside an instance."""
    chain = []
    a = n
    while a is not None:
        chain.append(a)
        a = a.parent
    chain.reverse()
    outer, key = None, None
    for p, a in zip([None] + chain, chain):
        if p is None or (outer is None and not p.r.boundary):
            continue
        if outer is None:
            outer, key = p.r.id, a.r.id
        elif a.r.clone:
            key = f"{key}/{a.r.id}" if p.r.boundary else _yne(key, a.r.id)
        else:
            key = a.r.id
    return n.r.id if outer is None else f"{outer}/{key}"


def local_size(n: PNode) -> tuple[float, float]:
    """Stored size; Pen uses its laid-out size, which the document carries for fixed and fixed-fallback boxes."""
    return float(n.p.get("width") or 0.0), float(n.p.get("height") or 0.0)


def painted(fills) -> bool:
    """`Pc`: an enabled fill that paints something (a colour or gradient stop with alpha, a visible image)."""
    for f in fills or []:
        if not f.get("enabled"):
            continue
        t = f["type"]
        if t == "color":
            if (rgba(f["color"]) or (0, 0, 0, 255))[3] > 0:
                return True
        elif t in ("linear", "radial", "angular"):
            if f["opacityPercent"] > 0 and any((rgba(st["color"]) or (0, 0, 0, 255))[3] > 0 for st in f["stops"]):
                return True
        elif t == "image":
            if f["opacityPercent"] > 0:
                return True
        else:
            return True  # mesh gradient or shader: penx keeps neither their points nor opacity (unverified)
    return False


def normalized_radii(w: float, h: float, r: list) -> list:
    """`nN`: corner radii scaled down together when adjacent ones overlap."""
    a, b, c, d = r
    k = min(w / (a + b) if a + b > 0 else math.inf, h / (b + c) if b + c > 0 else math.inf,
            w / (c + d) if c + d > 0 else math.inf, h / (d + a) if d + a > 0 else math.inf)
    return [a * k, b * k, c * k, d * k] if k < 1 else r


def inside_rounded(x: float, y: float, box, radii) -> bool:
    """`iG`: a point inside a box whose corners are rounded by `radii` (top-left, top-right, bottom-right,
    bottom-left)."""
    x0, y0, x1, y1 = box
    if x < x0 or y < y0 or x > x1 or y > y1:
        return False
    if radii is None:
        return True
    tl, tr, br, bl = radii
    r, cx, cy = 0.0, x, y
    if x < x0 + tl and y < y0 + tl:
        r, cx, cy = tl, x0 + tl, y0 + tl
    elif x > x1 - tr and y < y0 + tr:
        r, cx, cy = tr, x1 - tr, y0 + tr
    elif x > x1 - br and y > y1 - br:
        r, cx, cy = br, x1 - br, y1 - br
    elif x < x0 + bl and y > y1 - bl:
        r, cx, cy = bl, x0 + bl, y1 - bl
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def _corners(p: dict, x: float, y: float, b) -> list:
    """The corners of local bounds `b` under a node's local matrix (position, flip, rotation)."""
    out = []
    for bx, by in ((b[0], b[1]), (b[2], b[1]), (b[2], b[3]), (b[0], b[3])):
        tx, ty = transform_point(p, bx, by)
        out.append((x + tx, y + ty))
    return out


def stroke_bounds(n: PNode, w: float, h: float):
    """The stroke's outline box (`unionBoundsInto`): nothing for an inside stroke. unverified: Pen takes the
    bounds of the stroke path; this offsets each side by its width (centre: half)."""
    p = n.p
    ws = p.get("strokeWidth") or []
    if not painted(p.get("strokeFills")) or len(ws) != 4 or not any(v > 0 for v in ws):
        return None
    align = p.get("strokeAlignment") or "center"
    if align == "inside":
        return None
    k = 0.5 if align == "center" else 1.0
    t, r, b, l = (float(v) * k for v in ws)
    return -l, -t, w + r, h + b


def _union(a, b):
    if a is None:
        return b
    if b is None:
        return a
    return min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])


def silhouette_bounds(n: PNode, size_of=local_size, pos_of=None, cache: dict | None = None):
    """`getSilhouetteLocalBounds` without effects: a frame's box with its stroke and (unclipped) children, a
    group's children, a shape's box with its stroke. None when empty. unverified: Pen bounds text, icons and
    paths by their glyph or path outline; penx uses the node's box. `cache` keeps each node's bounds."""
    if cache is not None and id(n) in cache:
        return cache[id(n)]
    out = _silhouette(n, size_of, pos_of, cache)
    if cache is not None:
        cache[id(n)] = out
    return out


def _silhouette(n: PNode, size_of, pos_of, cache):
    w, h = size_of(n)
    if n.kind == "group":
        out = None
        for c in n.children:
            if c.p["enabled"]:
                out = _union(out, _placed_silhouette(c, size_of, pos_of, cache))
        return out
    out = _union((0.0, 0.0, w, h), stroke_bounds(n, w, h) if n.kind != "text" else None)
    if n.kind == "frame" and not n.p.get("clip"):
        for c in n.children:
            if c.p["enabled"]:
                out = _union(out, _placed_silhouette(c, size_of, pos_of, cache))
    return out


def _placed_silhouette(c: PNode, size_of, pos_of, cache=None):
    b = silhouette_bounds(c, size_of, pos_of, cache)
    if b is None:
        return None
    x, y = pos_of(c) if pos_of else (float(c.p.get("x") or 0.0), float(c.p.get("y") or 0.0))
    pts = _corners(c.p, x, y, b)
    return (min(q[0] for q in pts), min(q[1] for q in pts), max(q[0] for q in pts), max(q[1] for q in pts))


def includes_children(n: PNode, size_of=local_size, pos_of=None, cache: dict | None = None) -> bool:
    """`silhouetteIncludesChildren`: some enabled, visible child whose silhouette is not inside the frame's
    (rounded) fill box; always for a frame without a painted fill, never past a clip."""
    for c in n.children:
        if not c.p["enabled"] or c.p["opacity"] <= 0:
            continue
        if not painted(n.p.get("fills")):
            return True
        if n.p.get("clip"):
            return False
        b = silhouette_bounds(c, size_of, pos_of, cache)
        if b is None:
            continue  # unverified: Pen tests an empty bounds object
        w, h = size_of(n)
        cr = n.p.get("cornerRadius")
        radii = normalized_radii(w, h, [float(v) for v in cr]) if cr and any(cr) else None
        x, y = pos_of(c) if pos_of else (float(c.p.get("x") or 0.0), float(c.p.get("y") or 0.0))
        if not all(inside_rounded(px_, py_, (0.0, 0.0, w, h), radii) for px_, py_ in _corners(c.p, x, y, b)):
            return True
    return False


def _text_decoration(underline, strikethrough) -> str | None:
    parts = []
    if underline:
        parts.append("underline")
    if strikethrough:
        parts.append("line-through")
    return " ".join(parts) or None


def _icon_glyph_outline(family: str, codepoint: int, weight: int, w: float, h: float) -> str | None:
    """Convert an installed icon font glyph to a scaled SVG vector `<path>` outline when available."""
    try:
        from fontTools.pens.svgPathPen import SVGPathPen  # noqa: PLC0415
        from fontTools.pens.transformPen import TransformPen  # noqa: PLC0415
        from fontTools.ttLib import TTFont  # noqa: PLC0415
        from ..layout import _get_system_index  # noqa: PLC0415
    except ImportError:
        return None
    entries = _get_system_index().get(family.lower())
    if not entries:
        return None
    best = min(entries, key=lambda e: abs(e.weight - weight))
    try:
        tt = TTFont(str(best.path), fontNumber=best.ttc_index, lazy=True)
        try:
            cmap = tt.getBestCmap() or {}
            gname = cmap.get(codepoint)
            if not gname:
                return None
            gset = tt.getGlyphSet()
            if gname not in gset:
                return None
            upm = float(tt["head"].unitsPerEm or 1000)
            hhea = tt["hhea"]
            scale = min(w, h) / upm
            tx = (w - (gset[gname].width * scale)) * 0.5
            ty = (h + (hhea.ascent + hhea.descent) * scale) * 0.5
            svg_pen = SVGPathPen(gset)
            tpen = TransformPen(svg_pen, (scale, 0, 0, -scale, tx, ty))
            gset[gname].draw(tpen)
            return svg_pen.getCommands() or None
        finally:
            tt.close()
    except Exception:  # noqa: BLE001
        return None


def raster_kind(f: dict) -> int:
    """`ict`."""
    t = f["type"]
    if t in ("color", "linear", "radial", "angular", "mesh_gradient"):
        return 0
    if t == "image":
        return 0 if f["opacityPercent"] == 100 and f.get("transform") is None else 1
    return 2


def layered_fills(fills) -> list | None:
    """`oct`: fills that need one element each."""
    on = [f for f in fills or [] if f.get("enabled")]
    if not on:
        return None
    need = False
    for f in on:
        k = raster_kind(f)
        if k == 2:
            return None
        if k == 1:
            need = True
    blended = any(f.get("blendMode") not in (None, "normal") for f in on)
    first = on[0]
    opaque_first = first["type"] == "color" and first.get("blendMode") in (None, "normal") and (
        (rgba(first["color"]) or (0, 0, 0, 255))[3] >= 255)
    if len(on) > 1 and blended and not opaque_first:
        need = True
    return on if need else None


def exports_as_svg(n: PNode) -> bool:
    k = n.kind
    if k in ("path", "line"):
        return True
    if k == "rectangle":
        return False
    if k == "ellipse" and plain_ellipse(n.p):
        return False
    if not visible(n.p.get("strokeFills")):
        return False
    return any(w > 0 for w in n.p.get("strokeWidth") or [])


def plain_ellipse(p: dict) -> bool:
    sweep = p.get("sweep")
    return (sweep is None or abs(sweep) >= 359.9999) and (p.get("innerRadius") or 0) / 100 <= 1e-4


def _anchors_to_svg(anchors: list[dict], closed: bool = True) -> str:
    """`W9` + `UNe` (`x1` 3-decimal rounding)."""
    if not anchors:
        return ""

    def fmt(v: float) -> str:
        r = round(v * 1000) / 1000
        return "0" if r == 0 else number_to_string(r)

    def has_curve(a: dict, b: dict) -> bool:
        return "out" in a or "in" in b

    def seg(a: dict, b: dict) -> str:
        if has_curve(a, b):
            p1 = a.get("out", a)
            p2 = b.get("in", b)
            return f"C{fmt(p1['x'])} {fmt(p1['y'])} {fmt(p2['x'])} {fmt(p2['y'])} {fmt(b['x'])} {fmt(b['y'])}"
        return f"L{fmt(b['x'])} {fmt(b['y'])}"

    parts = [f"M{fmt(anchors[0]['x'])} {fmt(anchors[0]['y'])}"]
    for i in range(1, len(anchors)):
        parts.append(seg(anchors[i - 1], anchors[i]))
    if closed and (len(anchors) > 1 or has_curve(anchors[0], anchors[0])):
        parts.append(seg(anchors[-1], anchors[0]))
        parts.append("Z")
    return " ".join(parts)


def _dedupe_anchors(anchors: list[dict]) -> None:
    """`Mst`."""
    eps = 1e-6
    for i in range(len(anchors) - 1, 0, -1):
        a, b = anchors[i - 1], anchors[i]
        if abs(b["x"] - a["x"]) < eps and abs(b["y"] - a["y"]) < eps:
            if "in" not in a and "in" in b:
                a["in"] = b["in"]
            if "out" not in a and "out" in b:
                a["out"] = b["out"]
            anchors.pop(i)
    if len(anchors) > 1:
        a, b = anchors[0], anchors[-1]
        if abs(a["x"] - b["x"]) < eps and abs(a["y"] - b["y"]) < eps:
            if "in" not in a and "in" in b:
                a["in"] = b["in"]
            if "out" not in a and "out" in b:
                a["out"] = b["out"]
            anchors.pop()


def _arc_anchors(anchors: list[dict], cx: float, cy: float, rx: float, ry: float, a0: float, da: float) -> None:
    """`$me`: split elliptical arc at axis quadrants into cubic Bezier segments."""
    if abs(da) < 1e-9:
        anchors.append({"x": cx + rx * math.cos(a0), "y": cy + ry * math.sin(a0)})
        return
    a1 = a0 + da
    q = math.pi / 2 if da > 0 else -math.pi / 2
    s_idx = math.floor(a0 / q + 1e-9) + 1
    e_idx = math.ceil(a1 / q - 1e-9) - 1
    segs = max(0, e_idx - s_idx + 1) + 1
    u = a0
    cur = {"x": cx + rx * math.cos(u), "y": cy + ry * math.sin(u)}
    for step in range(1, segs + 1):
        f = a1 if step == segs else (s_idx + step - 1) * q
        k = (4 / 3) * math.tan((f - u) / 4)
        cu, su = math.cos(u), math.sin(u)
        cur["out"] = {"x": cur["x"] - k * rx * su, "y": cur["y"] + k * ry * cu}
        anchors.append(cur)
        cf, sf = math.cos(f), math.sin(f)
        nxt = {"x": cx + rx * cf, "y": cy + ry * sf,
               "in": {"x": cx + rx * cf + k * rx * sf, "y": cy + ry * sf - k * ry * cf}}
        cur, u = nxt, f
    anchors.append(cur)


def ellipse_path(p: dict, w: float, h: float) -> str:
    """Outline of an arc/ring (`Tst` -> `W9`) as cubic Bezier segments."""
    inner = min(max((p.get("innerRadius") or 0) / 100, 0.0), 1.0)
    sweep = p.get("sweep")
    full = sweep is None or abs(sweep) >= 360 - 1e-4
    cx, cy, rx, ry = w / 2, h / 2, w / 2, h / 2
    irx, iry = inner * rx, inner * ry
    if full:
        outer: list[dict] = []
        _arc_anchors(outer, cx, cy, rx, ry, -math.pi / 2, 2 * math.pi)
        outer[0]["in"] = outer[-1]["in"]
        outer.pop()
        d = _anchors_to_svg(outer, True)
        if inner > 1e-4:
            hole: list[dict] = []
            _arc_anchors(hole, cx, cy, irx, iry, -math.pi / 2, -2 * math.pi)
            hole[0]["in"] = hole[-1]["in"]
            hole.pop()
            d += " " + _anchors_to_svg(hole, True)
        return d
    a0 = math.radians(-(p.get("startAngle") or 0))
    da = math.radians(-sweep)
    pts: list[dict] = []
    _arc_anchors(pts, cx, cy, rx, ry, a0, da)
    if inner > 1e-4:
        _arc_anchors(pts, cx, cy, irx, iry, a0 + da, -da)
    else:
        pts.append({"x": cx, "y": cy})
    return _anchors_to_svg(pts, True)


def polygon_path(p: dict, w: float, h: float) -> str:
    """Regular polygon in the box (`Est` -> `W9`), including rounded corners."""
    count = int(p.get("polygonCount") or 0)
    if count < 3:
        count = 3
    cx, cy, rx, ry = w / 2, h / 2, w / 2, h / 2
    verts = [(cx + rx * math.cos(-math.pi / 2 + 2 * math.pi * i / count),
              cy + ry * math.sin(-math.pi / 2 + 2 * math.pi * i / count)) for i in range(count)]
    cr = p.get("cornerRadius")
    rad = float(cr[0]) if cr else 0.0
    shortest = min(math.hypot(verts[(i + 1) % count][0] - verts[i][0],
                              verts[(i + 1) % count][1] - verts[i][1]) for i in range(count))
    if rad <= 0 or shortest < 1e-9:
        return _anchors_to_svg([{"x": x, "y": y} for x, y in verts], True)
    r_eff = min(rad, shortest / 2)
    anchors: list[dict] = []
    for i in range(count):
        prev_v = verts[(i - 1) % count]
        cur_v = verts[i]
        next_v = verts[(i + 1) % count]
        vx1, vy1 = prev_v[0] - cur_v[0], prev_v[1] - cur_v[1]
        vx2, vy2 = next_v[0] - cur_v[0], next_v[1] - cur_v[1]
        l1, l2 = math.hypot(vx1, vy1) or 1.0, math.hypot(vx2, vy2) or 1.0
        ux1, uy1 = vx1 / l1, vy1 / l1
        ux2, uy2 = vx2 / l2, vy2 / l2
        dot = max(-1.0, min(1.0, ux1 * ux2 + uy1 * uy2))
        half_ang = math.acos(dot) / 2
        if half_ang < 1e-6 or half_ang > math.pi / 2 - 1e-6:
            anchors.append({"x": cur_v[0], "y": cur_v[1]})
            continue
        tan_d = r_eff / math.tan(half_ang)
        ax, ay = cur_v[0] + ux1 * tan_d, cur_v[1] + uy1 * tan_d
        bx, by = cur_v[0] + ux2 * tan_d, cur_v[1] + uy2 * tan_d
        bx_sum, by_sum = ux1 + ux2, uy1 + uy2
        blen = math.hypot(bx_sum, by_sum) or 1.0
        dist_c = r_eff / math.sin(half_ang)
        ccx, ccy = cur_v[0] + (bx_sum / blen) * dist_c, cur_v[1] + (by_sum / blen) * dist_c
        start_a = math.atan2(ay - ccy, ax - ccx)
        delta_a = math.atan2(by - ccy, bx - ccx) - start_a
        if delta_a > math.pi:
            delta_a -= 2 * math.pi
        elif delta_a < -math.pi:
            delta_a += 2 * math.pi
        segs = max(1, math.ceil(abs(delta_a) / (math.pi / 2)))
        step_a = delta_a / segs
        k = (4 / 3) * math.tan(step_a / 4)
        for j in range(segs + 1):
            ang = start_a + j * step_a
            ca, sa = math.cos(ang), math.sin(ang)
            pt = {"x": ccx + r_eff * ca, "y": ccy + r_eff * sa}
            if j > 0:
                pt["in"] = {"x": pt["x"] + k * r_eff * sa, "y": pt["y"] - k * r_eff * ca}
            if j < segs:
                pt["out"] = {"x": pt["x"] - k * r_eff * sa, "y": pt["y"] + k * r_eff * ca}
            anchors.append(pt)
    _dedupe_anchors(anchors)
    return _anchors_to_svg(anchors, True)


def borders(s: dict, ws, paint: dict, style: str) -> None:
    s["borderWidth"] = " ".join(px(x) for x in ws)
    s["borderStyle"] = style
    s["borderColor"] = paint["color"]
    if "borderImage" in paint:
        s["borderImage"] = f"{paint['borderImage']} 1"


def dash_style(dash, cap: str):
    """`v8n`."""
    if not valid_dash(dash):
        return "solid"
    seq = list(dash) * (2 if len(dash) % 2 else 1)
    for i in range(0, len(seq), 2):
        if seq[i] > 0:
            return "dashed"
    return None if cap == "butt" else "dotted"


def valid_dash(d) -> bool:
    if not d:
        return False
    odd = len(d) % 2 == 1
    total = 0.0
    for i, v in enumerate(d):
        if not isinstance(v, (int, float)) or isinstance(v, bool) or not math.isfinite(v) or v < 0:
            return False
        if odd or i % 2 == 1:
            total += v
    return total > 0


BLEND = {
    "normal": "normal", "darken": "darken", "multiply": "multiply", "linearBurn": "multiply",
    "colorBurn": "color-burn", "light": "lighten", "lighten": "lighten", "screen": "screen",
    "linearDodge": "plus-lighter", "colorDodge": "color-dodge", "overlay": "overlay",
    "softLight": "soft-light", "hardLight": "hard-light", "difference": "difference",
    "exclusion": "exclusion", "hue": "hue", "saturation": "saturation", "color": "color",
    "luminosity": "luminosity",
}


def blend(m: str) -> str:
    """`Kte` (unverified beyond the cases visible in the bundle excerpt)."""
    return BLEND.get(m, m)


def font_weight(w) -> int:
    """`Gte`."""
    return {"normal": 400, "bold": 700}.get(w) or (int(w) if isinstance(w, str) and w in
                                                   ("100", "200", "300", "400", "500", "600", "700", "800", "900",
                                                    "950") else 400)


def gradient_points(f: dict, w: float, h: float):
    """`Yte`: start (centre), end (rotated top edge) and ellipse point, in pixels. Matrix operations apply in
    call order (translate, rotate, translate, scale), as PIXI-style matrices do (unverified)."""
    a = f["size"][0] / 2 or 1e-6
    r = f["size"][1] / 2 or 1e-6
    cx, cy = f["center"]
    ang = -math.radians(f["rotation"])
    c, s = math.cos(ang), math.sin(ang)

    def m(x, y):
        x, y = x - cx, y - cy
        x, y = x * c - y * s, x * s + y * c
        return (x + cx) * w, (y + cy) * h

    return (cx * w, cy * h), m(cx, cy - r), m(cx + a, cy)


def stops_css(f: dict) -> str:
    """`qSe`."""
    return ", ".join(f"{with_alpha(st['color'], f['opacityPercent'] / 100)} {pct(st['position'])}"
                     for st in sorted(f["stops"], key=lambda st: st["position"]))


def linear_css(f: dict, w: float, h: float) -> str:
    """`l8n` with `TFe`."""
    start, end, _ = gradient_points(f, w, h)
    rx, ry = end[0] - start[0], end[1] - start[1]
    length = math.hypot(rx, ry)
    if length < 1e-6:
        return f"linear-gradient(0deg, {stops_css(f)})"
    angle = math.degrees(math.atan2(rx, -ry))
    ix, iy = rx / length, ry / length
    ox, oy = w / 2, h / 2
    span = abs(w * ix) + abs(h * iy) or 1e-6
    parts = []
    for st in sorted(f["stops"], key=lambda st: st["position"]):
        k = 2 * st["position"] - 1
        ux, uy = start[0] + rx * k, start[1] + ry * k
        d = ((ux - ox) * ix + (uy - oy) * iy) / span
        parts.append(f"{with_alpha(st['color'], f['opacityPercent'] / 100)} {num((0.5 + d) * 100)}%")
    return f"linear-gradient({num(angle)}deg, {', '.join(parts)})"


def radial_css(f: dict, w: float, h: float) -> str:
    """`c8n`."""
    start, end, ell = gradient_points(f, w, h)
    rx = math.hypot(ell[0] - start[0], ell[1] - start[1]) / max(w, 1e-6)
    ry = math.hypot(end[0] - start[0], end[1] - start[1]) / max(h, 1e-6)
    return (f"radial-gradient(ellipse {pct(rx)} {pct(ry)} at {pct(f['center'][0])} {pct(f['center'][1])}, "
            f"{stops_css(f)})")


def conic_css(f: dict) -> str:
    """`pct`."""
    return f"conic-gradient(from {num(-f['rotation'])}deg at {pct(f['center'][0])} {pct(f['center'][1])}, {stops_css(f)})"


def _fi(x: float) -> str:
    v = round(x * 1e4) / 1e4
    return "0" if v == 0 else number_to_string(v)


def _sg(x: float) -> str:
    v = round(x * 1e6) / 1e6
    return "0" if v == 0 else number_to_string(v)


def _hex6_lower(c: str) -> str:
    v = rgba(c)
    if v is None:
        return c.lower()
    return f"#{v[0]:02x}{v[1]:02x}{v[2]:02x}"


def rotated_radial_svg(f: dict, w: float, h: float) -> str:
    """`WIn` + `rct` + `GIn` + `Tce` + `tct`: SVG radialGradient with matrix transform."""
    rw, rh = max(1.0, w), max(1.0, h)
    start, end, ell = gradient_points(f, rw, rh)
    a = _sg(end[0] - start[0])
    b = _sg(end[1] - start[1])
    c_raw = ell[0] - start[0]
    d_raw = ell[1] - start[1]
    c = _sg(c_raw if c_raw != 0 else 1e-6)
    d = _sg(d_raw if d_raw != 0 else 1e-6)
    tx, ty = _fi(start[0]), _fi(start[1])
    if a == "1" and b == "0" and c == "0" and d == "1":
        if tx == "0" and ty == "0":
            tf_attr = ""
        elif ty == "0":
            tf_attr = f' gradientTransform="translate({tx})"'
        else:
            tf_attr = f' gradientTransform="translate({tx} {ty})"'
    else:
        tf_attr = f' gradientTransform="matrix({a} {b} {c} {d} {tx} {ty})"'
    op_f = f["opacityPercent"] / 100.0
    ordered = sorted(f["stops"], key=lambda st: st["position"])
    stop_xml = []

    def emit_stop(pos: float, col: str, alpha: float) -> None:
        op_attr = f' stop-opacity="{_fi(alpha)}"' if alpha < 1.0 else ""
        stop_xml.append(f'<stop offset="{_fi(pos)}" stop-color="{_hex6_lower(col)}"{op_attr}/>')

    for i, st in enumerate(ordered):
        col = st["color"]
        v = rgba(col)
        a_norm = (v[3] / 255.0) if v is not None else 1.0
        if a_norm > 0:
            emit_stop(st["position"], col, a_norm * op_f)
        else:
            prev_st = ordered[i - 1] if i > 0 else (ordered[i + 1] if i + 1 < len(ordered) else st)
            next_st = ordered[i + 1] if i + 1 < len(ordered) else prev_st
            emit_stop(st["position"], prev_st["color"], 0.0)
            if _hex6_lower(next_st["color"]) != _hex6_lower(prev_st["color"]):
                emit_stop(st["position"], next_st["color"], 0.0)
    ws, hs = _fi(rw), _fi(rh)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{ws}" height="{hs}">'
            f'<defs><radialGradient id="g" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse"{tf_attr}>'
            f'{"".join(stop_xml)}</radialGradient></defs>'
            f'<rect width="{ws}" height="{hs}" fill="url(#g)"/></svg>')
