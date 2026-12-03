"""Pure-Python HTML/CSS and HTML/Tailwind serializer and formatter (roadmap M4).

Replaces Pen's `PenFormatter` (`PenCode` + bundled Prettier) so PenX exports clean,
deterministic `html-css` and `html-tailwind` files without any Pen installation or browser.
"""
from __future__ import annotations

import re
from html import escape

from . import fonts
from .font_catalog import google_fonts_url

VOID_HTML = frozenset(("area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param",
                       "source", "track", "wbr"))
SVG_VOID = frozenset(("path", "circle", "ellipse", "rect", "line", "polygon", "polyline", "stop", "use"))

_FLEX_ALIGN = {
    "flex-start": "items-start",
    "center": "items-center",
    "flex-end": "items-end",
    "stretch": "items-stretch",
    "baseline": "items-baseline",
}
_JUSTIFY = {
    "flex-start": "justify-start",
    "center": "justify-center",
    "flex-end": "justify-end",
    "space-between": "justify-between",
    "space-around": "justify-around",
    "space-evenly": "justify-evenly",
}
_DISPLAY = {
    "flex": "flex",
    "inline-flex": "inline-flex",
    "grid": "grid",
    "inline-grid": "inline-grid",
    "block": "block",
    "inline-block": "inline-block",
    "inline": "inline",
    "none": "hidden",
}
_FONT_WEIGHT = {
    "100": "font-thin",
    "200": "font-extralight",
    "300": "font-light",
    "400": "font-normal",
    "500": "font-medium",
    "600": "font-semibold",
    "700": "font-bold",
    "800": "font-extrabold",
    "900": "font-black",
}
_TEXT_ALIGN = {
    "left": "text-left",
    "center": "text-center",
    "right": "text-right",
    "justify": "text-justify",
}
_WHITESPACE = {
    "nowrap": "whitespace-nowrap",
    "pre": "whitespace-pre",
    "pre-wrap": "whitespace-pre-wrap",
    "pre-line": "whitespace-pre-line",
    "normal": "whitespace-normal",
}
_OVERFLOW = {
    "hidden": "overflow-hidden",
    "visible": "overflow-visible",
    "auto": "overflow-auto",
    "scroll": "overflow-scroll",
    "clip": "overflow-clip",
}
_ZERO_RE = re.compile(r"^0(?:px|em|rem|%)?$")


def _tw_val(v: str) -> str:
    """Escape whitespace inside a Tailwind arbitrary bracket value `[...]`."""
    return re.sub(r"\s+", "_", v.strip())


def _is_zero(v: str) -> bool:
    return bool(_ZERO_RE.match(v.strip()))


def _tw_size(prefix: str, val: str) -> str | None:
    s = val.strip()
    if s == "100%":
        return f"{prefix}-full"
    if s == "fit-content":
        return f"{prefix}-fit"
    if s == "auto":
        return f"{prefix}-auto"
    if _is_zero(s):
        return f"{prefix}-0"
    if re.match(r"^-?[\d.]+(?:px|%|em|rem|vw|vh)$", s):
        return f"{prefix}-[{s}]"
    return None


def _tw_inset(side: str, val: str) -> str | None:
    s = val.strip()
    if _is_zero(s):
        return f"{side}-0"
    if s == "auto":
        return f"{side}-auto"
    if re.match(r"^-?[\d.]+(?:px|%|em|rem)$", s):
        return f"{side}-[{s}]"
    return None


def _tw_padding(val: str) -> list[str] | None:
    parts = val.strip().split()
    if not parts or not all(re.match(r"^-?[\d.]+(?:px|%|em|rem)$", p) for p in parts):
        return None
    if len(parts) == 1:
        return ["p-0" if _is_zero(parts[0]) else f"p-[{parts[0]}]"]
    if len(parts) == 2:
        py = "py-0" if _is_zero(parts[0]) else f"py-[{parts[0]}]"
        px = "px-0" if _is_zero(parts[1]) else f"px-[{parts[1]}]"
        return [py, px]
    if len(parts) == 4:
        names = ("pt", "pr", "pb", "pl")
        return [f"{n}-0" if _is_zero(p) else f"{n}-[{p}]" for n, p in zip(names, parts)]
    return None


def _tw_color(prefix: str, val: str) -> str | None:
    s = val.strip()
    if s == "transparent":
        return f"{prefix}-transparent"
    if re.match(r"^#[0-9a-fA-F]{3,8}$", s):
        return f"{prefix}-[{s}]"
    if s.startswith(("rgb(", "rgba(", "hsl(", "hsla(")):
        return f"{prefix}-[{_tw_val(s)}]"
    return None


def _tw_border_radius(val: str) -> str | None:
    s = val.strip()
    if s in ("50%", "9999px"):
        return "rounded-full"
    if _is_zero(s):
        return "rounded-none"
    parts = s.split()
    if len(parts) == 1 and re.match(r"^[\d.]+(?:px|%|em|rem)$", parts[0]):
        return f"rounded-[{parts[0]}]"
    if len(parts) in (2, 4) and all(re.match(r"^[\d.]+(?:px|%|em|rem)$", p) for p in parts):
        return f"rounded-[{'_'.join(parts)}]"
    return None


_CAMEL_RE = re.compile(r"[A-Z]")


def _kebab(prop: str) -> str:
    if prop.startswith("--"):
        return prop
    return _CAMEL_RE.sub(lambda m: "-" + m.group(0).lower(), prop)


def style_to_tailwind(style: dict[str, str]) -> tuple[list[str], dict[str, str]]:
    """Convert an inline CSS dict (camelCase or kebab-case) into `(tailwind_classes, remaining_inline_style)`."""
    classes: list[str] = []
    rest: dict[str, str] = {}
    for raw_k, raw in style.items():
        if raw is None:
            continue
        k = _kebab(raw_k)
        v = str(raw).strip()
        if k == "box-sizing" and v == "border-box":
            classes.append("box-border")
        elif k == "position" and v in ("relative", "absolute", "fixed", "sticky", "static"):
            classes.append(v)
        elif k == "display" and v in _DISPLAY:
            classes.append(_DISPLAY[v])
        elif k == "flex-direction":
            if v == "row":
                classes.append("flex-row")
            elif v == "column":
                classes.append("flex-col")
            elif v == "row-reverse":
                classes.append("flex-row-reverse")
            elif v == "column-reverse":
                classes.append("flex-col-reverse")
            else:
                rest[k] = v
        elif k == "flex-wrap" and v in ("wrap", "nowrap", "wrap-reverse"):
            classes.append(f"flex-{v}")
        elif k == "flex-shrink" and v in ("0", "1"):
            classes.append("shrink-0" if v == "0" else "shrink")
        elif k == "flex-grow" and v in ("0", "1"):
            classes.append("grow-0" if v == "0" else "grow")
        elif k == "flex" and v in ("1 1 0%", "1 0 0%", "1"):
            classes.append("flex-1")
        elif k == "align-items" and v in _FLEX_ALIGN:
            classes.append(_FLEX_ALIGN[v])
        elif k == "justify-content" and v in _JUSTIFY:
            classes.append(_JUSTIFY[v])
        elif k == "overflow" and v in _OVERFLOW:
            classes.append(_OVERFLOW[v])
        elif k == "width":
            tw = _tw_size("w", v)
            classes.append(tw) if tw else rest.__setitem__(k, v)
        elif k == "height":
            tw = _tw_size("h", v)
            classes.append(tw) if tw else rest.__setitem__(k, v)
        elif k == "min-width":
            tw = _tw_size("min-w", v)
            classes.append(tw) if tw else rest.__setitem__(k, v)
        elif k == "max-width":
            tw = _tw_size("max-w", v)
            classes.append(tw) if tw else rest.__setitem__(k, v)
        elif k == "min-height":
            tw = _tw_size("min-h", v)
            classes.append(tw) if tw else rest.__setitem__(k, v)
        elif k == "max-height":
            tw = _tw_size("max-h", v)
            classes.append(tw) if tw else rest.__setitem__(k, v)
        elif k in ("left", "top", "right", "bottom"):
            tw = _tw_inset(k, v)
            classes.append(tw) if tw else rest.__setitem__(k, v)
        elif k == "gap":
            if _is_zero(v):
                classes.append("gap-0")
            elif re.match(r"^[\d.]+(?:px|em|rem|%)$", v):
                classes.append(f"gap-[{v}]")
            else:
                rest[k] = v
        elif k == "padding":
            tws = _tw_padding(v)
            classes.extend(tws) if tws else rest.__setitem__(k, v)
        elif k == "z-index":
            if re.match(r"^-?\d+$", v):
                classes.append(f"z-{v}" if v in ("0", "10", "20", "30", "40", "50") else f"z-[{v}]")
            else:
                rest[k] = v
        elif k == "background-color":
            tw = _tw_color("bg", v)
            classes.append(tw) if tw else rest.__setitem__(k, v)
        elif k == "color":
            tw = _tw_color("text", v)
            classes.append(tw) if tw else rest.__setitem__(k, v)
        elif k == "border-radius":
            tw = _tw_border_radius(v)
            classes.append(tw) if tw else rest.__setitem__(k, v)
        elif k == "border-style" and v in ("solid", "dashed", "dotted", "double", "none"):
            classes.append(f"border-{v}")
        elif k == "border-color":
            tw = _tw_color("border", v)
            classes.append(tw) if tw else rest.__setitem__(k, v)
        elif k == "border-width":
            parts = v.split()
            if len(parts) == 1 and re.match(r"^[\d.]+px$", parts[0]):
                classes.append("border" if parts[0] == "1px" else f"border-[{parts[0]}]")
            elif len(parts) == 4 and all(re.match(r"^[\d.]+px$", p) for p in parts):
                for side, p in zip(("border-t", "border-r", "border-b", "border-l"), parts):
                    if not _is_zero(p):
                        classes.append(side if p == "1px" else f"{side}-[{p}]")
            else:
                rest[k] = v
        elif k == "font-size":
            if re.match(r"^[\d.]+(?:px|rem|em)$", v):
                classes.append(f"text-[{v}]")
            else:
                rest[k] = v
        elif k == "font-weight":
            if v in _FONT_WEIGHT:
                classes.append(_FONT_WEIGHT[v])
            elif re.match(r"^\d+$", v):
                classes.append(f"font-[{v}]")
            else:
                rest[k] = v
        elif k == "font-style":
            if v == "italic":
                classes.append("italic")
            elif v == "normal":
                classes.append("not-italic")
            else:
                rest[k] = v
        elif k == "line-height":
            if re.match(r"^[\d.]+(?:px|em|rem|%)?$", v):
                classes.append(f"leading-[{v}]")
            else:
                rest[k] = v
        elif k == "letter-spacing":
            if _is_zero(v):
                classes.append("tracking-normal")
            elif re.match(r"^-?[\d.]+(?:px|em|rem)$", v):
                classes.append(f"tracking-[{v}]")
            else:
                rest[k] = v
        elif k == "text-align" and v in _TEXT_ALIGN:
            classes.append(_TEXT_ALIGN[v])
        elif k == "white-space" and v in _WHITESPACE:
            classes.append(_WHITESPACE[v])
        elif k == "text-decoration":
            if v == "underline":
                classes.append("underline")
            elif v == "line-through":
                classes.append("line-through")
            elif v == "none":
                classes.append("no-underline")
            else:
                rest[k] = v
        elif k == "opacity":
            if re.match(r"^[\d.]+$", v):
                classes.append(f"opacity-[{v}]")
            else:
                rest[k] = v
        elif k == "background-size" and v in ("cover", "contain", "auto"):
            classes.append(f"bg-{v}")
        elif k == "background-position" and v == "center":
            classes.append("bg-center")
        elif k == "background-repeat" and v in ("no-repeat", "repeat", "repeat-x", "repeat-y"):
            classes.append(f"bg-{v}")
        elif k == "mix-blend-mode" and re.match(r"^[a-z-]+$", v):
            classes.append(f"mix-blend-{v}")
        else:
            rest[k] = v
    return classes, rest


def _attr_str(name: str, value: str) -> str:
    """Format an HTML/SVG attribute with minimal escaping (matching Prettier's single-quote fallback)."""
    escaped = value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    if '"' in escaped and "'" not in escaped:
        return f"{name}='{escaped}'"
    return f'{name}="{escaped.replace(chr(34), "&quot;")}"'


def _format_style(style: dict[str, str], *, sort_keys: bool = True) -> str:
    kebab = {_kebab(k): v for k, v in style.items() if v is not None}
    items = sorted(kebab.items()) if sort_keys else list(kebab.items())
    return "; ".join(f"{k}: {v}" for k, v in items)


def _escape_text(text: str) -> str:
    return escape(str(text), quote=False).replace("\r\n", "\n").replace("\n", "<br />")


def _emit_node(node: dict, indent: int, tailwind: bool, in_svg: bool = False) -> str:
    tag = node["tag"]
    now_svg = in_svg or tag == "svg"
    attrs: list[tuple[str, str]] = []
    raw_attrs = node.get("attributes") or {}
    existing_class = ""
    for k, v in raw_attrs.items():
        if v is None:
            continue
        if tailwind and k == "class":
            existing_class = str(v)
        else:
            attrs.append((k, str(v)))

    style = {k: str(v) for k, v in (node.get("style") or {}).items() if v is not None}
    if tailwind and not now_svg:
        tw_classes, rest = style_to_tailwind(style)
        if existing_class:
            tw_classes = existing_class.split() + tw_classes
        if tw_classes:
            attrs.append(("class", " ".join(tw_classes)))
        if rest:
            attrs.append(("style", _format_style(rest, sort_keys=True)))
    else:
        if existing_class:
            attrs.append(("class", existing_class))
        if style:
            attrs.append(("style", _format_style(style, sort_keys=True)))

    attr_part = (" " + " ".join(_attr_str(k, v) for k, v in attrs)) if attrs else ""
    pad = " " * indent
    children = node.get("children") or []
    text = node.get("text")
    inner = node.get("innerHtml")

    if tag in VOID_HTML:
        return f"{pad}<{tag}{attr_part} />" if tag == "br" else f"{pad}<{tag}{attr_part}>"
    if now_svg and tag in SVG_VOID and not children and text is None and inner is None:
        return f"{pad}<{tag}{attr_part} />"
    if not children and inner is None:
        body = "" if text is None else _escape_text(text)
        return f"{pad}<{tag}{attr_part}>{body}</{tag}>"
    if inner is not None and not children:
        return f"{pad}<{tag}{attr_part}>{inner}</{tag}>"

    lines = [f"{pad}<{tag}{attr_part}>"]
    if text is not None:
        lines.append(f"{pad}  {_escape_text(text)}")
    if inner is not None:
        lines.append(f"{pad}  {inner}")
    for c in children:
        lines.append(_emit_node(c, indent + 2, tailwind, in_svg=now_svg))
    lines.append(f"{pad}</{tag}>")
    return "\n".join(lines)


def finalize(fmt: str, roots: list[dict], options: dict, background: str | None,
             usages: list[dict], font_face_css: str | None) -> str:
    """Serialize element trees to `html-css` or `html-tailwind`, matching Pen's output contract."""
    tailwind = fmt == "html-tailwind"
    scaffold = options.get("includeHtmlScaffold", True)
    center = options.get("centerHtmlBodyContents", False)

    if not scaffold:
        return "\n".join(_emit_node(r, 0, tailwind) for r in roots) + ("\n" if roots else "")

    head: list[str] = [
        '    <meta charset="UTF-8">',
        '    <meta name="viewport" content="width=device-width, initial-scale=1.0">',
    ]
    gf_url = google_fonts_url(usages)
    if gf_url:
        head.append('    <link rel="preconnect" href="https://fonts.googleapis.com">')
        head.append('    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>')
        head.append(f'    <link href="{gf_url}" rel="stylesheet">')
    if tailwind:
        head.append('    <script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>')

    css_blocks: list[str] = []
    if font_face_css:
        css_blocks.append(fonts.style_text(font_face_css))
    css_blocks.append("*, ::before, ::after {\n  box-sizing: border-box;\n}")
    if center:
        css_blocks.append("body {\n  margin: 0;\n  display: flex;\n  justify-content: center;\n  align-items: center;\n  min-height: 100vh;\n}")
    else:
        css_blocks.append("body {\n  margin: 0;\n}")

    style_lines = ["    <style>"]
    for idx, block in enumerate(css_blocks):
        if idx > 0:
            style_lines.append("")
        for line in fonts.style_text(block).splitlines():
            style_lines.append(f"      {line}" if line else "")
    style_lines.append("    </style>")
    head.extend(style_lines)

    body_attr = f' style="background-color: {escape(background, quote=True)}"' if background else ""
    body_nodes = "\n".join(_emit_node(r, 4, tailwind) for r in roots)
    body_section = f"  <body{body_attr}>\n{body_nodes}\n  </body>" if body_nodes else f"  <body{body_attr}></body>"

    return (
        "<!doctype html>\n"
        '<html lang="en">\n'
        "  <head>\n"
        + "\n".join(head)
        + "\n  </head>\n"
        + body_section
        + "\n</html>\n"
    )


__all__ = ["finalize", "style_to_tailwind"]
