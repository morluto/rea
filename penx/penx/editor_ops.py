"""Atomic interactive canvas editor operations on `DocumentSession` (roadmap M8).

Every mutating operation commits cleanly through `DocumentSession.commit_doc` so full
undo/redo history and crash-recovery snapshots stay synchronized across Studio UI,
CLI scripts, and MCP sessions.
"""
from __future__ import annotations

import copy
import random
import string

from . import geometry
from .session import DocumentSession


class EditorError(ValueError):
    """Invalid node reference, hierarchy violation, or unsupported edit operation."""


def _collect_ids(node, out: set[str]) -> set[str]:
    if isinstance(node, dict):
        nid = node.get("id")
        if isinstance(nid, str) and nid:
            out.add(nid)
        for c in node.get("children") or []:
            _collect_ids(c, out)
    return out


def _fresh_id(taken: set[str], prefix: str = "") -> str:
    alphabet = string.ascii_letters + string.digits
    while True:
        nid = prefix + "".join(random.choice(alphabet) for _ in range(6))
        if nid not in taken:
            taken.add(nid)
            return nid


def _reassign_ids(node: dict, taken: set[str]) -> dict:
    node["id"] = _fresh_id(taken)
    for c in node.get("children") or []:
        if isinstance(c, dict):
            _reassign_ids(c, taken)
    return node


def _find_with_parent(doc: dict, node_id: str) -> tuple[dict, dict, int] | None:
    """Return `(node, parent_dict, index_in_parent_children)`."""
    def walk(parent: dict):
        kids = parent.get("children")
        if not isinstance(kids, list):
            return None
        for idx, c in enumerate(kids):
            if not isinstance(c, dict):
                continue
            if c.get("id") == node_id:
                return c, parent, idx
            hit = walk(c)
            if hit is not None:
                return hit
        return None
    return walk(doc)


def _node_box(n: dict) -> tuple[float, float, float, float]:
    x = float(n.get("x") or 0.0)
    y = float(n.get("y") or 0.0)
    w = float(n["width"]) if isinstance(n.get("width"), (int, float)) else 100.0
    h = float(n["height"]) if isinstance(n.get("height"), (int, float)) else 40.0
    return x, y, w, h


def _points_to_svg_d(points: list, closed: bool = False) -> str:
    if not points:
        return "M0 0 L100 0"
    parts = []
    for i, pt in enumerate(points):
        if isinstance(pt, dict):
            px, py = float(pt.get("x", 0)), float(pt.get("y", 0))
            cx1, cy1 = pt.get("cx1"), pt.get("cy1")
            cx2, cy2 = pt.get("cx2"), pt.get("cy2")
            if i == 0:
                parts.append(f"M{px:g} {py:g}")
            elif cx1 is not None and cy1 is not None and cx2 is not None and cy2 is not None:
                parts.append(f"C{float(cx1):g} {float(cy1):g} {float(cx2):g} {float(cy2):g} {px:g} {py:g}")
            else:
                parts.append(f"L{px:g} {py:g}")
        elif isinstance(pt, (list, tuple)) and len(pt) >= 2:
            px, py = float(pt[0]), float(pt[1])
            parts.append(f"{'M' if i == 0 else 'L'}{px:g} {py:g}")
    if closed and len(points) >= 3:
        parts.append("Z")
    return " ".join(parts)


# ---- Creation -------------------------------------------------------------------------------------------

def create_node(session: DocumentSession, parent_id: str | None, node_type: str,
                props: dict | None = None, *, index: int | None = None) -> dict:
    """Create a new node (`page`, `frame`, `rectangle`, `ellipse`, `line`, `polygon`, `path`, `text`, `image`)."""
    doc = copy.deepcopy(session.doc)
    taken = _collect_ids(doc, set())
    p = dict(props or {})
    nid = str(p.pop("id", "") or "")
    if not nid or nid in taken:
        nid = _fresh_id(taken)
    else:
        taken.add(nid)

    if node_type == "page":
        node = {"type": "page", "id": nid, "name": p.pop("name", f"Page {len(doc.get('children') or []) + 1}"),
                "children": [], **p}
        doc.setdefault("children", []).append(node)
        session.commit(doc, label=f"create page {node['name']}")
        return node

    # Resolve target parent (defaults to first page)
    if parent_id is None:
        pages = [c for c in (doc.get("children") or []) if isinstance(c, dict) and c.get("type") == "page"]
        if not pages:
            raise EditorError("Document has no page")
        parent = pages[0]
    else:
        hit = _find_with_parent(doc, parent_id)
        if hit is None:
            raise EditorError(f"Parent node not found: {parent_id!r}")
        parent = hit[0]

    if node_type == "image":
        url = str(p.pop("url", "") or "")
        mode = p.pop("mode", "cover")
        node = {
            "type": "rectangle", "id": nid, "name": p.pop("name", "Image"),
            "x": p.pop("x", 0), "y": p.pop("y", 0),
            "width": p.pop("width", 200), "height": p.pop("height", 150),
            "fill": {"type": "image", "url": url, "mode": mode},
            **p,
        }
    elif node_type == "frame":
        node = {
            "type": "frame", "id": nid, "name": p.pop("name", "Frame"),
            "x": p.pop("x", 0), "y": p.pop("y", 0),
            "width": p.pop("width", 320), "height": p.pop("height", 200),
            "fill": p.pop("fill", "#FFFFFF"),
            "children": p.pop("children", []),
            **p,
        }
    elif node_type == "rectangle":
        node = {
            "type": "rectangle", "id": nid, "name": p.pop("name", "Rectangle"),
            "x": p.pop("x", 0), "y": p.pop("y", 0),
            "width": p.pop("width", 120), "height": p.pop("height", 80),
            "fill": p.pop("fill", "#3B82F6"),
            **p,
        }
    elif node_type == "ellipse":
        node = {
            "type": "ellipse", "id": nid, "name": p.pop("name", "Ellipse"),
            "x": p.pop("x", 0), "y": p.pop("y", 0),
            "width": p.pop("width", 80), "height": p.pop("height", 80),
            "fill": p.pop("fill", "#10B981"),
            **p,
        }
    elif node_type == "polygon":
        node = {
            "type": "polygon", "id": nid, "name": p.pop("name", "Polygon"),
            "x": p.pop("x", 0), "y": p.pop("y", 0),
            "width": p.pop("width", 96), "height": p.pop("height", 96),
            "polygonCount": p.pop("polygonCount", 3),
            "fill": p.pop("fill", "#8B5CF6"),
            **p,
        }
    elif node_type == "line":
        node = {
            "type": "line", "id": nid, "name": p.pop("name", "Line"),
            "x": p.pop("x", 0), "y": p.pop("y", 0),
            "width": p.pop("width", 120), "height": p.pop("height", 0),
            "stroke": p.pop("stroke", "#111827"),
            "strokeWidth": p.pop("strokeWidth", 2),
            **p,
        }
    elif node_type == "path":
        pts = p.pop("points", None)
        closed = bool(p.pop("closed", False))
        geom = p.pop("geometry", None) or (_points_to_svg_d(pts, closed=closed) if pts else "M0 0 L80 40 L0 80 Z")
        node = {
            "type": "path", "id": nid, "name": p.pop("name", "Path"),
            "x": p.pop("x", 0), "y": p.pop("y", 0),
            "width": p.pop("width", 100), "height": p.pop("height", 100),
            "geometry": geom,
            **({"stroke": p.pop("stroke", "#111827"), "strokeWidth": p.pop("strokeWidth", 2)}
               if "fill" not in p else {}),
            **p,
        }
    elif node_type == "text":
        node = {
            "type": "text", "id": nid, "name": p.pop("name", "Text"),
            "x": p.pop("x", 0), "y": p.pop("y", 0),
            "content": p.pop("content", "Text"),
            "fontFamily": p.pop("fontFamily", "Inter"),
            "fontSize": p.pop("fontSize", 16),
            "fill": p.pop("fill", "#111827"),
            **p,
        }
    else:
        raise EditorError(f"Unsupported node type: {node_type!r}")

    kids = parent.setdefault("children", [])
    if index is None or index < 0 or index > len(kids):
        kids.append(node)
    else:
        kids.insert(index, node)
    session.commit(doc, label=f"create {node_type}")
    return node


# ---- Transform, Duplicate, Copy/Paste, Delete -----------------------------------------------------------

def move_nodes(session: DocumentSession, node_ids: list[str], dx: float, dy: float,
               *, snap: bool = False, threshold: float = 5.0) -> list[dict]:
    if not node_ids:
        return []
    doc = copy.deepcopy(session.doc)
    guides: list[dict] = []
    if snap and len(node_ids) == 1:
        hit = _find_with_parent(doc, node_ids[0])
        if hit is not None:
            node, parent, _ = hit
            bx, by, bw, bh = _node_box(node)
            siblings = [_node_box(c) for c in (parent.get("children") or [])
                        if isinstance(c, dict) and c.get("id") != node_ids[0]]
            nx, ny, guides = geometry.compute_snap_guides((bx + dx, by + dy, bw, bh), siblings, threshold=threshold)
            node["x"], node["y"] = round(nx, 2), round(ny, 2)
            session.commit(doc, label="move")
            return guides
    for nid in node_ids:
        hit = _find_with_parent(doc, nid)
        if hit is None:
            raise EditorError(f"Node not found: {nid!r}")
        n = hit[0]
        n["x"] = round(float(n.get("x") or 0.0) + dx, 2)
        n["y"] = round(float(n.get("y") or 0.0) + dy, 2)
    session.commit(doc, label="move")
    return guides


def resize_node(session: DocumentSession, node_id: str, width: float | str, height: float | str,
                *, x: float | None = None, y: float | None = None) -> dict:
    doc = copy.deepcopy(session.doc)
    hit = _find_with_parent(doc, node_id)
    if hit is None:
        raise EditorError(f"Node not found: {node_id!r}")
    n = hit[0]
    n["width"] = round(float(width), 2) if isinstance(width, (int, float)) else width
    n["height"] = round(float(height), 2) if isinstance(height, (int, float)) else height
    if x is not None:
        n["x"] = round(float(x), 2)
    if y is not None:
        n["y"] = round(float(y), 2)
    session.commit(doc, label="resize")
    return n


def rotate_nodes(session: DocumentSession, node_ids: list[str], angle_deg: float) -> None:
    doc = copy.deepcopy(session.doc)
    for nid in node_ids:
        hit = _find_with_parent(doc, nid)
        if hit is None:
            raise EditorError(f"Node not found: {nid!r}")
        hit[0]["rotation"] = round(float(angle_deg), 2)
    session.commit(doc, label="rotate")


def duplicate_nodes(session: DocumentSession, node_ids: list[str],
                    offset: tuple[float, float] = (20.0, 20.0)) -> list[str]:
    doc = copy.deepcopy(session.doc)
    taken = _collect_ids(doc, set())
    created: list[str] = []
    for nid in node_ids:
        hit = _find_with_parent(doc, nid)
        if hit is None:
            raise EditorError(f"Node not found: {nid!r}")
        node, parent, idx = hit
        dup = _reassign_ids(copy.deepcopy(node), taken)
        dup["x"] = round(float(dup.get("x") or 0.0) + offset[0], 2)
        dup["y"] = round(float(dup.get("y") or 0.0) + offset[1], 2)
        parent["children"].insert(idx + 1, dup)
        created.append(dup["id"])
    session.commit(doc, label="duplicate")
    return created


def copy_nodes(session: DocumentSession, node_ids: list[str]) -> list[dict]:
    out = []
    for nid in node_ids:
        hit = _find_with_parent(session.doc, nid)
        if hit is not None:
            out.append(copy.deepcopy(hit[0]))
    return out


def paste_nodes(session: DocumentSession, clipboard: list[dict], parent_id: str | None = None,
                offset: tuple[float, float] = (20.0, 20.0)) -> list[str]:
    if not clipboard:
        return []
    doc = copy.deepcopy(session.doc)
    taken = _collect_ids(doc, set())
    if parent_id is None:
        pages = [c for c in (doc.get("children") or []) if isinstance(c, dict) and c.get("type") == "page"]
        if not pages:
            raise EditorError("Document has no page")
        parent = pages[0]
    else:
        hit = _find_with_parent(doc, parent_id)
        if hit is None:
            raise EditorError(f"Parent not found: {parent_id!r}")
        parent = hit[0]
    pasted: list[str] = []
    for item in clipboard:
        dup = _reassign_ids(copy.deepcopy(item), taken)
        dup["x"] = round(float(dup.get("x") or 0.0) + offset[0], 2)
        dup["y"] = round(float(dup.get("y") or 0.0) + offset[1], 2)
        parent.setdefault("children", []).append(dup)
        pasted.append(dup["id"])
    session.commit(doc, label="paste")
    return pasted


def delete_nodes(session: DocumentSession, node_ids: list[str]) -> int:
    doc = copy.deepcopy(session.doc)
    removed = 0
    for nid in node_ids:
        hit = _find_with_parent(doc, nid)
        if hit is not None:
            _, parent, idx = hit
            parent["children"].pop(idx)
            removed += 1
    if removed:
        session.commit(doc, label="delete")
    return removed


# ---- Align, Distribute, Group, Ungroup, Reparent, Reorder -----------------------------------------------

def align_nodes(session: DocumentSession, node_ids: list[str], mode: str) -> None:
    if len(node_ids) < 2:
        raise EditorError("Align requires at least 2 nodes")
    doc = copy.deepcopy(session.doc)
    found = {}
    boxes = {}
    for nid in node_ids:
        hit = _find_with_parent(doc, nid)
        if hit is None:
            raise EditorError(f"Node not found: {nid!r}")
        found[nid] = hit[0]
        boxes[nid] = _node_box(hit[0])
    new_pos = geometry.align_boxes(boxes, mode)
    for nid, (nx, ny) in new_pos.items():
        found[nid]["x"], found[nid]["y"] = round(nx, 2), round(ny, 2)
    session.commit(doc, label=f"align {mode}")


def distribute_nodes(session: DocumentSession, node_ids: list[str], axis: str) -> None:
    if len(node_ids) < 3:
        raise EditorError("Distribute requires at least 3 nodes")
    doc = copy.deepcopy(session.doc)
    found = {}
    boxes = {}
    for nid in node_ids:
        hit = _find_with_parent(doc, nid)
        if hit is None:
            raise EditorError(f"Node not found: {nid!r}")
        found[nid] = hit[0]
        boxes[nid] = _node_box(hit[0])
    new_pos = geometry.distribute_boxes(boxes, axis)
    for nid, (nx, ny) in new_pos.items():
        found[nid]["x"], found[nid]["y"] = round(nx, 2), round(ny, 2)
    session.commit(doc, label=f"distribute {axis}")


def group_nodes(session: DocumentSession, node_ids: list[str], name: str = "Group") -> str:
    if not node_ids:
        raise EditorError("Group requires at least 1 node")
    doc = copy.deepcopy(session.doc)
    taken = _collect_ids(doc, set())
    hits = []
    for nid in node_ids:
        hit = _find_with_parent(doc, nid)
        if hit is None:
            raise EditorError(f"Node not found: {nid!r}")
        hits.append(hit)
    parent = hits[0][1]
    if any(h[1] is not parent for h in hits):
        raise EditorError("All grouped nodes must share the same parent")
    # Preserve sibling z-order
    hits.sort(key=lambda h: h[2])
    insert_at = hits[0][2]
    boxes = [_node_box(h[0]) for h in hits]
    min_x = min(b[0] for b in boxes)
    min_y = min(b[1] for b in boxes)

    children = []
    for node, _, _ in hits:
        child = copy.deepcopy(node)
        child["x"] = round(float(child.get("x") or 0.0) - min_x, 2)
        child["y"] = round(float(child.get("y") or 0.0) - min_y, 2)
        children.append(child)

    for _, _, idx in reversed(hits):
        parent["children"].pop(idx)

    gid = _fresh_id(taken)
    grp = {"type": "group", "id": gid, "name": name, "x": round(min_x, 2), "y": round(min_y, 2), "children": children}
    parent["children"].insert(insert_at, grp)
    session.commit(doc, label="group")
    return gid


def ungroup_node(session: DocumentSession, group_id: str) -> list[str]:
    doc = copy.deepcopy(session.doc)
    hit = _find_with_parent(doc, group_id)
    if hit is None:
        raise EditorError(f"Group not found: {group_id!r}")
    grp, parent, idx = hit
    if grp.get("type") not in ("group", "frame"):
        raise EditorError(f"Node {group_id!r} is not a container")
    gx, gy = float(grp.get("x") or 0.0), float(grp.get("y") or 0.0)
    promoted = []
    parent["children"].pop(idx)
    for offset, child in enumerate(grp.get("children") or []):
        if isinstance(child, dict):
            child["x"] = round(float(child.get("x") or 0.0) + gx, 2)
            child["y"] = round(float(child.get("y") or 0.0) + gy, 2)
            parent["children"].insert(idx + offset, child)
            promoted.append(child.get("id"))
    session.commit(doc, label="ungroup")
    return promoted


def reparent_node(session: DocumentSession, node_id: str, new_parent_id: str, index: int | None = None) -> None:
    doc = copy.deepcopy(session.doc)
    hit = _find_with_parent(doc, node_id)
    if hit is None:
        raise EditorError(f"Node not found: {node_id!r}")
    node, old_parent, old_idx = hit
    # Guard against reparenting into own subtree
    if node_id == new_parent_id or new_parent_id in _collect_ids(node, set()):
        raise EditorError("Cannot move a node into itself or its descendant")
    old_parent["children"].pop(old_idx)
    phit = _find_with_parent(doc, new_parent_id)
    if phit is None:
        raise EditorError(f"Target parent not found: {new_parent_id!r}")
    kids = phit[0].setdefault("children", [])
    if index is None or index < 0 or index > len(kids):
        kids.append(node)
    else:
        kids.insert(index, node)
    session.commit(doc, label="reparent")


# ---- Mask, Boolean & Properties -------------------------------------------------------------------------

def apply_mask(session: DocumentSession, node_ids: list[str], name: str = "Mask Group") -> str:
    """Wrap 1+ nodes into a clipped mask frame (or enable `clip: true` on a single frame)."""
    if not node_ids:
        raise EditorError("Mask requires at least 1 node")
    doc = copy.deepcopy(session.doc)
    taken = _collect_ids(doc, set())
    if len(node_ids) == 1:
        hit = _find_with_parent(doc, node_ids[0])
        if hit is None:
            raise EditorError(f"Node not found: {node_ids[0]!r}")
        if hit[0].get("type") == "frame":
            hit[0]["clip"] = not bool(hit[0].get("clip", False))
            session.commit(doc, label="toggle clip mask")
            return node_ids[0]

    hits = []
    for nid in node_ids:
        hit = _find_with_parent(doc, nid)
        if hit is None:
            raise EditorError(f"Node not found: {nid!r}")
        hits.append(hit)
    parent = hits[0][1]
    if any(h[1] is not parent for h in hits):
        raise EditorError("Masked nodes must share the same parent")
    # First selected node acts as mask bounds/radius
    mx, my, mw, mh = _node_box(hits[0][0])
    cr = hits[0][0].get("cornerRadius")
    if hits[0][0].get("type") == "ellipse":
        cr = round(max(mw, mh) / 2.0, 2)
    hits.sort(key=lambda h: h[2])
    insert_at = hits[0][2]
    children = []
    for node, _, _ in hits:
        child = copy.deepcopy(node)
        child["x"] = round(float(child.get("x") or 0.0) - mx, 2)
        child["y"] = round(float(child.get("y") or 0.0) - my, 2)
        children.append(child)
    for _, _, idx in reversed(hits):
        parent["children"].pop(idx)
    fid = _fresh_id(taken)
    frame: dict = {
        "type": "frame", "id": fid, "name": name, "x": round(mx, 2), "y": round(my, 2),
        "width": round(mw, 2), "height": round(mh, 2), "layout": "none", "clip": True, "children": children,
    }
    if cr is not None:
        frame["cornerRadius"] = cr
    parent["children"].insert(insert_at, frame)
    session.commit(doc, label="mask")
    return fid


def boolean_nodes(session: DocumentSession, node_ids: list[str], op: str, name: str | None = None) -> str:
    """Combine 2+ shape nodes with `union`, `subtract`, `intersect`, or `exclude` into a vector `path` node."""
    if len(node_ids) < 2:
        raise EditorError("Boolean operation requires at least 2 nodes")
    doc = copy.deepcopy(session.doc)
    taken = _collect_ids(doc, set())
    hits = []
    for nid in node_ids:
        hit = _find_with_parent(doc, nid)
        if hit is None:
            raise EditorError(f"Node not found: {nid!r}")
        hits.append(hit)
    parent = hits[0][1]
    if any(h[1] is not parent for h in hits):
        raise EditorError("Boolean nodes must share the same parent")
    nodes_ordered = [h[0] for h in hits]
    d, (bx, by, bw, bh) = geometry.boolean_nodes_geometry(nodes_ordered, op)
    if not d:
        raise EditorError(f"Boolean {op!r} produced empty geometry")
    base = nodes_ordered[0]
    insert_at = min(h[2] for h in hits)
    for _, _, idx in sorted(hits, key=lambda h: h[2], reverse=True):
        parent["children"].pop(idx)
    pid = _fresh_id(taken)
    out: dict = {
        "type": "path", "id": pid, "name": name or f"Boolean ({op})",
        "x": bx, "y": by, "width": max(1.0, bw), "height": max(1.0, bh),
        "geometry": d, "fillRule": "evenodd",
    }
    if "fill" in base:
        out["fill"] = copy.deepcopy(base["fill"])
    if "stroke" in base:
        out["stroke"] = copy.deepcopy(base["stroke"])
    if "strokeWidth" in base:
        out["strokeWidth"] = copy.deepcopy(base["strokeWidth"])
    parent["children"].insert(insert_at, out)
    session.commit(doc, label=f"boolean {op}")
    return pid


def update_props(session: DocumentSession, node_ids: list[str], props: dict) -> None:
    if not node_ids or not props:
        return
    doc = copy.deepcopy(session.doc)
    for nid in node_ids:
        hit = _find_with_parent(doc, nid)
        if hit is None:
            raise EditorError(f"Node not found: {nid!r}")
        node = hit[0]
        for k, v in props.items():
            if k == "id":
                continue  # never overwrite identity via generic property patch
            if v is None:
                node.pop(k, None)
            else:
                node[k] = copy.deepcopy(v)
    session.commit(doc, label="update properties")


__all__ = [
    "EditorError",
    "align_nodes",
    "apply_mask",
    "boolean_nodes",
    "copy_nodes",
    "create_node",
    "delete_nodes",
    "distribute_nodes",
    "duplicate_nodes",
    "group_nodes",
    "move_nodes",
    "paste_nodes",
    "reparent_node",
    "resize_node",
    "rotate_nodes",
    "ungroup_node",
    "update_props",
]
