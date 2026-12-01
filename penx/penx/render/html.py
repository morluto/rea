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
from urllib.parse import unquote, urlparse

from ..jsval import number_to_string
from . import props as P
from . import svgpath
from .tree import RNode

ICONS = json.loads((Path(__file__).with_name("icons.json")).read_text(encoding="utf-8"))
GENERIC = {"apple-system", "blinkmacsystemfont", "sans-serif", "serif", "system-ui", "monospace", "cursive",
           "fantasy", "ui-monospace", "ui-sans-serif", "ui-serif"}
IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]*$")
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
    """Theme-aware variable values: the last value whose theme entries all match the node's effective theme."""

    def __init__(self, doc: dict):
        v = doc.get("variables")
        self.vars = v if isinstance(v, dict) else {}
        th = doc.get("themes")
        self.default_theme = {k: vals[0] for k, vals in th.items() if isinstance(vals, list) and vals} \
            if isinstance(th, dict) else {}

    def value(self, name: str, kind: str, theme: dict, seen=()):
        var = self.vars.get(name)
        if not isinstance(var, dict) or var.get("type") != kind or name in seen:
            return None  # unverified: Pen's behaviour when the kinds differ
        val = var.get("value")
        if isinstance(val, list):
            chosen = None
            for entry in reversed(val):
                if not isinstance(entry, dict):
                    continue
                t = entry.get("theme")
                if not isinstance(t, dict) or all(theme.get(k) == v for k, v in t.items()):
                    chosen = entry.get("value")
                    break
            val = chosen if chosen is not None else {"boolean": False, "number": 0, "color": "#000000",
                                                     "string": ""}.get(kind)
        if isinstance(val, str) and val.startswith("$"):
            return self.value(val[1:], kind, theme, seen + (name,))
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
    p, unbound, problems = P.convert(r.data, lambda name, kind: variables.value(name, kind, eff))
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
                 asset_mode: str = "absolute"):
        self.base = base
        self.layer_ids = layer_ids  # Pen's export options `includeLayerIds` / `includeLayerNames`
        self.layer_names = layer_names
        # "absolute": file URIs (penx render); "relative": Pen's export mode ($B); "embed": data URIs
        self.asset_mode = asset_mode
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

    def needs_transform_wrapper(self, n: PNode) -> bool:
        p = n.p
        if not rotated(p["rotation"]) and not p["flipX"] and not p["flipY"]:
            return False
        w, h = local_size(n)
        return w > 0 and h > 0

    def transform_wrapper(self, n: PNode, flex_item: bool = True) -> None:
        """`exportTransformWrapper`: a flex item keeps its place with `flexShrink: 0`; an export root has none."""
        w, h = local_size(n)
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
        if n.kind == "text":
            g = p["textGrowth"]
            if g in ("fixed-width", "fixed-width-height"):
                self.po(s, "width", p["width"], p["hSizing"], n, inl)
            if g == "fixed-width-height":
                self.po(s, "height", p["height"], p["vSizing"], n, inl)
            return
        self.po(s, "width", p["width"], p["hSizing"], n, inl)
        self.po(s, "height", p["height"], p["vSizing"], n, inl)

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
        w = local_size(n)[0] if w is None else w
        h = local_size(n)[1] if h is None else h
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
                self.note(self.approximations, n, "rotated radial gradient drawn without rotation (Pen embeds an SVG)")
            return {"image": linear_css(f, w, h) if t == "linear" else radial_css(f, w, h), "repeat": "no-repeat",
                    "size": "100% 100%"}
        if t == "angular":
            return {"image": conic_css(f), "repeat": "no-repeat", "size": "100% 100%"}
        return None

    def image_url(self, n: PNode, url: str) -> str | None:
        if not url:
            self.unresolved(n, "image.empty-url: image fill has no url")
            return None
        out = self.asset_url(url)
        self.images.append(out)
        return out.replace("'", "%27")

    def asset_url(self, url: str) -> str:
        """An image or font url in the writer's asset mode (Pen's `tV`)."""
        scheme = re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", url)
        if self.asset_mode == "relative":
            return relative_asset(url, self.base) if self.base is not None else url
        if self.asset_mode == "embed":
            local = None
            if url.startswith("file:"):
                local = file_url_path(url)
            elif not scheme and self.base is not None:
                local = self.base / url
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
        w, h = local_size(n)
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
        outline = BOX
        if includes_children(n):
            outline = BOX_WITH_CHILDREN if visible(p.get("fills")) else SILHOUETTE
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
        w, h = local_size(n)
        for f in fills:
            s = {"position": "absolute", "top": 0, "left": 0, "width": "100%", "height": "100%"}
            if f.get("blendMode") not in (None, "normal"):
                s["mixBlendMode"] = blend(f["blendMode"])
            if f["type"] == "image":
                if f.get("transform") is not None:
                    self.note(self.approximations, n, "image fill transform not applied")
                if f["opacityPercent"] != 100:
                    s["opacity"] = oi(f["opacityPercent"] / 100)
                url = self.image_url(n, f["url"])
                if url is None:
                    continue
                size, pos = {"stretch": ("100% 100%", None), "cover": ("cover", "center"),
                             "contain": ("contain", "center")}[f["mode"]]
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
        w, h = local_size(n)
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
        w, h = local_size(n)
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

    def svg_shape(self, n: PNode) -> None:
        p = n.p
        s: dict = {}
        self.dc(s, n, SILHOUETTE)
        self.fc(s, n)
        w, h = max(1, local_size(n)[0]), max(1, local_size(n)[1])
        if n.kind == "line":
            d, tf = f"M0 0L{num(local_size(n)[0])} {num(local_size(n)[1])}", ""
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
            tf = ""
            if box is not None:
                bw, bh = box[2] - box[0], box[3] - box[1]
                sx = w / bw if bw > 1e-9 else 1.0
                sy = h / bh if bh > 1e-9 else 1.0
                tf = f' transform="matrix({num(sx)} 0 0 {num(sy)} {num(-box[0] * sx)} {num(-box[1] * sy)})"'
        elif n.kind == "ellipse":
            d, tf = ellipse_path(p, w, h), ""
        else:
            d, tf = polygon_path(p, w, h), ""
        paint = self.svg_paint(n)
        rule = ' fill-rule="evenodd"' if p.get("fillRule") == "evenodd" else ""
        inner = f'<path d="{html.escape(d)}"{tf}{rule}{paint}/>'
        self.svg_element(n, s, inner)

    def svg_paint(self, n: PNode) -> str:
        p = n.p
        on = [f for f in p.get("fills") or [] if f.get("enabled")]
        out = ""
        if not on:
            out += ' fill="none"'
        else:
            f = on[-1]
            if f["type"] == "color":
                out += f' fill="{attr(f["color"])}"'
            elif f["type"] in ("linear", "radial", "angular") and f["stops"]:
                self.note(self.approximations, n, "SVG gradient fill drawn with its first stop colour")
                out += f' fill="{attr(with_alpha(f["stops"][0]["color"], f["opacityPercent"] / 100))}"'
            else:
                self.unresolved(n, f"fill.svg-unsupported: {f['type']}")
                out += ' fill="none"'
        st = next((f for f in p.get("strokeFills") or [] if f.get("enabled")), None)
        sw = p.get("strokeWidth") or [0, 0, 0, 0]
        if st and max(sw) > 0:
            color = st["color"] if st["type"] == "color" else (st["stops"][0]["color"] if st.get("stops") else None)
            if color is None:
                self.unresolved(n, f"stroke.svg-unsupported: {st['type']}")
            else:
                if (p.get("strokeAlignment") or "center") != "center":
                    self.note(self.approximations, n, "SVG stroke drawn centred (Pen aligns it inside/outside)")
                out += f' stroke="{attr(color)}" stroke-width="{num(max(sw))}" vector-effect="non-scaling-stroke"'
                if p.get("lineCap"):
                    out += f' stroke-linecap="{attr(p["lineCap"])}"'
                if p.get("lineJoin"):
                    out += f' stroke-linejoin="{attr(p["lineJoin"])}"'
                if p.get("lineDash"):
                    out += f' stroke-dasharray="{" ".join(num(x) for x in p["lineDash"])}"'
        return out

    def icon(self, n: PNode) -> None:
        p = n.p
        s: dict = {}
        self.dc(s, n, SILHOUETTE)
        self.fc(s, n)
        fam = p.get("iconFontFamily")
        name = p.get("iconFontName")
        table = ICONS["sets"].get(ICONS["families"].get(fam, ""), {})
        w, h = local_size(n)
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
        inner = (f'<text x="{num(max(1, w) / 2)}" y="{num(max(1, h) / 2)}" font-family="{html.escape(fam)}" '
                 f'font-size="{num(size)}" font-weight="{num(weight)}" text-anchor="middle" '
                 f'dominant-baseline="central" fill="{attr(color)}" style="font-variation-settings: &#39;wght&#39; '
                 f'{num(weight)}">{html.escape(glyph)}</text>')
        self.svg_element(n, s, inner, extra)

    def text(self, n: PNode) -> None:
        p = n.p
        if p.get("styledRuns"):
            self.note(self.approximations, n, "styled text runs drawn in the text node's own style")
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
        if p["textGrowth"] == "fixed-width-height" and not gradient and p["textAlignVertical"] != "top":
            s.update(display="flex", flexDirection="column",
                     justifyContent="center" if p["textAlignVertical"] == "middle" else "flex-end")
        lh = p["lineHeight"]
        s["lineHeight"] = "normal" if lh == 0 else px(js_round(lh * p["fontSize"]))
        if p["textGrowth"] in ("auto", None):
            s["whiteSpace"] = "nowrap"
        content = re.sub(r"\n+$", "", p["content"].replace("\r\n", "\n"))
        self.element_for(n, "div", s, text=content)

    def group(self, n: PNode) -> None:
        s: dict = {}
        self.dc(s, n, SILHOUETTE)
        self.fc(s, n)
        boxes = [(c.p["x"], c.p["y"], c.p["x"] + local_size(c)[0], c.p["y"] + local_size(c)[1])
                 for c in n.children if c.p["enabled"]]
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
            s["left"] = px((o[0] if o else n.p["x"]) + minx)
            s["top"] = px((o[1] if o else n.p["y"]) + miny)
        self.note(self.approximations, n, "group bounds from children's stored sizes")
        e = self.element_for(n, "div", s, children=lambda: self.export_children(n, minx, miny))
        self.mark_stacking(e)

    def script(self, n: PNode) -> None:
        self.unresolved(n, "script.unsupported: penx does not run script nodes")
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


def local_size(n: PNode) -> tuple[float, float]:
    """Stored size; Pen uses its laid-out size, which the document carries for fixed and fixed-fallback boxes."""
    return float(n.p.get("width") or 0.0), float(n.p.get("height") or 0.0)


def includes_children(n: PNode) -> bool:
    """`silhouetteIncludesChildren`. With visible fills and no clip Pen tests each child's bounds against the
    rounded box; penx assumes children stay inside (unverified)."""
    if not any(c.p["enabled"] and c.p["opacity"] > 0 for c in n.children):
        return False
    if not visible(n.p.get("fills")):
        return True
    return False


def raster_kind(f: dict) -> int:
    """`ict`."""
    t = f["type"]
    if t in ("color", "linear", "radial", "angular"):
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


def ellipse_path(p: dict, w: float, h: float, steps: int = 72) -> str:
    """Outline of an arc/ring (`Tst`), sampled into line segments."""
    cx, cy, rx, ry = w / 2, h / 2, w / 2, h / 2
    inner = min(max((p.get("innerRadius") or 0) / 100, 0.0), 1.0)
    sweep = p.get("sweep")
    full = sweep is None or abs(sweep) >= 360 - 1e-4
    a0 = math.radians(-(p.get("startAngle") or 0))
    da = -2 * math.pi if full else math.radians(-sweep)

    def arc(r1, r2, start, delta):
        return [(cx + r1 * math.cos(start + delta * i / steps), cy + r2 * math.sin(start + delta * i / steps))
                for i in range(steps + 1)]

    def d(pts, close=True):
        return "M" + "L".join(f"{num(x)} {num(y)}" for x, y in pts) + ("Z" if close else "")

    if full:
        out = d(arc(rx, ry, 0, 2 * math.pi))
        if inner > 1e-4:
            out += d(arc(rx * inner, ry * inner, 0, -2 * math.pi))
        return out
    outer = arc(rx, ry, a0, da)
    back = arc(rx * inner, ry * inner, a0 + da, -da) if inner > 1e-4 else [(cx, cy)]
    return d(outer + back)


def polygon_path(p: dict, w: float, h: float) -> str:
    """Regular polygon in the box (`Est`); rounded corners are not drawn (unverified)."""
    count = int(p.get("polygonCount") or 0)
    if count < 3:
        count = 3
    pts = [(w / 2 + w / 2 * math.cos(-math.pi / 2 + 2 * math.pi * i / count),
            h / 2 + h / 2 * math.sin(-math.pi / 2 + 2 * math.pi * i / count)) for i in range(count)]
    return "M" + "L".join(f"{num(x)} {num(y)}" for x, y in pts) + "Z"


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


BLEND = {"linearBurn": "multiply", "colorBurn": "color-burn", "colorDodge": "color-dodge",
         "linearDodge": "screen", "softLight": "soft-light", "hardLight": "hard-light", "lighten": "lighten"}


def blend(m: str) -> str:
    """`Kte` (unverified beyond the cases visible in the bundle excerpt)."""
    return BLEND.get(m, m)


def font_weight(w) -> int:
    """`Gte`."""
    return {"normal": 400, "bold": 700}.get(w) or (int(w) if isinstance(w, str) and w in
                                                   ("100", "200", "300", "400", "500", "600", "700", "800", "900",
                                                    "950") else 400)


def quote_family(f: str) -> str:
    """`ast`."""
    if IDENT.match(f) and f.lower() not in GENERIC:
        return f
    return '"' + f.replace('"', '\\"') + '"'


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
