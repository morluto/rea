"""Pure-Python SVG path stroke-to-outline expansion (roadmap M3 & M4, zero Pen/wasm dependency).

Converts stroked SVG paths (M/L/H/V/C/S/Q/T/A/Z) into filled vector outline paths:
- Supports `center`, `inside` (`inner`), and `outside` (`outer`) stroke alignments;
- Supports `butt`, `round` (quadratic/cubic circular arcs), and `square` line caps;
- Supports `miter` (with miter limit), `bevel`, and `round` line joins;
- Supports `strokeDash` dash-array subdivision before outlining;
- Supports optional pre-transform `(sx, sy, tx, ty)` so `viewBox`-scaled paths are stroked at true pixel width.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

from . import svgpath
from ..jsval import number_to_string


def _fmt(v: float) -> str:
    r = round(v * 1000.0) / 1000.0
    return "0" if abs(r) < 1e-9 else number_to_string(r)


@dataclass
class _Subpath:
    pts: list[tuple[float, float]]
    closed: bool = False


def _flatten_cubic(p0, p1, p2, p3, tol: float = 0.25) -> list[tuple[float, float]]:
    """Adaptive recursive De Casteljau flattening of a cubic Bezier into polyline points (excluding p0)."""
    out: list[tuple[float, float]] = []

    def rec(a, b, c, d, depth: int):
        # Distance of control points from chord a->d
        dx, dy = d[0] - a[0], d[1] - a[1]
        d2 = dx * dx + dy * dy
        if d2 < 1e-12:
            err = max(math.hypot(b[0] - a[0], b[1] - a[1]), math.hypot(c[0] - a[0], c[1] - a[1]))
        else:
            inv = 1.0 / math.sqrt(d2)
            err = max(abs((b[0] - a[0]) * dy - (b[1] - a[1]) * dx) * inv,
                      abs((c[0] - a[0]) * dy - (c[1] - a[1]) * dx) * inv)
        if err <= tol or depth >= 8:
            out.append(d)
            return
        ab = ((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5)
        bc = ((b[0] + c[0]) * 0.5, (b[1] + c[1]) * 0.5)
        cd = ((c[0] + d[0]) * 0.5, (c[1] + d[1]) * 0.5)
        abc = ((ab[0] + bc[0]) * 0.5, (ab[1] + bc[1]) * 0.5)
        bcd = ((bc[0] + cd[0]) * 0.5, (bc[1] + cd[1]) * 0.5)
        mid = ((abc[0] + bcd[0]) * 0.5, (abc[1] + bcd[1]) * 0.5)
        rec(a, ab, abc, mid, depth + 1)
        rec(mid, bcd, cd, d, depth + 1)

    rec(p0, p1, p2, p3, 0)
    return out


def parse_to_polylines(d: str, sx: float = 1.0, sy: float = 1.0, tx: float = 0.0, ty: float = 0.0,
                       tol: float = 0.25) -> list[_Subpath]:
    """Parse SVG path data `d` into transformed flattened polylines."""
    toks = svgpath.TOKEN.findall(d)
    if not toks:
        return []
    subpaths: list[_Subpath] = []
    cur: _Subpath | None = None
    cx = cy = sx0 = sy0 = 0.0
    lc = None
    prev = ""
    cmd = None
    i = 0

    def xf(x: float, y: float) -> tuple[float, float]:
        return x * sx + tx, y * sy + ty

    def push(x: float, y: float) -> None:
        nonlocal cur
        pt = xf(x, y)
        if cur is None:
            cur = _Subpath([pt], False)
            subpaths.append(cur)
        elif not cur.pts or math.hypot(pt[0] - cur.pts[-1][0], pt[1] - cur.pts[-1][1]) > 1e-6:
            cur.pts.append(pt)

    while i < len(toks):
        t = toks[i]
        if t.isalpha():
            cmd = t
            i += 1
            if cmd in "Zz":
                if cur is not None:
                    cur.closed = True
                cx, cy = sx0, sy0
                prev, lc = "Z", None
                continue
        elif cmd is None:
            break
        up = cmd.upper()
        n = svgpath.ARGS.get(up, 0)
        if n == 0 or i + n > len(toks):
            break
        try:
            a = [float(x) for x in toks[i:i + n]]
        except ValueError:
            break
        i += n
        rel = cmd.islower()
        ox, oy = (cx, cy) if rel else (0.0, 0.0)
        if up == "M":
            cx, cy = a[0] + ox, a[1] + oy
            sx0, sy0 = cx, cy
            cur = _Subpath([xf(cx, cy)], False)
            subpaths.append(cur)
            cmd = "l" if rel else "L"
            lc = None
        elif up == "L":
            cx, cy = a[0] + ox, a[1] + oy
            push(cx, cy)
            lc = None
        elif up == "H":
            cx = a[0] + (cx if rel else 0.0)
            push(cx, cy)
            lc = None
        elif up == "V":
            cy = a[0] + (cy if rel else 0.0)
            push(cx, cy)
            lc = None
        elif up in ("C", "S"):
            if up == "C":
                x1, y1, x2, y2, x, y = a[0] + ox, a[1] + oy, a[2] + ox, a[3] + oy, a[4] + ox, a[5] + oy
            else:
                x1, y1 = (2 * cx - lc[0], 2 * cy - lc[1]) if lc and prev in "CS" else (cx, cy)
                x2, y2, x, y = a[0] + ox, a[1] + oy, a[2] + ox, a[3] + oy
            for pt in _flatten_cubic(xf(cx, cy), xf(x1, y1), xf(x2, y2), xf(x, y), tol):
                if cur is None:
                    cur = _Subpath([xf(cx, cy)], False)
                    subpaths.append(cur)
                if math.hypot(pt[0] - cur.pts[-1][0], pt[1] - cur.pts[-1][1]) > 1e-6:
                    cur.pts.append(pt)
            lc = (x2, y2)
            cx, cy = x, y
        elif up in ("Q", "T"):
            if up == "Q":
                qx, qy, x, y = a[0] + ox, a[1] + oy, a[2] + ox, a[3] + oy
            else:
                qx, qy = (2 * cx - lc[0], 2 * cy - lc[1]) if lc and prev in "QT" else (cx, cy)
                x, y = a[0] + ox, a[1] + oy
            x1, y1 = cx + 2 / 3 * (qx - cx), cy + 2 / 3 * (qy - cy)
            x2, y2 = x + 2 / 3 * (qx - x), y + 2 / 3 * (qy - y)
            for pt in _flatten_cubic(xf(cx, cy), xf(x1, y1), xf(x2, y2), xf(x, y), tol):
                if cur is None:
                    cur = _Subpath([xf(cx, cy)], False)
                    subpaths.append(cur)
                if math.hypot(pt[0] - cur.pts[-1][0], pt[1] - cur.pts[-1][1]) > 1e-6:
                    cur.pts.append(pt)
            lc = (qx, qy)
            cx, cy = x, y
        elif up == "A":
            x, y = a[5] + ox, a[6] + oy
            for px, py in svgpath._arc_points(cx, cy, a[0], a[1], math.radians(a[2]), a[3] != 0, a[4] != 0, x, y, n=32):
                push(px, py)
            cx, cy = x, y
            lc = None
        prev = up
    # Remove degenerate closing duplicate vertex on closed paths
    for sp in subpaths:
        if sp.closed and len(sp.pts) > 1 and math.hypot(sp.pts[0][0] - sp.pts[-1][0], sp.pts[0][1] - sp.pts[-1][1]) < 1e-5:
            sp.pts.pop()
    return [sp for sp in subpaths if sp.pts]


def _dash_subpath(sp: _Subpath, dash: list[float]) -> list[_Subpath]:
    """Split a polyline into dashed open subpaths."""
    seq = list(dash) * (2 if len(dash) % 2 else 1)
    if not seq or sum(seq) <= 1e-9:
        return [sp]
    pts = list(sp.pts)
    if sp.closed and len(pts) >= 2:
        pts.append(pts[0])
    if len(pts) < 2:
        return [sp]
    out: list[_Subpath] = []
    di = 0
    rem = seq[0]
    drawing = True
    cur_pts: list[tuple[float, float]] = [pts[0]] if drawing else []
    for k in range(len(pts) - 1):
        ax, ay = pts[k]
        bx, by = pts[k + 1]
        seg_len = math.hypot(bx - ax, by - ay)
        if seg_len < 1e-9:
            continue
        pos = 0.0
        while pos < seg_len - 1e-9:
            take = min(rem, seg_len - pos)
            t = (pos + take) / seg_len
            nx, ny = ax + (bx - ax) * t, ay + (by - ay) * t
            if drawing:
                cur_pts.append((nx, ny))
            pos += take
            rem -= take
            if rem <= 1e-9:
                if drawing and len(cur_pts) >= 2:
                    out.append(_Subpath(cur_pts, False))
                di = (di + 1) % len(seq)
                rem = seq[di]
                drawing = (di % 2 == 0)
                cur_pts = [(nx, ny)] if drawing else []
    if drawing and len(cur_pts) >= 2:
        out.append(_Subpath(cur_pts, False))
    return out


def _arc_quads(cx: float, cy: float, r: float, a0: float, da: float) -> list[tuple[str, tuple]]:
    """Approximate a circular arc with quadratic Bezier segments (matching Skia `Path.makeStroked` 22.5° Q steps)."""
    if abs(da) < 1e-6 or r <= 1e-9:
        return []
    steps = max(1, int(math.ceil(abs(da) / (math.pi / 8.0))))
    step = da / steps
    cmds = []
    for i in range(steps):
        t0 = a0 + i * step
        t1 = t0 + step
        tm = (t0 + t1) * 0.5
        sec = 1.0 / math.cos(step * 0.5)
        qx = cx + r * sec * math.cos(tm)
        qy = cy + r * sec * math.sin(tm)
        ex = cx + r * math.cos(t1)
        ey = cy + r * math.sin(t1)
        cmds.append(("Q", (qx, qy, ex, ey)))
    return cmds


def _signed_area(pts: list[tuple[float, float]]) -> float:
    s = 0.0
    n = len(pts)
    for i in range(n):
        x0, y0 = pts[i]
        x1, y1 = pts[(i + 1) % n]
        s += x0 * y1 - x1 * y0
    return 0.5 * s


def _emit_corner(cmds: list[tuple[str, tuple]], vx: float, vy: float,
                 p_in: tuple[float, float], p_out: tuple[float, float],
                 n1: tuple[float, float], n2: tuple[float, float], radius: float,
                 join: str, miter_limit: float, side: float) -> None:
    """Emit the corner connecting the end of edge 1 (`p_in`) to the start of edge 2 (`p_out`)."""
    cross = n1[0] * n2[1] - n1[1] * n2[0]
    dot = max(-1.0, min(1.0, n1[0] * n2[0] + n1[1] * n2[1]))
    if abs(cross) < 1e-6 and dot > 0:
        cmds.append(("L", p_out))
        return
    # In screen coords (y down), normal n = (-ty, tx) lies to the RIGHT of travel.
    # A clockwise turn has cross = n1 x n2 > 0, making +n the inner bend and -n the outer bend.
    is_outer = (cross * side < 0) if radius >= 0 else (cross * side > 0)
    if not is_outer:
        # Skia SkStroker inner join: route p_in -> vertex -> p_out (same winding with nonzero fill, no notch).
        cmds.append(("L", p_in))
        cmds.append(("L", (vx, vy)))
        cmds.append(("L", p_out))
        return
    cmds.append(("L", p_in))
    r = abs(radius)
    if join == "round":
        a0 = math.atan2(p_in[1] - vy, p_in[0] - vx)
        a1 = math.atan2(p_out[1] - vy, p_out[0] - vx)
        da = a1 - a0
        while da > math.pi:
            da -= 2 * math.pi
        while da <= -math.pi:
            da += 2 * math.pi
        cmds.extend(_arc_quads(vx, vy, r, a0, da))
        return
    if join == "miter":
        denom = n1[0] * n2[1] - n1[1] * n2[0]
        if abs(denom) > 1e-7:
            t1 = (-n1[1], n1[0])
            t2 = (-n2[1], n2[0])
            dx, dy = p_out[0] - p_in[0], p_out[1] - p_in[1]
            u = (dx * t2[1] - dy * t2[0]) / (t1[0] * t2[1] - t1[1] * t2[0])
            mx, my = p_in[0] + u * t1[0], p_in[1] + u * t1[1]
            if r > 0 and math.hypot(mx - vx, my - vy) / r <= miter_limit:
                cmds.append(("L", (mx, my)))
                cmds.append(("L", p_out))
                return
    cmds.append(("L", p_out))


def _cap_cmds(vx: float, vy: float, tx: float, ty: float, half: float, cap: str,
              p_start: tuple[float, float], p_end: tuple[float, float]) -> list[tuple[str, tuple]]:
    """Build end-cap commands at `(vx, vy)` with outward tangent `(tx, ty)`."""
    if cap == "round":
        a0 = math.atan2(p_start[1] - vy, p_start[0] - vx)
        # Sweep -pi or +pi so midpoint aligns with outward tangent (tx, ty)
        a_mid = math.atan2(ty, tx)
        da = a_mid - a0
        while da > math.pi:
            da -= 2 * math.pi
        while da < -math.pi:
            da += 2 * math.pi
        sweep = math.pi if da >= 0 else -math.pi
        return _arc_quads(vx, vy, half, a0, sweep)
    if cap == "square":
        c1 = (p_start[0] + tx * half, p_start[1] + ty * half)
        c2 = (p_end[0] + tx * half, p_end[1] + ty * half)
        return [("L", c1), ("L", c2), ("L", p_end)]
    return [("L", p_end)]


def _fmt_compact(v: float) -> str:
    r = round(v * 1000.0) / 1000.0
    if abs(r) < 1e-9:
        return "0"
    s = f"{r:.3f}".rstrip("0").rstrip(".")
    if s.startswith("0."):
        return s[1:]
    if s.startswith("-0."):
        return "-" + s[2:]
    return s


def _render_cmds(cmds: list[tuple[str, tuple]]) -> str:
    """Serialize stroke outline commands in compact relative SVG path syntax (matching Pen/SVGO output)."""
    out: list[str] = []
    cx = cy = sx = sy = 0.0
    prev_cmd = ""
    for op, args in cmds:
        if op == "Z":
            out.append("z")
            cx, cy = sx, sy
            prev_cmd = "z"
        elif op == "M":
            x, y = round(args[0] * 1000.0) / 1000.0, round(args[1] * 1000.0) / 1000.0
            s1, s2 = _fmt_compact(x), _fmt_compact(y)
            out.append("M" + s1 + ("" if s2.startswith("-") else " ") + s2)
            cx = sx = x
            cy = sy = y
            prev_cmd = "M"
        elif op == "L":
            x, y = round(args[0] * 1000.0) / 1000.0, round(args[1] * 1000.0) / 1000.0
            dx, dy = x - cx, y - cy
            if abs(dx) < 1e-6 and abs(dy) < 1e-6:
                continue
            if abs(dx) < 1e-6:
                s = _fmt_compact(dy)
                out.append(("" if prev_cmd == "v" else "v") + ("" if prev_cmd != "v" or s.startswith("-") else " ") + s)
                prev_cmd = "v"
            elif abs(dy) < 1e-6:
                s = _fmt_compact(dx)
                out.append(("" if prev_cmd == "h" else "h") + ("" if prev_cmd != "h" or s.startswith("-") else " ") + s)
                prev_cmd = "h"
            else:
                pfx = "" if prev_cmd == "l" else "l"
                s1, s2 = _fmt_compact(dx), _fmt_compact(dy)
                out.append(pfx + ("" if pfx or s1.startswith("-") else " ") + s1 + ("" if s2.startswith("-") else " ") + s2)
                prev_cmd = "l"
            cx, cy = x, y
        elif op == "Q":
            x1, y1, x2, y2 = (round(v * 1000.0) / 1000.0 for v in args)
            vals = [_fmt_compact(x1 - cx), _fmt_compact(y1 - cy), _fmt_compact(x2 - cx), _fmt_compact(y2 - cy)]
            pfx = "" if prev_cmd == "q" else "q"
            seg = pfx
            for j, v in enumerate(vals):
                if j == 0 and pfx:
                    seg += v
                elif v.startswith("-"):
                    seg += v
                else:
                    seg += " " + v
            out.append(seg)
            cx, cy = x2, y2
            prev_cmd = "q"
    return "".join(out)


def _offset_contour(pts: list[tuple[float, float]], offset: float, join: str, miter_limit: float) -> str:
    """Single closed offset contour at signed distance `offset` to the left of directed edges."""
    n = len(pts)
    if n < 2:
        return ""
    normals = []
    for i in range(n):
        ax, ay = pts[i]
        bx, by = pts[(i + 1) % n]
        L = math.hypot(bx - ax, by - ay) or 1.0
        normals.append((-(by - ay) / L, (bx - ax) / L))
    cmds: list[tuple[str, tuple]] = []
    side = 1.0 if offset >= 0 else -1.0
    start = (pts[0][0] + normals[0][0] * offset, pts[0][1] + normals[0][1] * offset)
    cmds.append(("M", start))
    for i in range(n):
        nxt = (i + 1) % n
        n1, n2 = normals[i], normals[nxt]
        p_in = (pts[nxt][0] + n1[0] * offset, pts[nxt][1] + n1[1] * offset)
        p_out = (pts[nxt][0] + n2[0] * offset, pts[nxt][1] + n2[1] * offset)
        _emit_corner(cmds, pts[nxt][0], pts[nxt][1], p_in, p_out, n1, n2, abs(offset), join, miter_limit, side)
    # Sync start M point with the closing corner if the last command trimmed vertex 0
    if len(cmds) > 1 and cmds[-1][0] == "L":
        cmds[0] = ("M", cmds[-1][1])
    cmds.append(("Z", ()))
    return _render_cmds(cmds)


def _stroke_open(pts: list[tuple[float, float]], half: float, cap: str, join: str, miter_limit: float) -> str:
    if len(pts) == 1:
        if cap == "butt":
            return ""
        x, y = pts[0]
        if cap == "round":
            cmds = [("M", (x + half, y))] + _arc_quads(x, y, half, 0.0, 2 * math.pi) + [("Z", ())]
            return _render_cmds(cmds)
        return _render_cmds([("M", (x - half, y - half)), ("L", (x + half, y - half)),
                             ("L", (x + half, y + half)), ("L", (x - half, y + half)), ("Z", ())])
    segs = []
    for i in range(len(pts) - 1):
        ax, ay = pts[i]
        bx, by = pts[i + 1]
        L = math.hypot(bx - ax, by - ay)
        if L > 1e-7:
            tx, ty = (bx - ax) / L, (by - ay) / L
            segs.append((pts[i], pts[i + 1], (tx, ty), (-ty, tx)))
    if not segs:
        return ""
    cmds: list[tuple[str, tuple]] = []
    # Forward along -normal side (left of travel in y-down screen coords -> CW outer contour matching Skia)
    s0 = (segs[0][0][0] - segs[0][3][0] * half, segs[0][0][1] - segs[0][3][1] * half)
    cmds.append(("M", s0))
    for i, (a, b, _, n1) in enumerate(segs):
        p_end = (b[0] - n1[0] * half, b[1] - n1[1] * half)
        if i + 1 < len(segs):
            n2 = segs[i + 1][3]
            p_next = (b[0] - n2[0] * half, b[1] - n2[1] * half)
            _emit_corner(cmds, b[0], b[1], p_end, p_next, n1, n2, half, join, miter_limit, -1.0)
        else:
            cmds.append(("L", p_end))
    # End cap at last vertex
    last_pt, last_t, last_n = segs[-1][1], segs[-1][2], segs[-1][3]
    end_left = (last_pt[0] - last_n[0] * half, last_pt[1] - last_n[1] * half)
    end_right = (last_pt[0] + last_n[0] * half, last_pt[1] + last_n[1] * half)
    cmds.extend(_cap_cmds(last_pt[0], last_pt[1], last_t[0], last_t[1], half, cap, end_left, end_right))
    # Backward along +normal side
    for i in range(len(segs) - 1, -1, -1):
        a, b, _, n1 = segs[i]
        p_a = (a[0] + n1[0] * half, a[1] + n1[1] * half)
        if i > 0:
            n2 = segs[i - 1][3]
            p_prev = (a[0] + n2[0] * half, a[1] + n2[1] * half)
            _emit_corner(cmds, a[0], a[1], p_a, p_prev, (-n1[0], -n1[1]), (-n2[0], -n2[1]),
                         half, join, miter_limit, -1.0)
        else:
            cmds.append(("L", p_a))
    # Start cap at first vertex
    first_pt, first_t, first_n = segs[0][0], segs[0][2], segs[0][3]
    start_right = (first_pt[0] + first_n[0] * half, first_pt[1] + first_n[1] * half)
    cmds.extend(_cap_cmds(first_pt[0], first_pt[1], -first_t[0], -first_t[1], half, cap, start_right, s0))
    cmds.append(("Z", ()))
    return _render_cmds(cmds)


def _stroke_closed(pts: list[tuple[float, float]], width: float, align: str, join: str, miter_limit: float) -> str:
    if len(pts) < 3:
        return _stroke_open(pts, width * 0.5, "butt", join, miter_limit)
    area = _signed_area(pts)
    # Orient CCW (positive area in math coords, or consistent sign):
    # For a polygon in screen coords (y down): clockwise visual has positive signed area;
    # left normal (-dy, dx) points INWARD for area > 0 and OUTWARD for area < 0.
    inward_sign = 1.0 if area > 0 else -1.0
    if align in ("inside", "inner"):
        d_outer, d_inner = 0.0, width * inward_sign
    elif align in ("outside", "outer"):
        d_outer, d_inner = -width * inward_sign, 0.0
    else:
        d_outer, d_inner = -width * 0.5 * inward_sign, width * 0.5 * inward_sign
    c1 = _offset_contour(pts, d_outer, join, miter_limit) if abs(d_outer) > 1e-9 else _render_cmds(
        [("M", pts[0])] + [("L", p) for p in pts[1:]] + [("Z", ())])
    rev = list(reversed(pts))
    c2 = _offset_contour(rev, -d_inner, join, miter_limit) if abs(d_inner) > 1e-9 else _render_cmds(
        [("M", rev[0])] + [("L", p) for p in rev[1:]] + [("Z", ())])
    return f"{c1} {c2}".strip()


def stroke_to_outline(d: str, width: float, *, cap: str = "butt", join: str = "miter",
                      align: str = "center", miter_limit: float = 4.0,
                      dash: list[float] | None = None,
                      sx: float = 1.0, sy: float = 1.0, tx: float = 0.0, ty: float = 0.0) -> str:
    """Convert SVG path `d` with stroke properties into a filled SVG outline path string."""
    if width <= 0 or not d or not d.strip():
        return ""
    cap = cap if cap in ("butt", "round", "square") else "butt"
    join = join if join in ("miter", "bevel", "round") else "miter"
    align = align if align in ("center", "inside", "inner", "outside", "outer") else "center"
    subpaths = parse_to_polylines(d, sx=sx, sy=sy, tx=tx, ty=ty)
    if dash:
        dashed: list[_Subpath] = []
        for sp in subpaths:
            dashed.extend(_dash_subpath(sp, dash))
        subpaths = dashed
    out_parts = []
    half = width * 0.5
    for sp in subpaths:
        if sp.closed and len(sp.pts) >= 3:
            part = _stroke_closed(sp.pts, width, align, join, miter_limit)
        else:
            part = _stroke_open(sp.pts, half, cap, join, miter_limit)
        if part:
            out_parts.append(part)
    return "".join(out_parts)


__all__ = ["parse_to_polylines", "stroke_to_outline"]
