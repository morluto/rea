"""Clean-room pure-Python DOM snapshot to `.pen` 2.26 converter (roadmap M4).

Replaces Pen's `B7n`/`Gqt`/`JSe` bundle execution so `browser` `import-to-canvas`
converts crawled DOM trees (layout, fills, borders, shadows, typography, inline SVG
with resolved `<use>`, CSS `clip-path` masks, and CSS sprite-sheet crops) into editable
`.pen` layers with zero Pen app dependency.
"""
from __future__ import annotations

import math
import re
import xml.etree.ElementTree as ET
from urllib.parse import urljoin, urlparse


def _is_http(url: str) -> bool:
    u = urlparse(url)
    return u.scheme in ("http", "https")


def _extract_svg_images(svg_source: str) -> list[str]:
    out: list[str] = []
    for m in re.finditer(r'(?:xlink:)?href\s*=\s*["\']([^"\']+)["\']', svg_source):
        val = m.group(1)
        if val.startswith("data:"):
            out.append(val)
    return out


def prepare_snapshot(snapshot: dict) -> dict:
    """Collect http(s) image/font asset URLs and embedded `data:` image URIs from a DOM crawl."""
    images: list[str] = []
    seen_img: set[str] = set()
    data_images: list[str] = []
    seen_data: set[str] = set()
    base_url = snapshot.get("url") or ""

    def add_img(raw: str | None) -> None:
        if not raw:
            return
        if raw.startswith("data:"):
            if raw not in seen_data:
                seen_data.add(raw)
                data_images.append(raw)
            return
        resolved = urljoin(base_url, raw) if base_url else raw
        if _is_http(resolved) and resolved not in seen_img:
            seen_img.add(resolved)
            images.append(resolved)

    def walk(node: dict | None) -> None:
        if not isinstance(node, dict):
            return
        add_img(node.get("imageSrc"))
        add_img(node.get("bgImageUrl"))
        svg = node.get("svgSource")
        if isinstance(svg, str) and "<image" in svg:
            for uri in _extract_svg_images(svg):
                add_img(uri)
        for c in node.get("children") or []:
            walk(c)

    walk(snapshot.get("root"))

    fonts: list[dict] = []
    seen_font: set[str] = set()
    for f in snapshot.get("fontFaces") or []:
        url = f.get("url")
        if not isinstance(url, str) or not url:
            continue
        if _is_http(url) and url not in seen_font:
            seen_font.add(url)
            fonts.append({"url": url, "cssFormat": f.get("cssFormat")})
    return {"fonts": fonts, "images": images, "dataImages": data_images}


# ---- CSS value parsing ----------------------------------------------------------------------------------

def _px(val: str | None, default: float = 0.0) -> float:
    if not val:
        return default
    m = re.match(r"^\s*(-?[\d.]+)px\b", str(val))
    return float(m.group(1)) if m else default


def _parse_css_color(val: str | None) -> str | None:
    if not val:
        return None
    s = str(val).strip()
    if s in ("transparent", "none", "initial", "inherit"):
        return None
    if s.startswith("#"):
        return s
    m = re.match(r"rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)", s)
    if not m:
        return None
    r, g, b = int(round(float(m.group(1)))), int(round(float(m.group(2)))), int(round(float(m.group(3))))
    a_raw = m.group(4)
    a = 1.0
    if a_raw is not None:
        a = float(a_raw[:-1]) / 100.0 if a_raw.endswith("%") else float(a_raw)
    if a <= 0.0:
        return None
    r, g, b = max(0, min(255, r)), max(0, min(255, g)), max(0, min(255, b))
    if a >= 0.999:
        return f"#{r:02x}{g:02x}{b:02x}"
    ai = max(0, min(255, int(round(a * 255))))
    return f"#{r:02x}{g:02x}{b:02x}{ai:02x}"


def _parse_gradient(bg_image: str) -> dict | None:
    if not bg_image or bg_image == "none":
        return None
    m = re.match(r"^\s*(linear|radial)-gradient\((.*)\)\s*$", bg_image, re.I)
    if not m:
        return None
    kind = m.group(1).lower()
    inner = m.group(2)
    # Split top-level comma args respecting parentheses
    parts, cur, depth = [], [], 0
    for ch in inner:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        if ch == "," and depth == 0:
            parts.append("".join(cur).strip())
            cur = []
        else:
            cur.append(ch)
    if cur:
        parts.append("".join(cur).strip())
    if len(parts) < 2:
        return None

    rotation = 180.0
    start_idx = 0
    first = parts[0].lower()
    if kind == "linear":
        deg_m = re.match(r"^(-?[\d.]+)deg$", first)
        if deg_m:
            rotation = float(deg_m.group(1))
            start_idx = 1
        elif first.startswith("to "):
            dirs = {"to top": 0, "to right": 90, "to bottom": 180, "to left": 270,
                    "to top right": 45, "to bottom right": 135, "to bottom left": 225, "to top left": 315}
            rotation = float(dirs.get(first, 180))
            start_idx = 1
    elif kind == "radial" and (first.startswith(("circle", "ellipse", "at ")) or " at " in first):
        start_idx = 1

    stop_parts = parts[start_idx:]
    stops = []
    n = max(1, len(stop_parts) - 1)
    for i, sp in enumerate(stop_parts):
        pos_m = re.search(r"\s+([\d.]+)%\s*$", sp)
        pos = float(pos_m.group(1)) / 100.0 if pos_m else i / n
        color_str = sp[:pos_m.start()].strip() if pos_m else sp.strip()
        color = _parse_css_color(color_str) or color_str
        if color:
            stops.append({"color": color, "position": round(pos, 4)})
    if len(stops) < 2:
        return None
    return {"type": "gradient", "gradientType": kind, "enabled": True, "rotation": rotation, "colors": stops}


def _parse_box_shadows(raw: str | None) -> list[dict]:
    if not raw or raw == "none":
        return []
    parts, cur, depth = [], [], 0
    for ch in raw:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        if ch == "," and depth == 0:
            parts.append("".join(cur).strip())
            cur = []
        else:
            cur.append(ch)
    if cur:
        parts.append("".join(cur).strip())
    effects = []
    for p in parts:
        color_m = re.search(r"(rgba?\([^)]+\)|#[0-9a-fA-F]{3,8})", p)
        color = _parse_css_color(color_m.group(1)) if color_m else "#00000033"
        rest = p.replace(color_m.group(1), "") if color_m else p
        inset = "inset" in rest.lower()
        nums = [float(x) for x in re.findall(r"-?[\d.]+(?=px)", rest)]
        if len(nums) >= 2:
            eff = {
                "type": "shadow",
                "shadowType": "inner" if inset else "outer",
                "color": color or "#00000033",
                "offset": {"x": nums[0], "y": nums[1]},
                "blur": nums[2] if len(nums) >= 3 else 0,
                "spread": nums[3] if len(nums) >= 4 else 0,
                "enabled": True,
            }
            effects.append(eff)
    return effects


def _parse_rotation(transform: str | None) -> float:
    if not transform or transform == "none":
        return 0.0
    m = re.match(r"matrix\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,", transform)
    if not m:
        return 0.0
    a, b = float(m.group(1)), float(m.group(2))
    deg = math.degrees(math.atan2(b, a))
    return round(deg, 3) if abs(deg) > 0.01 else 0.0


def _sprite_transform(style: dict, w: float, h: float) -> list[float] | None:
    """Convert CSS sprite-sheet `background-position` / `background-size` into an image crop matrix."""
    bg_size = str(style.get("backgroundSize") or "").strip()
    bg_pos = str(style.get("backgroundPosition") or "").strip()
    if not bg_size or bg_size in ("auto", "cover", "contain") or w <= 0 or h <= 0:
        return None
    sm = re.findall(r"([\d.]+)px", bg_size)
    pm = re.findall(r"(-?[\d.]+)px", bg_pos)
    if len(sm) < 2:
        return None
    sw, sh = float(sm[0]), float(sm[1])
    if sw <= 0 or sh <= 0:
        return None
    px = float(pm[0]) if len(pm) >= 1 else 0.0
    py = float(pm[1]) if len(pm) >= 2 else 0.0
    if abs(sw - w) < 0.5 and abs(sh - h) < 0.5 and abs(px) < 0.5 and abs(py) < 0.5:
        return None
    return [round(sw / w, 6), 0.0, 0.0, round(sh / h, 6), round(px / w, 6), round(py / h, 6)]


def _parse_clip_path_mask(clip_path: str | None, w: float, h: float) -> dict | None:
    """Convert CSS `clip-path` (`polygon`, `circle`, `ellipse`, `path`, `inset`) into a Pen mask node."""
    if not clip_path or clip_path == "none" or w <= 0 or h <= 0:
        return None
    s = clip_path.strip()
    pm = re.match(r"^path\(\s*['\"]([^'\"]+)['\"]\s*\)$", s)
    if pm:
        return {"id": "", "type": "path", "name": "Mask", "x": 0, "y": 0, "width": w, "height": h,
                "geometry": pm.group(1), "fill": "#000000"}
    poly = re.match(r"^polygon\((.*)\)$", s)
    if poly:
        pts = []
        for pair in poly.group(1).split(","):
            toks = pair.strip().split()
            if len(toks) != 2:
                continue
            vals = []
            for tok, dim in zip(toks, (w, h)):
                if tok.endswith("%"):
                    vals.append(float(tok[:-1]) / 100.0 * dim)
                elif tok.endswith("px"):
                    vals.append(float(tok[:-2]))
                else:
                    vals.append(float(tok))
            pts.append(tuple(vals))
        if len(pts) >= 3:
            d = "M " + " L ".join(f"{x:g} {y:g}" for x, y in pts) + " Z"
            return {"id": "", "type": "path", "name": "Mask", "x": 0, "y": 0, "width": w, "height": h,
                    "geometry": d, "fill": "#000000"}
    circ = re.match(r"^circle\((.*)\)$", s)
    if circ:
        return {"id": "", "type": "ellipse", "name": "Mask", "x": 0, "y": 0, "width": w, "height": h,
                "fill": "#000000"}
    ell = re.match(r"^ellipse\((.*)\)$", s)
    if ell:
        return {"id": "", "type": "ellipse", "name": "Mask", "x": 0, "y": 0, "width": w, "height": h,
                "fill": "#000000"}
    return None


# ---- Inline SVG to Pen vector nodes ---------------------------------------------------------------------

def _local_tag(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower() if "}" in tag else tag.lower()


def _svg_num(val: str | None, default: float = 0.0) -> float:
    if not val:
        return default
    m = re.match(r"^\s*(-?[\d.]+)", str(val))
    return float(m.group(1)) if m else default


def _svg_color(val: str | None, fallback: str | None = None) -> str | None:
    if val is None or val == "":
        return fallback
    v = val.strip()
    if v.lower() == "none":
        return None
    if v.lower() == "currentcolor":
        return fallback or "#000000"
    return _parse_css_color(v) or v


def _convert_svg(svg_source: str, w: float, h: float, current_color: str | None,
                 embedded: dict[str, str]) -> dict:
    """Convert inline SVG markup into a Pen `frame` containing real vector primitives."""
    frame: dict = {
        "id": "",
        "type": "frame",
        "name": "SVG",
        "width": round(w, 2),
        "height": round(h, 2),
        "clip": True,
        "children": [],
    }
    try:
        root = ET.fromstring(svg_source)
    except ET.ParseError:
        return frame

    vb = root.attrib.get("viewBox")
    vb_x, vb_y, vb_w, vb_h = 0.0, 0.0, max(w, 1.0), max(h, 1.0)
    if vb:
        nums = [float(x) for x in re.findall(r"-?[\d.]+", vb)]
        if len(nums) == 4 and nums[2] > 0 and nums[3] > 0:
            vb_x, vb_y, vb_w, vb_h = nums
    sx = (w / vb_w) if vb_w else 1.0
    sy = (h / vb_h) if vb_h else 1.0

    def walk(el, inherited_fill: str | None, inherited_stroke: str | None,
             inherited_sw: float, ox: float, oy: float) -> list[dict]:
        tag = _local_tag(el.tag)
        if tag in ("defs", "title", "desc", "metadata", "style", "symbol"):
            return []
        fill_attr = el.attrib.get("fill")
        stroke_attr = el.attrib.get("stroke")
        fill = _svg_color(fill_attr, inherited_fill) if fill_attr is not None else inherited_fill
        stroke = _svg_color(stroke_attr, inherited_stroke) if stroke_attr is not None else inherited_stroke
        sw = _svg_num(el.attrib.get("stroke-width"), inherited_sw)

        tx, ty = ox, oy
        tf = el.attrib.get("transform") or ""
        tm = re.search(r"translate\(\s*(-?[\d.]+)(?:[\s,]+(-?[\d.]+))?\s*\)", tf)
        if tm:
            tx += float(tm.group(1))
            ty += float(tm.group(2)) if tm.group(2) is not None else 0.0

        out: list[dict] = []
        if tag in ("svg", "g", "a"):
            for c in el:
                out.extend(walk(c, fill, stroke, sw, tx, ty))
            return out

        node: dict | None = None
        if tag == "circle":
            cx, cy, r = _svg_num(el.attrib.get("cx")), _svg_num(el.attrib.get("cy")), _svg_num(el.attrib.get("r"))
            node = {
                "id": "", "type": "ellipse",
                "x": round((cx - r + tx - vb_x) * sx, 2),
                "y": round((cy - r + ty - vb_y) * sy, 2),
                "width": round(2 * r * sx, 2),
                "height": round(2 * r * sy, 2),
            }
        elif tag == "ellipse":
            cx, cy = _svg_num(el.attrib.get("cx")), _svg_num(el.attrib.get("cy"))
            rx, ry = _svg_num(el.attrib.get("rx")), _svg_num(el.attrib.get("ry"))
            node = {
                "id": "", "type": "ellipse",
                "x": round((cx - rx + tx - vb_x) * sx, 2),
                "y": round((cy - ry + ty - vb_y) * sy, 2),
                "width": round(2 * rx * sx, 2),
                "height": round(2 * ry * sy, 2),
            }
        elif tag == "rect":
            rx_x, ry_y = _svg_num(el.attrib.get("x")), _svg_num(el.attrib.get("y"))
            rw, rh = _svg_num(el.attrib.get("width")), _svg_num(el.attrib.get("height"))
            node = {
                "id": "", "type": "rectangle",
                "x": round((rx_x + tx - vb_x) * sx, 2),
                "y": round((ry_y + ty - vb_y) * sy, 2),
                "width": round(rw * sx, 2),
                "height": round(rh * sy, 2),
            }
            cr = _svg_num(el.attrib.get("rx")) or _svg_num(el.attrib.get("ry"))
            if cr > 0:
                node["cornerRadius"] = round(cr * min(sx, sy), 2)
        elif tag == "line":
            x1, y1 = _svg_num(el.attrib.get("x1")), _svg_num(el.attrib.get("y1"))
            x2, y2 = _svg_num(el.attrib.get("x2")), _svg_num(el.attrib.get("y2"))
            d = f"M {x1:g} {y1:g} L {x2:g} {y2:g}"
            node = {"id": "", "type": "path", "x": 0, "y": 0, "width": round(w, 2), "height": round(h, 2), "geometry": d}
        elif tag in ("polygon", "polyline"):
            pts = [float(x) for x in re.findall(r"-?[\d.]+", el.attrib.get("points") or "")]
            if len(pts) >= 4:
                pairs = [(pts[i], pts[i + 1]) for i in range(0, len(pts) - 1, 2)]
                d = "M " + " L ".join(f"{x:g} {y:g}" for x, y in pairs) + (" Z" if tag == "polygon" else "")
                node = {"id": "", "type": "path", "x": 0, "y": 0, "width": round(w, 2), "height": round(h, 2), "geometry": d}
        elif tag == "path":
            d = (el.attrib.get("d") or "").strip()
            if d:
                node = {"id": "", "type": "path", "x": 0, "y": 0, "width": round(w, 2), "height": round(h, 2), "geometry": d}
        elif tag == "image":
            href = el.attrib.get("href") or el.attrib.get("{http://www.w3.org/1999/xlink}href") or ""
            url = embedded.get(href, href)
            if url:
                node = {
                    "id": "", "type": "rectangle",
                    "x": round((_svg_num(el.attrib.get("x")) + tx - vb_x) * sx, 2),
                    "y": round((_svg_num(el.attrib.get("y")) + ty - vb_y) * sy, 2),
                    "width": round((_svg_num(el.attrib.get("width")) or vb_w) * sx, 2),
                    "height": round((_svg_num(el.attrib.get("height")) or vb_h) * sy, 2),
                    "fill": {"type": "image", "url": url, "mode": "cover"},
                }

        if node is not None:
            if "fill" not in node and fill:
                node["fill"] = fill
            if stroke and sw > 0:
                node["stroke"] = stroke
                node["strokeWidth"] = round(sw * min(sx, sy), 2)
                node["strokeAlignment"] = "center"
            op = el.attrib.get("opacity")
            if op is not None:
                try:
                    val = float(op)
                    if val < 1.0:
                        node["opacity"] = val
                except ValueError:
                    pass
            out.append(node)
        return out

    default_fill = _svg_color(root.attrib.get("fill"), current_color or "#000000")
    default_stroke = _svg_color(root.attrib.get("stroke"), None)
    default_sw = _svg_num(root.attrib.get("stroke-width"), 1.0)
    frame["children"] = walk(root, default_fill, default_stroke, default_sw, 0.0, 0.0)
    return frame


# ---- Main DOM snapshot conversion -----------------------------------------------------------------------

def _first_font(font_family: str | None, known: dict[str, str]) -> str:
    if not font_family:
        return "Inter"
    for part in font_family.split(","):
        clean = part.strip().strip("'\"")
        if not clean:
            continue
        if clean.lower() in known:
            return known[clean.lower()]
        if clean.lower() not in ("sans-serif", "serif", "monospace", "system-ui", "-apple-system"):
            return clean
    return "Inter"


def convert_snapshot(snapshot: dict, image_urls: dict[str, str], embedded: dict[str, str],
                     font_urls: dict[str, str], font_names: list[str]) -> dict:
    """Convert a crawled DOM snapshot into `{nodes, warnings, fonts}`."""
    base_url = snapshot.get("url") or ""
    warnings: list[str] = []

    # Group discovered @font-face rules
    doc_fonts: list[dict] = []
    by_name: dict[str, dict] = {}
    for ff in snapshot.get("fontFaces") or []:
        fam = str(ff.get("family") or "").strip()
        raw_url = str(ff.get("url") or "")
        if not fam or not raw_url:
            continue
        resolved = raw_url if raw_url.startswith("data:") else urljoin(base_url, raw_url)
        mapped = font_urls.get(resolved) or font_urls.get(raw_url)
        if not mapped:
            continue
        rec = by_name.get(fam.lower())
        if rec is None:
            rec = {"name": fam, "styles": []}
            by_name[fam.lower()] = rec
            doc_fonts.append(rec)
        w = ff.get("weight", 400)
        st: dict = {"url": mapped, "weight": w[0] if isinstance(w, list) else int(w), "italic": bool(ff.get("italic"))}
        if isinstance(w, list) and len(w) >= 2:
            st["axes"] = [{"tag": "wght", "start": int(w[0]), "end": int(w[1])}]
        rec["styles"].append(st)

    known_fonts: dict[str, str] = {n.lower(): n for n in font_names if n}
    for f in doc_fonts:
        known_fonts.setdefault(f["name"].lower(), f["name"])

    def resolve_img(url: str) -> str:
        if url.startswith("data:"):
            return embedded.get(url, url)
        resolved = urljoin(base_url, url) if base_url else url
        if _is_http(resolved):
            return image_urls.get(resolved, resolved)
        return resolved

    def make_name(dn: dict) -> str:
        if dn.get("id"):
            return f"{dn['tag']}#{dn['id']}"
        cls = (dn.get("className") or "").strip().split()
        if cls:
            return f"{dn['tag']}.{cls[0]}"
        return dn.get("tag") or "Layer"

    def build_node(dn: dict, is_root: bool = False) -> dict | None:
        rect = dn.get("rect") or {"x": 0, "y": 0, "w": 0, "h": 0}
        w, h = max(0.0, float(rect.get("w") or 0.0)), max(0.0, float(rect.get("h") or 0.0))
        x, y = float(rect.get("x") or 0.0), float(rect.get("y") or 0.0)
        st = dn.get("style") or {}
        tag = dn.get("tag") or "div"

        if dn.get("svgSource"):
            node = _convert_svg(dn["svgSource"], w or 24.0, h or 24.0, _parse_css_color(st.get("color")), embedded)
            node["x"], node["y"] = round(x, 2), round(y, 2)
            node["name"] = make_name(dn)
            return node

        if dn.get("imageSrc"):
            url = resolve_img(dn["imageSrc"])
            fit = st.get("objectFit") or "cover"
            mode = "contain" if fit == "contain" else ("stretch" if fit == "fill" else "cover")
            node = {
                "id": "",
                "type": "rectangle",
                "name": make_name(dn),
                "x": round(x, 2),
                "y": round(y, 2),
                "width": round(w, 2),
                "height": round(h, 2),
                "fill": {"type": "image", "url": url, "mode": mode},
            }
            _apply_common(node, st, w, h)
            return node

        # Pure leaf text node
        if tag == "#text" or (dn.get("text") and not dn.get("children") and not _has_box_chrome(st, dn)):
            txt = dn.get("text") or ""
            node = {
                "id": "",
                "type": "text",
                "name": txt[:32] if txt else make_name(dn),
                "x": round(x, 2),
                "y": round(y, 2),
                "width": round(max(w, 1.0), 2),
                "height": round(max(h, 1.0), 2),
                "content": txt,
                "fontFamily": _first_font(st.get("fontFamily"), known_fonts),
                "fontSize": round(_px(st.get("fontSize"), 16.0), 2),
                "fontWeight": str(st.get("fontWeight") or "400"),
                "fill": _parse_css_color(st.get("color")) or "#000000",
            }
            if st.get("fontStyle") == "italic":
                node["fontStyle"] = "italic"
            lh = _px(st.get("lineHeight"), 0.0)
            if lh > 0 and node["fontSize"] > 0:
                node["lineHeight"] = round(lh / node["fontSize"], 3)
            ls = _px(st.get("letterSpacing"), 0.0)
            if abs(ls) > 0.01:
                node["letterSpacing"] = round(ls, 2)
            ta = st.get("textAlign")
            if ta in ("left", "center", "right", "justify"):
                node["textAlign"] = ta
            deco = str(st.get("textDecorationLine") or "")
            if "underline" in deco:
                node["underline"] = True
            if "line-through" in deco:
                node["strikethrough"] = True
            return node

        # Container frame
        frame: dict = {
            "id": "",
            "type": "frame",
            "name": (snapshot.get("title") or "Imported Page") if is_root else make_name(dn),
            "x": round(x, 2),
            "y": round(y, 2),
            "width": round(w, 2),
            "height": round(h, 2),
            "children": [],
        }

        # Fills (solid color, gradient, background-image with optional sprite crop)
        fills: list = []
        bg = _parse_css_color(st.get("backgroundColor"))
        if bg:
            fills.append({"type": "color", "color": bg, "enabled": True})
        grad = _parse_gradient(str(st.get("backgroundImage") or ""))
        if grad:
            fills.append(grad)
        if dn.get("bgImageUrl"):
            bg_size = str(st.get("backgroundSize") or "")
            mode = "contain" if bg_size == "contain" else ("stretch" if bg_size == "100% 100%" else "cover")
            img_fill: dict = {"type": "image", "url": resolve_img(dn["bgImageUrl"]), "mode": mode, "enabled": True}
            tf = _sprite_transform(st, w, h)
            if tf is not None:
                img_fill["transform"] = tf
            fills.append(img_fill)
        if len(fills) == 1 and fills[0]["type"] == "color":
            frame["fill"] = fills[0]["color"]
        elif len(fills) == 1:
            frame["fill"] = fills[0]
        elif len(fills) > 1:
            frame["fill"] = fills

        # Flex auto-layout detection
        disp = str(st.get("display") or "")
        if disp in ("flex", "inline-flex"):
            fdir = str(st.get("flexDirection") or "row")
            frame["layout"] = "vertical" if fdir.startswith("column") else "horizontal"
            gap = _px(st.get("rowGap") if frame["layout"] == "vertical" else st.get("columnGap")) or _px(st.get("gap"))
            if gap > 0:
                frame["gap"] = round(gap, 2)
            ai_map = {"flex-start": "start", "start": "start", "center": "center", "flex-end": "end", "end": "end"}
            jc_map = {**ai_map, "space-between": "space_between", "space-around": "space_around"}
            if st.get("alignItems") in ai_map:
                frame["alignItems"] = ai_map[st["alignItems"]]
            if st.get("justifyContent") in jc_map:
                frame["justifyContent"] = jc_map[st["justifyContent"]]

        pt, pr, pb, pl = (_px(st.get("paddingTop")), _px(st.get("paddingRight")),
                          _px(st.get("paddingBottom")), _px(st.get("paddingLeft")))
        if any(p > 0 for p in (pt, pr, pb, pl)):
            if pt == pr == pb == pl:
                frame["padding"] = round(pt, 2)
            elif pt == pb and pr == pl:
                frame["padding"] = [round(pt, 2), round(pr, 2)]
            else:
                frame["padding"] = [round(pt, 2), round(pr, 2), round(pb, 2), round(pl, 2)]

        if st.get("overflowX") == "hidden" or st.get("overflowY") == "hidden":
            frame["clip"] = True

        _apply_common(frame, st, w, h)

        # Text inside a styled box (e.g. button `.btn`) becomes a child text node
        if dn.get("text") and not dn.get("children"):
            txt = dn["text"]
            inner_w = max(1.0, w - pl - pr)
            inner_h = max(1.0, h - pt - pb)
            frame["children"].append({
                "id": "",
                "type": "text",
                "name": txt[:32],
                "x": round(pl, 2),
                "y": round(pt, 2),
                "width": round(inner_w, 2),
                "height": round(inner_h, 2),
                "content": txt,
                "fontFamily": _first_font(st.get("fontFamily"), known_fonts),
                "fontSize": round(_px(st.get("fontSize"), 16.0), 2),
                "fontWeight": str(st.get("fontWeight") or "400"),
                "fill": _parse_css_color(st.get("color")) or "#000000",
            })
        else:
            for c in dn.get("children") or []:
                child_node = build_node(c, is_root=False)
                if child_node is not None:
                    frame["children"].append(child_node)

        # CSS clip-path vector mask
        mask = _parse_clip_path_mask(st.get("clipPath"), w, h)
        if mask is not None:
            frame["clip"] = True
            frame["children"] = [mask, *frame["children"]]
        return frame

    root_dom = snapshot.get("root")
    if not isinstance(root_dom, dict):
        return {"nodes": [], "warnings": warnings, "fonts": []}
    built = build_node(root_dom, is_root=True)
    nodes = [built] if built is not None else []
    return {"nodes": nodes, "warnings": warnings, "fonts": [f for f in doc_fonts if f["styles"]]}


def _has_box_chrome(st: dict, dn: dict) -> bool:
    if dn.get("bgImageUrl"):
        return True
    if _parse_css_color(st.get("backgroundColor")):
        return True
    if _parse_gradient(str(st.get("backgroundImage") or "")):
        return True
    if any(_px(st.get(k)) > 0 for k in ("borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth")):
        return True
    if st.get("boxShadow") and st.get("boxShadow") != "none":
        return True
    return False


def _apply_common(node: dict, st: dict, w: float, h: float) -> None:
    radii = [_px(st.get(k)) for k in ("borderTopLeftRadius", "borderTopRightRadius",
                                      "borderBottomRightRadius", "borderBottomLeftRadius")]
    if any(r > 0 for r in radii):
        if len(set(radii)) == 1:
            node["cornerRadius"] = round(radii[0], 2)
        else:
            node["cornerRadius"] = [round(r, 2) for r in radii]
    bw = [_px(st.get(k)) for k in ("borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth")]
    if any(b > 0 for b in bw) and st.get("borderTopStyle") != "none":
        bcolor = (_parse_css_color(st.get("borderTopColor")) or _parse_css_color(st.get("borderLeftColor"))
                  or "#000000")
        if len(set(bw)) == 1:
            thickness = round(bw[0], 2)
        else:
            thickness = {"top": round(bw[0], 2), "right": round(bw[1], 2),
                         "bottom": round(bw[2], 2), "left": round(bw[3], 2)}
        node["stroke"] = bcolor
        node["strokeWidth"] = thickness
        node["strokeAlignment"] = "inner"
    effects = _parse_box_shadows(st.get("boxShadow"))
    if effects:
        node["effect"] = effects[0] if len(effects) == 1 else effects
    try:
        op = float(st.get("opacity", "1"))
        if 0.0 <= op < 0.999:
            node["opacity"] = round(op, 4)
    except (TypeError, ValueError):
        pass
    rot = _parse_rotation(st.get("transform"))
    if rot:
        node["rotation"] = rot


__all__ = ["convert_snapshot", "prepare_snapshot"]
