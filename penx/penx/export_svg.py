"""True pure-vector SVG 1.1/2.0 writer for `.pen` documents (roadmap M5).

Emits real SVG primitives (`<rect>`, `<ellipse>`, `<path>`, `<g>`, `<text>`, `<tspan>`,
`<defs>` with `<linearGradient>`, `<radialGradient>`, `<filter>`, `<clipPath>`, `<image>`)
using PenX's shared layout boxes (`penx.layout`) and vector stroke outline engine
(`penx.render.stroke`). Never uses `<foreignObject>`.
"""
from __future__ import annotations

import base64
import math
import mimetypes
from html import escape
from pathlib import Path

from . import fonts
from .paths import local_url_path, safe_href
from .render import html as H
from .render import mesh as mesh_mod
from .render import stroke as stroke_mod
from .render import svgpath


def _f(n: float) -> str:
    if abs(n) < 1e-6:
        return "0"
    s = f"{n:.3f}".rstrip("0").rstrip(".")
    return "0" if s == "-0" else s


def _split_hex_opacity(color: str) -> tuple[str, float]:
    """Split `#rrggbbaa` into `(#rrggbb, alpha)` for maximum SVG viewer compatibility."""
    if not isinstance(color, str):
        return "#000000", 1.0
    s = color.strip()
    if s.startswith("#") and len(s) == 9:
        try:
            a = int(s[7:9], 16) / 255.0
            return s[:7], round(a, 4)
        except ValueError:
            pass
    if s.startswith("#") and len(s) == 5:
        try:
            a = int(s[4] * 2, 16) / 255.0
            return f"#{s[1]*2}{s[2]*2}{s[3]*2}", round(a, 4)
        except ValueError:
            pass
    return s, 1.0


def _rounded_rect_path(x: float, y: float, w: float, h: float, radii: tuple[float, float, float, float]) -> str:
    tl, tr, br, bl = radii
    mr = min(w / 2.0, h / 2.0)
    tl, tr, br, bl = (max(0.0, min(r, mr)) for r in (tl, tr, br, bl))
    parts = [f"M{_f(x + tl)} {_f(y)}", f"H{_f(x + w - tr)}"]
    if tr > 0:
        parts.append(f"A{_f(tr)} {_f(tr)} 0 0 1 {_f(x + w)} {_f(y + tr)}")
    parts.append(f"V{_f(y + h - br)}")
    if br > 0:
        parts.append(f"A{_f(br)} {_f(br)} 0 0 1 {_f(x + w - br)} {_f(y + h)}")
    parts.append(f"H{_f(x + bl)}")
    if bl > 0:
        parts.append(f"A{_f(bl)} {_f(bl)} 0 0 1 {_f(x)} {_f(y + h - bl)}")
    parts.append(f"V{_f(y + tl)}")
    if tl > 0:
        parts.append(f"A{_f(tl)} {_f(tl)} 0 0 1 {_f(x + tl)} {_f(y)}")
    parts.append("Z")
    return "".join(parts)


def _node_box(n: H.PNode, boxes: dict | None) -> tuple[float, float, float, float]:
    """Return `(x, y, w, h)` in parent space from shared layout boxes or stored geometry."""
    b = boxes.get(H.layout_key(n)) if boxes else None
    if b is not None:
        return float(b["x"]), float(b["y"]), float(b["width"]), float(b["height"])
    w, h = H.local_size(n)
    return float(n.p.get("x") or 0.0), float(n.p.get("y") or 0.0), float(w), float(h)


def visual_outsets(roots: list[H.PNode]) -> tuple[float, float, float, float]:
    """Compute `(left, top, right, bottom)` extra visual margins needed for shadows, blurs, and outer strokes."""
    ol = ot = or_ = ob = 0.0

    def walk(n: H.PNode) -> None:
        nonlocal ol, ot, or_, ob
        if not n.p.get("enabled", True):
            return
        # Stroke outsets (PNode.p normalized keys: strokeFills, strokeWidth=[t,r,b,l], strokeAlignment)
        if n.p.get("strokeFills") and n.p.get("strokeWidth"):
            align = n.p.get("strokeAlignment") or "center"
            sw = n.p["strokeWidth"]
            t_max = max(float(v or 0.0) for v in sw) if isinstance(sw, (list, tuple)) else float(sw or 0.0)
            pad = t_max if align == "outside" else (t_max / 2.0 if align == "center" else 0.0)
            if pad > 0:
                ol, ot, or_, ob = max(ol, pad), max(ot, pad), max(or_, pad), max(ob, pad)
        # Effect outsets (PNode.p normalized keys: type=="drop", x, y, radius; type=="blur", radius)
        for eff in n.p.get("effects") or []:
            if not eff.get("enabled", True):
                continue
            et = eff.get("type")
            if et == "drop":
                ox = float(eff.get("x") or 0.0)
                oy = float(eff.get("y") or 0.0)
                blur = float(eff.get("radius") or 0.0)
                reach = blur * 2.0
                ol = max(ol, max(0.0, reach - ox))
                or_ = max(or_, max(0.0, reach + ox))
                ot = max(ot, max(0.0, reach - oy))
                ob = max(ob, max(0.0, reach + oy))
            elif et == "blur":
                b = float(eff.get("radius") or 0.0) * 2.0
                ol, ot, or_, ob = max(ol, b), max(ot, b), max(or_, b), max(ob, b)
        for c in n.children:
            walk(c)

    for r in roots:
        walk(r)
    return (math.ceil(ol), math.ceil(ot), math.ceil(or_), math.ceil(ob))


def _data_uri_for_image(url: str, doc_dir: Path | None) -> str:
    if not url:
        return ""
    if url.startswith("data:"):
        return url
    path = local_url_path(url, base=doc_dir)
    if path is not None and path.is_file():
        try:
            raw = path.read_bytes()
            mime, _ = mimetypes.guess_type(path.name)
            mime = mime or "image/png"
            return f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"
        except OSError:
            return ""
    return ""


class _SvgBuilder:
    def __init__(self, doc_dir: Path | None, boxes: dict | None, doc_fonts: list,
                 layer_ids: bool = False, layer_names: bool = True):
        self.doc_dir = doc_dir
        self.boxes = boxes
        self.doc_fonts = doc_fonts
        self.layer_ids = layer_ids
        self.layer_names = layer_names
        self.defs: list[str] = []
        self._seq = 0
        self._font_resolver = None

    def _uid(self, prefix: str) -> str:
        self._seq += 1
        return f"penx-{prefix}-{self._seq}"

    def _meta_attrs(self, n: H.PNode) -> str:
        parts = []
        if self.layer_ids and n.r.id:
            parts.append(f'data-pencil-id="{escape(n.r.id, quote=True)}"')
        name = n.p.get("name")
        if self.layer_names and name:
            parts.append(f'data-pencil-name="{escape(str(name), quote=True)}"')
        return (" " + " ".join(parts)) if parts else ""

    def _add_gradient(self, fill: dict) -> str:
        gid = self._uid("grad")
        gtype = fill.get("type") if fill.get("type") in ("linear", "radial", "angular") else (fill.get("gradientType") or "linear")
        stops = fill.get("stops") or []
        opacity = float(fill.get("opacityPercent", 100.0)) / 100.0
        stop_els = []
        for s in stops:
            col, a = _split_hex_opacity(s.get("color") or "#000000")
            sa = round(a * opacity, 4)
            pos = float(s.get("position") or 0.0) * 100.0
            op_attr = f' stop-opacity="{_f(sa)}"' if sa < 0.999 else ""
            stop_els.append(f'<stop offset="{_f(pos)}%" stop-color="{escape(col, quote=True)}"{op_attr}/>')
        inner = "".join(stop_els)
        if gtype == "radial":
            cx, cy = fill.get("center") or (0.5, 0.5)
            sz = fill.get("size") or (1.0, 1.0)
            r = max(float(sz[0]), float(sz[1])) / 2.0
            self.defs.append(
                f'<radialGradient id="{gid}" cx="{_f(cx * 100)}%" cy="{_f(cy * 100)}%" r="{_f(r * 100)}%">{inner}</radialGradient>'
            )
        else:
            deg = float(fill.get("rotation") or 0.0)
            rad = math.radians(deg - 90.0)
            dx, dy = math.cos(rad) * 0.5, math.sin(rad) * 0.5
            x1, y1, x2, y2 = (0.5 - dx) * 100, (0.5 - dy) * 100, (0.5 + dx) * 100, (0.5 + dy) * 100
            self.defs.append(
                f'<linearGradient id="{gid}" x1="{_f(x1)}%" y1="{_f(y1)}%" x2="{_f(x2)}%" y2="{_f(y2)}%">{inner}</linearGradient>'
            )
        return f"url(#{gid})"

    def _add_filter(self, effects: list[dict]) -> str | None:
        primitives: list[str] = []
        for eff in effects:
            if not eff.get("enabled", True):
                continue
            et = eff.get("type")
            if et == "drop":
                col, a = _split_hex_opacity(eff.get("color") or "#000000")
                dx = float(eff.get("x") or 0.0)
                dy = float(eff.get("y") or 0.0)
                std = float(eff.get("radius") or 0.0) / 2.0
                primitives.append(
                    f'<feDropShadow dx="{_f(dx)}" dy="{_f(dy)}" stdDeviation="{_f(std)}" '
                    f'flood-color="{escape(col, quote=True)}" flood-opacity="{_f(a)}"/>'
                )
            elif et == "blur":
                std = float(eff.get("radius") or 0.0) / 2.0
                primitives.append(f'<feGaussianBlur stdDeviation="{_f(std)}"/>')
        if not primitives:
            return None
        fid = self._uid("flt")
        self.defs.append(
            f'<filter id="{fid}" x="-50%" y="-50%" width="200%" height="200%">{"".join(primitives)}</filter>'
        )
        return f"url(#{fid})"

    def _add_clip_rect(self, w: float, h: float, radii: tuple[float, float, float, float]) -> str:
        cid = self._uid("clip")
        if any(r > 0 for r in radii):
            if len(set(radii)) == 1:
                shape = f'<rect x="0" y="0" width="{_f(w)}" height="{_f(h)}" rx="{_f(radii[0])}" ry="{_f(radii[0])}"/>'
            else:
                shape = f'<path d="{_rounded_rect_path(0, 0, w, h, radii)}"/>'
        else:
            shape = f'<rect x="0" y="0" width="{_f(w)}" height="{_f(h)}"/>'
        self.defs.append(f'<clipPath id="{cid}">{shape}</clipPath>')
        return f"url(#{cid})"

    def _shape_el(self, w: float, h: float, radii: tuple[float, float, float, float],
                  fill_attr: str, extra: str = "") -> str:
        if any(r > 0 for r in radii):
            if len(set(radii)) == 1:
                r = min(radii[0], w / 2.0, h / 2.0)
                return f'<rect x="0" y="0" width="{_f(w)}" height="{_f(h)}" rx="{_f(r)}" ry="{_f(r)}" {fill_attr}{extra}/>'
            return f'<path d="{_rounded_rect_path(0, 0, w, h, radii)}" {fill_attr}{extra}/>'
        return f'<rect x="0" y="0" width="{_f(w)}" height="{_f(h)}" {fill_attr}{extra}/>'

    def _emit_fills(self, n: H.PNode, w: float, h: float, radii: tuple[float, float, float, float],
                    shape_path: str | None = None, is_ellipse: bool = False,
                    path_tf: str = "", fill_rule: str = "") -> list[str]:
        els: list[str] = []
        extra_shape = path_tf + fill_rule
        for fill in n.p.get("fills") or []:
            if not fill.get("enabled", True):
                continue
            ft = fill.get("type")
            op = float(fill.get("opacity") if fill.get("opacity") is not None else 1.0)
            bm = H.BLEND.get(fill.get("blendMode") or "normal")
            style_bits = []
            if bm and bm != "normal":
                style_bits.append(f"mix-blend-mode:{bm}")
            style_attr = f' style="{";".join(style_bits)}"' if style_bits else ""

            if ft == "color":
                col, a = _split_hex_opacity(fill.get("color") or "#000000")
                fa = round(a * op, 4)
                fattr = f'fill="{escape(col, quote=True)}"' + (f' fill-opacity="{_f(fa)}"' if fa < 0.999 else "")
                els.append(self._draw_primitive(w, h, radii, fattr, style_attr + extra_shape, shape_path, is_ellipse))
            elif ft in ("linear", "radial", "angular", "gradient"):
                ref = self._add_gradient(fill)
                fattr = f'fill="{ref}"'
                els.append(self._draw_primitive(w, h, radii, fattr, style_attr + extra_shape, shape_path, is_ellipse))
            elif ft == "image":
                uri = _data_uri_for_image(fill.get("url") or "", self.doc_dir)
                if not uri:
                    continue
                clip_id = self._add_clip_for_shape(w, h, radii, shape_path, is_ellipse, path_tf=path_tf)
                mode = fill.get("mode") or "cover"
                par = "none" if mode == "stretch" else ("xMidYMid meet" if mode == "contain" else "xMidYMid slice")
                img_op = float(fill.get("opacityPercent", 100.0)) / 100.0
                op_attr = f' opacity="{_f(img_op)}"' if img_op < 0.999 else ""
                tf = fill.get("transform")
                tf_attr = ""
                if isinstance(tf, (list, tuple)) and len(tf) == 6:
                    a, b, c, d, tx, ty = (float(v) for v in tf)
                    tf_attr = f' transform="matrix({_f(a)} {_f(b)} {_f(c)} {_f(d)} {_f(tx * w)} {_f(ty * h)})"'
                els.append(
                    f'<g clip-path="{clip_id}"{style_attr}><image href="{escape(uri, quote=True)}" '
                    f'x="0" y="0" width="{_f(w)}" height="{_f(h)}" preserveAspectRatio="{par}"{op_attr}{tf_attr}/></g>'
                )
            elif ft == "mesh_gradient":
                uri = mesh_mod.mesh_gradient_data_uri(fill, max(16, int(round(w))), max(16, int(round(h))))
                if uri:
                    clip_id = self._add_clip_for_shape(w, h, radii, shape_path, is_ellipse, path_tf=path_tf)
                    op_attr = f' opacity="{_f(op)}"' if op < 0.999 else ""
                    els.append(
                        f'<g clip-path="{clip_id}"{style_attr}><image href="{uri}" x="0" y="0" '
                        f'width="{_f(w)}" height="{_f(h)}" preserveAspectRatio="none"{op_attr}/></g>'
                    )
        return els

    def _add_clip_for_shape(self, w: float, h: float, radii: tuple[float, float, float, float],
                            shape_path: str | None, is_ellipse: bool, path_tf: str = "") -> str:
        if shape_path:
            cid = self._uid("clip")
            self.defs.append(f'<clipPath id="{cid}"><path d="{escape(shape_path, quote=True)}"{path_tf}/></clipPath>')
            return f"url(#{cid})"
        if is_ellipse:
            cid = self._uid("clip")
            self.defs.append(
                f'<clipPath id="{cid}"><ellipse cx="{_f(w/2)}" cy="{_f(h/2)}" rx="{_f(w/2)}" ry="{_f(h/2)}"/></clipPath>'
            )
            return f"url(#{cid})"
        return self._add_clip_rect(w, h, radii)

    def _draw_primitive(self, w: float, h: float, radii: tuple[float, float, float, float],
                        fill_attr: str, extra: str, shape_path: str | None, is_ellipse: bool) -> str:
        if shape_path:
            return f'<path d="{escape(shape_path, quote=True)}" {fill_attr}{extra}/>'
        if is_ellipse:
            return f'<ellipse cx="{_f(w/2)}" cy="{_f(h/2)}" rx="{_f(w/2)}" ry="{_f(h/2)}" {fill_attr}{extra}/>'
        return self._shape_el(w, h, radii, fill_attr, extra)

    def _emit_stroke(self, n: H.PNode, w: float, h: float, radii: tuple[float, float, float, float],
                     shape_path: str | None = None, is_ellipse: bool = False,
                     path_mat: tuple[float, float, float, float] = (1.0, 1.0, 0.0, 0.0),
                     path_tf: str = "") -> list[str]:
        sfills = n.p.get("strokeFills")
        sw_list = n.p.get("strokeWidth")
        if not sfills or not sw_list:
            return []
        sfill = next((f for f in sfills if f.get("enabled", True)), None)
        if not sfill:
            return []
        if sfill.get("type") in ("linear", "radial", "angular", "gradient"):
            paint = self._add_gradient(sfill)
            s_op = 1.0
        elif sfill.get("type") == "color":
            paint, a = _split_hex_opacity(sfill.get("color") or "#000000")
            s_op = round(a, 4)
        else:
            return []

        align = n.p.get("strokeAlignment") or "center"
        cap = str(n.p.get("lineCap") or "butt")
        join = str(n.p.get("lineJoin") or "miter")
        dash = n.p.get("lineDash") or []
        t_top, t_right, t_bottom, t_left = (float(v or 0.0) for v in sw_list)
        if max(t_top, t_right, t_bottom, t_left) <= 0:
            return []

        op_attr = f' fill-opacity="{_f(s_op)}"' if s_op < 0.999 else ""
        sop_attr = f' stroke-opacity="{_f(s_op)}"' if s_op < 0.999 else ""
        dash_attr = f' stroke-dasharray="{" ".join(_f(float(d)) for d in dash)}"' if dash else ""

        # Vector path stroke -> outline path via M3 stroke_to_outline!
        if shape_path:
            sw = t_top
            sx, sy, tx, ty = path_mat
            outlined = stroke_mod.stroke_to_outline(
                shape_path, sw, align=align, cap=cap, join=join, dash=dash or None,
                sx=sx, sy=sy, tx=tx, ty=ty,
            )
            if outlined:
                return [f'<path d="{escape(outlined, quote=True)}" fill="{escape(paint, quote=True)}"{op_attr}/>']
            return [
                f'<path d="{escape(shape_path, quote=True)}"{path_tf} fill="none" stroke="{escape(paint, quote=True)}" '
                f'stroke-width="{_f(sw)}" stroke-linecap="{escape(cap, quote=True)}" '
                f'stroke-linejoin="{escape(join, quote=True)}"{sop_attr}{dash_attr}/>'
            ]

        if is_ellipse:
            sw = t_top
            dr = -sw / 2.0 if align == "inside" else (sw / 2.0 if align == "outside" else 0.0)
            rx, ry = max(0.0, w / 2.0 + dr), max(0.0, h / 2.0 + dr)
            return [
                f'<ellipse cx="{_f(w/2)}" cy="{_f(h/2)}" rx="{_f(rx)}" ry="{_f(ry)}" fill="none" '
                f'stroke="{escape(paint, quote=True)}" stroke-width="{_f(sw)}"{sop_attr}{dash_attr}/>'
            ]

        # Uniform box stroke
        if t_top == t_right == t_bottom == t_left:
            sw = t_top
            delta = sw / 2.0 if align == "inside" else (-sw / 2.0 if align == "outside" else 0.0)
            rw, rh = max(0.0, w - 2 * delta), max(0.0, h - 2 * delta)
            adj_r = tuple(max(0.0, r - delta) for r in radii)
            if any(r > 0 for r in adj_r):
                d = _rounded_rect_path(delta, delta, rw, rh, adj_r)
                return [f'<path d="{d}" fill="none" stroke="{escape(paint, quote=True)}" stroke-width="{_f(sw)}"{sop_attr}{dash_attr}/>']
            return [
                f'<rect x="{_f(delta)}" y="{_f(delta)}" width="{_f(rw)}" height="{_f(rh)}" fill="none" '
                f'stroke="{escape(paint, quote=True)}" stroke-width="{_f(sw)}"{sop_attr}{dash_attr}/>'
            ]

        # Per-side box borders
        out = []
        if t_top > 0:
            out.append(f'<rect x="0" y="0" width="{_f(w)}" height="{_f(t_top)}" fill="{escape(paint, quote=True)}"{op_attr}/>')
        if t_bottom > 0:
            out.append(f'<rect x="0" y="{_f(h - t_bottom)}" width="{_f(w)}" height="{_f(t_bottom)}" fill="{escape(paint, quote=True)}"{op_attr}/>')
        if t_left > 0:
            out.append(f'<rect x="0" y="0" width="{_f(t_left)}" height="{_f(h)}" fill="{escape(paint, quote=True)}"{op_attr}/>')
        if t_right > 0:
            out.append(f'<rect x="{_f(w - t_right)}" y="0" width="{_f(t_right)}" height="{_f(h)}" fill="{escape(paint, quote=True)}"{op_attr}/>')
        return out

    def _emit_text(self, n: H.PNode, w: float, h: float) -> list[str]:
        p = n.p
        fsize = float(p.get("fontSize") or 16.0)
        ffam = p.get("fontFamily") or "Inter"
        fweight = H.font_weight(p.get("fontWeight"))
        fstyle = p.get("fontStyle") or "normal"
        lspace = float(p.get("letterSpacing") or 0.0)
        lh = p.get("lineHeight")
        line_h = float(lh) * fsize if isinstance(lh, (int, float)) and lh > 0 else fsize * 1.21
        talign = p.get("textAlign") or "left"
        anchor = {"left": "start", "center": "middle", "right": "end"}.get(talign, "start")
        tx = 0.0 if anchor == "start" else (w / 2.0 if anchor == "middle" else w)

        fills = [f for f in (p.get("fills") or []) if f.get("enabled", True)]
        if fills and fills[0].get("type") in ("linear", "radial", "angular", "gradient"):
            fill_paint = self._add_gradient(fills[0])
            fill_op = 1.0
        elif fills and fills[0].get("type") == "color":
            fill_paint, a = _split_hex_opacity(fills[0].get("color") or "#000000")
            fill_op = round(a, 4)
        else:
            fill_paint, fill_op = "#000000", 1.0

        decos = []
        if p.get("underline"):
            decos.append("underline")
        if p.get("strikethrough"):
            decos.append("line-through")
        deco_attr = f' text-decoration="{" ".join(decos)}"' if decos else ""
        op_attr = f' fill-opacity="{_f(fill_op)}"' if fill_op < 0.999 else ""
        ls_attr = f' letter-spacing="{_f(lspace)}"' if abs(lspace) > 1e-4 else ""
        fam_str = f"{fonts.css_family(ffam)}, system-ui, sans-serif"

        base_attrs = (
            f'font-family="{escape(fam_str, quote=True)}" font-size="{_f(fsize)}" '
            f'font-weight="{fweight}" font-style="{escape(fstyle, quote=True)}" '
            f'text-anchor="{anchor}" fill="{escape(fill_paint, quote=True)}"{op_attr}{ls_attr}{deco_attr}'
        )

        # Styled runs support
        runs = p.get("runs")
        if isinstance(runs, list) and runs:
            tspans = []
            y = fsize * 0.85
            for idx, run in enumerate(runs):
                rtxt = str(run.get("content") or "")
                rattrs = []
                if run.get("fontFamily"):
                    rattrs.append(f'font-family="{escape(fonts.css_family(run["fontFamily"]), quote=True)}"')
                if run.get("fontSize") is not None:
                    rattrs.append(f'font-size="{_f(float(run["fontSize"]))}"')
                if run.get("fontWeight") is not None:
                    rattrs.append(f'font-weight="{H.font_weight(run["fontWeight"])}"')
                if run.get("fontStyle"):
                    rattrs.append(f'font-style="{escape(str(run["fontStyle"]), quote=True)}"')
                rfills = run.get("fills") or []
                if rfills and rfills[0].get("type") == "color":
                    rc, ra = _split_hex_opacity(rfills[0].get("color") or "#000000")
                    rattrs.append(f'fill="{escape(rc, quote=True)}"')
                    if ra < 0.999:
                        rattrs.append(f'fill-opacity="{_f(ra)}"')
                rdecos = []
                if run.get("underline"):
                    rdecos.append("underline")
                if run.get("strikethrough"):
                    rdecos.append("line-through")
                if rdecos:
                    rattrs.append(f'text-decoration="{" ".join(rdecos)}"')
                ra_str = (" " + " ".join(rattrs)) if rattrs else ""
                lines = rtxt.split("\n")
                for li, line in enumerate(lines):
                    if li > 0:
                        y += line_h
                        tspans.append(f'<tspan x="{_f(tx)}" y="{_f(y)}"{ra_str}>{escape(line)}</tspan>')
                    elif idx == 0:
                        tspans.append(f'<tspan x="{_f(tx)}" y="{_f(y)}"{ra_str}>{escape(line)}</tspan>')
                    else:
                        tspans.append(f'<tspan{ra_str}>{escape(line)}</tspan>')
            text_el = f'<text {base_attrs}>{"".join(tspans)}</text>'
        else:
            content = str(p.get("content") or "")
            growth = p.get("textGrowth")
            if growth in ("fixed-width", "fixed-width-height") and w > 0:
                from .layout import FontResolver, wrap_text_lines  # noqa: PLC0415

                if self._font_resolver is None:
                    self._font_resolver = FontResolver(self.doc_fonts, base=self.doc_dir)
                raw_lines = wrap_text_lines(
                    content, ffam, fsize, fweight, fstyle == "italic", lspace, w, self._font_resolver,
                )
            else:
                raw_lines = content.replace("\r\n", "\n").split("\n")
            total_h = len(raw_lines) * line_h
            valign = p.get("textAlignVertical") or "top"
            y_offset = 0.0
            if growth == "fixed-width-height" and h > total_h:
                if valign == "middle":
                    y_offset = (h - total_h) / 2.0
                elif valign == "bottom":
                    y_offset = h - total_h
            tspans = []
            for i, line in enumerate(raw_lines):
                y = y_offset + i * line_h + fsize * 0.85
                tspans.append(f'<tspan x="{_f(tx)}" y="{_f(y)}">{escape(line)}</tspan>')
            text_el = f'<text {base_attrs}>{"".join(tspans)}</text>'

        href = safe_href(p.get("href"))
        if href:
            return [f'<a href="{escape(href, quote=True)}">{text_el}</a>']
        return [text_el]

    def _emit_icon(self, n: H.PNode, w: float, h: float) -> list[str]:
        p = n.p
        fam = str(p.get("iconFontFamily") or "")
        name = str(p.get("iconFontName") or "")
        table = H.ICONS["sets"].get(H.ICONS["families"].get(fam, ""), {})
        fills = [f for f in (p.get("fills") or []) if f.get("enabled", True)]
        if fills and fills[-1].get("type") == "color":
            col, a = _split_hex_opacity(fills[-1].get("color") or "#000000")
            op_attr = f' fill-opacity="{_f(a)}"' if a < 0.999 else ""
        else:
            col, op_attr = "#000000", ""
        if not fam or not name or name not in table:
            return []
        cp = table[name]
        weight = int(p.get("iconFontWeight") or 200)
        glyph_d = H._icon_glyph_outline(fam, cp, weight, max(1.0, w), max(1.0, h)) if cp is not None else None
        if glyph_d:
            return [f'<path d="{escape(glyph_d, quote=True)}" fill="{escape(col, quote=True)}"{op_attr}/>']
        glyph = chr(cp) if cp is not None else name
        size = min(w, h) if min(w, h) > 0 else max(w, h, 1.0)
        return [
            f'<text x="{_f(max(1.0, w)/2)}" y="{_f(max(1.0, h)/2)}" text-anchor="middle" dominant-baseline="central" '
            f'font-family="{escape(fam, quote=True)}" font-size="{_f(size)}" font-weight="{weight}" '
            f'fill="{escape(col, quote=True)}"{op_attr}>{escape(glyph)}</text>'
        ]

    def emit_node(self, n: H.PNode, ox: float = 0.0, oy: float = 0.0) -> str:
        if not n.p.get("enabled", True):
            return ""
        if n.kind in ("note", "prompt", "context", "script"):
            return ""
        x, y, w, h = _node_box(n, self.boxes)
        px, py = x + ox, y + oy
        p = n.p
        transforms = []
        if abs(px) > 1e-6 or abs(py) > 1e-6:
            transforms.append(f"translate({_f(px)} {_f(py)})")
        rot_rad = float(p.get("rotation") or 0.0)
        if abs(rot_rad) > 1e-5:
            transforms.append(f"rotate({_f(math.degrees(rot_rad))})")
        fx = -1 if p.get("flipX") else 1
        fy = -1 if p.get("flipY") else 1
        if fx != 1 or fy != 1:
            transforms.append(f"scale({fx} {fy})")

        attrs = [self._meta_attrs(n).strip()]
        if transforms:
            attrs.append(f'transform="{" ".join(transforms)}"')
        op = float(p.get("opacity") if p.get("opacity") is not None else 1.0)
        if op < 0.999:
            attrs.append(f'opacity="{_f(op)}"')
        bm = H.BLEND.get(p.get("blendMode") or "normal")
        if bm and bm != "normal":
            attrs.append(f'style="mix-blend-mode:{bm}"')
        flt = self._add_filter(p.get("effects") or [])
        if flt:
            attrs.append(f'filter="{flt}"')
        attr_str = " ".join(a for a in attrs if a)
        open_g = f"<g {attr_str}>" if attr_str else "<g>"

        radii = tuple(float(r) for r in (p.get("cornerRadius") or (0, 0, 0, 0)))
        body: list[str] = []

        if n.kind == "text":
            body.extend(self._emit_text(n, w, h))
        elif n.kind in ("icon", "icon_font"):
            body.extend(self._emit_icon(n, w, h))
        elif n.kind == "ellipse":
            is_full = H.plain_ellipse(p)
            arc = None if is_full else H.ellipse_path(p, w, h)
            body.extend(self._emit_fills(n, w, h, radii, shape_path=arc, is_ellipse=is_full))
            body.extend(self._emit_stroke(n, w, h, radii, shape_path=arc, is_ellipse=is_full))
        elif n.kind == "polygon":
            d = H.polygon_path(p, w, h)
            body.extend(self._emit_fills(n, w, h, radii, shape_path=d))
            body.extend(self._emit_stroke(n, w, h, radii, shape_path=d))
        elif n.kind == "line":
            d = f"M0 0 L{_f(w)} {_f(h)}"
            body.extend(self._emit_stroke(n, w, h, radii, shape_path=d))
        elif n.kind == "path":
            d = str(p.get("pathData") or "")
            if d.strip():
                vb = p.get("pathViewBox")
                try:
                    box = (vb[0], vb[1], vb[0] + vb[2], vb[1] + vb[3]) if isinstance(vb, list) and len(vb) == 4 \
                        else svgpath.bounds(d)
                except svgpath.PathError:
                    box = None
                sx, sy, tx, ty = 1.0, 1.0, 0.0, 0.0
                path_tf = ""
                if box is not None:
                    bw, bh = box[2] - box[0], box[3] - box[1]
                    sx = max(1.0, w) / bw if bw > 1e-9 else 1.0
                    sy = max(1.0, h) / bh if bh > 1e-9 else 1.0
                    tx, ty = -box[0] * sx, -box[1] * sy
                    if abs(sx - 1.0) > 1e-6 or abs(sy - 1.0) > 1e-6 or abs(tx) > 1e-6 or abs(ty) > 1e-6:
                        path_tf = f' transform="matrix({_f(sx)} 0 0 {_f(sy)} {_f(tx)} {_f(ty)})"'
                frule = ' fill-rule="evenodd"' if p.get("fillRule") == "evenodd" else ""
                body.extend(self._emit_fills(n, w, h, radii, shape_path=d, path_tf=path_tf, fill_rule=frule))
                body.extend(self._emit_stroke(
                    n, w, h, radii, shape_path=d, path_mat=(sx, sy, tx, ty), path_tf=path_tf,
                ))
        elif n.kind in ("frame", "rectangle", "group"):
            if n.kind != "group":
                body.extend(self._emit_fills(n, w, h, radii))
            child_els = [self.emit_node(c) for c in n.children]
            child_els = [c for c in child_els if c]
            if child_els:
                if n.kind == "frame" and p.get("clip"):
                    clip_id = self._add_clip_rect(w, h, radii)
                    body.append(f'<g clip-path="{clip_id}">{"".join(child_els)}</g>')
                else:
                    body.extend(child_els)
            if n.kind != "group":
                body.extend(self._emit_stroke(n, w, h, radii))

        return f'{open_g}{"".join(body)}</g>'


def render_svg(roots: list[H.PNode], boxes: dict | None, doc_dir: Path | None = None,
               doc_fonts: list | None = None, *, layer_ids: bool = False, layer_names: bool = True) -> bytes:
    """Render one or more top-level `PNode`s to a pure vector SVG document (zero `<foreignObject>`)."""
    enabled = [n for n in roots if n.p.get("enabled", True)]
    if not enabled:
        return b'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" viewBox="0 0 1 1"></svg>\n'

    # Bounding box across all enabled roots
    min_x = min_y = float("inf")
    max_x = max_y = float("-inf")
    for n in enabled:
        b = boxes.get(H.layout_key(n)) if boxes else None
        if b is not None and b.get("local"):
            lx0, ly0, lx1, ly1 = (float(v) for v in b["local"])
        else:
            x, y, w, h = _node_box(n, boxes)
            lx0, ly0, lx1, ly1 = x, y, x + w, y + h
        min_x, min_y = min(min_x, lx0), min(min_y, ly0)
        max_x, max_y = max(max_x, lx1), max(max_y, ly1)

    pad_l, pad_t, pad_r, pad_b = visual_outsets(enabled)
    vb_w = max(1.0, (max_x - min_x) + pad_l + pad_r)
    vb_h = max(1.0, (max_y - min_y) + pad_t + pad_b)

    builder = _SvgBuilder(doc_dir, boxes, doc_fonts or [], layer_ids=layer_ids, layer_names=layer_names)
    body = "".join(builder.emit_node(n, ox=-min_x + pad_l, oy=-min_y + pad_t) for n in enabled)

    # Optional embedded @font-face declarations
    if doc_fonts:
        css = fonts.style_face_css(fonts.grouped(doc_fonts), lambda u: _data_uri_for_image(u, doc_dir))
        if css:
            builder.defs.insert(0, f"<style>{escape(css)}</style>")

    defs_str = f"<defs>{''.join(builder.defs)}</defs>" if builder.defs else ""
    w_int, h_int = max(1, math.ceil(vb_w)), max(1, math.ceil(vb_h))
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{w_int}" height="{h_int}" '
        f'viewBox="0 0 {_f(vb_w)} {_f(vb_h)}">{defs_str}{body}</svg>\n'
    )
    return svg.encode("utf-8")


__all__ = ["render_svg", "visual_outsets"]
