"""Built-in clean-room Google Fonts catalog and stylesheet URL builder (roadmap M4).

Replaces Pen's bundled `node_modules/@ha/fonts/dist/index.mjs` lookup so PenX generates
Google Fonts `<link>` tags and matches font families/weights with zero Pen app installed.
"""
from __future__ import annotations

from urllib.parse import quote

# Variable fonts with full 100..900 (or wide) weight axis, plus widely used discrete Google Fonts.
_VARIABLE_FONTS: tuple[tuple[str, int, int, bool], ...] = (
    ("Inter", 100, 900, True),
    ("Noto Sans", 100, 900, True),
    ("Noto Sans KR", 100, 900, False),
    ("Noto Sans JP", 100, 900, False),
    ("Noto Sans SC", 100, 900, False),
    ("Noto Sans TC", 100, 900, False),
    ("Noto Sans Arabic", 100, 900, False),
    ("Noto Sans Hebrew", 100, 900, False),
    ("Noto Sans Devanagari", 100, 900, False),
    ("Noto Sans Thai", 100, 900, False),
    ("Noto Serif", 100, 900, True),
    ("Noto Serif KR", 200, 900, False),
    ("Noto Serif JP", 200, 900, False),
    ("Roboto", 100, 900, True),
    ("Roboto Flex", 100, 1000, False),
    ("Roboto Mono", 100, 700, True),
    ("Roboto Slab", 100, 900, False),
    ("Open Sans", 300, 800, True),
    ("Montserrat", 100, 900, True),
    ("Plus Jakarta Sans", 200, 800, True),
    ("DM Sans", 100, 1000, True),
    ("Geist", 100, 900, False),
    ("Geist Mono", 100, 900, False),
    ("JetBrains Mono", 100, 800, True),
    ("Fira Code", 300, 700, False),
    ("Space Grotesk", 300, 700, False),
    ("Playfair Display", 400, 900, True),
    ("Merriweather", 300, 900, True),
    ("Source Sans 3", 200, 900, True),
    ("Source Serif 4", 200, 900, True),
    ("Source Code Pro", 200, 900, True),
    ("Work Sans", 100, 900, True),
    ("Manrope", 200, 800, False),
    ("Outfit", 100, 900, False),
    ("Sora", 100, 800, False),
    ("Syne", 400, 800, False),
    ("Oswald", 200, 700, False),
    ("Raleway", 100, 900, True),
    ("Nunito", 200, 1000, True),
    ("Nunito Sans", 200, 1000, True),
    ("Rubik", 300, 900, True),
    ("Quicksand", 300, 700, False),
    ("Mulish", 200, 1000, True),
    ("Karla", 200, 800, True),
    ("Heebo", 100, 900, False),
    ("Lexend", 100, 900, False),
    ("Instrument Sans", 400, 700, True),
    ("Fraunces", 100, 900, True),
    ("Bricolage Grotesque", 200, 800, False),
    ("Archivo", 100, 900, True),
    ("Figtree", 300, 900, True),
    ("Public Sans", 100, 900, True),
    ("Urbanist", 100, 900, True),
    ("Cormorant Garamond", 300, 700, True),
    ("Libre Franklin", 100, 900, True),
    ("Lora", 400, 700, True),
    ("Epilogue", 100, 900, True),
    ("Red Hat Display", 300, 900, True),
    ("Red Hat Text", 300, 700, True),
    ("Albert Sans", 100, 900, True),
    ("Bitter", 100, 900, True),
    ("Cabin", 400, 700, True),
    ("Cinzel", 400, 900, False),
    ("Comfortaa", 300, 700, False),
    ("Crimson Pro", 200, 900, True),
    ("Dosis", 200, 800, False),
    ("Exo 2", 100, 900, True),
    ("Familjen Grotesk", 400, 700, True),
    ("Hanken Grotesk", 100, 900, True),
    ("Inconsolata", 200, 900, False),
    ("Jost", 100, 900, True),
    ("Josefin Sans", 100, 700, True),
    ("Newsreader", 200, 800, True),
    ("Onest", 100, 900, False),
    ("Overpass", 100, 900, True),
    ("Playfair", 300, 900, True),
    ("Schibsted Grotesk", 400, 900, True),
    ("Signika", 300, 700, False),
    ("Spline Sans", 300, 700, False),
    ("Spline Sans Mono", 300, 700, True),
    ("Victor Mono", 100, 700, True),
    ("Wix Madefor Display", 400, 800, False),
    ("Wix Madefor Text", 400, 800, True),
)

_STATIC_FONTS: tuple[tuple[str, tuple[int, ...], bool], ...] = (
    ("Poppins", (100, 200, 300, 400, 500, 600, 700, 800, 900), True),
    ("Lato", (100, 300, 400, 700, 900), True),
    ("IBM Plex Sans", (100, 200, 300, 400, 500, 600, 700), True),
    ("IBM Plex Mono", (100, 200, 300, 400, 500, 600, 700), True),
    ("IBM Plex Serif", (100, 200, 300, 400, 500, 600, 700), True),
    ("Space Mono", (400, 700), True),
    ("Barlow", (100, 200, 300, 400, 500, 600, 700, 800, 900), True),
    ("Anton", (400,), False),
    ("Bebas Neue", (400,), False),
    ("Instrument Serif", (400,), True),
    ("DM Serif Display", (400,), True),
    ("DM Mono", (300, 400, 500), True),
    ("Fira Sans", (100, 200, 300, 400, 500, 600, 700, 800, 900), True),
    ("PT Sans", (400, 700), True),
    ("PT Serif", (400, 700), True),
    ("PT Mono", (400,), False),
    ("Ubuntu", (300, 400, 500, 700), True),
    ("Ubuntu Mono", (400, 700), True),
    ("Libre Baskerville", (400, 700), True),
    ("Titillium Web", (200, 300, 400, 600, 700, 900), True),
    ("Kanit", (100, 200, 300, 400, 500, 600, 700, 800, 900), True),
    ("Prompt", (100, 200, 300, 400, 500, 600, 700, 800, 900), True),
    ("Nanum Gothic", (400, 700, 800), False),
    ("Nanum Myeongjo", (400, 700, 800), False),
    ("Black Han Sans", (400,), False),
    ("Do Hyeon", (400,), False),
    ("Jua", (400,), False),
)


def _build_catalog() -> list[dict]:
    records: list[dict] = []
    for name, lo, hi, has_italic in _VARIABLE_FONTS:
        styles: list[dict] = [
            {"weight": 400, "italic": False, "axes": [{"tag": "wght", "start": lo, "end": hi}]}
        ]
        if has_italic:
            styles.append({"weight": 400, "italic": True, "axes": [{"tag": "wght", "start": lo, "end": hi}]})
        records.append({"name": name, "source": "google", "styles": styles})
    for name, weights, has_italic in _STATIC_FONTS:
        styles = [{"weight": w, "italic": False} for w in weights]
        if has_italic:
            styles += [{"weight": w, "italic": True} for w in weights]
        records.append({"name": name, "source": "google", "styles": styles})
    return records


FONT_CATALOG: list[dict] = _build_catalog()


def google_fonts_url(usages: list[dict]) -> str | None:
    """Build a Google Fonts CSS2 stylesheet URL for non-custom font usages.

    Matches Pen's format:
      `https://fonts.googleapis.com/css2?family=Inter%3Awght%40100..900&display=swap`
    """
    by_family: dict[str, dict] = {}
    for u in usages:
        if u.get("isCustomFont"):
            continue
        rec = u.get("font")
        if not isinstance(rec, dict) or not rec.get("name"):
            continue
        styles = rec.get("styles") or []
        idx = u.get("styleIndex", 0)
        if not (0 <= idx < len(styles)):
            continue
        st = styles[idx]
        name = rec["name"]
        entry = by_family.setdefault(name, {"ital": False, "var_range": None, "weights": set(), "pairs": set()})
        italic = bool(st.get("italic", False))
        if italic:
            entry["ital"] = True
        wght_axis = next((a for a in (st.get("axes") or []) if a.get("tag") == "wght"), None)
        if wght_axis and wght_axis.get("start") is not None and wght_axis.get("end") is not None:
            lo, hi = int(wght_axis["start"]), int(wght_axis["end"])
            cur = entry["var_range"]
            entry["var_range"] = (min(cur[0], lo), max(cur[1], hi)) if cur else (lo, hi)
        else:
            w = int(st.get("weight", 400))
            entry["weights"].add(w)
            entry["pairs"].add((1 if italic else 0, w))

    if not by_family:
        return None

    parts: list[str] = []
    for name in sorted(by_family, key=str.casefold):
        info = by_family[name]
        fam = quote(name, safe="").replace("%20", "+")
        if info["var_range"] is not None:
            lo, hi = info["var_range"]
            if info["ital"]:
                spec = f"ital,wght@0,{lo}..{hi};1,{lo}..{hi}"
            else:
                spec = f"wght@{lo}..{hi}"
            parts.append(f"family={fam}{quote(':' + spec, safe='.,')}")
        else:
            if info["ital"]:
                pairs = ";".join(f"{it},{w}" for it, w in sorted(info["pairs"]))
                spec = f"ital,wght@{pairs}"
                parts.append(f"family={fam}{quote(':' + spec, safe='.,')}")
            else:
                ws = sorted(info["weights"])
                if ws == [400]:
                    parts.append(f"family={fam}")
                else:
                    spec = "wght@" + ";".join(str(w) for w in ws)
                    parts.append(f"family={fam}{quote(':' + spec, safe='.,')}")
    return "https://fonts.googleapis.com/css2?" + "&".join(parts) + "&display=swap"


__all__ = ["FONT_CATALOG", "google_fonts_url"]
