"""Pen's property parser (`NZ` and helpers in the editor bundle) ported to Python.

`convert(raw, lookup)` turns a node's file properties into the values Pen renders with. `lookup(name,
kind)` resolves `$name` for one of the variable kinds "number" | "boolean" | "color" | "string" and returns
None when the variable is missing. Values of the wrong JSON type are dropped (the default applies), as in
Pen's `vne`.

Enumerations keep Pen's names: layoutMode none|horizontal|vertical, sizing fixed|fit|fill, strokeAlignment
inside|center|outside, layoutPosition auto|absolute, justify start|center|end|space-between|space-around.
"""
from __future__ import annotations

import math
import re

SIZING = re.compile(r"^(\w+)(?:\((-?[\d.]+)\))?$")


def defaults(kind: str) -> dict:
    """Pen's `jl(type)`."""
    p = {"enabled": True, "width": 0.0, "height": 0.0, "x": 0.0, "y": 0.0, "rotation": 0.0, "flipX": False,
         "flipY": False, "clip": False, "opacity": 1.0, "justify": "start", "align": "start", "layoutMode": "none",
         "layoutPosition": "auto", "placeholder": False, "vSizing": "fixed", "hSizing": "fixed",
         "textAlign": "left", "textAlignVertical": "top", "fontSize": 14.0, "letterSpacing": 0.0,
         "fontFamily": "Inter", "fontWeight": "normal", "fontStyle": "normal", "textGrowth": "auto",
         "lineHeight": 0.0}
    if kind == "frame":
        p.update(layoutMode="horizontal", vSizing="fit", hSizing="fit")
    if kind == "icon":
        p["iconFontFamily"] = "Material Symbols Rounded"
    if kind == "broken_ref":
        p.update(layoutMode="horizontal", vSizing="fill", hSizing="fill", width=120.0, height=90.0)
    return p


def _num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


class Reader:
    """`vne` and its typed wrappers, recording the variables that did not resolve."""

    def __init__(self, lookup):
        self.lookup = lookup
        self.unbound: list[str] = []

    def _v(self, v, kind: str, jstype):
        if v is None:
            return None
        if isinstance(v, str) and v.startswith("$"):
            r = self.lookup(v[1:], kind)
            if r is None:
                self.unbound.append(v[1:])
            return r
        if jstype is float:
            return float(v) if _num(v) else None
        if jstype is bool:
            return v if isinstance(v, bool) else None
        return v if isinstance(v, str) else None

    def num(self, v):
        return self._v(v, "number", float)

    def flag(self, v):
        return self._v(v, "boolean", bool)

    def color(self, v):
        return self._v(v, "color", str)

    def text(self, v):
        return self._v(v, "string", str)


def sizing(s) -> tuple[str, float]:
    """`IZ`: sizing keyword with its fallback size."""
    if not s:
        return "fit", 0.0
    m = SIZING.match(s)
    if not m:
        return "fit", 0.0
    try:
        fb = float(m.group(2)) if m.group(2) else 0.0
    except ValueError:
        fb = 0.0
    if math.isnan(fb):
        fb = 0.0
    return {"fit_content": "fit", "fill_container": "fill"}.get(m.group(1), "fit"), (
        fb if m.group(1) in ("fit_content", "fill_container") else 0.0)


def _size(p: dict, raw: dict) -> None:
    """`H4` (gct/vct): a number is fixed; a `$` string is ignored; any other string is a sizing keyword."""
    for key, axis in (("width", "hSizing"), ("height", "vSizing")):
        v = raw.get(key)
        if v is None:
            continue
        if _num(v):
            p[key], p[axis] = float(v), "fixed"
        elif isinstance(v, str) and not v.startswith("$"):
            p[axis], p[key] = sizing(v)


def fills(r: Reader, v, problems: list) -> list | None:
    """`rM`."""
    if v is None:
        return None
    if isinstance(v, str):
        return [{"type": "color", "enabled": True, "color": r.color(v) or "#000000"}]
    out = []
    for f in (v if isinstance(v, list) else [v]):
        if isinstance(f, str):
            out.append({"type": "color", "enabled": True, "color": r.color(f) or "#000000"})
            continue
        if not isinstance(f, dict):
            continue
        t = f.get("type")
        enabled = r.flag(f.get("enabled"))
        enabled = True if enabled is None else enabled
        if t == "color":
            out.append({"type": "color", "enabled": enabled, "color": r.color(f.get("color")) or "#000000",
                        "blendMode": f.get("blendMode")})
        elif t == "gradient":
            gt = f.get("gradientType")
            if gt not in ("linear", "radial", "angular"):
                if gt:
                    problems.append(f"fill.gradient-type: {gt!r}")
                continue
            stops = []
            for c in f.get("colors") or []:
                if isinstance(c, dict):
                    pos = r.num(c.get("position"))
                    stops.append({"color": r.color(c.get("color")) or "#000000", "position": pos or 0.0})
            op = r.num(f.get("opacity"))
            center = f.get("center") if isinstance(f.get("center"), dict) else {}
            size = f.get("size") if isinstance(f.get("size"), dict) else {}
            w = r.num(size.get("width"))
            h = r.num(size.get("height"))
            out.append({"type": gt, "enabled": enabled, "stops": stops,
                        "opacityPercent": 100.0 if op is None else op * 100,
                        "center": [center.get("x", 0.5) if _num(center.get("x")) else 0.5,
                                   center.get("y", 0.5) if _num(center.get("y")) else 0.5],
                        "rotation": r.num(f.get("rotation")) or 0.0,
                        "size": [1.0 if w is None else w, 1.0 if h is None else h],
                        "blendMode": f.get("blendMode")})
        elif t == "image":
            op = r.num(f.get("opacity"))
            img = {"type": "image", "enabled": enabled, "url": r.text(f.get("url")) or "",
                   "mode": f.get("mode") if f.get("mode") in ("cover", "contain", "stretch") else "cover",
                   "opacityPercent": 100.0 if op is None else op * 100, "blendMode": f.get("blendMode")}
            if isinstance(f.get("transform"), list):
                img["transform"] = f["transform"][:6]
            out.append(img)
        elif t == "mesh_gradient":
            op = r.num(f.get("opacity"))
            cols = r.num(f.get("columns"))
            rows = r.num(f.get("rows"))
            colors = [r.color(c) or "#000000" for c in (f.get("colors") or [])] if isinstance(f.get("colors"), list) else []
            out.append({"type": "mesh_gradient", "enabled": enabled, "blendMode": f.get("blendMode"),
                        "opacityPercent": 100.0 if op is None else op * 100,
                        "columns": int(cols) if cols else 2, "rows": int(rows) if rows else 2,
                        "colors": colors, "points": f.get("points") if isinstance(f.get("points"), list) else None})
        elif t == "shader":
            out.append({"type": t, "enabled": enabled, "blendMode": f.get("blendMode"), "url": f.get("url")})
        else:
            problems.append(f"fill.unsupported-type: {t!r}")
    return out


def effects(r: Reader, v, problems: list) -> list | None:
    """`l5`."""
    if v is None:
        return None
    out = []
    for e in (v if isinstance(v, list) else [v]):
        if not isinstance(e, dict):
            continue
        t = e.get("type")
        en = r.flag(e.get("enabled"))
        en = True if en is None else en
        if t == "blur":
            out.append({"type": "blur", "radius": r.num(e.get("radius")) or 0.0, "enabled": en})
        elif t == "shadow":
            st = e.get("shadowType") or "outer"
            if st not in ("outer", "inner"):
                problems.append(f"effect.shadow-type: {st!r}")
                continue
            off = e.get("offset") if isinstance(e.get("offset"), dict) else {}
            out.append({"type": "drop" if st == "outer" else "inner", "enabled": en,
                        "x": r.num(off.get("x")) or 0.0, "y": r.num(off.get("y")) or 0.0,
                        "color": r.color(e.get("color")) or "#000000", "radius": r.num(e.get("blur")) or 0.0,
                        "blendMode": e.get("blendMode") or "normal"})
        elif t == "background_blur":
            out.append({"type": "background_blur", "radius": r.num(e.get("radius")) or 0.0, "enabled": en})
        elif t == "shader":
            out.append({"type": "shader", "enabled": en})
        else:
            problems.append(f"effect.unsupported-type: {t!r}")
    return out


def _stroke(r: Reader, p: dict, raw: dict, problems: list) -> None:
    """`NFe`."""
    p["strokeFills"] = fills(r, raw.get("stroke"), problems)
    sw = raw.get("strokeWidth")
    if sw is None:
        p["strokeWidth"] = None
    elif isinstance(sw, dict):
        p["strokeWidth"] = [r.num(sw.get(k)) or 0.0 for k in ("top", "right", "bottom", "left")]
    else:
        n = r.num(sw) or 0.0
        p["strokeWidth"] = [n, n, n, n]
    p["strokeAlignment"] = {"inner": "inside", "center": "center", "outer": "outside"}.get(raw.get("strokeAlignment"))
    p["lineCap"] = raw.get("strokeLinecap") if raw.get("strokeLinecap") in ("butt", "round", "square") else None
    p["lineJoin"] = raw.get("strokeLinejoin") if raw.get("strokeLinejoin") in ("miter", "bevel", "round") else None
    dash = raw.get("strokeDash")
    p["lineDash"] = list(dash) if isinstance(dash, list) and dash else None


def _padding(r: Reader, v):
    """`_ct`."""
    if v is None:
        return None
    if isinstance(v, list):
        if len(v) == 2:
            return [r.num(v[0]) or 0.0, r.num(v[1]) or 0.0]
        if len(v) == 4:
            return [r.num(x) or 0.0 for x in v]
        return None
    if _num(v) or isinstance(v, str):
        return r.num(v) or 0.0
    return None


def _radius(r: Reader, v):
    """`KY`."""
    if isinstance(v, list):
        return [r.num(v[i]) or 0.0 if i < len(v) else 0.0 for i in range(4)]
    if v is not None and v != 0:
        n = r.num(v) or 0.0
        return [n, n, n, n]
    return None


def _layout(r: Reader, p: dict, raw: dict) -> None:
    """`W8n`: a frame without `layout` lays out horizontally."""
    p["layoutMode"] = raw.get("layout") if raw.get("layout") in ("none", "horizontal", "vertical") else "horizontal"
    p["gap"] = r.num(raw.get("gap")) or 0.0
    p["padding"] = _padding(r, raw.get("padding"))
    p["align"] = raw.get("alignItems") if raw.get("alignItems") in ("start", "end", "center") else "start"
    p["justify"] = {"start": "start", "end": "end", "center": "center", "space_between": "space-between",
                    "space_around": "space-around"}.get(raw.get("justifyContent"), "start")
    inc = r.flag(raw.get("layoutIncludeStroke"))
    p["layoutIncludeStroke"] = bool(inc) if inc is not None else False


KIND = {"page": "page", "frame": "frame", "variants": "frame", "group": "group", "rectangle": "rectangle",
        "ellipse": "ellipse", "line": "line", "polygon": "polygon", "path": "path", "text": "text",
        "note": "note", "icon": "icon", "script": "script", "browser": "browser", "broken_ref": "broken_ref"}


def convert(raw: dict, lookup) -> tuple[dict, list[str], list[str]]:
    """Returns (properties, unbound variable names, other problems)."""
    t = raw.get("type")
    kind = KIND.get(t, "")
    p = defaults(kind)
    p["kind"] = kind
    p["name"] = raw.get("name")
    r = Reader(lookup)
    problems: list[str] = []
    if kind == "page":
        return p, r.unbound, problems
    if _num(raw.get("x")):
        p["x"] = float(raw["x"])
    if _num(raw.get("y")):
        p["y"] = float(raw["y"])
    th = raw.get("theme")
    p["theme"] = {k: v for k, v in th.items() if isinstance(v, str)} if isinstance(th, dict) and th else None
    en = r.flag(raw.get("enabled"))
    p["enabled"] = p["enabled"] if en is None else en
    rot = r.num(raw.get("rotation"))
    if rot is not None:
        p["rotation"] = -math.radians(rot)  # JI
    op = r.num(raw.get("opacity"))
    if op is not None:
        p["opacity"] = op
    for k in ("flipX", "flipY"):
        f = r.flag(raw.get(k))
        if f is not None:
            p[k] = f
    p["layoutPosition"] = "absolute" if raw.get("layoutPosition") == "absolute" else "auto"
    if kind in ("ellipse", "line", "polygon", "path", "frame", "rectangle"):
        _size(p, raw)
        for ck in ("minWidth", "maxWidth", "minHeight", "maxHeight"):
            cv = r.num(raw.get(ck))
            if cv is not None:
                p[ck] = cv
        p["effects"] = effects(r, raw.get("effect"), problems)
        f = fills(r, raw.get("fill"), problems)
        if f is not None:
            p["fills"] = f
        _stroke(r, p, raw, problems)
        if kind == "polygon":
            p["polygonCount"] = r.num(raw.get("polygonCount"))
            p["cornerRadius"] = _radius(r, raw.get("cornerRadius"))
        if kind == "ellipse":
            ir = r.num(raw.get("innerRadius"))
            p["innerRadius"] = None if ir is None else ir * 100
            p["startAngle"] = r.num(raw.get("startAngle"))
            p["sweep"] = r.num(raw.get("sweepAngle"))
        if kind in ("frame", "rectangle"):
            p["cornerRadius"] = _radius(r, raw.get("cornerRadius"))
        if kind == "path":
            p["pathData"] = raw.get("geometry")
            p["fillRule"] = raw.get("fillRule")
            p["pathViewBox"] = raw.get("viewBox")
        if kind == "frame":
            c = r.flag(raw.get("clip"))
            p["clip"] = p["clip"] if c is None else c
            p["placeholder"] = raw.get("placeholder", p["placeholder"])
            _layout(r, p, raw)
    elif kind == "group":
        p["effects"] = effects(r, raw.get("effect"), problems)
        p["hSizing"] = sizing(raw.get("width") if isinstance(raw.get("width"), str) else None)[0]
        p["vSizing"] = sizing(raw.get("height") if isinstance(raw.get("height"), str) else None)[0]
    elif kind == "text":
        content = raw.get("content")
        if isinstance(content, list):  # styled runs: preserve full per-run styles as well as flat text
            p["content"] = "".join(run["content"] for run in content if isinstance(run, dict) and isinstance(
                run.get("content"), str))
            p["styledRuns"] = len(content)
            parsed_runs = []
            for run in content:
                if not isinstance(run, dict) or not isinstance(run.get("content"), str):
                    continue
                rd: dict = {"content": run["content"]}
                for rk, rfn in (("fontSize", r.num), ("fontFamily", r.text), ("fontWeight", r.text),
                                ("fontStyle", r.text), ("letterSpacing", r.num), ("lineHeight", r.num)):
                    rv = rfn(run.get(rk))
                    if rv is not None:
                        rd[rk] = rv
                for bf in ("underline", "strikethrough"):
                    bv = r.flag(run.get(bf))
                    if bv is not None:
                        rd[bf] = bv
                if isinstance(run.get("href"), str) and run["href"]:
                    rd["href"] = run["href"]
                rf = fills(r, run.get("fill"), problems)
                if rf is not None:
                    rd["fills"] = rf
                parsed_runs.append(rd)
            p["runs"] = parsed_runs
        else:
            p["content"] = content if isinstance(content, str) else ""
        for key, fn in (("fontSize", r.num), ("fontFamily", r.text), ("fontWeight", r.text),
                        ("fontStyle", r.text), ("letterSpacing", r.num)):
            v = fn(raw.get(key))
            if v is not None:
                p[key] = v
        for bf in ("underline", "strikethrough"):
            bv = r.flag(raw.get(bf))
            if bv is not None:
                p[bf] = bv
        if isinstance(raw.get("href"), str) and raw["href"]:
            p["href"] = raw["href"]
        p["lineHeight"] = r.num(raw.get("lineHeight")) or 0.0
        for key in ("textGrowth", "textAlign", "textAlignVertical"):
            if raw.get(key) is not None:
                p[key] = raw[key]
        p["effects"] = effects(r, raw.get("effect"), problems)
        _size(p, raw)
        f = fills(r, raw.get("fill"), problems)
        if f is not None:
            p["fills"] = f
    elif kind == "note":
        p["content"] = raw.get("content") if isinstance(raw.get("content"), str) else ""
        _size(p, raw)
    elif kind == "icon":
        for key, src, fn in (("iconFontName", "icon", r.text), ("iconFontFamily", "library", r.text),
                             ("iconFontWeight", "weight", r.num)):
            v = fn(raw.get(src))
            if v is not None:
                p[key] = v
        p["effects"] = effects(r, raw.get("effect"), problems)
        _size(p, raw)
        f = fills(r, raw.get("fill"), problems)
        if f is not None:
            p["fills"] = f
    elif kind in ("script", "browser", "broken_ref"):
        _size(p, raw)
    return p, r.unbound, problems
