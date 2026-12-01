"""JavaScript value semantics needed to mirror Pen's validator and migrations exactly.

Pen's code runs on parsed JSON in JavaScript. A few JS behaviours differ from Python and change results:
`typeof [] === "object"`, booleans are not numbers, keys can hold `undefined`, `Object.keys` puts
integer-like keys first, and `JSON.stringify` formats numbers its own way. This module models only those.
"""
from __future__ import annotations

import json
import math
import re
from urllib.parse import quote as url_quote


class _Undefined:
    """JavaScript `undefined`. Stored as a dict value when Pen assigns a possibly-undefined result."""

    _instance = None

    def __new__(cls):
        if cls._instance is None:
            cls._instance = super().__new__(cls)
        return cls._instance

    def __repr__(self) -> str:
        return "undefined"

    def __bool__(self) -> bool:
        return False


UNDEF = _Undefined()


def typeof(v) -> str:
    if v is UNDEF:
        return "undefined"
    if v is None or isinstance(v, (dict, list)):
        return "object"
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, (int, float)):
        return "number"
    if isinstance(v, str):
        return "string"
    raise TypeError(f"not a JSON value: {type(v).__name__}")


def is_object(v) -> bool:
    """`typeof v == "object" && v !== null` (arrays included)."""
    return isinstance(v, (dict, list))


def is_number(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def get(o, key: str):
    """Property read `o[key]` on a JSON object or array; missing reads give UNDEF."""
    if isinstance(o, dict):
        return o.get(key, UNDEF)
    if isinstance(o, list):
        if key == "length":
            return len(o)
        if _ARRAY_INDEX.fullmatch(key) and int(key) < len(o):
            return o[int(key)]
    return UNDEF


def has(o, key: str) -> bool:
    """The `in` operator: own keys, including keys whose value is undefined."""
    if isinstance(o, dict):
        return key in o
    if isinstance(o, list):
        return key == "length" or (bool(_ARRAY_INDEX.fullmatch(key)) and int(key) < len(o))
    return False


_ARRAY_INDEX = re.compile(r"0|[1-9][0-9]*")


def _is_array_index(k: str) -> bool:
    return bool(_ARRAY_INDEX.fullmatch(k)) and int(k) < 2**32 - 1


def keys(o) -> list[str]:
    """`Object.keys`: integer-like keys ascending, then the rest in insertion order."""
    if isinstance(o, list):
        return [str(i) for i in range(len(o))]
    ints = sorted((k for k in o if _is_array_index(k)), key=int)
    return ints + [k for k in o if not _is_array_index(k)]


def number_to_string(x) -> str:
    """ECMAScript Number::toString for finite and non-finite doubles."""
    if isinstance(x, int):
        if abs(x) < 2**53:
            return str(x)
        x = float(x)
    if math.isnan(x):
        return "NaN"
    if math.isinf(x):
        return "Infinity" if x > 0 else "-Infinity"
    if x == 0:
        return "0"
    sign = "-" if x < 0 else ""
    digits, exp = _shortest_digits(abs(x))
    k = len(digits)
    n = exp + k  # position of the decimal point relative to the digit string
    if k <= n <= 21:
        return sign + digits + "0" * (n - k)
    if 0 < n <= 21:
        return sign + digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return sign + "0." + "0" * (-n) + digits
    e = n - 1
    mant = digits[0] + ("." + digits[1:] if k > 1 else "")
    return sign + mant + "e" + ("+" if e >= 0 else "-") + str(abs(e))


def _shortest_digits(x: float) -> tuple[str, int]:
    """Shortest round-trip decimal digits of a positive double, as (digits, exponent)."""
    r = repr(x)
    if "e" in r or "E" in r:
        mant, e = re.split("[eE]", r)
        exp = int(e)
    else:
        mant, exp = r, 0
    if "." in mant:
        whole, frac = mant.split(".")
    else:
        whole, frac = mant, ""
    if frac == "0":
        frac = ""
    digits = (whole + frac).lstrip("0")
    exp -= len(frac)
    stripped = digits.rstrip("0")
    exp += len(digits) - len(stripped)
    return stripped or "0", exp


def stringify(v, indent: str | None = None) -> str:
    """`JSON.stringify(v, null, indent)`: JS number formatting, integer-like keys first, lone surrogates
    escaped (well-formed JSON.stringify), undefined members dropped."""
    if v is UNDEF:
        return "undefined"  # JSON.stringify(undefined) returns undefined; message concatenation shows this
    return _stringify(v, indent or "", "")


_SHORT_ESCAPES = {'"': '\\"', "\\": "\\\\", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t"}


def quote(s: str) -> str:
    """A JSON string literal as `JSON.stringify` writes it (non-ASCII kept, lone surrogates escaped)."""
    out = ['"']
    for ch in s:
        o = ord(ch)
        if ch in _SHORT_ESCAPES:
            out.append(_SHORT_ESCAPES[ch])
        elif o < 0x20 or 0xD800 <= o <= 0xDFFF:
            out.append("\\u%04x" % o)
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _stringify(v, indent: str, level: str) -> str:
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, (int, float)):
        if isinstance(v, float) and not math.isfinite(v):
            return "null"
        return number_to_string(v)
    if isinstance(v, str):
        return quote(v)
    inner = level + indent
    if isinstance(v, list):
        items = ["null" if x is UNDEF else _stringify(x, indent, inner) for x in v]
        open_, close = "[", "]"
    elif isinstance(v, dict):
        sep = ": " if indent else ":"
        items = [quote(k) + sep + _stringify(v[k], indent, inner) for k in keys(v) if v[k] is not UNDEF]
        open_, close = "{", "}"
    else:
        raise TypeError(type(v).__name__)
    if not items:
        return open_ + close
    if not indent:
        return open_ + ",".join(items) + close
    return open_ + "\n" + inner + (",\n" + inner).join(items) + "\n" + level + close


def to_plain(v):
    """Drop UNDEF-valued keys and array holes the way JSON.stringify would, for saving or comparing."""
    if isinstance(v, dict):
        return {k: to_plain(v[k]) for k in keys(v) if v[k] is not UNDEF}
    if isinstance(v, list):
        return [None if x is UNDEF else to_plain(x) for x in v]
    if isinstance(v, float) and not math.isfinite(v):
        return None
    return v


def encode_uri_component(s: str) -> str:
    """`encodeURIComponent`. Raises ValueError on lone surrogates, as JS raises URIError."""
    try:
        return url_quote(s, safe="-_.!~*'()", encoding="utf-8", errors="strict")
    except UnicodeEncodeError as exc:
        raise ValueError("URI malformed") from exc
