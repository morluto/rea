"""Structural validator for .pen documents, ported from Pen 2.0.0.

Source: `out/editor/assets/index.js` in results/extracted-snapshot.zip (sha256 bc792fbc...), generated
validator functions between offsets 3836837 and 3923917. Each Python function names the minified function
it mirrors. Check order, error paths and messages follow that code so the output can be compared with Pen's
own validator (tests/test_conformance.py). Pen's coercing `transform` mode is not ported; penx only reports.

Beyond Pen, the port records every value accepted as a `$variable` binding, so penx.check can resolve them.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

from .jsval import UNDEF, get, has, is_number, is_object, keys, stringify as J, typeof

DOCUMENT_VERSION = "2.26"

# Regexes from the validator (`Gmn`, `Vmn`, `tat`, `Wmn`, `Ymn`, `N8e`); JS `$` is Python `\Z` here.
VARIABLE = re.compile(r"^\$")
COLOR = re.compile(r"^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\Z")
NO_SLASH = re.compile(r"^[^/]+\Z")
SIZING = re.compile(r"^(fit_content|fill_container)(\(-?[0-9]+(\.[0-9]+)?\))?\Z")
ID_PATH = re.compile(r"^[^/]+(/[^/]+)*\Z")
NAME_KEY = re.compile(r"[^:]+")  # unanchored in Pen: only keys made entirely of ':' (or empty) are skipped

SIZING_TEXT = "sizing behavior (fit_content or fill_container, with optional fallback size like fit_content(100))"
COLOR_TEXT = "color hex string (#RRGGBBAA, #RRGGBB or #RGB)"
BLEND_MODES = ["normal", "darken", "multiply", "linearBurn", "colorBurn", "light", "screen", "linearDodge",
               "colorDodge", "overlay", "softLight", "hardLight", "difference", "exclusion", "hue", "saturation",
               "color", "luminosity"]
NODE_TYPES = ["frame", "variants", "group", "rectangle", "ellipse", "line", "path", "polygon", "text", "note",
              "icon", "script", "browser", "ref"]
PAGE_CHILD_TYPES = ["frame", "variants", "group", "rectangle", "ellipse", "line", "polygon", "path", "text",
                    "connection", "note", "icon", "script", "browser", "ref"]

ENTITY = ["x", "y", "id", "name", "context", "theme", "enabled", "opacity", "flipX", "flipY", "layoutPosition",
          "metadata", "rotation"]
STROKE = ["stroke", "strokeWidth", "strokeLinecap", "strokeLinejoin", "strokeAlignment", "strokeDash"]
LAYOUT = ["layout", "gap", "layoutIncludeStroke", "padding", "justifyContent", "alignItems"]
TEXT_STYLE = ["fontFamily", "fontSize", "fontWeight", "letterSpacing", "fontStyle", "underline", "lineHeight",
              "textAlign", "textAlignVertical", "strikethrough", "href"]


@dataclass
class Ctx:
    errors: list = field(default_factory=list)
    partial: bool = False
    bindings: dict = field(default_factory=dict)  # JSON pointer -> variable reference without '$'

    def trial(self) -> "Ctx":
        """A scratch context for one branch of a union; bindings are still recorded."""
        return Ctx([], self.partial, self.bindings)

    def err(self, path: str, message: str, unexpected: bool = False) -> None:
        e = {"path": path, "message": message}
        if unexpected:
            e["unexpectedProperty"] = True
        self.errors.append(e)


def one_of(values) -> str:
    return "expected one of: " + ", ".join(f'"{v}"' for v in values) + ", got "


SENSITIVE = ("fileToken",)  # the document's pen.dev file token: never written into a message


def _redacted(obj):
    if isinstance(obj, dict) and any(has(obj, k) for k in SENSITIVE):
        return {k: ("[redacted]" if k in SENSITIVE else v) for k, v in obj.items()}
    return obj


def _missing(c: Ctx, path: str, obj) -> None:
    """Pen's text names the whole containing object; a file token in it is redacted (penx difference)."""
    c.err(path, "missing required property, got " + J(_redacted(obj)))


def _unexpected_keys(c: Ctx, obj: dict, n: str, allowed) -> None:
    allowed = set(allowed)
    for k in keys(obj):
        if k not in allowed:
            c.err(n + "/" + k, "unexpected property, got " + J(k), unexpected=True)


def _required_literal(c: Ctx, a, n: str, name: str, literal: str) -> None:
    """`!partial && !(name in a) ? missing : a[name] !== undefined && a[name] !== literal && error`."""
    if not c.partial and not has(a, name):
        _missing(c, n + "/" + name, a)
    elif get(a, name) is not UNDEF and get(a, name) != literal:
        c.err(n + "/" + name, f'expected "{literal}", got ' + J(get(a, name)))


def _enum(c: Ctx, a, n: str, name: str, values) -> None:
    v = get(a, name)
    if v is not UNDEF and not (isinstance(v, str) and v in values):
        c.err(n + "/" + name, one_of(values) + J(v))


def _typed(c: Ctx, a, n: str, name: str, js_type: str) -> None:
    v = get(a, name)
    if v is not UNDEF and typeof(v) != js_type:
        c.err(n + "/" + name, f"expected {js_type}, got " + J(v))


def _number_list(c: Ctx, v, n: str, size: int | None, message: str) -> None:
    if not isinstance(v, list) or (size is not None and len(v) != size):
        c.err(n, message + J(v))
        return
    for i, x in enumerate(v):
        if not is_number(x):
            c.err(n + "/" + str(i), "expected number, got " + J(x))


# --- primitives -----------------------------------------------------------------------------------------

def variable(t, c: Ctx, n: str) -> None:  # wB
    if not isinstance(t, str) or not VARIABLE.search(t):
        c.err(n, 'expected "$variable", got ' + J(t))
    else:
        c.bindings[n] = t[1:]


def bool_or_var(t, c: Ctx, n: str) -> None:  # dd
    if isinstance(t, str):
        s = c.trial()
        variable(t, s, n)
        if s.errors:
            c.err(n, 'expected either boolean or "$variable", got ' + J(t))
    elif not isinstance(t, bool):
        c.err(n, 'expected either boolean or "$variable", got ' + J(t))


def theme_map(t, c: Ctx, n: str) -> None:  # yA
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    for k in keys(t):
        if not isinstance(get(t, k), str):
            c.err(n + "/" + k, "expected string, got " + J(get(t, k)))


def color(t, c: Ctx, n: str) -> None:  # zmn
    if not isinstance(t, str) or not COLOR.search(t):
        c.err(n, f"expected {COLOR_TEXT}, got " + J(t))


def color_or_var(t, c: Ctx, n: str) -> None:  # dp
    for check in (color, variable):
        s = c.trial()
        check(t, s, n)
        if not s.errors:
            return
    c.err(n, f'expected either {COLOR_TEXT} or "$variable", got ' + J(t))


def number_or_var(t, c: Ctx, n: str) -> None:  # bs
    if isinstance(t, str):
        s = c.trial()
        variable(t, s, n)
        if s.errors:
            c.err(n, 'expected either number or "$variable", got ' + J(t))
    elif not is_number(t):
        c.err(n, 'expected either number or "$variable", got ' + J(t))


def string_or_var(t, c: Ctx, n: str) -> None:  # vk
    if isinstance(t, str):
        if VARIABLE.search(t):
            c.bindings[n] = t[1:]
        return
    s = c.trial()
    variable(t, s, n)
    if s.errors:
        c.err(n, 'expected either string or "$variable", got ' + J(t))


def position(t, c: Ctx, n: str) -> None:  # Vnt
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    _typed(c, t, n, "x", "number")
    _typed(c, t, n, "y", "number")


def entity(t, c: Ctx, n: str) -> None:  # Zg
    position(t, c, n)
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    a = t
    if not c.partial and not has(a, "id"):
        _missing(c, n + "/id", a)
    elif get(a, "id") is not UNDEF:
        v = get(a, "id")
        if not isinstance(v, str) or not NO_SLASH.search(v):
            c.err(n + "/id", "expected string without slashes, got " + J(v))
    _typed(c, a, n, "name", "string")
    _typed(c, a, n, "context", "string")
    if get(a, "theme") is not UNDEF:
        theme_map(get(a, "theme"), c, n + "/theme")
    for name, check in (("enabled", bool_or_var), ("opacity", number_or_var), ("flipX", bool_or_var),
                        ("flipY", bool_or_var)):
        if get(a, name) is not UNDEF:
            check(get(a, name), c, n + "/" + name)
    _enum(c, a, n, "layoutPosition", ["auto", "absolute"])
    md = get(a, "metadata")
    if md is not UNDEF:
        if not is_object(md):
            c.err(n + "/metadata", "expected object, got " + J(md))
        elif not c.partial and not has(md, "type"):
            _missing(c, n + "/metadata/type", md)
        else:
            _typed(c, md, n + "/metadata", "type", "string")
    if get(a, "rotation") is not UNDEF:
        number_or_var(get(a, "rotation"), c, n + "/rotation")


def sizing(t, c: Ctx, n: str) -> None:  # A2
    if not isinstance(t, str) or not SIZING.search(t):
        c.err(n, f"expected {SIZING_TEXT}, got " + J(t))


def size(t, c: Ctx, n: str) -> None:  # Rw
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    for name in ("width", "height"):
        v = get(t, name)
        if v is UNDEF:
            continue
        ok = False
        for check in (number_or_var, sizing):
            s = c.trial()
            check(v, s, n + "/" + name)
            if not s.errors:
                ok = True
                break
        if not ok:
            c.err(n + "/" + name, f'expected one of: number, "$variable", {SIZING_TEXT}, got ' + J(v))


def blend_mode(t, c: Ctx, n: str) -> None:  # bA
    if not (isinstance(t, str) and t in BLEND_MODES):
        c.err(n, one_of(BLEND_MODES) + J(t))


def uniforms(t, c: Ctx, n: str) -> None:  # Wnt
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    for k in keys(t):
        v = get(t, k)
        if isinstance(v, list):
            if len(v) < 2:
                c.err(n + "/" + k, "expected at least 2 items, got " + J(len(v)))
            if len(v) > 4:
                c.err(n + "/" + k, "expected at most 4 items, got " + J(len(v)))
            for i, x in enumerate(v):
                if not is_number(x):
                    c.err(n + "/" + k + "/" + str(i), "expected number, got " + J(x))
        elif typeof(v) not in ("number", "boolean", "string"):
            c.err(n + "/" + k, "expected one of: number, boolean, string, number[], got " + J(v))


# --- effects, fills, strokes ------------------------------------------------------------------------------

def effect(t, c: Ctx, n: str) -> None:  # P8e
    if not is_object(t):
        c.err(n, 'expected {type: "blur" | "background_blur" | "shadow" | "shader"}, got ' + J(t))
        return
    kind = get(t, "type")
    r = t
    if kind in ("blur", "background_blur"):
        _unexpected_keys(c, r, n, ["enabled", "type", "radius"])
        if get(r, "enabled") is not UNDEF:
            bool_or_var(get(r, "enabled"), c, n + "/enabled")
        _required_literal(c, r, n, "type", kind)
        if get(r, "radius") is not UNDEF:
            number_or_var(get(r, "radius"), c, n + "/radius")
    elif kind == "shadow":
        _unexpected_keys(c, r, n, ["type", "enabled", "shadowType", "offset", "blur", "color", "blendMode"])
        _required_literal(c, r, n, "type", "shadow")
        if get(r, "enabled") is not UNDEF:
            bool_or_var(get(r, "enabled"), c, n + "/enabled")
        _enum(c, r, n, "shadowType", ["inner", "outer"])
        off = get(r, "offset")
        if off is not UNDEF:
            if not is_object(off):
                c.err(n + "/offset", "expected object, got " + J(off))
            else:
                _unexpected_keys(c, off, n + "/offset", ["x", "y"])
                for axis in ("x", "y"):
                    if not c.partial and not has(off, axis):
                        _missing(c, n + "/offset/" + axis, off)
                    elif get(off, axis) is not UNDEF:
                        number_or_var(get(off, axis), c, n + "/offset/" + axis)
        if get(r, "blur") is not UNDEF:
            number_or_var(get(r, "blur"), c, n + "/blur")
        if get(r, "color") is not UNDEF:
            color_or_var(get(r, "color"), c, n + "/color")
        if get(r, "blendMode") is not UNDEF:
            blend_mode(get(r, "blendMode"), c, n + "/blendMode")
    elif kind == "shader":
        _unexpected_keys(c, r, n, ["type", "enabled", "url", "uniforms"])
        _required_literal(c, r, n, "type", "shader")
        if get(r, "enabled") is not UNDEF:
            bool_or_var(get(r, "enabled"), c, n + "/enabled")
        if not c.partial and not has(r, "url"):
            _missing(c, n + "/url", r)
        else:
            _typed(c, r, n, "url", "string")
        if get(r, "uniforms") is not UNDEF:
            uniforms(get(r, "uniforms"), c, n + "/uniforms")
    else:
        c.err(n + "/type", one_of(["blur", "background_blur", "shadow", "shader"]) + J(kind))


def effects(t, c: Ctx, n: str) -> None:  # Ynt
    if isinstance(t, list):
        for i, x in enumerate(t):
            effect(x, c, n + "/" + str(i))
    else:
        effect(t, c, n)


def has_effects(t, c: Ctx, n: str) -> None:  # Nte
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    if get(t, "effect") is not UNDEF:
        effects(get(t, "effect"), c, n + "/effect")


def _common_fill(c: Ctx, s, n: str, kind: str, opacity: bool) -> None:
    _required_literal(c, s, n, "type", kind)
    if get(s, "enabled") is not UNDEF:
        bool_or_var(get(s, "enabled"), c, n + "/enabled")
    if get(s, "blendMode") is not UNDEF:
        blend_mode(get(s, "blendMode"), c, n + "/blendMode")
    if opacity and get(s, "opacity") is not UNDEF:
        number_or_var(get(s, "opacity"), c, n + "/opacity")


def _pair(c: Ctx, o, n: str, name: str) -> None:
    v = get(o, name)
    if v is UNDEF:
        return
    if not isinstance(v, list) or len(v) != 2:
        c.err(n + "/" + name, "expected number[2], got " + J(v))
        return
    for i, x in enumerate(v):
        if not is_number(x):
            c.err(n + "/" + name + "/" + str(i), "expected number, got " + J(x))


def fill(t, c: Ctx, n: str) -> None:  # fle
    s0 = c.trial()
    color_or_var(t, s0, n)
    if not s0.errors:
        return
    if not is_object(t):
        c.err(n, f'expected one of: {COLOR_TEXT}, "$variable", {{type: "color"}}, {{type: "gradient"}}, '
                 '{type: "image"}, {type: "shader"}, {type: "mesh_gradient"}, got ' + J(t))
        return
    s = t
    kind = get(s, "type")
    if kind == "color":
        _unexpected_keys(c, s, n, ["type", "enabled", "blendMode", "color"])
        _common_fill(c, s, n, "color", opacity=False)
        if not c.partial and not has(s, "color"):
            _missing(c, n + "/color", s)
        elif get(s, "color") is not UNDEF:
            color_or_var(get(s, "color"), c, n + "/color")
    elif kind == "gradient":
        _unexpected_keys(c, s, n, ["type", "enabled", "blendMode", "gradientType", "opacity", "center", "size",
                                   "rotation", "colors"])
        _common_fill(c, s, n, "gradient", opacity=False)
        _enum(c, s, n, "gradientType", ["linear", "radial", "angular"])
        if get(s, "opacity") is not UNDEF:
            number_or_var(get(s, "opacity"), c, n + "/opacity")
        if get(s, "center") is not UNDEF:
            position(get(s, "center"), c, n + "/center")
        sz = get(s, "size")
        if sz is not UNDEF:
            if not is_object(sz):
                c.err(n + "/size", "expected object, got " + J(sz))
            else:
                _unexpected_keys(c, sz, n + "/size", ["width", "height"])
                for name in ("width", "height"):
                    if get(sz, name) is not UNDEF:
                        number_or_var(get(sz, name), c, n + "/size/" + name)
        if get(s, "rotation") is not UNDEF:
            number_or_var(get(s, "rotation"), c, n + "/rotation")
        cols = get(s, "colors")
        if cols is not UNDEF:
            if not isinstance(cols, list):
                c.err(n + "/colors", "expected array, got " + J(cols))
            else:
                if len(cols) < 1:
                    c.err(n + "/colors", "expected at least 1 items, got " + J(len(cols)))
                for i, o in enumerate(cols):
                    p = n + "/colors/" + str(i)
                    if not is_object(o):
                        c.err(p, "expected object, got " + J(o))
                        continue
                    _unexpected_keys(c, o, p, ["color", "position"])
                    if not c.partial and not has(o, "color"):
                        _missing(c, p + "/color", o)
                    elif get(o, "color") is not UNDEF:
                        color_or_var(get(o, "color"), c, p + "/color")
                    if not c.partial and not has(o, "position"):
                        _missing(c, p + "/position", o)
                    elif get(o, "position") is not UNDEF:
                        number_or_var(get(o, "position"), c, p + "/position")
    elif kind == "image":
        _unexpected_keys(c, s, n, ["type", "enabled", "blendMode", "opacity", "url", "mode", "transform"])
        _common_fill(c, s, n, "image", opacity=True)
        _typed(c, s, n, "url", "string")
        _enum(c, s, n, "mode", ["cover", "contain", "stretch"])
        if get(s, "transform") is not UNDEF:
            _number_list(c, get(s, "transform"), n + "/transform", 6, "expected number[6], got ")
    elif kind == "shader":
        _unexpected_keys(c, s, n, ["type", "enabled", "blendMode", "opacity", "url", "uniforms"])
        _common_fill(c, s, n, "shader", opacity=True)
        if not c.partial and not has(s, "url"):
            _missing(c, n + "/url", s)
        else:
            _typed(c, s, n, "url", "string")
        if get(s, "uniforms") is not UNDEF:
            uniforms(get(s, "uniforms"), c, n + "/uniforms")
    elif kind == "mesh_gradient":
        _unexpected_keys(c, s, n, ["type", "enabled", "blendMode", "opacity", "columns", "rows", "colors", "points"])
        _common_fill(c, s, n, "mesh_gradient", opacity=True)
        _typed(c, s, n, "columns", "number")
        _typed(c, s, n, "rows", "number")
        cols = get(s, "colors")
        if cols is not UNDEF:
            if not isinstance(cols, list):
                c.err(n + "/colors", "expected array, got " + J(cols))
            else:
                for i, x in enumerate(cols):
                    color_or_var(x, c, n + "/colors/" + str(i))
        pts = get(s, "points")
        if pts is not UNDEF:
            if not isinstance(pts, list):
                c.err(n + "/points", "expected array, got " + J(pts))
            else:
                for i, pt in enumerate(pts):
                    p = n + "/points/" + str(i)
                    if isinstance(pt, list):
                        _number_list(c, pt, p, 2, "expected number[2], got ")
                    elif isinstance(pt, dict):
                        _unexpected_keys(c, pt, p, ["position", "leftHandle", "rightHandle", "topHandle",
                                                    "bottomHandle"])
                        if not c.partial and not has(pt, "position"):
                            _missing(c, p + "/position", pt)
                        else:
                            _pair(c, pt, p, "position")
                        for h in ("leftHandle", "rightHandle", "topHandle", "bottomHandle"):
                            _pair(c, pt, p, h)
                    else:
                        c.err(p, "expected either number[2] or object, got " + J(pt))
    else:
        c.err(n + "/type", one_of(["color", "gradient", "image", "shader", "mesh_gradient"]) + J(kind))


def fills(t, c: Ctx, n: str) -> None:  # OM
    if isinstance(t, list):
        for i, x in enumerate(t):
            fill(x, c, n + "/" + str(i))
    else:
        fill(t, c, n)


def stroke(t, c: Ctx, n: str) -> None:  # nke
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    a = t
    if get(a, "stroke") is not UNDEF:
        fills(get(a, "stroke"), c, n + "/stroke")
    sw = get(a, "strokeWidth")
    if sw is not UNDEF:
        s = c.trial()
        number_or_var(sw, s, n + "/strokeWidth")
        ok = not s.errors
        if not ok:
            s = c.trial()
            if not is_object(sw):
                s.err(n + "/strokeWidth", "expected object, got " + J(sw))
            else:
                _unexpected_keys(s, sw, n + "/strokeWidth", ["top", "right", "bottom", "left"])
                for side in ("top", "right", "bottom", "left"):
                    if get(sw, side) is not UNDEF:
                        number_or_var(get(sw, side), s, n + "/strokeWidth/" + side)
            ok = not s.errors
        if not ok:
            c.err(n + "/strokeWidth", 'expected one of: number, "$variable", object, got ' + J(sw))
    _enum(c, a, n, "strokeLinecap", ["butt", "round", "square"])
    _enum(c, a, n, "strokeLinejoin", ["miter", "bevel", "round"])
    _enum(c, a, n, "strokeAlignment", ["inner", "center", "outer"])
    sd = get(a, "strokeDash")
    if sd is not UNDEF:
        if not isinstance(sd, list):
            c.err(n + "/strokeDash", "expected array, got " + J(sd))
        else:
            for i, x in enumerate(sd):
                if not is_number(x):
                    c.err(n + "/strokeDash/" + str(i), "expected number, got " + J(x))


def graphics(t, c: Ctx, n: str) -> None:  # eN
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
    elif get(t, "fill") is not UNDEF:
        fills(get(t, "fill"), c, n + "/fill")
    has_effects(t, c, n)
    stroke(t, c, n)


CORNER_TEXT = 'expected one of: number, "$variable", (number | "$variable")[4], got '


def _corner_radius(c: Ctx, a, n: str) -> None:
    cr = get(a, "cornerRadius")
    if cr is UNDEF:
        return
    if isinstance(cr, list):
        if len(cr) != 4:
            c.err(n + "/cornerRadius", CORNER_TEXT + J(cr))
        else:
            for i, x in enumerate(cr):
                number_or_var(x, c, n + "/cornerRadius/" + str(i))
    else:
        s = c.trial()
        number_or_var(cr, s, n + "/cornerRadius")
        if s.errors:
            c.err(n + "/cornerRadius", CORNER_TEXT + J(cr))


def rectangleish(t, c: Ctx, n: str) -> None:  # ake
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
    else:
        _corner_radius(c, t, n)
    entity(t, c, n)
    size(t, c, n)
    graphics(t, c, n)


def variant_map(t, c: Ctx, n: str) -> None:  # Knt
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    for k in keys(t):
        if not isinstance(get(t, k), str):
            c.err(n + "/" + k, "expected string, got " + J(get(t, k)))


def reusable(t, c: Ctx, n: str) -> None:  # wb
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    r = get(t, "reusable")
    if r is UNDEF:
        return
    if is_object(r):
        variant_map(r, c, n + "/reusable")
    elif not isinstance(r, bool):
        c.err(n + "/reusable", "expected either boolean or variant, got " + J(r))


def layout(t, c: Ctx, n: str) -> None:  # Xnt
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    a = t
    _enum(c, a, n, "layout", ["none", "vertical", "horizontal"])
    if get(a, "gap") is not UNDEF:
        number_or_var(get(a, "gap"), c, n + "/gap")
    _typed(c, a, n, "layoutIncludeStroke", "boolean")
    pad = get(a, "padding")
    if pad is not UNDEF:
        ok = False
        if isinstance(pad, list):
            for want in (2, 4):
                s = c.trial()
                if len(pad) == want:
                    for i, x in enumerate(pad):
                        number_or_var(x, s, n + "/padding/" + str(i))
                else:
                    s.err(n + "/padding", "length")
                if not s.errors:
                    ok = True
                    break
        else:
            s = c.trial()
            number_or_var(pad, s, n + "/padding")
            ok = not s.errors
        if not ok:
            c.err(n + "/padding", "expected number, [vertical, horizontal], or [top, right, bottom, left], each "
                                  "value can be a number or variable, got " + J(pad))
    _enum(c, a, n, "justifyContent", ["start", "center", "end", "space_between", "space_around"])
    _enum(c, a, n, "alignItems", ["start", "center", "end"])


def children(t, c: Ctx, n: str) -> None:  # vke
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    ch = get(t, "children")
    if ch is UNDEF:
        return
    if not isinstance(ch, list):
        c.err(n + "/children", "expected array, got " + J(ch))
        return
    for i, x in enumerate(ch):
        node(x, c, n + "/children/" + str(i))


# --- node types ---------------------------------------------------------------------------------------------

def variants_node(t, c: Ctx, n: str) -> None:  # rke
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
    else:
        a = t
        _unexpected_keys(c, a, n, ["type", "reusable", "clip", "placeholder", "cornerRadius", *ENTITY, "width",
                                   "height", "fill", "effect", *STROKE, "children", *LAYOUT])
        _required_literal(c, a, n, "type", "variants")
        r = get(a, "reusable")
        if r is not UNDEF:
            if not is_object(r):
                c.err(n + "/reusable", "expected object, got " + J(r))
            else:
                for k in keys(r):
                    v = get(r, k)
                    if not isinstance(v, list):
                        c.err(n + "/reusable/" + k, "expected array, got " + J(v))
                    else:
                        for i, x in enumerate(v):
                            if not isinstance(x, str):
                                c.err(n + "/reusable/" + k + "/" + str(i), "expected string, got " + J(x))
        if get(a, "clip") is not UNDEF:
            bool_or_var(get(a, "clip"), c, n + "/clip")
        _typed(c, a, n, "placeholder", "boolean")
    rectangleish(t, c, n)
    children(t, c, n)
    layout(t, c, n)


def group_node(t, c: Ctx, n: str) -> None:  # ske
    entity(t, c, n)
    reusable(t, c, n)
    children(t, c, n)
    has_effects(t, c, n)
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    a = t
    _unexpected_keys(c, a, n, ["type", "width", "height", *ENTITY, "reusable", "children", "effect"])
    _required_literal(c, a, n, "type", "group")
    for name in ("width", "height"):
        if get(a, name) is not UNDEF:
            sizing(get(a, name), c, n + "/" + name)


def _shape_head(t, c: Ctx, n: str, kind: str, extra: list) -> bool:
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return False
    _unexpected_keys(c, t, n, ["type", *extra, *ENTITY, "reusable", "width", "height", "fill", "effect", *STROKE])
    _required_literal(c, t, n, "type", kind)
    return True


def rectangle_node(t, c: Ctx, n: str) -> None:  # ike
    if is_object(t):
        _unexpected_keys(c, t, n, ["type", "cornerRadius", *ENTITY, "width", "height", "fill", "effect", *STROKE,
                                   "reusable"])
        _required_literal(c, t, n, "type", "rectangle")
    else:
        c.err(n, "expected object, got " + J(t))
    rectangleish(t, c, n)
    reusable(t, c, n)


def ellipse_node(t, c: Ctx, n: str) -> None:  # oke
    if _shape_head(t, c, n, "ellipse", ["innerRadius", "startAngle", "sweepAngle"]):
        for name in ("innerRadius", "startAngle", "sweepAngle"):
            if get(t, name) is not UNDEF:
                number_or_var(get(t, name), c, n + "/" + name)
    entity(t, c, n)
    reusable(t, c, n)
    size(t, c, n)
    graphics(t, c, n)


def line_node(t, c: Ctx, n: str) -> None:  # lke
    _shape_head(t, c, n, "line", [])
    entity(t, c, n)
    reusable(t, c, n)
    size(t, c, n)
    graphics(t, c, n)


def path_node(t, c: Ctx, n: str) -> None:  # cke
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
    else:
        a = t
        _enum(c, a, n, "fillRule", ["nonzero", "evenodd"])
        _typed(c, a, n, "geometry", "string")
        if get(a, "viewBox") is not UNDEF:
            _number_list(c, get(a, "viewBox"), n + "/viewBox", 4, "expected number[4], got ")
    entity(t, c, n)
    reusable(t, c, n)
    size(t, c, n)
    graphics(t, c, n)
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    _unexpected_keys(c, t, n, ["type", "fillRule", "geometry", "viewBox", *ENTITY, "reusable", "width", "height",
                               "fill", "effect", *STROKE])
    _required_literal(c, t, n, "type", "path")


def polygon_node(t, c: Ctx, n: str) -> None:  # uke
    if _shape_head(t, c, n, "polygon", ["polygonCount", "cornerRadius"]):
        for name in ("polygonCount", "cornerRadius"):
            if get(t, name) is not UNDEF:
                number_or_var(get(t, name), c, n + "/" + name)
    entity(t, c, n)
    reusable(t, c, n)
    size(t, c, n)
    graphics(t, c, n)


def text_style(t, c: Ctx, n: str) -> None:  # Znt
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    a = t
    if get(a, "fontFamily") is not UNDEF:
        string_or_var(get(a, "fontFamily"), c, n + "/fontFamily")
    if get(a, "fontSize") is not UNDEF:
        number_or_var(get(a, "fontSize"), c, n + "/fontSize")
    if get(a, "fontWeight") is not UNDEF:
        string_or_var(get(a, "fontWeight"), c, n + "/fontWeight")
    if get(a, "letterSpacing") is not UNDEF:
        number_or_var(get(a, "letterSpacing"), c, n + "/letterSpacing")
    if get(a, "fontStyle") is not UNDEF:
        string_or_var(get(a, "fontStyle"), c, n + "/fontStyle")
    if get(a, "underline") is not UNDEF:
        bool_or_var(get(a, "underline"), c, n + "/underline")
    if get(a, "lineHeight") is not UNDEF:
        number_or_var(get(a, "lineHeight"), c, n + "/lineHeight")
    _enum(c, a, n, "textAlign", ["left", "center", "right", "justify"])
    _enum(c, a, n, "textAlignVertical", ["top", "middle", "bottom"])
    if get(a, "strikethrough") is not UNDEF:
        bool_or_var(get(a, "strikethrough"), c, n + "/strikethrough")
    _typed(c, a, n, "href", "string")


def text_content(t, c: Ctx, n: str) -> None:  # Jnt
    if isinstance(t, list):
        for i, item in enumerate(t):
            p = n + "/" + str(i)
            text_style(item, c, p)
            if not is_object(item):
                c.err(p, "expected object, got " + J(item))
                continue
            _unexpected_keys(c, item, p, ["content", *TEXT_STYLE])
            _typed(c, item, p, "content", "string")
        return
    s = c.trial()
    string_or_var(t, s, n)
    if s.errors:
        c.err(n, 'expected one of: string, "$variable", textStyle[], got ' + J(t))


def text_node(t, c: Ctx, n: str) -> None:  # dke
    if _shape_head_text(t, c, n):
        if get(t, "content") is not UNDEF:
            text_content(get(t, "content"), c, n + "/content")
        _enum(c, t, n, "textGrowth", ["auto", "fixed-width", "fixed-width-height"])
    entity(t, c, n)
    reusable(t, c, n)
    size(t, c, n)
    graphics(t, c, n)
    text_style(t, c, n)


def _shape_head_text(t, c: Ctx, n: str) -> bool:
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return False
    _unexpected_keys(c, t, n, ["type", "content", "textGrowth", *ENTITY, "reusable", "width", "height", "fill",
                               "effect", *STROKE, *TEXT_STYLE])
    _required_literal(c, t, n, "type", "text")
    return True


def note_node(t, c: Ctx, n: str) -> None:  # pke
    entity(t, c, n)
    size(t, c, n)
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    _unexpected_keys(c, t, n, ["type", "content", "color", *ENTITY, "width", "height"])
    _required_literal(c, t, n, "type", "note")
    if get(t, "content") is not UNDEF:
        text_content(get(t, "content"), c, n + "/content")
    if get(t, "color") is not UNDEF:
        color_or_var(get(t, "color"), c, n + "/color")


def icon_node(t, c: Ctx, n: str) -> None:  # hke
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
    else:
        _unexpected_keys(c, t, n, ["type", "library", "icon", "weight", "fill", *ENTITY, "reusable", "width",
                                   "height", "effect"])
        _required_literal(c, t, n, "type", "icon")
        for name, check in (("library", string_or_var), ("icon", string_or_var), ("weight", number_or_var)):
            if get(t, name) is not UNDEF:
                check(get(t, name), c, n + "/" + name)
        if get(t, "fill") is not UNDEF:
            fills(get(t, "fill"), c, n + "/fill")
    entity(t, c, n)
    reusable(t, c, n)
    size(t, c, n)
    has_effects(t, c, n)


def script_node(t, c: Ctx, n: str) -> None:  # fke
    entity(t, c, n)
    reusable(t, c, n)
    size(t, c, n)
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    _unexpected_keys(c, t, n, ["type", "clip", "scriptUri", "inputs", *ENTITY, "reusable", "width", "height"])
    _required_literal(c, t, n, "type", "script")
    if get(t, "clip") is not UNDEF:
        bool_or_var(get(t, "clip"), c, n + "/clip")
    _typed(c, t, n, "scriptUri", "string")
    inp = get(t, "inputs")
    if inp is not UNDEF:
        if not is_object(inp):
            c.err(n + "/inputs", "expected object, got " + J(inp))
        else:
            for k in keys(inp):
                v = get(inp, k)
                # Strings always pass (the plain-string branch accepts them); Pen falls back to the literal
                # when a `$name` input has no variable, so these are not recorded as bindings.
                if not isinstance(v, str) and typeof(v) not in ("number", "boolean"):
                    c.err(n + "/inputs/" + k, 'expected one of: string, number, boolean, "$variable", got ' + J(v))


def browser_node(t, c: Ctx, n: str) -> None:  # mke
    entity(t, c, n)
    size(t, c, n)
    has_effects(t, c, n)
    stroke(t, c, n)
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    _unexpected_keys(c, t, n, ["type", "url", "deviceId", "zoom", "scrollX", "scrollY", "cornerRadius", *ENTITY,
                               "width", "height", "effect", *STROKE])
    _required_literal(c, t, n, "type", "browser")
    _typed(c, t, n, "url", "string")
    _typed(c, t, n, "deviceId", "string")
    for name in ("zoom", "scrollX", "scrollY"):
        _typed(c, t, n, name, "number")
    _corner_radius(c, t, n)


def id_path(t, c: Ctx, n: str) -> None:  # Qnt
    if not isinstance(t, str) or not ID_PATH.search(t):
        c.err(n, "expected slash-separated path of IDs, got " + J(t))


def ref_node(t, c: Ctx, n: str) -> None:  # gke (refs accept any extra property)
    entity(t, c, n)
    reusable(t, c, n)
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    _required_literal(c, t, n, "type", "ref")
    if not c.partial and not has(t, "ref"):
        _missing(c, n + "/ref", t)
    elif get(t, "ref") is not UNDEF:
        r = get(t, "ref")
        if not isinstance(r, str) or not NO_SLASH.search(r):
            c.err(n + "/ref", "expected string without slashes, got " + J(r))
    if get(t, "variant") is not UNDEF:
        variant_map(get(t, "variant"), c, n + "/variant")
    d = get(t, "descendants")
    if d is not UNDEF:
        if not is_object(d):
            c.err(n + "/descendants", "expected object, got " + J(d))
        else:
            for k in keys(d):
                id_path(k, c, n + "/descendants/" + k)
                if not is_object(get(d, k)):
                    c.err(n + "/descendants/" + k, "expected object, got " + J(get(d, k)))


def frame_node(t, c: Ctx, n: str) -> None:  # yke
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
    else:
        a = t
        _unexpected_keys(c, a, n, ["type", "clip", "placeholder", "slot", "cornerRadius", *ENTITY, "width",
                                   "height", "fill", "effect", *STROKE, "reusable", "children", *LAYOUT])
        _required_literal(c, a, n, "type", "frame")
        if get(a, "clip") is not UNDEF:
            bool_or_var(get(a, "clip"), c, n + "/clip")
        _typed(c, a, n, "placeholder", "boolean")
        slot = get(a, "slot")
        if slot is not UNDEF:
            if isinstance(slot, bool):
                if slot is not False:
                    c.err(n + "/slot", "expected either false or string[], got " + J(slot))
            elif isinstance(slot, list):
                for i, x in enumerate(slot):
                    if not isinstance(x, str):
                        c.err(n + "/slot/" + str(i), "expected string, got " + J(x))
            else:
                c.err(n + "/slot", "expected either false or string[], got " + J(slot))
    rectangleish(t, c, n)
    reusable(t, c, n)
    children(t, c, n)
    layout(t, c, n)


def anchor_point(t, c: Ctx, n: str) -> None:  # I8e
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    _unexpected_keys(c, t, n, ["path", "anchor"])
    if not c.partial and not has(t, "path"):
        _missing(c, n + "/path", t)
    elif get(t, "path") is not UNDEF:
        id_path(get(t, "path"), c, n + "/path")
    if not c.partial and not has(t, "anchor"):
        _missing(c, n + "/anchor", t)
    elif get(t, "anchor") is not UNDEF:
        v = get(t, "anchor")
        anchors = ["center", "top", "left", "bottom", "right"]
        if not (isinstance(v, str) and v in anchors):
            c.err(n + "/anchor", one_of(anchors) + J(v))


def connection_node(t, c: Ctx, n: str) -> None:  # Hmn
    entity(t, c, n)
    stroke(t, c, n)
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    _unexpected_keys(c, t, n, ["type", "source", "target", *ENTITY, *STROKE])
    _required_literal(c, t, n, "type", "connection")
    for end in ("source", "target"):
        if not c.partial and not has(t, end):
            _missing(c, n + "/" + end, t)
        elif get(t, end) is not UNDEF:
            anchor_point(get(t, end), c, n + "/" + end)


NODE_CHECKS = {"frame": frame_node, "variants": variants_node, "group": group_node, "rectangle": rectangle_node,
               "ellipse": ellipse_node, "line": line_node, "path": path_node, "polygon": polygon_node,
               "text": text_node, "note": note_node, "icon": icon_node, "script": script_node,
               "browser": browser_node, "ref": ref_node}


def _union_text(types) -> str:
    return "{type: " + " | ".join(f'"{x}"' for x in types) + "}"


def node(t, c: Ctx, n: str) -> None:  # Umn
    if not is_object(t):
        c.err(n, "expected " + _union_text(NODE_TYPES) + ", got " + J(t))
        return
    check = NODE_CHECKS.get(get(t, "type")) if isinstance(get(t, "type"), str) else None
    if check is None:
        c.err(n + "/type", one_of(NODE_TYPES) + J(get(t, "type")))
    else:
        check(t, c, n)


def page(t, c: Ctx, n: str) -> None:  # eat
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    a = t
    _unexpected_keys(c, a, n, ["type", "id", "name", "children"])
    _required_literal(c, a, n, "type", "page")
    if not c.partial and not has(a, "id"):
        _missing(c, n + "/id", a)
    else:
        _typed(c, a, n, "id", "string")
    _typed(c, a, n, "name", "string")
    ch = get(a, "children")
    if ch is UNDEF:
        return
    if not isinstance(ch, list):
        c.err(n + "/children", "expected array, got " + J(ch))
        return
    for i, x in enumerate(ch):
        p = n + "/children/" + str(i)
        if not is_object(x):
            c.err(p, "expected " + _union_text(PAGE_CHILD_TYPES) + ", got " + J(x))
            continue
        kind = get(x, "type")
        check = connection_node if kind == "connection" else (NODE_CHECKS.get(kind) if isinstance(kind, str) else None)
        if check is None:
            c.err(p + "/type", one_of(PAGE_CHILD_TYPES) + J(kind))
        else:
            check(x, c, p)


# --- document -----------------------------------------------------------------------------------------------

VARIABLE_TYPES = {"boolean": (bool_or_var, 'expected one of: boolean, "$variable", object[], got '),
                  "color": (color_or_var, f'expected one of: {COLOR_TEXT}, "$variable", object[], got '),
                  "number": (number_or_var, 'expected one of: number, "$variable", object[], got '),
                  "string": (string_or_var, 'expected one of: string, "$variable", object[], got ')}


def _variable(c: Ctx, o, p: str) -> None:
    if not is_object(o):
        c.err(p, 'expected {type: "boolean" | "color" | "number" | "string"}, got ' + J(o))
        return
    kind = get(o, "type")
    if not (isinstance(kind, str) and kind in VARIABLE_TYPES):
        c.err(p + "/type", one_of(list(VARIABLE_TYPES)) + J(kind))
        return
    check, scalar_text = VARIABLE_TYPES[kind]
    _unexpected_keys(c, o, p, ["type", "value"])
    _required_literal(c, o, p, "type", kind)
    if not c.partial and not has(o, "value"):
        _missing(c, p + "/value", o)
        return
    v = get(o, "value")
    if v is UNDEF:
        return
    if isinstance(v, list):
        for i, item in enumerate(v):
            q = p + "/value/" + str(i)
            if not is_object(item):
                c.err(q, "expected object, got " + J(item))
                continue
            _unexpected_keys(c, item, q, ["value", "theme"])
            if not c.partial and not has(item, "value"):
                _missing(c, q + "/value", item)
            elif get(item, "value") is not UNDEF:
                check(get(item, "value"), c, q + "/value")
            if get(item, "theme") is not UNDEF:
                theme_map(get(item, "theme"), c, q + "/theme")
    else:
        s = c.trial()
        check(v, s, p + "/value")
        if s.errors:
            c.err(p + "/value", scalar_text + J(v))


def document(t, c: Ctx, n: str = "") -> None:  # $mn
    if not is_object(t):
        c.err(n, "expected object, got " + J(t))
        return
    a = t
    _unexpected_keys(c, a, n, ["version", "fileToken", "fonts", "themes", "imports", "variables", "children"])
    if not c.partial and not has(a, "version"):
        _missing(c, n + "/version", a)
    elif get(a, "version") is not UNDEF and get(a, "version") != DOCUMENT_VERSION:
        c.err(n + "/version", f'expected "{DOCUMENT_VERSION}", got ' + J(get(a, "version")))
    if get(a, "fileToken") is not UNDEF and typeof(get(a, "fileToken")) != "string":
        c.err(n + "/fileToken", f"expected string, got {typeof(get(a, 'fileToken'))} [redacted]")
    fonts = get(a, "fonts")
    if fonts is not UNDEF:
        if not isinstance(fonts, list):
            c.err(n + "/fonts", "expected array, got " + J(fonts))
        else:
            for i, f in enumerate(fonts):
                p = n + "/fonts/" + str(i)
                if not is_object(f):
                    c.err(p, "expected object, got " + J(f))
                    continue
                _unexpected_keys(c, f, p, ["name", "url", "style", "weight", "axes"])
                _typed(c, f, p, "name", "string")
                _typed(c, f, p, "url", "string")
                _enum(c, f, p, "style", ["normal", "italic"])
                w = get(f, "weight")
                if w is not UNDEF:
                    if isinstance(w, list):
                        _number_list(c, w, p + "/weight", 2, "expected either number or number[2], got ")
                    elif not is_number(w):
                        c.err(p + "/weight", "expected either number or number[2], got " + J(w))
                axes = get(f, "axes")
                if axes is not UNDEF:
                    if not isinstance(axes, list):
                        c.err(p + "/axes", "expected array, got " + J(axes))
                    else:
                        for j, ax in enumerate(axes):
                            q = p + "/axes/" + str(j)
                            if not is_object(ax):
                                c.err(q, "expected object, got " + J(ax))
                                continue
                            _unexpected_keys(c, ax, q, ["tag", "start", "end"])
                            _typed(c, ax, q, "tag", "string")
                            _typed(c, ax, q, "start", "number")
                            _typed(c, ax, q, "end", "number")
    themes = get(a, "themes")
    if themes is not UNDEF:
        if not is_object(themes):
            c.err(n + "/themes", "expected object, got " + J(themes))
        else:
            for k in keys(themes):
                if not NAME_KEY.search(k):
                    continue
                v = get(themes, k)
                if not isinstance(v, list):
                    c.err(n + "/themes/" + k, "expected array, got " + J(v))
                    continue
                if len(v) < 1:
                    c.err(n + "/themes/" + k, "expected at least 1 items, got " + J(len(v)))
                for i, x in enumerate(v):
                    if not isinstance(x, str):
                        c.err(n + "/themes/" + k + "/" + str(i), "expected string, got " + J(x))
    imports = get(a, "imports")
    if imports is not UNDEF:
        if not is_object(imports):
            c.err(n + "/imports", "expected object, got " + J(imports))
        else:
            for k in keys(imports):
                if not isinstance(get(imports, k), str):
                    c.err(n + "/imports/" + k, "expected string, got " + J(get(imports, k)))
    variables = get(a, "variables")
    if variables is not UNDEF:
        if not is_object(variables):
            c.err(n + "/variables", "expected object, got " + J(variables))
        else:
            for k in keys(variables):
                if NAME_KEY.search(k):
                    _variable(c, get(variables, k), n + "/variables/" + k)
    if not c.partial and not has(a, "children"):
        _missing(c, n + "/children", a)
    elif get(a, "children") is not UNDEF:
        ch = get(a, "children")
        if not isinstance(ch, list):
            c.err(n + "/children", "expected array, got " + J(ch))
        else:
            for i, x in enumerate(ch):
                page(x, c, n + "/children/" + str(i))


def validate(doc) -> Ctx:
    """Run Pen's document validator. Returns the context with `errors` and recorded `bindings`."""
    c = Ctx()
    document(doc, c, "")
    return c
