"""Shared layout engine for PenX: render, shot, view, execute, and Export (roadmap M2).

Pure-Python port of Pen's layout pass (`Jz`: `Gz` fit sizes, `Kz` fill sizes, `qz` positions) with:
- Real OpenType/TrueType/variable-font glyph metrics via `fontTools` (with heuristic fallback when absent);
- Support for document `fonts`, `--font-dir`, system fonts, and Pen's 47-font Noto fallback chain;
- Variable font `wght` axis advance-width evaluation via `fvar` + `HVAR`;
- Auto-size (`fit_content`, `fill_container` with fallbacks), min/max constraints, `layoutIncludeStroke`,
  nested & absolute positioning, groups & affine transforms (rotation/flip), themes, variables, imports,
  variants, styled text runs, and Korean/CJK + Latin line wrapping;
- Incremental dirty-subtree caching (`LayoutCache`) for fast partial recalculation on large documents.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sys
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import unquote, urlparse

from . import fonts as _fonts
from .imports import ImportRegistry
from .paths import local_url_path
from .render import html as H
from .render.tree import expand

# Pen's 47 fallback fonts in exact order (`jqt` in Pen 2.0.0 editor bundle)
FALLBACK_FONTS: tuple[str, ...] = (
    "Noto Sans", "Noto Sans Armenian", "Noto Sans Georgian", "Noto Sans Hebrew", "Noto Sans Arabic",
    "Noto Sans Syriac", "Noto Sans Thaana", "Noto Emoji", "Noto Sans Symbols", "Noto Sans Symbols 2",
    "Noto Sans Math", "Noto Sans Ethiopic", "Noto Sans Tifinagh", "Noto Sans Adlam", "Noto Sans Vai",
    "Noto Sans Devanagari", "Noto Sans Bengali", "Noto Sans Gurmukhi", "Noto Sans Gujarati", "Noto Sans Oriya",
    "Noto Sans Tamil", "Noto Sans Telugu", "Noto Sans Kannada", "Noto Sans Malayalam", "Noto Sans Sinhala",
    "Noto Sans Ol Chiki", "Noto Sans Meetei Mayek", "Noto Serif Tibetan", "Noto Sans Hanifi Rohingya",
    "Noto Sans Thai", "Noto Sans Lao", "Noto Sans Khmer", "Noto Sans Myanmar", "Noto Sans Chakma",
    "Noto Sans Tai Viet", "Noto Sans Javanese", "Noto Sans Balinese", "Noto Sans Sundanese", "Noto Sans Cherokee",
    "Noto Sans Canadian Aboriginal", "Noto Sans JP", "Noto Sans SC", "Noto Sans TC", "Noto Sans KR",
    "Noto Sans Mongolian", "Noto Sans Yi", "Noto Sans Lisu",
    "Malgun Gothic", "Segoe UI", "Arial", "Helvetica", "DejaVu Sans", "Liberation Sans",
)

FONT_EXTS = (".ttf", ".otf", ".ttc", ".woff2", ".woff")
_CJK_RE = re.compile(r"[\u1100-\u11FF\u3040-\u30FF\u3130-\u318F\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]")
_TRAIL_PUNCT_RE = re.compile(r"^[.,!?;:)\]}\"'’”…]+")

try:
    from fontTools.ttLib import TTCollection, TTFont
    HAS_FONTTOOLS = True
except ImportError:
    HAS_FONTTOOLS = False


# ---- Font discovery & OpenType/Variable-Font metric reader ---------------------------------------------

@dataclass
class _FontFaceEntry:
    path: Path
    family: str
    weight: int = 400
    weight_min: int = 400
    weight_max: int = 400
    italic: bool = False
    ttc_index: int = 0
    is_variable: bool = False


class _LoadedFace:
    """Cached glyph advances, line height ratio, and variable-font HVAR deltas for one font file."""

    def __init__(self, entry: _FontFaceEntry):
        self.entry = entry
        self.upm: float = 1000.0
        self.line_ratio: float = 1.21
        self.cmap: dict[int, str] = {}
        self.hmtx: dict[str, tuple[int, int]] = {}
        self.kern: dict[tuple[str, str], int] = {}
        self._gpos_class_tables: list[tuple[set[str], dict[str, int], dict[str, int], list]] = []
        self.wght_axis: tuple[float, float, float] | None = None  # (min, default, max)
        self._hvar = None
        self._glyph_order: dict[str, int] = {}
        self._loaded = False
        self._load()

    def _load(self) -> None:
        if not HAS_FONTTOOLS:
            return
        try:
            tt = TTFont(str(self.entry.path), fontNumber=self.entry.ttc_index, lazy=True)
        except Exception:  # noqa: BLE001
            return
        try:
            self.upm = float(tt["head"].unitsPerEm or 1000)
            hhea = tt["hhea"]
            # Matches DirectWrite / Skia / Chromium unrounded line box metric
            ascent = hhea.ascent
            descent = hhea.descent
            line_gap = getattr(hhea, "lineGap", 0)
            if "OS/2" in tt:
                os2 = tt["OS/2"]
                if os2.fsSelection & 0x80:  # USE_TYPO_METRICS
                    ascent = os2.sTypoAscender
                    descent = os2.sTypoDescender
                    line_gap = os2.sTypoLineGap
            span = (ascent - descent + line_gap) if (ascent - descent) > 0 else self.upm * 1.2
            self.line_ratio = span / self.upm
            self.cmap = tt.getBestCmap() or {}
            self.hmtx = dict(tt["hmtx"].metrics)
            if "kern" in tt:
                for sub in tt["kern"].kernTables:
                    if getattr(sub, "format", None) == 0 and hasattr(sub, "kernTable"):
                        self.kern.update(sub.kernTable)
            if "GPOS" in tt:
                self._load_gpos_kern(tt["GPOS"].table)
            if "fvar" in tt:
                for axis in tt["fvar"].axes:
                    if axis.axisTag == "wght":
                        self.wght_axis = (float(axis.minValue), float(axis.defaultValue), float(axis.maxValue))
                        break
                if "HVAR" in tt:
                    # Force-load HVAR table into memory before closing TTFont
                    hvar = tt["HVAR"].table
                    _ = hvar.VarStore
                    self._hvar = hvar
                    self._glyph_order = tt.getReverseGlyphMap()
            self._loaded = True
        except Exception:  # noqa: BLE001
            pass
        finally:
            try:
                tt.close()
            except Exception:  # noqa: BLE001
                pass

    def _normalize_wght(self, weight: float) -> float:
        if not self.wght_axis:
            return 0.0
        lo, default, hi = self.wght_axis
        w = max(lo, min(hi, float(weight)))
        if w == default:
            return 0.0
        if w < default:
            return (w - default) / (default - lo) if default > lo else 0.0
        return (w - default) / (hi - default) if hi > default else 0.0

    def _hvar_delta(self, glyph_name: str, weight: float) -> float:
        if self._hvar is None or self.wght_axis is None:
            return 0.0
        coord = self._normalize_wght(weight)
        if abs(coord) < 1e-6:
            return 0.0
        gid = self._glyph_order.get(glyph_name)
        if gid is None:
            return 0.0
        try:
            store = self._hvar.VarStore
            if store is None or not store.VarData:
                return 0.0
            amap = self._hvar.AdvWidthMap
            if amap is not None and glyph_name in amap.mapping:
                idx = amap.mapping[glyph_name]
                outer, inner = idx >> 16, idx & 0xFFFF
            else:
                outer, inner = 0, gid
            if outer >= len(store.VarData):
                return 0.0
            vdata = store.VarData[outer]
            if inner >= len(vdata.Item):
                return 0.0
            deltas = vdata.Item[inner]
            regions = store.VarRegionList.Region
            total = 0.0
            for r_idx, delta in zip(vdata.VarRegionIndex, deltas):
                if not delta or r_idx >= len(regions):
                    continue
                axes = regions[r_idx].VarRegionAxis
                # Find wght axis index (usually 0)
                axis_val = axes[0] if axes else None
                if axis_val is None:
                    continue
                scalar = _region_scalar(coord, axis_val.StartCoord, axis_val.PeakCoord, axis_val.EndCoord)
                total += delta * scalar
            return total
        except Exception:  # noqa: BLE001
            return 0.0

    def _load_gpos_kern(self, gpos) -> None:
        """Load OpenType GPOS `kern` PairPos (Format 1 direct pairs & Format 2 class pairs, incl. ExtensionPos)."""
        if gpos is None or gpos.FeatureList is None or gpos.LookupList is None:
            return
        kern_indices: set[int] = set()
        for feat in gpos.FeatureList.FeatureRecord:
            if feat.FeatureTag == "kern":
                kern_indices.update(feat.Feature.LookupListIndex)
        lookups = gpos.LookupList.Lookup
        for li in sorted(kern_indices):
            if li >= len(lookups):
                continue
            lkp = lookups[li]
            for raw_st in lkp.SubTable:
                st = raw_st.ExtSubTable if lkp.LookupType == 9 else raw_st
                fmt = getattr(st, "Format", None)
                if fmt == 1 and hasattr(st, "PairSet") and st.Coverage is not None:
                    for first, pset in zip(st.Coverage.glyphs, st.PairSet):
                        for pv in pset.PairValueRecord:
                            v1 = getattr(pv, "Value1", None)
                            xa = getattr(v1, "XAdvance", 0) if v1 is not None else 0
                            if xa:
                                self.kern[(first, pv.SecondGlyph)] = int(xa)
                elif fmt == 2 and hasattr(st, "ClassDef1") and st.Coverage is not None:
                    cov = set(st.Coverage.glyphs)
                    c1 = dict(st.ClassDef1.classDefs) if st.ClassDef1 else {}
                    c2 = dict(st.ClassDef2.classDefs) if st.ClassDef2 else {}
                    # Pre-extract non-zero class matrix rows as lightweight dicts
                    matrix = []
                    for r1 in st.Class1Record:
                        row = {}
                        for j, r2 in enumerate(r1.Class2Record):
                            v1 = getattr(r2, "Value1", None)
                            xa = getattr(v1, "XAdvance", 0) if v1 is not None else 0
                            if xa:
                                row[j] = int(xa)
                        matrix.append(row)
                    self._gpos_class_tables.append((cov, c1, c2, matrix))

    def _kern_pair(self, prev_glyph: str, glyph: str) -> int:
        val = self.kern.get((prev_glyph, glyph))
        if val is not None:
            return val
        for cov, c1, c2, matrix in self._gpos_class_tables:
            if prev_glyph in cov:
                cls1 = c1.get(prev_glyph, 0)
                if cls1 < len(matrix):
                    row = matrix[cls1]
                    if row:
                        cls2 = c2.get(glyph, 0)
                        hit = row.get(cls2)
                        if hit:
                            return hit
        return 0

    def advance_em(self, cp: int, weight: float, prev_glyph: str | None = None) -> tuple[float | None, str | None]:
        gname = self.cmap.get(cp)
        if gname is None:
            return None, None
        m = self.hmtx.get(gname)
        if m is None:
            return None, gname
        adv = float(m[0]) + self._hvar_delta(gname, weight)
        if prev_glyph is not None:
            adv += float(self._kern_pair(prev_glyph, gname))
        return adv / self.upm, gname


def _region_scalar(coord: float, start: float, peak: float, end: float) -> float:
    if peak == 0.0:
        return 1.0
    if coord < start or coord > end:
        return 0.0
    if coord == peak:
        return 1.0
    if coord < peak:
        return (coord - start) / (peak - start) if peak != start else 1.0
    return (end - coord) / (end - peak) if end != peak else 1.0


def _system_font_dirs() -> list[Path]:
    dirs: list[Path] = []
    if sys.platform == "win32":
        windir = os.environ.get("WINDIR") or r"C:\Windows"
        dirs.append(Path(windir) / "Fonts")
        la = os.environ.get("LOCALAPPDATA")
        if la:
            dirs.append(Path(la) / "Microsoft" / "Windows" / "Fonts")
    elif sys.platform == "darwin":
        dirs += [Path("/System/Library/Fonts"), Path("/Library/Fonts"), Path.home() / "Library" / "Fonts"]
    else:
        dirs += [Path("/usr/share/fonts"), Path("/usr/local/share/fonts"), Path.home() / ".local" / "share" / "fonts"]
    return [d for d in dirs if d.is_dir()]


def _scan_font_file(path: Path) -> list[_FontFaceEntry]:
    if not HAS_FONTTOOLS or path.suffix.lower() not in FONT_EXTS:
        return []
    entries: list[_FontFaceEntry] = []
    try:
        if path.suffix.lower() == ".ttc":
            col = TTCollection(str(path), lazy=True)
            fonts_list = [(i, f) for i, f in enumerate(col.fonts)]
        else:
            fonts_list = [(0, TTFont(str(path), lazy=True))]
    except Exception:  # noqa: BLE001
        return []
    for idx, tt in fonts_list:
        try:
            name_tbl = tt["name"]
            fam = name_tbl.getDebugName(16) or name_tbl.getDebugName(1) or path.stem
            weight = 400
            italic = False
            if "OS/2" in tt:
                os2 = tt["OS/2"]
                weight = int(getattr(os2, "usWeightClass", 400) or 400)
                italic = bool(getattr(os2, "fsSelection", 0) & 0x01)
            wmin, wmax, is_var = weight, weight, False
            if "fvar" in tt:
                is_var = True
                for ax in tt["fvar"].axes:
                    if ax.axisTag == "wght":
                        wmin, wmax = int(ax.minValue), int(ax.maxValue)
                        break
            entries.append(_FontFaceEntry(path=path, family=fam, weight=weight, weight_min=wmin,
                                          weight_max=wmax, italic=italic, ttc_index=idx, is_variable=is_var))
        except Exception:  # noqa: BLE001
            continue
        finally:
            try:
                tt.close()
            except Exception:  # noqa: BLE001
                pass
    return entries


_SYSTEM_INDEX: dict[str, list[_FontFaceEntry]] | None = None
_FACE_CACHE: dict[tuple[str, int], _LoadedFace] = {}


def _font_index_cache_path() -> Path | None:
    env = os.environ.get("PENX_FONT_CACHE")
    if env == "0":
        return None
    if env:
        return Path(env)
    return Path.home() / ".penx" / "font-index-v1.json"


def _get_system_index() -> dict[str, list[_FontFaceEntry]]:
    global _SYSTEM_INDEX
    if _SYSTEM_INDEX is not None:
        return _SYSTEM_INDEX
    dirs = _system_font_dirs()
    sig = []
    for d in dirs:
        try:
            st = d.stat()
            count = sum(1 for p in d.iterdir() if p.suffix.lower() in FONT_EXTS)
            sig.append([str(d), st.st_mtime_ns, count])
        except OSError:
            continue
    cache_path = _font_index_cache_path()
    if cache_path is not None and cache_path.is_file():
        try:
            cached = json.loads(cache_path.read_text(encoding="utf-8"))
            if cached.get("sig") == sig:
                idx: dict[str, list[_FontFaceEntry]] = {}
                for fam, rows in cached.get("entries", {}).items():
                    idx[fam] = [_FontFaceEntry(
                        path=Path(r["path"]), family=r["family"], weight=r["weight"],
                        weight_min=r["weight_min"], weight_max=r["weight_max"],
                        italic=r["italic"], ttc_index=r["ttc_index"], is_variable=r["is_variable"],
                    ) for r in rows]
                _SYSTEM_INDEX = idx
                return idx
        except (OSError, ValueError, KeyError):
            pass
    idx = {}
    for d in dirs:
        try:
            for p in d.iterdir():
                if p.is_file() and p.suffix.lower() in FONT_EXTS:
                    for e in _scan_font_file(p):
                        idx.setdefault(e.family.lower(), []).append(e)
        except OSError:
            continue
    if cache_path is not None:
        try:
            cache_path.parent.mkdir(parents=True, exist_ok=True)
            serial = {
                fam: [{"path": str(e.path), "family": e.family, "weight": e.weight,
                       "weight_min": e.weight_min, "weight_max": e.weight_max,
                       "italic": e.italic, "ttc_index": e.ttc_index, "is_variable": e.is_variable}
                      for e in rows]
                for fam, rows in idx.items()
            }
            cache_path.write_text(json.dumps({"sig": sig, "entries": serial}, ensure_ascii=False), encoding="utf-8")
        except OSError:
            pass
    _SYSTEM_INDEX = idx
    return idx


def _load_face(entry: _FontFaceEntry) -> _LoadedFace:
    key = (str(entry.path), entry.ttc_index)
    face = _FACE_CACHE.get(key)
    if face is None:
        face = _LoadedFace(entry)
        _FACE_CACHE[key] = face
    return face


class FontResolver:
    """Resolves font families using document fonts -> --font-dir -> installed system fonts."""

    def __init__(self, doc_fonts: list | None = None, base: Path | None = None, font_dir: Path | None = None):
        self.custom: dict[str, list[_FontFaceEntry]] = {}
        self._dir_cache: dict[str, list[_FontFaceEntry]] = {}
        if doc_fonts:
            for rec in _fonts.grouped(doc_fonts):
                fam = rec["name"]
                for st in rec.get("styles") or []:
                    p = self._local_font_path(st.get("url") or "", base)
                    if p is not None and p.is_file():
                        for e in _scan_font_file(p):
                            # Keep declared document family alias too
                            self.custom.setdefault(fam.lower(), []).append(_FontFaceEntry(
                                path=e.path, family=fam, weight=st.get("weight", e.weight),
                                weight_min=e.weight_min, weight_max=e.weight_max,
                                italic=bool(st.get("italic", e.italic)), ttc_index=e.ttc_index,
                                is_variable=e.is_variable))
        if font_dir is not None and font_dir.is_dir():
            for p in sorted(font_dir.iterdir()):
                if p.is_file() and p.suffix.lower() in FONT_EXTS:
                    for e in _scan_font_file(p):
                        self._dir_cache.setdefault(e.family.lower(), []).append(e)
        self._sys = _get_system_index()
        self._match_cache: dict[tuple[str, int, bool], _LoadedFace | None] = {}
        self._fallback_faces: dict[tuple[int, bool], list[_LoadedFace]] = {}

    @staticmethod
    def _local_font_path(url: str, base: Path | None) -> Path | None:
        return local_url_path(url, base=base)

    def match(self, family: str, weight: int, italic: bool) -> _LoadedFace | None:
        key = (family.lower(), weight, italic)
        if key in self._match_cache:
            return self._match_cache[key]
        cands = self.custom.get(key[0]) or self._dir_cache.get(key[0]) or self._sys.get(key[0])
        if not cands:
            self._match_cache[key] = None
            return None
        best = min(cands, key=lambda e: (
            0 if e.italic == italic else 1,
            0 if (e.is_variable and e.weight_min <= weight <= e.weight_max) else abs(e.weight - weight),
            0 if not e.is_variable else 1,
        ))
        face = _load_face(best)
        self._match_cache[key] = face if face._loaded else None
        return self._match_cache[key]

    def fallbacks(self, weight: int, italic: bool) -> list[_LoadedFace]:
        key = (weight, italic)
        if key not in self._fallback_faces:
            out: list[_LoadedFace] = []
            seen: set[tuple[str, int]] = set()
            for fam in FALLBACK_FONTS:
                f = self.match(fam, weight, italic)
                if f is not None:
                    fk = (str(f.entry.path), f.entry.ttc_index)
                    if fk not in seen:
                        seen.add(fk)
                        out.append(f)
            self._fallback_faces[key] = out
        return self._fallback_faces[key]

    def measure_string(self, text: str, family: str, size: float, weight: int, italic: bool,
                       letter_spacing: float = 0.0) -> float:
        if not text:
            return 0.0
        primary = self.match(family, weight, italic)
        fbs = self.fallbacks(weight, italic)
        width = 0.0
        prev_face: _LoadedFace | None = None
        prev_glyph: str | None = None
        for ch in text:
            cp = ord(ch)
            adv_em: float | None = None
            used_face: _LoadedFace | None = None
            glyph: str | None = None
            if primary is not None:
                adv_em, glyph = primary.advance_em(cp, weight, prev_glyph if prev_face is primary else None)
                if adv_em is not None:
                    used_face = primary
            if adv_em is None:
                for fb in fbs:
                    adv_em, glyph = fb.advance_em(cp, weight, prev_glyph if prev_face is fb else None)
                    if adv_em is not None:
                        used_face = fb
                        break
            if adv_em is not None:
                width += adv_em * size + letter_spacing
                prev_face, prev_glyph = used_face, glyph
            else:
                width += _heuristic_char_em(ch) * size + letter_spacing
                prev_face, prev_glyph = None, None
        return width

    def line_height(self, family: str, size: float, weight: int, italic: bool, line_height_mult: float) -> float:
        if line_height_mult > 0:
            return float(H.js_round(line_height_mult * size))
        primary = self.match(family, weight, italic)
        if primary is not None:
            return primary.line_ratio * size
        fbs = self.fallbacks(weight, italic)
        if fbs:
            return fbs[0].line_ratio * size
        return 1.21 * size


def _heuristic_char_em(ch: str) -> float:
    if ch == " ":
        return 0.28
    ea = unicodedata.east_asian_width(ch)
    if ea in ("W", "F"):
        return 1.0
    if ch in "ilIjtf1|!.,;:'\"":
        return 0.28
    if ch in "mwMW@":
        return 0.85
    if ch.isupper():
        return 0.68
    return 0.54


# ---- Line tokenization & text measurement --------------------------------------------------------------

def _line_tokens(para: str) -> list[str]:
    """Match sandbox.js `lineTokens`: Latin words split on whitespace, CJK breaks per char keeping trailing punct."""
    tokens: list[str] = []
    buf = ""
    chars = list(para)
    i = 0
    n = len(chars)
    while i < n:
        ch = chars[i]
        if ch.isspace():
            if buf:
                tokens.append(buf)
                buf = ""
            tokens.append(ch)
        elif _CJK_RE.match(ch):
            if buf:
                tokens.append(buf)
                buf = ""
            unit = ch
            while i + 1 < n and _TRAIL_PUNCT_RE.match(chars[i + 1]):
                i += 1
                unit += chars[i]
            tokens.append(unit)
        else:
            buf += ch
        i += 1
    if buf:
        tokens.append(buf)
    return tokens


def wrap_text_lines(content: str, fam: str, size: float, weight: int, italic: bool, ls: float,
                    max_width: float | None, resolver: FontResolver) -> list[str]:
    """Split and wrap plain text into lines matching `measure_text_node`."""
    text = re.sub(r"\n+$", "", (content or "").replace("\r\n", "\n"))
    out: list[str] = []
    for para in text.split("\n"):
        if max_width is None:
            out.append(para)
            continue
        line = ""
        for word in _line_tokens(para):
            if line and resolver.measure_string((line + word).rstrip(), fam, size, weight, italic, ls) > max_width:
                out.append(line.rstrip())
                line = ""
                if word.isspace():
                    continue
            if not line and len(word) > 1 and resolver.measure_string(word.rstrip(), fam, size, weight, italic, ls) > max_width:
                for ch in word:
                    cnext = line + ch
                    if line and resolver.measure_string(cnext.rstrip(), fam, size, weight, italic, ls) > max_width:
                        out.append(line.rstrip())
                        line = ch
                    else:
                        line = cnext
            else:
                line += word
        out.append(line.rstrip())
    return out or [""]


def measure_text_node(p: dict, max_width: float | None, resolver: FontResolver) -> tuple[float, float]:
    """Measure a text node's (width, height), supporting plain strings and styled runs."""
    fam = p.get("fontFamily") or "Inter"
    size = float(p.get("fontSize") or 14.0)
    weight = H.font_weight(p.get("fontWeight"))
    italic = p.get("fontStyle") == "italic"
    ls = float(p.get("letterSpacing") or 0.0)
    lh_mult = float(p.get("lineHeight") or 0.0)
    line_h = resolver.line_height(fam, size, weight, italic, lh_mult)

    runs = p.get("runs")
    if isinstance(runs, list) and runs:
        # Styled text runs: measure with per-run font metrics
        return _measure_styled_runs(runs, fam, size, weight, italic, ls, lh_mult, line_h, max_width, resolver)

    wrapped = wrap_text_lines(p.get("content") or "", fam, size, weight, italic, ls, max_width, resolver)
    widest = max((resolver.measure_string(ln, fam, size, weight, italic, ls) for ln in wrapped), default=0.0)
    return float(math.ceil(widest)), float(math.ceil(len(wrapped) * line_h))


def _measure_styled_runs(runs: list[dict], base_fam: str, base_size: float, base_weight: int,
                         base_italic: bool, base_ls: float, base_lh: float, base_line_h: float,
                         max_width: float | None, resolver: FontResolver) -> tuple[float, float]:
    # Flatten styled runs into per-token segments carrying their resolved style
    segs: list[tuple[str, str, float, int, bool, float, float]] = []
    for run in runs:
        txt = (run.get("content") or "").replace("\r\n", "\n")
        if not txt:
            continue
        rfam = run.get("fontFamily") or base_fam
        rsize = float(run.get("fontSize") or base_size)
        rwt = H.font_weight(run.get("fontWeight")) if run.get("fontWeight") is not None else base_weight
        rit = (run.get("fontStyle") == "italic") if run.get("fontStyle") is not None else base_italic
        rls = float(run.get("letterSpacing")) if run.get("letterSpacing") is not None else base_ls
        rlh = float(run.get("lineHeight")) if run.get("lineHeight") is not None else base_lh
        rlh_px = resolver.line_height(rfam, rsize, rwt, rit, rlh)
        parts = txt.split("\n")
        for idx, part in enumerate(parts):
            if idx > 0:
                segs.append(("\n", rfam, rsize, rwt, rit, rls, rlh_px))
            for tok in _line_tokens(part):
                segs.append((tok, rfam, rsize, rwt, rit, rls, rlh_px))
    while segs and segs[-1][0] == "\n":
        segs.pop()
    if not segs:
        return 0.0, float(math.ceil(base_line_h))

    cur_w = 0.0
    cur_h = base_line_h
    widest = 0.0
    total_h = 0.0
    for tok, rfam, rsize, rwt, rit, rls, rlh_px in segs:
        if tok == "\n":
            widest = max(widest, cur_w)
            total_h += cur_h
            cur_w, cur_h = 0.0, base_line_h
            continue
        tw = resolver.measure_string(tok, rfam, rsize, rwt, rit, rls)
        if max_width is not None and cur_w > 0 and cur_w + tw > max_width:
            widest = max(widest, cur_w)
            total_h += cur_h
            cur_w, cur_h = 0.0, base_line_h
            if tok.isspace():
                continue
        cur_w += tw
        cur_h = max(cur_h, rlh_px)
    widest = max(widest, cur_w)
    total_h += cur_h
    return float(math.ceil(widest)), float(math.ceil(total_h))


# ---- Shared Layout Pass (Pen's Jz: Gz fit, Kz fill, qz position) ---------------------------------------

@dataclass
class _LNode:
    key: str
    pnode: H.PNode
    parent: "_LNode | None"
    children: list["_LNode"] = field(default_factory=list)
    dir: int | None = None  # None=none, 0=horizontal, 1=vertical
    gap: float = 0.0
    pad: list[float] = field(default_factory=lambda: [0.0, 0.0, 0.0, 0.0])  # [top, right, bottom, left]
    justify: int = 0
    align: int = 0
    sizing: list[int] = field(default_factory=lambda: [0, 0])  # 0=fixed, 2=fit, 3=fill
    w: float = 0.0
    h: float = 0.0
    x: float = 0.0
    y: float = 0.0
    rotation: float = 0.0
    flip_x: bool = False
    flip_y: bool = False
    enabled: bool = True
    position: int = 0  # 0=auto, 1=absolute
    growth: str = "auto"
    min_w: float | None = None
    max_w: float | None = None
    min_h: float | None = None
    max_h: float | None = None
    _text_measured_w: float | None = None


_JUSTIFY_MAP = {"start": 0, "center": 1, "space-between": 2, "space-around": 3, "end": 4}
_ALIGN_MAP = {"start": 0, "center": 1, "end": 2}
_SIZING_MAP = {"fixed": 0, "fit": 2, "fill": 3}


def _pad_of(p: dict) -> list[float]:
    raw = p.get("padding")
    if isinstance(raw, (int, float)):
        v = float(raw)
        pad = [v, v, v, v]
    elif isinstance(raw, list) and len(raw) in (2, 4):
        nums = [float(x) for x in raw]
        pad = [nums[0], nums[1], nums[2 % len(nums)], nums[3 % len(nums)]]
    else:
        pad = [0.0, 0.0, 0.0, 0.0]
    if p.get("layoutIncludeStroke"):
        sw = p.get("strokeWidth")
        align = p.get("strokeAlignment") or "center"
        if isinstance(sw, list) and len(sw) == 4 and H.visible(p.get("strokeFills")):
            k = 1.0 if align == "inside" else (0.5 if align == "center" else 0.0)
            if k > 0:
                pad = [pad[i] + float(sw[i]) * k for i in range(4)]
    return pad


def _build_lnode(pn: H.PNode, parent: _LNode | None, resolver: FontResolver) -> _LNode:
    p = pn.p
    kind = pn.kind
    L = _LNode(
        key=H.layout_key(pn),
        pnode=pn,
        parent=parent,
        x=0.0 if kind == "page" else float(p.get("x") or 0.0),
        y=0.0 if kind == "page" else float(p.get("y") or 0.0),
        rotation=float(p.get("rotation") or 0.0),
        flip_x=bool(p.get("flipX")),
        flip_y=bool(p.get("flipY")),
        enabled=bool(p.get("enabled", True)),
        position=1 if p.get("layoutPosition") == "absolute" else 0,
        sizing=[_SIZING_MAP.get(p.get("hSizing", "fixed"), 0), _SIZING_MAP.get(p.get("vSizing", "fixed"), 0)],
        w=float(p.get("width") or 0.0),
        h=float(p.get("height") or 0.0),
        min_w=p.get("minWidth"),
        max_w=p.get("maxWidth"),
        min_h=p.get("minHeight"),
        max_h=p.get("maxHeight"),
    )
    if kind == "frame":
        lm = p.get("layoutMode", "none")
        L.dir = None if lm == "none" else (1 if lm == "vertical" else 0)
        L.gap = float(p.get("gap") or 0.0)
        L.pad = _pad_of(p)
        L.justify = _JUSTIFY_MAP.get(p.get("justify", "start"), 0)
        L.align = _ALIGN_MAP.get(p.get("align", "start"), 0)
    elif kind == "text":
        tg = p.get("textGrowth")
        L.growth = tg if tg in ("fixed-width", "fixed-width-height") else "auto"
        if L.growth == "auto":
            mw, mh = measure_text_node(p, None, resolver)
            L.w, L.h = mw, mh
            L.sizing = [0, 0]
    L.children = [_build_lnode(c, L, resolver) for c in pn.children]
    if kind == "group":
        _group_fit(L, resolver)
    return L


def _affects(L: _LNode) -> bool:
    return L.enabled and L.position == 0


def _corners(L: _LNode, w: float, h: float) -> list[tuple[float, float]]:
    c, s = math.cos(L.rotation), math.sin(L.rotation)
    out = []
    for x, y in ((0.0, 0.0), (w, 0.0), (0.0, h), (w, h)):
        if L.flip_x:
            x = -x
        if L.flip_y:
            y = -y
        out.append((x * c - y * s, x * s + y * c))
    return out


def _text_height(L: _LNode, resolver: FontResolver) -> None:
    if L.pnode.kind == "text" and L.growth == "fixed-width" and L._text_measured_w != L.w:
        _, mh = measure_text_node(L.pnode.p, L.w, resolver)
        L.h = mh
        L._text_measured_w = L.w


def _tlb(L: _LNode, resolver: FontResolver) -> tuple[float, float, float, float]:
    _text_height(L, resolver)
    pts = _corners(L, L.w, L.h)
    xs = [pt[0] for pt in pts]
    ys = [pt[1] for pt in pts]
    return L.x + min(xs), L.y + min(ys), L.x + max(xs), L.y + max(ys)


def _outer(L: _LNode, resolver: FontResolver) -> tuple[float, float]:
    a, b, c, d = _tlb(L, resolver)
    return c - a, d - b


def _inner(L: _LNode, resolver: FontResolver) -> list[float]:
    _text_height(L, resolver)
    return [L.w - (L.pad[1] + L.pad[3]), L.h - (L.pad[0] + L.pad[2])]


def _clamp_size(L: _LNode, axis: int, v: float) -> float:
    lo = L.min_w if axis == 0 else L.min_h
    hi = L.max_w if axis == 0 else L.max_h
    if lo is not None:
        v = max(float(lo), v)
    if hi is not None:
        v = min(float(hi), v)
    return v


def _group_fit(L: _LNode, resolver: FontResolver) -> None:
    bs = [_tlb(c, resolver) for c in L.children if c.enabled]
    if not bs:
        return
    L.w = max(b[2] for b in bs) - min(0.0, *(b[0] for b in bs))
    L.h = max(b[3] for b in bs) - min(0.0, *(b[1] for b in bs))


def _commit_size(L: _LNode, axis: int, v: float, resolver: FontResolver) -> None:
    v = _clamp_size(L, axis, v)
    if L.pnode.kind == "group":
        cur = _outer(L, resolver)[axis]
        if abs(cur - v) < 1e-9:
            return
        f = 0.0 if cur == 0 else v / cur
        for c in L.children:
            b = _tlb(c, resolver)
            if axis == 0:
                c.w = (b[2] - b[0]) * f or 1e-6
                c.x = b[0] * f
            else:
                c.h = (b[3] - b[1]) * f or 1e-6
                c.y = b[1] * f
        _group_fit(L, resolver)
        return
    if axis == 0:
        L.w = v
    else:
        L.h = v


def _commit_position(L: _LNode, px: float, py: float, resolver: FontResolver) -> None:
    b = _tlb(L, resolver)
    L.x = px - b[0] + L.x
    L.y = py - b[1] + L.y


def _gz(e: _LNode, t: int, resolver: FontResolver) -> None:
    for c in e.children:
        _gz(c, t, resolver)
    if e.dir is None or e.sizing[t] != 2:
        return
    n = 0.0
    r = 0
    for c in e.children:
        if not _affects(c) or c.sizing[t] == 3:
            continue
        r += 1
        a = _outer(c, resolver)[t]
        n = (n + a) if e.dir == t else max(n, a)
    if r == 0:
        return
    if e.dir == t:
        n += e.gap * (r - 1)
    pad = (e.pad[1] + e.pad[3]) if t == 0 else (e.pad[0] + e.pad[2])
    _commit_size(e, t, n + pad, resolver)


def _kz(e: _LNode, t: int, resolver: FontResolver) -> None:
    if e.dir is not None:
        n = _inner(e, resolver)
        r = 0.0
        i = 0
        if e.dir == t:
            a = 0
            for c in e.children:
                if _affects(c):
                    a += 1
                    if c.sizing[t] == 3:
                        i += 1
                    else:
                        n[t] -= _outer(c, resolver)[t]
            n[t] -= max(0, a - 1) * e.gap
            r = 0.0 if i == 0 else n[t] / i
        else:
            r = n[t]
        r = max(1.0, r)
        for c in e.children:
            if _affects(c) and c.sizing[t] == 3:
                _commit_size(c, t, r, resolver)
    for c in e.children:
        _kz(c, t, resolver)


def _qz(e: _LNode, resolver: FontResolver) -> None:
    if e.dir is not None and e.children:
        t = e.dir
        n = 0 if t == 1 else 1
        r = [e.pad[3], e.pad[0]]
        i = _inner(e, resolver)
        a = [i[0], i[1]]
        o = 0
        for c in e.children:
            if not _affects(c):
                continue
            o += 1
            s = _outer(c, resolver)
            a[0] -= s[0]
            a[1] -= s[1]
        gap = e.gap
        if o > 0:
            if e.justify == 4:
                r[t] += a[t] - gap * (o - 1)
            elif e.justify == 1:
                r[t] += (a[t] - gap * (o - 1)) / 2.0
            elif e.justify == 2:
                gap = a[t] / (o - 1) if o > 1 else 0.0
            elif e.justify == 3:
                gap = a[t] / o
                r[t] += gap / 2.0
        for c in e.children:
            if not _affects(c):
                continue
            pos = [r[0], r[1]]
            sz = _outer(c, resolver)
            if e.align == 2:
                pos[n] += i[n] - sz[n]
            elif e.align == 1:
                pos[n] += (i[n] - sz[n]) / 2.0
            _commit_position(c, pos[0], pos[1], resolver)
            r[t] += sz[t] + gap
    for c in e.children:
        _qz(c, resolver)


def _world_matrix(L: _LNode) -> list[float]:
    chain: list[_LNode] = []
    a: _LNode | None = L
    while a is not None and a.pnode.kind != "page":
        chain.append(a)
        a = a.parent
    chain.reverse()
    M = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
    for node in chain:
        c, s = math.cos(node.rotation), math.sin(node.rotation)
        fx = -1.0 if node.flip_x else 1.0
        fy = -1.0 if node.flip_y else 1.0
        loc = [c * fx, s * fx, -s * fy, c * fy, node.x, node.y]
        M = [
            M[0] * loc[0] + M[2] * loc[1],
            M[1] * loc[0] + M[3] * loc[1],
            M[0] * loc[2] + M[2] * loc[3],
            M[1] * loc[2] + M[3] * loc[3],
            M[0] * loc[4] + M[2] * loc[5] + M[4],
            M[1] * loc[4] + M[3] * loc[5] + M[5],
        ]
    return M


def _world_bounds(L: _LNode, resolver: FontResolver) -> list[float] | None:
    if L.pnode.kind == "page":
        bs = [wb for c in L.children if c.enabled for wb in [_world_bounds(c, resolver)] if wb is not None]
        if not bs:
            return None
        return [min(b[0] for b in bs), min(b[1] for b in bs), max(b[2] for b in bs), max(b[3] for b in bs)]
    _text_height(L, resolver)
    M = _world_matrix(L)
    pts = [(M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5])
           for x, y in ((0.0, 0.0), (L.w, 0.0), (0.0, L.h), (L.w, L.h))]
    return [min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts), max(p[1] for p in pts)]


def _collect_boxes(L: _LNode, out: dict[str, dict], resolver: FontResolver) -> None:
    if L.key and L.key not in out:
        loc = _tlb(L, resolver)
        wb = None if L.pnode.kind == "page" else _world_bounds(L, resolver)
        out[L.key] = {
            "x": L.x,
            "y": L.y,
            "width": L.w,
            "height": L.h,
            "local": list(loc),
            "world": wb,
        }
    for c in L.children:
        _collect_boxes(c, out, resolver)


# ---- Incremental / Partial Recalculation Cache ---------------------------------------------------------

def _subtree_hash(pn: H.PNode) -> str:
    """Fast structural digest of layout-relevant properties in a PNode subtree."""
    h = hashlib.blake2b(digest_size=12)

    def feed(n: H.PNode) -> None:
        p = n.p
        rec = (
            n.r.id, n.kind, p.get("enabled"), p.get("x"), p.get("y"), p.get("width"), p.get("height"),
            p.get("hSizing"), p.get("vSizing"), p.get("layoutMode"), p.get("gap"), p.get("padding"),
            p.get("justify"), p.get("align"), p.get("layoutPosition"), p.get("layoutIncludeStroke"),
            p.get("rotation"), p.get("flipX"), p.get("flipY"), p.get("content"), p.get("fontFamily"),
            p.get("fontSize"), p.get("fontWeight"), p.get("fontStyle"), p.get("letterSpacing"),
            p.get("lineHeight"), p.get("textGrowth"), p.get("runs"),
            p.get("minWidth"), p.get("maxWidth"), p.get("minHeight"), p.get("maxHeight"),
        )
        h.update(json.dumps(rec, sort_keys=True, default=str).encode("utf-8"))
        for c in n.children:
            feed(c)

    feed(pn)
    return h.hexdigest()


class LayoutCache:
    """Caches top-level subtree layout results so editing one frame only recomputes dirty subtrees."""

    MAX_ENTRIES = 65536

    def __init__(self):
        self._top_cache: dict[tuple[str, str], dict[str, dict]] = {}  # (env_sig, top_hash) -> boxes
        self._raw_cache: dict[tuple[str, str], dict[str, dict]] = {}  # fast path skipping H.build on unchanged raw roots
        self.stats = {"hits": 0, "misses": 0}

    def _evict_if_full(self, store: dict) -> None:
        if len(store) > self.MAX_ENTRIES:
            # Drop oldest 25% (dict preserves insertion order)
            drop = len(store) // 4
            for k in list(store)[:drop]:
                del store[k]

    def compute(self, doc: dict, *, base: Path | None = None, font_dir: Path | None = None,
                pages: list[H.PNode] | None = None) -> dict[str, dict]:
        resolver = FontResolver(doc.get("fonts"), base=base, font_dir=font_dir)
        env_sig = f"{base or ''}|{font_dir or ''}|{json.dumps(doc.get('fonts') or [], sort_keys=True)}"

        # Fast path when caller passes raw `doc` without pre-built `pages` and doc has no imports/reusable refs:
        if pages is None and not doc.get("imports"):
            has_reusable = False
            raw_pages = [p for p in (doc.get("children") or []) if isinstance(p, dict) and p.get("type") == "page"]
            for rp in raw_pages:
                for c in rp.get("children") or []:
                    if isinstance(c, dict) and (c.get("reusable") or c.get("type") in ("ref", "variants")):
                        has_reusable = True
                        break
                if has_reusable:
                    break
            if not has_reusable:
                vars_sig = hashlib.blake2b(
                    json.dumps([doc.get("variables"), doc.get("themes")], sort_keys=True, default=str).encode("utf-8"),
                    digest_size=8,
                ).hexdigest()
                variables = None
                out: dict[str, dict] = {}
                for rp in raw_pages:
                    pid = str(rp.get("id") or "")
                    ptheme = rp.get("theme") if isinstance(rp.get("theme"), dict) else None
                    ptheme_sig = json.dumps(ptheme, sort_keys=True) if ptheme else ""
                    out[pid] = {"x": 0.0, "y": 0.0, "width": 0.0, "height": 0.0,
                                "local": [0.0, 0.0, 0.0, 0.0], "world": None}
                    for raw_top in rp.get("children") or []:
                        if not isinstance(raw_top, dict):
                            continue
                        rhash = hashlib.blake2b(
                            json.dumps(raw_top, sort_keys=False, separators=(",", ":"), default=str).encode("utf-8"),
                            digest_size=12,
                        ).hexdigest()
                        rk = (f"{env_sig}|{vars_sig}|{ptheme_sig}", rhash)
                        cached = self._raw_cache.get(rk)
                        if cached is not None:
                            self.stats["hits"] += 1
                            out.update(cached)
                            continue
                        self.stats["misses"] += 1
                        if variables is None:
                            variables = H.Variables(doc, base=base)
                        mini_doc = {
                            "version": doc.get("version", "2.26"),
                            "variables": doc.get("variables"),
                            "themes": doc.get("themes"),
                            "children": [{"type": "page", "id": pid, **({"theme": ptheme} if ptheme else {}),
                                          "children": [raw_top]}],
                        }
                        exp = expand(mini_doc, base=base)
                        pnode_pg = H.build(exp.pages[0], None, variables.default_theme, variables)
                        sub_boxes = _layout_subtree(pnode_pg.children[0], resolver) if pnode_pg.children else {}
                        self._evict_if_full(self._raw_cache)
                        self._raw_cache[rk] = sub_boxes
                        out.update(sub_boxes)
                return out

        if pages is None:
            reg = ImportRegistry(doc, base)
            exp = expand(doc, base=base)
            variables = H.Variables(doc, base=base, _registry=reg)
            pages = [H.build(p, None, variables.default_theme, variables) for p in exp.pages]
        out = {}
        for pg in pages:
            out[pg.r.id] = {"x": 0.0, "y": 0.0, "width": 0.0, "height": 0.0,
                            "local": [0.0, 0.0, 0.0, 0.0], "world": None}
            for top in pg.children:
                sig = _subtree_hash(top)
                ck = (env_sig, sig)
                cached = self._top_cache.get(ck)
                if cached is not None:
                    self.stats["hits"] += 1
                    out.update(cached)
                    continue
                self.stats["misses"] += 1
                sub_boxes = _layout_subtree(top, resolver)
                self._evict_if_full(self._top_cache)
                self._top_cache[ck] = sub_boxes
                out.update(sub_boxes)
        return out


def _layout_subtree(top: H.PNode, resolver: FontResolver) -> dict[str, dict]:
    L = _build_lnode(top, None, resolver)
    _gz(L, 0, resolver)
    _kz(L, 0, resolver)
    _gz(L, 1, resolver)
    _kz(L, 1, resolver)
    _qz(L, resolver)
    boxes: dict[str, dict] = {}
    _collect_boxes(L, boxes, resolver)
    return boxes


_DEFAULT_CACHE = LayoutCache()


def compute_layout(doc: dict, *, base: Path | None = None, font_dir: Path | None = None,
                   pages: list[H.PNode] | None = None, cache: LayoutCache | None = None) -> dict[str, dict]:
    """Compute layout boxes for every node in `doc` using the shared pure-Python layout engine.

    Returns `{layout_key: {x, y, width, height, local: [x0,y0,x1,y1], world: [x0,y0,x1,y1]|None}}`,
    matching the exact schema of `sandbox.js`'s `layoutBoxes()`.
    """
    return (cache or _DEFAULT_CACHE).compute(doc, base=base, font_dir=font_dir, pages=pages)


__all__ = ["FALLBACK_FONTS", "FontResolver", "LayoutCache", "compute_layout", "measure_text_node"]
