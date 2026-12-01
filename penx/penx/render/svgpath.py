"""Tight bounds of SVG path data, which Pen uses as a path node's geometry box when it has no `viewBox`.

Lines and Bezier curves use exact extrema. Elliptical arcs are bounded by sampling (unverified against
Skia's `computeTightBounds` to the last decimal; error is below 0.1% of the arc's radius).
"""
from __future__ import annotations

import math
import re

TOKEN = re.compile(r"[MmZzLlHhVvCcSsQqTtAa]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?")
ARGS = {"M": 2, "L": 2, "H": 1, "V": 1, "C": 6, "S": 4, "Q": 4, "T": 2, "A": 7, "Z": 0}


class PathError(ValueError):
    pass


def _cubic_extrema(p0, p1, p2, p3):
    out = []
    a = -p0 + 3 * p1 - 3 * p2 + p3
    b = 2 * (p0 - 2 * p1 + p2)
    c = p1 - p0
    if abs(a) < 1e-12:
        if abs(b) > 1e-12:
            out.append(-c / b)
    else:
        disc = b * b - 4 * a * c
        if disc >= 0:
            s = math.sqrt(disc)
            out += [(-b + s) / (2 * a), (-b - s) / (2 * a)]
    return [t for t in out if 0 < t < 1]


def _cubic_at(p0, p1, p2, p3, t):
    u = 1 - t
    return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3


def _arc_points(x1, y1, rx, ry, phi, large, sweep, x2, y2, n=64):
    """Endpoint-to-center conversion (SVG implementation notes F.6.5), then samples along the arc."""
    if rx == 0 or ry == 0:
        return [(x2, y2)]
    rx, ry = abs(rx), abs(ry)
    cp, sp = math.cos(phi), math.sin(phi)
    dx, dy = (x1 - x2) / 2, (y1 - y2) / 2
    x1p, y1p = cp * dx + sp * dy, -sp * dx + cp * dy
    lam = (x1p / rx) ** 2 + (y1p / ry) ** 2
    if lam > 1:
        rx, ry = rx * math.sqrt(lam), ry * math.sqrt(lam)
    num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p
    den = rx * rx * y1p * y1p + ry * ry * x1p * x1p
    co = math.sqrt(max(0.0, num / den)) if den else 0.0
    if large == sweep:
        co = -co
    cxp, cyp = co * rx * y1p / ry, -co * ry * x1p / rx
    cx = cp * cxp - sp * cyp + (x1 + x2) / 2
    cy = sp * cxp + cp * cyp + (y1 + y2) / 2

    def ang(ux, uy, vx, vy):
        return math.atan2(ux * vy - uy * vx, ux * vx + uy * vy)

    t1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry)
    dt = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry)
    if not sweep and dt > 0:
        dt -= 2 * math.pi
    elif sweep and dt < 0:
        dt += 2 * math.pi
    pts = []
    for i in range(1, n + 1):
        t = t1 + dt * i / n
        x, y = rx * math.cos(t), ry * math.sin(t)
        pts.append((cp * x - sp * y + cx, sp * x + cp * y + cy))
    return pts


def bounds(d: str) -> tuple[float, float, float, float] | None:
    """(minX, minY, maxX, maxY) of the drawn outline, or None for empty data."""
    toks = TOKEN.findall(d)
    if not toks:
        return None
    xs: list[float] = []
    ys: list[float] = []
    i = 0
    cmd = None
    cx = cy = sx = sy = 0.0
    lc = None  # last control point for S/T
    prev = ""

    def add(x, y):
        xs.append(x)
        ys.append(y)

    while i < len(toks):
        t = toks[i]
        if t.isalpha():
            cmd = t
            i += 1
            if cmd in "Zz":
                cx, cy = sx, sy
                prev, lc = "Z", None
                continue
        elif cmd is None:
            raise PathError("path data must start with a command")
        up = cmd.upper()
        n = ARGS[up]
        if n == 0:  # a number after Z: SVG path data is in error from here
            raise PathError(f"unexpected number {t!r} after {cmd}")
        if i + n > len(toks):
            raise PathError(f"truncated {cmd} command")
        try:
            a = [float(x) for x in toks[i:i + n]]
        except ValueError as exc:
            raise PathError(str(exc)) from None
        i += n
        rel = cmd.islower()
        ox, oy = (cx, cy) if rel else (0.0, 0.0)
        if up == "M":
            cx, cy = a[0] + ox, a[1] + oy
            sx, sy = cx, cy
            add(cx, cy)
            cmd = "l" if rel else "L"
            lc = None
        elif up == "L":
            cx, cy = a[0] + ox, a[1] + oy
            add(cx, cy)
            lc = None
        elif up == "H":
            cx = a[0] + (cx if rel else 0.0)
            add(cx, cy)
            lc = None
        elif up == "V":
            cy = a[0] + (cy if rel else 0.0)
            add(cx, cy)
            lc = None
        elif up in ("C", "S"):
            if up == "C":
                x1, y1, x2, y2, x, y = a[0] + ox, a[1] + oy, a[2] + ox, a[3] + oy, a[4] + ox, a[5] + oy
            else:
                x1, y1 = (2 * cx - lc[0], 2 * cy - lc[1]) if lc and prev in "CS" else (cx, cy)
                x2, y2, x, y = a[0] + ox, a[1] + oy, a[2] + ox, a[3] + oy
            for tt in _cubic_extrema(cx, x1, x2, x):
                add(_cubic_at(cx, x1, x2, x, tt), _cubic_at(cy, y1, y2, y, tt))
            for tt in _cubic_extrema(cy, y1, y2, y):
                add(_cubic_at(cx, x1, x2, x, tt), _cubic_at(cy, y1, y2, y, tt))
            add(x, y)
            lc = (x2, y2)
            cx, cy = x, y
        elif up in ("Q", "T"):
            if up == "Q":
                qx, qy, x, y = a[0] + ox, a[1] + oy, a[2] + ox, a[3] + oy
            else:
                qx, qy = (2 * cx - lc[0], 2 * cy - lc[1]) if lc and prev in "QT" else (cx, cy)
                x, y = a[0] + ox, a[1] + oy
            # elevate to cubic
            x1, y1 = cx + 2 / 3 * (qx - cx), cy + 2 / 3 * (qy - cy)
            x2, y2 = x + 2 / 3 * (qx - x), y + 2 / 3 * (qy - y)
            for tt in _cubic_extrema(cx, x1, x2, x) + _cubic_extrema(cy, y1, y2, y):
                add(_cubic_at(cx, x1, x2, x, tt), _cubic_at(cy, y1, y2, y, tt))
            add(x, y)
            lc = (qx, qy)
            cx, cy = x, y
        elif up == "A":
            x, y = a[5] + ox, a[6] + oy
            for px, py in _arc_points(cx, cy, a[0], a[1], math.radians(a[2]), a[3] != 0, a[4] != 0, x, y):
                add(px, py)
            cx, cy = x, y
            lc = None
        prev = up
    if not xs:
        return None
    return min(xs), min(ys), max(xs), max(ys)
