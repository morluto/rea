"""Document migrations 1.0 -> 2.26, ported from Pen 2.0.0 (`Fit`, `O3n`/`oge`, and steps L3n..c5n).

Source: `out/editor/assets/index.js` in results/extracted-snapshot.zip, offsets 5314428-5327000.
Pen migrates in place before validating; this port does the same on the object it is given.
Assignments of possibly-undefined values keep the key with UNDEF, as JavaScript does.
"""
from __future__ import annotations

import math
import re
import uuid

from .jsval import UNDEF, encode_uri_component, get, is_number, keys, stringify

STEPS: dict[str, tuple[str, object]] = {}
OLDEST = "1.0"
# Name Pen gives the wrapping page in 2.25 -> 2.26: `$I(1)` (c5n, out/editor/assets/index.js:433:10909),
# the i18n message below (index.js:360:145648). penx writes its default text; a localised Pen UI writes
# its translation of the same key instead (unverified which text each locale uses).
PAGE_NAME_MESSAGE = {"id": "pages.defaultName", "defaultMessage": "Page {number}"}


def page_name(number: int) -> str:
    return PAGE_NAME_MESSAGE["defaultMessage"].replace("{number}", str(number))


DEFAULT_PAGE_NAME = page_name(1)


def step(source: str, target: str):
    def register(fn):
        STEPS[source] = (target, fn)
        return fn
    return register


def _is_obj(n) -> bool:
    return isinstance(n, (dict, list))


def _walk_children(doc, visit) -> None:
    for n in _list(get(doc, "children")):
        visit(n)


class MigrationError(TypeError):
    """Pen's migration code throws on this input, so Pen cannot open the document either."""


def _list(v) -> list:
    """`for (const x of v)` after an `if (v)` guard: falsy values skip the loop, arrays and strings iterate,
    anything else throws in Pen."""
    if isinstance(v, list):
        return v
    if isinstance(v, str):
        return list(v)
    if not _truthy(v):
        return []
    raise MigrationError(f"{stringify(v)} is not iterable")


def _children(n) -> list:
    return _list(get(n, "children")) if isinstance(n, dict) else []


def _descendant_values(n) -> list:
    """`Object.values(n.descendants)` after an `if (n.descendants)` guard."""
    d = get(n, "descendants") if isinstance(n, dict) else UNDEF
    if isinstance(d, dict):
        return [d[k] for k in keys(d)]
    if isinstance(d, (list, str)):
        return list(d)
    return []


_RGBA_RE = re.compile(r"^rgba?\((\d+),(\d+),(\d+)(?:,([0-9]*\.?[0-9]+))?\)$")


def _rgb_to_hex(color: str) -> str | None:
    """Port of `g5n`: rgb()/rgba() string to #rrggbb or #rrggbbaa."""
    if not isinstance(color, str):
        return None
    m = _RGBA_RE.match(re.sub(r"\s", "", color).lower())
    if not m:
        return None
    r, g, b = int(m.group(1), 10), int(m.group(2), 10), int(m.group(3), 10)
    a = min(1.0, max(0.0, float(m.group(4)))) if m.group(4) is not None else 1.0
    if not (0 <= r <= 255 and 0 <= g <= 255 and 0 <= b <= 255):
        return None
    hx = f"#{r:02x}{g:02x}{b:02x}"
    return f"{hx}{round(a * 255):02x}" if a < 1.0 else hx


def _parse_hex_rgba(color: str) -> list[float]:
    s = color[1:] if isinstance(color, str) and color.startswith("#") else (color if isinstance(color, str) else "")
    try:
        if len(s) in (3, 4):
            v = [int(ch, 16) * 17 / 255.0 for ch in s]
            return [v[0], v[1], v[2], v[3] if len(v) == 4 else 1.0]
        if len(s) in (6, 8):
            return [int(s[0:2], 16) / 255.0, int(s[2:4], 16) / 255.0, int(s[4:6], 16) / 255.0,
                    int(s[6:8], 16) / 255.0 if len(s) == 8 else 1.0]
    except ValueError:
        pass
    return [0.0, 0.0, 0.0, 1.0]


def _format_hex_rgba(rgba: list[float]) -> str:
    r, g, b, a = (max(0, min(255, round(v * 255))) for v in rgba)
    return f"#{r:02x}{g:02x}{b:02x}{a:02x}" if a < 255 else f"#{r:02x}{g:02x}{b:02x}"


def _convert_v1_node(t: dict) -> dict | None:
    """Port of `oge` (1.0 -> 2.0 legacy node converter)."""
    if not isinstance(t, dict):
        return None
    e = t.get("properties")
    if not isinstance(e, dict):
        e = {}
    base: dict = {
        "id": t.get("id") or str(uuid.uuid4()),
        "x": _nullish(get(e, "x"), 0),
        "y": _nullish(get(e, "y"), 0),
    }
    if _truthy(get(e, "flipX")):
        base["flipX"] = True
    if _truthy(get(e, "flipY")):
        base["flipY"] = True
    if _truthy(get(e, "disabled")):
        base["disabled"] = True
    rot = get(e, "rotation")
    if _truthy(rot) and is_number(rot):
        base["rotation"] = (rot * (180.0 / math.pi)) * -1.0
    op = get(e, "opacity")
    if not _is_nullish(op) and op != 1:
        base["opacity"] = op
    if _truthy(get(e, "strokeColor")) and _truthy(get(e, "strokeWidth")):
        st: dict = {}
        if _truthy(get(e, "strokeWidth")):
            st["thickness"] = e["strokeWidth"]
        if _truthy(get(e, "lineJoin")):
            st["join"] = e["lineJoin"]
        if _truthy(get(e, "strokeColor")):
            st["fill"] = e["strokeColor"]
        align = get(e, "strokeAlignment")
        if align == 0:
            st["align"] = "outside"
        elif align == 0.5:
            st["align"] = "center"
        elif align == 1:
            st["align"] = "inside"
        st["cap"] = get(e, "lineCap")
        base["stroke"] = st
    blur = get(e, "blurFilter")
    shadow = get(e, "dropShadowFilter")
    has_blur = is_number(blur) and blur > 0
    has_shadow = isinstance(shadow, dict) and _truthy(get(shadow, "enabled"))
    if has_blur or has_shadow:
        effs = []
        if has_blur:
            effs.append({"type": "blur", "radius": blur})
        if has_shadow:
            col = _nullish(get(shadow, "color"), "#000000ff")
            rgba = _parse_hex_rgba(col if isinstance(col, str) else "#000000ff")
            alpha = _nullish(get(shadow, "alpha"), 1)
            rgba[3] *= alpha if is_number(alpha) else 1
            if _truthy(get(shadow, "color")):
                off = shadow.get("offset") if isinstance(shadow.get("offset"), dict) else {}
                effs.append({
                    "type": "shadow",
                    "shadowType": "outer",
                    "offset": {"x": _nullish(get(off, "x"), 0), "y": _nullish(get(off, "y"), 0)},
                    "blur": _nullish(get(shadow, "blur"), 0),
                    "spread": _nullish(get(shadow, "spread"), 0),
                    "color": _format_hex_rgba(rgba),
                })
        base["effect"] = effs[0] if len(effs) == 1 else effs
    fc = get(e, "fillColor")
    fg = get(e, "fillGradient")
    if (not _is_nullish(fc) and fc != "transparent") or not _is_nullish(fg):
        if _truthy(fg):
            fill_val = None
        elif not _is_nullish(fc):
            fill_val = _rgb_to_hex(fc) if isinstance(fc, str) else None
            fill_val = fill_val if fill_val is not None else fc
        else:
            fill_val = "#000000"
        if fill_val is not None:
            base["fill"] = fill_val

    kind = get(t, "type")
    kids = t.get("children") if isinstance(t.get("children"), list) else []
    if kind == "frame":
        out = {"type": "frame", **base, "width": _nullish(get(e, "width"), 0), "height": _nullish(get(e, "height"), 0)}
        if _truthy(get(e, "cornerRadius")):
            out["cornerRadius"] = e["cornerRadius"]
        if get(e, "frameMaskDisabled") is not UNDEF:
            out["frameMaskDisabled"] = e["frameMaskDisabled"]
        if kids:
            out["children"] = [c for c in (_convert_v1_node(k) for k in kids) if c is not None]
        return out
    if kind == "group":
        out = {"type": "group", **base}
        if kids:
            out["children"] = [c for c in (_convert_v1_node(k) for k in kids) if c is not None]
        return out
    if kind == "rectangle":
        out = {"type": "rectangle", **base, "width": _nullish(get(e, "width"), 0), "height": _nullish(get(e, "height"), 0)}
        if _truthy(get(e, "cornerRadius")):
            out["cornerRadius"] = e["cornerRadius"]
        return out
    if kind in ("ellipse", "line"):
        return {"type": kind, **base, "width": _nullish(get(e, "width"), 0), "height": _nullish(get(e, "height"), 0)}
    if kind == "path":
        out = {"type": "path", **base, "width": _nullish(get(e, "width"), 0), "height": _nullish(get(e, "height"), 0)}
        if _truthy(get(e, "pathData")):
            out["geometry"] = e["pathData"]
        return out
    if kind == "text":
        out = {"type": "text", **base}
        for src_k, dst_k in (("textContent", "content"), ("fontFamily", "fontFamily"), ("fontSize", "fontSize"),
                             ("letterSpacing", "letterSpacing"), ("textGrowth", "textGrowth"),
                             ("lineHeight", "lineHeight"), ("textAlign", "textAlign")):
            if _truthy(get(e, src_k)):
                out[dst_k] = e[src_k]
        if _truthy(get(e, "fontWeight")):
            out["fontWeight"] = str(e["fontWeight"])
        if _truthy(get(e, "fontStyle")) and e["fontStyle"] != "normal":
            out["fontStyle"] = e["fontStyle"]
        tav = get(e, "textAlignVertical")
        if tav == "top":
            out["textAlignVertical"] = "top"
        elif tav in ("center", "middle"):
            out["textAlignVertical"] = "middle"
        elif tav == "bottom":
            out["textAlignVertical"] = "bottom"
        tg = get(e, "textGrowth")
        if tg == "fixed-width":
            out["width"] = _nullish(get(e, "width"), 0)
        elif tg == "fixed-width-height":
            out["width"] = _nullish(get(e, "width"), 0)
            out["height"] = _nullish(get(e, "height"), 0)
        return out
    if kind == "sticky_note":
        out = {"type": "note", **base, "width": _nullish(get(e, "width"), 0), "height": _nullish(get(e, "height"), 0)}
        for src_k, dst_k in (("textContent", "content"), ("fontFamily", "fontFamily"), ("fontSize", "fontSize"),
                             ("letterSpacing", "letterSpacing"), ("fillColor", "color")):
            if _truthy(get(e, src_k)):
                out[dst_k] = e[src_k]
        if _truthy(get(e, "fontWeight")):
            out["fontWeight"] = str(e["fontWeight"])
        if _truthy(get(e, "fontStyle")) and e["fontStyle"] != "normal":
            out["fontStyle"] = e["fontStyle"]
        return out
    if kind == "icon_font":
        out = {"type": "icon_font", **base, "width": _nullish(get(e, "width"), 0), "height": _nullish(get(e, "height"), 0)}
        if _truthy(get(e, "iconFontName")):
            out["iconFontName"] = e["iconFontName"]
        if _truthy(get(e, "iconFontFamily")):
            out["iconFontFamily"] = e["iconFontFamily"]
        return out
    return None


@step("1.0", "2.0")  # O3n
def _legacy_v1(doc):
    converted = []
    if _truthy(get(doc, "children")):
        for n in _list(get(doc, "children")):
            c = _convert_v1_node(n)
            if c is not None:
                converted.append(c)
    if _truthy(get(doc, "connections")):
        for conn in _list(get(doc, "connections")):
            if isinstance(conn, dict):
                converted.append({
                    "type": "connection",
                    "id": conn.get("id") or str(uuid.uuid4()),
                    "x": 0,
                    "y": 0,
                    "source": {"path": get(conn, "sourceNodeId"), "anchor": get(conn, "sourceAnchor")},
                    "target": {"path": get(conn, "targetNodeId"), "anchor": get(conn, "targetAnchor")},
                })
    doc.pop("connections", None)
    doc["children"] = converted


@step("2.0", "2.1")  # L3n
def _clip_enabled(doc):
    def e(n):
        if not _is_obj(n):
            return
        if isinstance(n, dict):
            if "frameMaskDisabled" in n:
                n["clip"] = not _truthy(n["frameMaskDisabled"])
                del n["frameMaskDisabled"]
            if "disabled" in n:
                n["enabled"] = not _truthy(n["disabled"])
                del n["disabled"]
            for k in keys(n):
                e(n[k])
        else:
            for x in n:
                e(x)
    e(doc)


@step("2.1", "2.2")  # z3n
def _overrides_to_descendants(doc):
    def e(n):
        if isinstance(n, list):
            for x in n:
                e(x)
        elif isinstance(n, dict):
            if n.get("type") == "ref" and "overrides" in n:
                overrides = n.pop("overrides")
                for r in overrides if isinstance(overrides, list) else []:
                    if not isinstance(r, dict) or not isinstance(r.get("property"), str) or "value" not in r:
                        continue
                    if "path" in r:
                        if not isinstance(r["path"], str):
                            continue
                        n.setdefault("descendants", {})
                        if not _truthy(n["descendants"]):
                            n["descendants"] = {}
                        if not _truthy(get(n["descendants"], r["path"])):
                            n["descendants"][r["path"]] = {}
                        target = n["descendants"][r["path"]]
                    else:
                        target = n
                    target[r["property"]] = r["value"]
            else:
                for k in keys(n):
                    e(n[k])
    e(doc)


@step("2.2", "2.3")  # B3n
def _image_to_rectangle(doc):
    def e(n):
        if not _is_obj(n):
            return
        if get(n, "type") == "image":
            n["type"] = "rectangle"
            n.pop("imageUrl", None)
            n["fill"] = {"type": "image", "url": get(n, "url"), "mode": "fill"}
        for c in _children(n) if _truthy(get(n, "children")) else []:
            e(c)
    _walk_children(doc, e)


@step("2.3", "2.4")  # U3n
def _layout_object(doc):
    def e(n):
        if not _is_obj(n) or not isinstance(n, dict):
            return
        a = n.pop("layout", UNDEF)
        if n.get("type") in ("frame", "group"):
            if _truthy(a):
                n["layout"] = _nullish(get(a, "mode"), "none")
                n["gap"] = get(a, "spacing")
                n["layoutIncludeStroke"] = get(a, "includeStroke")
                n["padding"] = get(a, "padding")
                n["justifyContent"] = get(a, "justify")
                n["alignItems"] = get(a, "align")
            else:
                n["layout"] = "none"
        if n.get("type") == "frame":
            if _is_nullish(n.get("width", UNDEF)):
                n["width"] = 0
            if _is_nullish(n.get("height", UNDEF)):
                n["height"] = 0
            if _is_nullish(n.get("clip", UNDEF)):
                n["clip"] = True
        if _truthy(get(n, "children")):
            for c in _children(n):
                e(c)
    _walk_children(doc, e)


@step("2.4", "2.5")  # q3n
def _text_size(doc):
    def e(n):
        if not _is_obj(n):
            return
        if isinstance(n, dict) and n.get("type") == "text" and not _is_nullish(n.get("size", UNDEF)):
            s = n["size"]
            if not _is_nullish(get(s, "width")):
                n["width"] = get(s, "width")
            if not _is_nullish(get(s, "height")):
                n["height"] = get(s, "height")
            del n["size"]
        if _truthy(get(n, "children")):
            for c in _children(n):
                e(c)
    _walk_children(doc, e)


@step("2.5", "2.6")  # H3n
def _gradient_geometry(doc):
    def grad(r):
        if get(r, "type") != "gradient":
            return
        size = get(r, "size")
        s = _nullish(_opt(size, "width"), 1)
        i = _nullish(_opt(size, "height"), 1)
        center = get(r, "center")
        o = _nullish(_opt(center, "x"), 0.5)
        l = _nullish(_opt(center, "y"), 0.5)
        if _is_nullish(size):
            r["size"] = {}
        r["size"]["width"] = i
        if get(r, "gradientType") == "linear" and is_number(s):
            r["size"]["height"] = s / 2
        else:
            r["size"]["height"] = s
        rot = get(r, "rotation")
        if get(r, "gradientType") == "linear" and is_number(rot) and is_number(r["size"]["height"]):
            c = (rot * -1) * (math.pi / 180)
            u = r["size"]["height"] / 2
            r["center"] = {"x": o + math.sin(c) * u, "y": l - math.cos(c) * u}

    def fills(v):
        if isinstance(v, list):
            for x in v:
                grad(x)
        elif isinstance(v, dict):
            grad(v)

    def a(r):
        if not _is_obj(r) or not isinstance(r, dict):
            return
        if _truthy(get(r, "fill")):
            fills(r["fill"])
        st = get(r, "stroke")
        if st is not UNDEF and st is not None and _truthy(get(st, "fill")):
            fills(get(st, "fill"))
        if _truthy(get(r, "children")):
            for c in _children(r):
                a(c)
        if _truthy(get(r, "descendants")):
            for c in _descendant_values(r):
                a(c)
    _walk_children(doc, a)


@step("2.6", "2.7")  # $3n
def _sweep_direction(doc):
    def e(n):
        if not isinstance(n, dict):
            return
        if n.get("type") in ("ellipse", "ref") and is_number(n.get("sweepAngle", UNDEF)):
            n["sweepAngle"] = -n["sweepAngle"]
        if _truthy(get(n, "children")):
            for c in _children(n):
                e(c)
        if _truthy(get(n, "descendants")):
            for c in _descendant_values(n):
                e(c)
    _walk_children(doc, e)


def _version_only(source, target):
    step(source, target)(lambda doc: None)


for _s, _t in (("2.7", "2.8"), ("2.8", "2.9"), ("2.10", "2.11"), ("2.12", "2.13"), ("2.13", "2.14"),
               ("2.16", "2.17"), ("2.17", "2.18"), ("2.20", "2.21"), ("2.24", "2.25")):
    _version_only(_s, _t)


@step("2.9", "2.10")  # W3n
def _encode_imports(doc):
    imp = get(doc, "imports")
    if "imports" in doc and isinstance(imp, (dict, list)):
        out = {}
        for k in keys(imp):
            v = get(imp, k)
            if isinstance(v, str) and not v.startswith("pencil:"):
                v = "/".join(encode_uri_component(p) for p in v.split("/"))
            out[k] = v
        doc["imports"] = out


@step("2.11", "2.12")  # K3n
def _icon_font_and_stroke(doc):
    def e(n):
        if not isinstance(n, dict):
            return
        if n.get("type") == "icon_font":
            n["type"] = "icon"
        if "iconFontName" in n:
            n["icon"] = n.pop("iconFontName")
        if "iconFontFamily" in n:
            n["library"] = n.pop("iconFontFamily")
        st = n.get("stroke", UNDEF)
        if isinstance(st, dict):
            n["stroke"] = _nullish(get(st, "fill"), [])
            n["strokeWidth"] = _nullish(get(st, "thickness"), 0)
            n["strokeLinejoin"] = _nullish(get(st, "join"), "miter")
            cap = get(st, "cap")
            n["strokeLinecap"] = cap if cap in ("round", "square") else "butt"
            align = get(st, "align")
            n["strokeAlignment"] = "outer" if align == "outside" else "center" if align == "center" else "inner"
        if _truthy(get(n, "children")):
            for c in _children(n):
                e(c)
        if _truthy(get(n, "descendants")):
            for c in _descendant_values(n):
                e(c)
    _walk_children(doc, e)


@step("2.14", "2.15")  # J3n
def _uneven_stroke_join(doc):
    def e(n):
        if not isinstance(n, dict):
            return
        if n.get("type") in ("rectangle", "frame"):
            a = n.get("strokeWidth", UNDEF)
            if isinstance(a, (dict, list)):
                r = _nullish(get(a, "top"), 0)
                if any(not _js_strict_eq(r, _nullish(get(a, side), 0)) for side in ("right", "bottom", "left")):
                    n["strokeLinejoin"] = "round"
        if _truthy(get(n, "children")):
            for c in _children(n):
                e(c)
    _walk_children(doc, e)


@step("2.15", "2.16")  # Q3n
def _group_layout(doc):
    def e(n):
        if not isinstance(n, dict):
            return
        if n.get("type") == "group":
            if n.get("layout") in ("horizontal", "vertical"):
                n["type"] = "frame"
                n["clip"] = False
            else:
                for k in ("layout", "gap", "padding", "justifyContent", "alignItems", "layoutIncludeStroke"):
                    n.pop(k, None)
        if _truthy(get(n, "children")):
            for c in _children(n):
                e(c)
        if _truthy(get(n, "descendants")):
            for c in _descendant_values(n):
                e(c)
    _walk_children(doc, e)


@step("2.18", "2.19")  # n5n
def _shadow_cleanup(doc):
    def shadow(a):
        if isinstance(a, dict) and a.get("type") == "shadow":
            if a.get("shadowType") == "inner":
                a["shadowType"] = "outer"
            a.pop("spread", None)

    def n(a):
        if not isinstance(a, dict):
            return
        eff = a.get("effect", UNDEF)
        if isinstance(eff, list):
            for x in eff:
                shadow(x)
        else:
            shadow(eff)
        if _truthy(get(a, "children")):
            for c in _children(a):
                n(c)
        if _truthy(get(a, "descendants")):
            for c in _descendant_values(a):
                n(c)
    _walk_children(doc, n)


@step("2.19", "2.20")  # a5n
def _image_modes(doc):
    def e(a):
        for r in a if isinstance(a, list) else [a]:
            if isinstance(r, dict) and r.get("type") == "image":
                mode = r.get("mode", UNDEF)
                if mode == "fill":
                    r["mode"] = "cover"
                elif mode == "fit":
                    r["mode"] = "contain"
                elif mode is UNDEF:
                    r["mode"] = "stretch"

    def n(a):
        if not isinstance(a, dict):
            return
        e(a.get("fill", UNDEF))
        e(a.get("stroke", UNDEF))
        if _truthy(get(a, "children")):
            for c in _children(a):
                n(c)
        if _truthy(get(a, "descendants")):
            for c in _descendant_values(a):
                n(c)
    _walk_children(doc, n)


NOTE_TEXT_PROPS = ("fontFamily", "fontSize", "fontWeight", "letterSpacing", "fontStyle", "underline", "lineHeight",
                   "textAlign", "textAlignVertical", "strikethrough", "href")


@step("2.21", "2.22")  # s5n
def _prompt_context_notes(doc):
    def e(n):
        if not isinstance(n, dict):
            return
        if n.get("type") == "prompt":
            n["type"] = "note"
            n["color"] = "#AEDEFF"
            n.pop("model", None)
        elif n.get("type") == "context":
            n["type"] = "note"
            n["color"] = "#DBDEE1"
        if n.get("type") == "note":
            for k in NOTE_TEXT_PROPS:
                n.pop(k, None)
        if _truthy(get(n, "children")):
            for c in _children(n):
                e(c)
        if _truthy(get(n, "descendants")):
            for c in _descendant_values(n):
                e(c)
    _walk_children(doc, e)


@step("2.22", "2.23")  # i5n
def _drop_reusable(doc):
    def e(n):
        if not isinstance(n, dict):
            return
        if n.get("type") in ("note", "browser", "connection"):
            n.pop("reusable", None)
        if _truthy(get(n, "children")):
            for c in _children(n):
                e(c)
    _walk_children(doc, e)


@step("2.23", "2.24")  # o5n
def _browser_urls(doc):
    def e(n):
        if not isinstance(n, dict):
            return
        if n.get("type") == "browser" and isinstance(n.get("url"), str) and n["url"]:
            n["url"] = normalize_url(n["url"])
        if _truthy(get(n, "children")):
            for c in _children(n):
                e(c)
    _walk_children(doc, e)


@step("2.25", "2.26")  # c5n
def _wrap_in_page(doc):
    ids = set()

    def collect(a):
        if isinstance(a, list):
            for s in a:
                if isinstance(s, dict):
                    if isinstance(s.get("id"), str):
                        ids.add(s["id"])
                    collect(s.get("children", UNDEF))
    collect(doc.get("children", UNDEF))
    name, i = "page", 2
    while name in ids:
        name, i = f"page{i}", i + 1
    kids = doc.get("children", UNDEF)
    doc["children"] = [{"type": "page", "id": name, "name": DEFAULT_PAGE_NAME,
                        "children": kids if isinstance(kids, list) else []}]


# Hy and its patterns (`LXe`, `OXe`, `jXe`, `xie`).
_DRIVE = re.compile(r"^[a-z]:[\\/]", re.I)
_SCHEME = re.compile(r"^([a-z][a-z0-9+.-]*://|(about|data|mailto|tel):\S)", re.I)
_LOCAL = re.compile(r"^([^/?#@]*@)?(([a-z0-9-]+\.)*localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]+\])(:\d+)?([/?#]|\Z)",
                    re.I)


def _encode_path(t: str) -> str:
    return "/".join(encode_uri_component(p) for p in t.split("/"))


def normalize_url(t: str) -> str:
    if t.startswith("/"):
        return "file://" + _encode_path(t)
    if _DRIVE.search(t):
        return "file:///" + t[:2] + _encode_path(t[2:].replace("\\", "/"))
    if t.startswith("\\\\"):
        return "file:" + _encode_path(t.replace("\\", "/"))
    if t == "" or _SCHEME.search(t):
        return t
    return ("http" if _LOCAL.search(t) else "https") + "://" + t


# JavaScript truthiness helpers ------------------------------------------------------------------------------

def _truthy(v) -> bool:
    if v is UNDEF or v is None or v is False:
        return False
    if is_number(v):
        return v != 0 and not (isinstance(v, float) and math.isnan(v))
    if isinstance(v, str):
        return v != ""
    return True  # objects and arrays, even empty


def _is_nullish(v) -> bool:
    return v is UNDEF or v is None


def _nullish(v, default):
    return default if _is_nullish(v) else v


def _opt(o, key):
    """`o?.key`"""
    return UNDEF if _is_nullish(o) else get(o, key)


def _js_strict_eq(a, b) -> bool:
    if is_number(a) and is_number(b):
        return a == b
    return type(a) is type(b) and a == b


def migrate(doc: dict) -> tuple[dict, list[str]]:
    """Migrate in place like Pen's `Fit`. Returns the document and the versions it passed through."""
    trail = []
    version = doc.get("version", UNDEF)
    while isinstance(version, str) and version in STEPS:
        target, fn = STEPS[version]
        fn(doc)
        doc["version"] = target
        trail.append(target)
        version = target
    return doc, trail
