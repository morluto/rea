"""The document's `fonts`: flat records in the file, grouped by family at runtime.

File: `[{name, url, style?: "italic", weight?: number | [start, end], axes?: [{tag, start?, end?}]}]`.
Runtime (what Pen's code writer and font matching read): `[{name, styles: [{url, weight, italic, axes?}]}]`.
`grouped` is Pen's `H8n` (file -> runtime) and `flat` its `$8n` (runtime -> file).
unverified: Pen also resolves each url against the document (`Sh`) and back (`ZM`); penx keeps urls as stored.
"""
from __future__ import annotations

import re

FONT_FORMATS = {".woff2": "woff2", ".woff": "woff", ".ttf": "truetype", ".otf": "opentype"}
CSS_GENERIC = {"cursive", "emoji", "fangsong", "fantasy", "math", "monospace", "sans-serif", "serif", "system-ui",
               "ui-monospace", "ui-rounded", "ui-sans-serif", "ui-serif"}
CSS_KEYWORDS = {"default", "inherit", "initial", "revert", "revert-layer", "unset"}


def css_family(name: str) -> str:
    """`rB`."""
    ident = bool(name) and name.lower() not in CSS_KEYWORDS and re.match(r"^-?[a-zA-Z_][a-zA-Z0-9_-]*$", name)
    return name if ident and name.lower() not in CSS_GENERIC else '"' + name.replace('"', '\\"') + '"'


def style_text(css: str) -> str:
    """CSS as the text of an HTML `<style>` element. Font names and urls come from the document, and a `</`
    in them would end the element; `\\/` is `/` to CSS, so escaping the slash keeps every value."""
    return css.replace("</", "<\\/")


def style_face_css(records: list[dict], asset_url) -> str | None:
    """Build `@font-face` rules for grouped font records (`[{name, styles: [...]}]`)."""
    faces = []
    for rec in sorted(records, key=lambda r: r["name"].casefold()):
        for st in rec.get("styles") or []:
            url = st.get("url")
            if not isinstance(url, str) or not url:
                continue
            src = asset_url(url)
            if not src:
                continue
            ext = next((e for e in FONT_FORMATS if src.split("?")[0].lower().endswith(e)), ".woff2")
            esc_src = src.replace("\\", "\\\\").replace('"', '\\"')
            lines = [f"  font-family: {css_family(rec['name'])};",
                     f'  src: url("{esc_src}") format("{FONT_FORMATS[ext]}");',
                     "  font-display: swap;"]
            axis = next((a for a in st.get("axes") or [] if a.get("tag") == "wght"), None)
            if axis and axis.get("start") is not None and axis.get("end") is not None:
                lines.append(f"  font-weight: {axis['start']} {axis['end']};")
            elif st.get("weight") is not None:
                lines.append(f"  font-weight: {st['weight']};")
            if st.get("italic"):
                lines.append("  font-style: italic;")
            faces.append("@font-face {\n" + "\n".join(lines) + "\n}")
    return "\n\n".join(faces) or None


def _num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def grouped(records) -> list[dict]:
    """`H8n`: entries Pen rejects (with a "Failed to parse fonts" toast) are skipped here too."""
    if not isinstance(records, list):
        return []
    by_name: dict[str, dict] = {}
    for s in records:
        if not isinstance(s, dict) or not isinstance(s.get("name"), str) or not isinstance(s.get("url"), str):
            continue
        rec = by_name.setdefault(s["name"], {"name": s["name"], "styles": []})
        weight, w = 400, s.get("weight")
        if _num(w):
            weight = w
        elif isinstance(w, list) and len(w) == 2 and _num(w[0]) and _num(w[1]):
            weight = w[0]
        axes = []
        for d in s.get("axes") if isinstance(s.get("axes"), list) else []:
            if not isinstance(d, dict) or not isinstance(d.get("tag"), str) or len(d["tag"]) != 4:
                continue
            if any(k in d and not _num(d[k]) for k in ("start", "end")):
                continue
            axes.append({"tag": d["tag"], "start": d.get("start"), "end": d.get("end")})
        if s["url"]:
            style = {"url": s["url"], "weight": weight, "italic": s.get("style") == "italic"}
            if axes:
                style["axes"] = axes
            rec["styles"].append(style)
    return list(by_name.values())


def flat(records: list[dict]) -> list[dict]:
    """`$8n`: one file record per style, families in name order (Python's sort stands in for `localeCompare`)."""
    out = []
    for r in sorted(records, key=lambda r: r["name"].casefold()):
        for s in r.get("styles") or []:
            wght = next((a for a in s.get("axes") or [] if a.get("tag") == "wght"), None)
            if wght and wght.get("start") is not None and wght.get("end") is not None:
                weight = [wght["start"], wght["end"]]
            else:
                weight = s.get("weight") or None
            f = {"name": r["name"], "url": s["url"]}
            if s.get("italic"):
                f["style"] = "italic"
            if weight is not None and weight != 400:
                f["weight"] = weight
            if s.get("axes"):
                f["axes"] = [{k: a[k] for k in ("tag", "start", "end") if a.get(k) is not None} for a in s["axes"]]
            out.append(f)
    return out
