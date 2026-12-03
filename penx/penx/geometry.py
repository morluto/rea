"""Pure-Python 2D polygon geometry, boolean operations, alignment, distribution, and snap guides (roadmap M8).

Supports exact planar polygon boolean operations (`union`, `subtract`, `intersect`, `exclude`)
on rectangles, ellipses, polygons, and SVG paths with zero external native dependencies.
"""
from __future__ import annotations

import math
from collections import defaultdict

from .render import stroke as stroke_mod

Point = tuple[float, float]
Ring = list[Point]
EPS = 1e-6


# ---- Polygon Primitives & Sampling ----------------------------------------------------------------------

def rect_ring(x: float, y: float, w: float, h: float, radius: float = 0.0) -> Ring:
    if w <= 0 or h <= 0:
        return []
    r = max(0.0, min(radius, w / 2.0, h / 2.0))
    if r <= 1e-4:
        return [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
    pts: Ring = []
    corners = [
        (x + w - r, y + r, -math.pi / 2, 0.0),
        (x + w - r, y + h - r, 0.0, math.pi / 2),
        (x + r, y + h - r, math.pi / 2, math.pi),
        (x + r, y + r, math.pi, 1.5 * math.pi),
    ]
    steps = 6
    for cx, cy, a0, a1 in corners:
        for i in range(steps + 1):
            a = a0 + (a1 - a0) * i / steps
            pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return _dedup_ring(pts)


def ellipse_ring(x: float, y: float, w: float, h: float, segments: int = 36) -> Ring:
    if w <= 0 or h <= 0:
        return []
    cx, cy, rx, ry = x + w / 2.0, y + h / 2.0, w / 2.0, h / 2.0
    return [(cx + rx * math.cos(2 * math.pi * i / segments),
             cy + ry * math.sin(2 * math.pi * i / segments)) for i in range(segments)]


def regular_polygon_ring(x: float, y: float, w: float, h: float, sides: int = 3) -> Ring:
    n = max(3, int(sides))
    cx, cy, rx, ry = x + w / 2.0, y + h / 2.0, w / 2.0, h / 2.0
    return [(cx + rx * math.cos(-math.pi / 2 + 2 * math.pi * i / n),
             cy + ry * math.sin(-math.pi / 2 + 2 * math.pi * i / n)) for i in range(n)]


def node_rings(node: dict) -> list[Ring]:
    """Convert a `.pen` shape node into closed 2D rings in its parent coordinate space."""
    x = float(node.get("x") or 0.0)
    y = float(node.get("y") or 0.0)
    w = float(node.get("width") or 0.0) if isinstance(node.get("width"), (int, float)) else 0.0
    h = float(node.get("height") or 0.0) if isinstance(node.get("height"), (int, float)) else 0.0
    ntype = node.get("type")
    if ntype in ("rectangle", "frame"):
        cr = node.get("cornerRadius")
        r = float(cr[0]) if isinstance(cr, list) and cr else (float(cr) if isinstance(cr, (int, float)) else 0.0)
        ring = rect_ring(x, y, w, h, r)
        rings = [ring] if ring else []
    elif ntype == "ellipse":
        ring = ellipse_ring(x, y, w, h)
        rings = [ring] if ring else []
    elif ntype == "polygon":
        ring = regular_polygon_ring(x, y, w, h, int(node.get("polygonCount") or 3))
        rings = [ring] if ring else []
    elif ntype == "path":
        d = str(node.get("geometry") or "")
        rings = []
        for sp in stroke_mod.parse_to_polylines(d):
            shifted = _dedup_ring([(px + x, py + y) for px, py in sp.pts])
            if len(shifted) >= 3:
                rings.append(shifted)
    else:
        ring = rect_ring(x, y, w, h)
        rings = [ring] if ring else []

    rot = float(node.get("rotation") or 0.0)
    if abs(rot) > 1e-4 and rings:
        rad = math.radians(-rot)
        c, s = math.cos(rad), math.sin(rad)
        out = []
        for r in rings:
            out.append([(x + (px - x) * c - (py - y) * s, y + (px - x) * s + (py - y) * c) for px, py in r])
        rings = out
    return rings


def _dedup_ring(pts: Ring) -> Ring:
    out: Ring = []
    for p in pts:
        if not out or abs(p[0] - out[-1][0]) > EPS or abs(p[1] - out[-1][1]) > EPS:
            out.append(p)
    if len(out) > 1 and abs(out[0][0] - out[-1][0]) <= EPS and abs(out[0][1] - out[-1][1]) <= EPS:
        out.pop()
    return out


def ring_area(ring: Ring) -> float:
    """Signed area (positive = CW in screen y-down coords, negative = CCW)."""
    if len(ring) < 3:
        return 0.0
    s = 0.0
    n = len(ring)
    for i in range(n):
        x1, y1 = ring[i]
        x2, y2 = ring[(i + 1) % n]
        s += x1 * y2 - x2 * y1
    return 0.5 * s


def point_in_rings(pt: Point, rings: list[Ring]) -> bool:
    """Even-odd ray casting point-in-polygon test across multiple rings (handles holes)."""
    px, py = pt
    inside = False
    for ring in rings:
        n = len(ring)
        for i in range(n):
            x1, y1 = ring[i]
            x2, y2 = ring[(i + 1) % n]
            if (y1 > py) != (y2 > py):
                x_int = x1 + (py - y1) * (x2 - x1) / (y2 - y1)
                if px < x_int:
                    inside = not inside
    return inside


# ---- Exact Planar Segment-Arrangement Polygon Boolean Ops -----------------------------------------------

def _snap_key(p: Point) -> tuple[int, int]:
    return (int(round(p[0] * 10000)), int(round(p[1] * 10000)))


def _seg_intersect_params(a1: Point, a2: Point, b1: Point, b2: Point) -> list[tuple[float, float]]:
    """Return intersection parameters `(ta, tb)` in [0, 1] including collinear overlap endpoints."""
    dx1, dy1 = a2[0] - a1[0], a2[1] - a1[1]
    dx2, dy2 = b2[0] - b1[0], b2[1] - b1[1]
    denom = dx1 * dy2 - dy1 * dx2
    if abs(denom) > 1e-10:
        qx, qy = b1[0] - a1[0], b1[1] - a1[1]
        ta = (qx * dy2 - qy * dx2) / denom
        tb = (qx * dy1 - qy * dx1) / denom
        if -1e-7 <= ta <= 1.0 + 1e-7 and -1e-7 <= tb <= 1.0 + 1e-7:
            return [(max(0.0, min(1.0, ta)), max(0.0, min(1.0, tb)))]
        return []
    # Collinear check
    cross = (b1[0] - a1[0]) * dy1 - (b1[1] - a1[1]) * dx1
    if abs(cross) > 1e-5 * max(1.0, math.hypot(dx1, dy1)):
        return []
    len2 = dx1 * dx1 + dy1 * dy1
    if len2 <= 1e-12:
        return []
    out: list[tuple[float, float]] = []
    for p, tb in ((b1, 0.0), (b2, 1.0)):
        ta = ((p[0] - a1[0]) * dx1 + (p[1] - a1[1]) * dy1) / len2
        if -1e-7 <= ta <= 1.0 + 1e-7:
            out.append((max(0.0, min(1.0, ta)), tb))
    len2b = dx2 * dx2 + dy2 * dy2
    if len2b > 1e-12:
        for p, ta in ((a1, 0.0), (a2, 1.0)):
            tb = ((p[0] - b1[0]) * dx2 + (p[1] - b1[1]) * dy2) / len2b
            if -1e-7 <= tb <= 1.0 + 1e-7:
                out.append((ta, max(0.0, min(1.0, tb))))
    return out


def _eval_op(in_a: bool, in_b: bool, op: str) -> bool:
    if op == "union":
        return in_a or in_b
    if op == "intersect":
        return in_a and in_b
    if op == "subtract":
        return in_a and not in_b
    if op == "exclude":
        return in_a != in_b
    raise ValueError(f"Unknown boolean operation: {op!r}")


def boolean_rings(rings_a: list[Ring], rings_b: list[Ring], op: str) -> list[Ring]:
    """Compute exact 2D polygon boolean (`union`, `subtract`, `intersect`, `exclude`) via planar subdivision."""
    if op not in ("union", "subtract", "intersect", "exclude"):
        raise ValueError(f"Unsupported boolean op: {op}")
    segs: list[tuple[Point, Point]] = []
    for poly in (rings_a, rings_b):
        for r in poly:
            n = len(r)
            for i in range(n):
                a, b = r[i], r[(i + 1) % n]
                if math.hypot(b[0] - a[0], b[1] - a[1]) > EPS:
                    segs.append((a, b))
    if not segs:
        return []

    # 1. Split every segment at all pairwise intersections
    splits: list[list[float]] = [[0.0, 1.0] for _ in segs]
    n_segs = len(segs)
    for i in range(n_segs):
        a1, a2 = segs[i]
        for j in range(i + 1, n_segs):
            b1, b2 = segs[j]
            # Fast AABB rejection
            if (max(a1[0], a2[0]) < min(b1[0], b2[0]) - 1e-5 or
                    max(b1[0], b2[0]) < min(a1[0], a2[0]) - 1e-5 or
                    max(a1[1], a2[1]) < min(b1[1], b2[1]) - 1e-5 or
                    max(b1[1], b2[1]) < min(a1[1], a2[1]) - 1e-5):
                continue
            for ta, tb in _seg_intersect_params(a1, a2, b1, b2):
                splits[i].append(ta)
                splits[j].append(tb)

    # 2. Collect unique undirected atomic sub-segments and classify their left/right sides!
    # For each atomic segment u -> v, probe a tiny offset to its left and right normal:
    # if exactly one side is inside the boolean predicate, keep the oriented half-edge with interior on the right!
    seen_undirected: set[tuple[tuple[int, int], tuple[int, int]]] = set()
    directed_edges: list[tuple[tuple[int, int], tuple[int, int]]] = []
    coords: dict[tuple[int, int], Point] = {}

    for (a, b), ts in zip(segs, splits):
        ts_sorted = sorted(ts)
        for k in range(len(ts_sorted) - 1):
            t0, t1 = ts_sorted[k], ts_sorted[k + 1]
            if t1 - t0 < 1e-7:
                continue
            p0 = (a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0)
            p1 = (a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1)
            seg_len = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
            if seg_len < 1e-5:
                continue
            k0, k1 = _snap_key(p0), _snap_key(p1)
            if k0 == k1:
                continue
            undir = (k0, k1) if k0 < k1 else (k1, k0)
            if undir in seen_undirected:
                continue
            seen_undirected.add(undir)
            coords.setdefault(k0, p0)
            coords.setdefault(k1, p1)

            # Midpoint normal probe (scaled gently so tiny segments probe cleanly)
            mx, my = (p0[0] + p1[0]) * 0.5, (p0[1] + p1[1]) * 0.5
            nx, ny = -(p1[1] - p0[1]) / seg_len, (p1[0] - p0[0]) / seg_len  # right-hand normal in y-down
            probe_d = min(1e-3, seg_len * 0.1)
            right_pt = (mx + nx * probe_d, my + ny * probe_d)
            left_pt = (mx - nx * probe_d, my - ny * probe_d)
            in_right = _eval_op(point_in_rings(right_pt, rings_a), point_in_rings(right_pt, rings_b), op)
            in_left = _eval_op(point_in_rings(left_pt, rings_a), point_in_rings(left_pt, rings_b), op)
            if in_right and not in_left:
                directed_edges.append((k0, k1))
            elif in_left and not in_right:
                directed_edges.append((k1, k0))

    if not directed_edges:
        return []

    # 3. Trace closed boundary cycles turning maximally right (smallest CW interior turn) at shared vertices
    adj: dict[tuple[int, int], list[tuple[int, int]]] = defaultdict(list)
    for u, v in directed_edges:
        adj[u].append(v)

    used: set[tuple[tuple[int, int], tuple[int, int]]] = set()
    result_rings: list[Ring] = []

    for start_u, start_v in directed_edges:
        if (start_u, start_v) in used:
            continue
        cycle = [start_u]
        u, v = start_u, start_v
        used.add((u, v))
        guard = 0
        while v != start_u and guard < len(directed_edges) + 5:
            guard += 1
            cycle.append(v)
            pu, pv = coords[u], coords[v]
            in_ang = math.atan2(pu[1] - pv[1], pu[0] - pv[0])
            cands = [w for w in adj[v] if (v, w) not in used]
            if not cands:
                break
            if len(cands) == 1:
                nxt = cands[0]
            else:
                def turn_key(w):
                    pw = coords[w]
                    out_ang = math.atan2(pw[1] - pv[1], pw[0] - pv[0])
                    return (out_ang - in_ang) % (2 * math.pi)
                nxt = min(cands, key=turn_key)
            used.add((v, nxt))
            u, v = v, nxt
        if v == start_u and len(cycle) >= 3:
            ring = _dedup_ring([coords[k] for k in cycle])
            if len(ring) >= 3 and abs(ring_area(ring)) > 1e-3:
                result_rings.append(ring)

    return result_rings


def rings_to_svg_path(rings: list[Ring]) -> tuple[str, tuple[float, float, float, float]]:
    """Serialize rings into a local SVG path `d` relative to tight bounds `(min_x, min_y, w, h)`."""
    if not rings:
        return "", (0.0, 0.0, 0.0, 0.0)
    all_pts = [p for r in rings for p in r]
    min_x = min(p[0] for p in all_pts)
    min_y = min(p[1] for p in all_pts)
    max_x = max(p[0] for p in all_pts)
    max_y = max(p[1] for p in all_pts)

    def fmt(v: float) -> str:
        s = f"{v:.3f}".rstrip("0").rstrip(".")
        return "0" if s in ("", "-0") else s

    parts = []
    for r in rings:
        if len(r) < 3:
            continue
        x0, y0 = r[0][0] - min_x, r[0][1] - min_y
        segs = [f"M{fmt(x0)} {fmt(y0)}"]
        for px, py in r[1:]:
            segs.append(f"L{fmt(px - min_x)} {fmt(py - min_y)}")
        segs.append("Z")
        parts.append(" ".join(segs))
    return " ".join(parts), (round(min_x, 3), round(min_y, 3), round(max_x - min_x, 3), round(max_y - min_y, 3))


def boolean_nodes_geometry(nodes: list[dict], op: str) -> tuple[str, tuple[float, float, float, float]]:
    """Fold boolean operation across 2+ `.pen` nodes -> `(svg_path_d, (x, y, width, height))`."""
    if len(nodes) < 2:
        raise ValueError("Boolean operation requires at least 2 nodes")
    acc = node_rings(nodes[0])
    for nxt in nodes[1:]:
        acc = boolean_rings(acc, node_rings(nxt), op)
    return rings_to_svg_path(acc)


# ---- Alignment, Distribution & Smart Snap Guides --------------------------------------------------------

def align_boxes(boxes: dict[str, tuple[float, float, float, float]], mode: str) -> dict[str, tuple[float, float]]:
    """Compute aligned `(new_x, new_y)` for `boxes = {id: (x, y, w, h)}`."""
    if len(boxes) < 2:
        return {k: (b[0], b[1]) for k, b in boxes.items()}
    min_x = min(b[0] for b in boxes.values())
    max_x = max(b[0] + b[2] for b in boxes.values())
    min_y = min(b[1] for b in boxes.values())
    max_y = max(b[1] + b[3] for b in boxes.values())
    cx = (min_x + max_x) / 2.0
    cy = (min_y + max_y) / 2.0

    out: dict[str, tuple[float, float]] = {}
    for k, (x, y, w, h) in boxes.items():
        if mode == "left":
            out[k] = (min_x, y)
        elif mode == "center":
            out[k] = (cx - w / 2.0, y)
        elif mode == "right":
            out[k] = (max_x - w, y)
        elif mode == "top":
            out[k] = (x, min_y)
        elif mode == "middle":
            out[k] = (x, cy - h / 2.0)
        elif mode == "bottom":
            out[k] = (x, max_y - h)
        else:
            raise ValueError(f"Unknown align mode: {mode!r}")
    return out


def distribute_boxes(boxes: dict[str, tuple[float, float, float, float]], axis: str) -> dict[str, tuple[float, float]]:
    """Evenly distribute 3+ boxes along `'horizontal'` or `'vertical'` axis keeping outer bounds fixed."""
    if len(boxes) < 3:
        return {k: (b[0], b[1]) for k, b in boxes.items()}
    if axis == "horizontal":
        ordered = sorted(boxes.items(), key=lambda kv: kv[1][0])
        first_x = ordered[0][1][0]
        last_right = ordered[-1][1][0] + ordered[-1][1][2]
        total_w = sum(b[2] for _, b in ordered)
        gap = (last_right - first_x - total_w) / (len(ordered) - 1)
        cur = first_x
        out = {}
        for k, (_x, y, w, _h) in ordered:
            out[k] = (round(cur, 3), y)
            cur += w + gap
        return out
    if axis == "vertical":
        ordered = sorted(boxes.items(), key=lambda kv: kv[1][1])
        first_y = ordered[0][1][1]
        last_bottom = ordered[-1][1][1] + ordered[-1][1][3]
        total_h = sum(b[3] for _, b in ordered)
        gap = (last_bottom - first_y - total_h) / (len(ordered) - 1)
        cur = first_y
        out = {}
        for k, (x, _y, _w, h) in ordered:
            out[k] = (x, round(cur, 3))
            cur += h + gap
        return out
    raise ValueError(f"Unknown distribute axis: {axis!r}")


def compute_snap_guides(
    moving: tuple[float, float, float, float],
    siblings: list[tuple[float, float, float, float]],
    threshold: float = 5.0,
) -> tuple[float, float, list[dict]]:
    """Snap `moving = (x, y, w, h)` to sibling edges/centers within `threshold` px."""
    mx, my, mw, mh = moving
    best_dx, best_dy = None, None
    guide_x: dict | None = None
    guide_y: dict | None = None

    m_xs = (mx, mx + mw / 2.0, mx + mw)
    m_ys = (my, my + mh / 2.0, my + mh)

    for sx, sy, sw, sh in siblings:
        for tx in (sx, sx + sw / 2.0, sx + sw):
            for px in m_xs:
                d = tx - px
                if abs(d) <= threshold and (best_dx is None or abs(d) < abs(best_dx)):
                    best_dx = d
                    guide_x = {"axis": "x", "pos": round(tx, 2), "from": round(min(my, sy), 2),
                               "to": round(max(my + mh, sy + sh), 2)}
        for ty in (sy, sy + sh / 2.0, sy + sh):
            for py in m_ys:
                d = ty - py
                if abs(d) <= threshold and (best_dy is None or abs(d) < abs(best_dy)):
                    best_dy = d
                    guide_y = {"axis": "y", "pos": round(ty, 2), "from": round(min(mx, sx), 2),
                               "to": round(max(mx + mw, sx + sw), 2)}

    guides = [g for g in (guide_x, guide_y) if g is not None]
    return mx + (best_dx or 0.0), my + (best_dy or 0.0), guides


__all__ = [
    "align_boxes",
    "boolean_nodes_geometry",
    "boolean_rings",
    "compute_snap_guides",
    "distribute_boxes",
    "ellipse_ring",
    "node_rings",
    "point_in_rings",
    "rect_ring",
    "regular_polygon_ring",
    "ring_area",
    "rings_to_svg_path",
]
