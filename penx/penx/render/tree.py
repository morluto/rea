"""The node tree Pen draws: documents with ref instances expanded, the way Pen builds them on open.

A ref node becomes a copy of its target's (expanded) tree. The copy's root takes the ref's id and its own
properties override the target root's; `children` on the ref replaces the copied children; each
`descendants` entry is matched by its override path and either replaces the node (an entry with `type`),
merges properties into it, and/or replaces its children.

Override paths follow Pen's `Pce`/`getNodeByPath`: inside one instance a node is addressed by its own id;
crossing into a nested instance prefixes that instance's id ("inner/leaf"). Nodes put in by an override
(not copies of the target) are addressed by their own id alone.

Raw properties stay in file vocabulary (`fill`, `width`, ...). Pen converts override values with the same
parser it uses for the target, so merging the raw dictionaries and converting once is equivalent; the one
difference (an override value of the wrong type keeps the target's value in Pen, but here resets to the
default) is unverified for real documents.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from ..imports import ImportRegistry
from ..jsval import get, keys

CONTAINERS = ("frame", "variants", "group", "page")
# Pen's Pce skips these keys on an override entry (`variant` is applied during variant resolution).
OVERRIDE_SKIP = frozenset(("ref", "descendants", "id", "type", "slot", "reusable", "children", "variant"))


def _variant_children(variants_node: dict) -> list[tuple[dict, str]]:
    """Pen's `ih`: top-level reusable descendants of a `variants` container."""
    out: list[tuple[dict, str]] = []

    def collect(n: dict, ptr: str) -> None:
        reusable = get(n, "reusable")
        if isinstance(reusable, dict) or reusable is True:
            out.append((n, ptr))
            return
        if get(n, "type") in CONTAINERS:
            ch = get(n, "children")
            if isinstance(ch, list):
                for i, c in enumerate(ch):
                    if isinstance(c, dict):
                        collect(c, f"{ptr}/children/{i}")

    ch = get(variants_node, "children")
    if isinstance(ch, list):
        for i, c in enumerate(ch):
            if isinstance(c, dict):
                collect(c, f"/children/{i}")
    return out


def resolve_variant_child(variants_node: dict, requested: dict | None) -> tuple[dict, str] | None:
    """Pen's `QX` + `Rst` + `kv`: select the matching variant component inside a `variants` container.

    Each axis left out of `requested` (or invalid) takes its first declared value.
    Returns `(child_node, relative_pointer)` or None when the container has no reusable variants.
    """
    axes = get(variants_node, "reusable")
    candidates = _variant_children(variants_node)
    if not candidates:
        return None
    if not isinstance(axes, dict):
        return candidates[0]
    req = requested if isinstance(requested, dict) else {}
    resolved: dict[str, str] = {}
    for axis, vals in axes.items():
        if not isinstance(vals, list) or not vals:
            continue
        wanted = req.get(axis)
        resolved[axis] = wanted if wanted in vals else vals[0]

    for cand, rel_ptr in candidates:
        clause = get(cand, "reusable")
        if not isinstance(clause, dict):
            return cand, rel_ptr
        ok = True
        for axis, val in clause.items():
            axis_vals = axes.get(axis)
            if isinstance(axis_vals, list) and val in axis_vals and resolved.get(axis) != val:
                ok = False
                break
        if ok:
            return cand, rel_ptr
    return candidates[0]


@dataclass
class RNode:
    data: dict  # raw properties in file vocabulary, without `children`
    children: list["RNode"] = field(default_factory=list)
    pointer: str = ""  # where the node's own definition is in the document (RFC 6901)
    clone: bool = False  # a copy of a prototype node (keeps the prototype's id)
    boundary: bool = False  # the root of an instance (a ref in the source)
    problems: list[str] = field(default_factory=list)  # why this node cannot be drawn as Pen draws it
    import_prefix: str = ""  # "alias:" when expanded from an imported library (qualifies its local $vars)

    @property
    def id(self) -> str:
        v = self.data.get("id")
        return v if isinstance(v, str) else ""

    @property
    def type(self) -> str:
        v = self.data.get("type")
        return v if isinstance(v, str) else ""

    def copy(self) -> "RNode":
        return RNode(dict(self.data), [c.copy() for c in self.children], self.pointer, True, self.boundary,
                     list(self.problems), self.import_prefix)


@dataclass
class Expansion:
    pages: list[RNode]
    warnings: list[dict]


def _esc(key: str) -> str:
    return key.replace("~", "~0").replace("/", "~1")


def _yne(path: str, leaf: str) -> str:
    i = path.rfind("/")
    return leaf if i == -1 else path[: i + 1] + leaf


class _Builder:
    def __init__(self, doc: dict, base: Path | None = None, *, _registry: ImportRegistry | None = None,
                 import_prefix: str = ""):
        self.doc = doc
        self.base = base
        self.import_prefix = import_prefix
        self.registry = _registry if _registry is not None else ImportRegistry(doc, base)
        self.index: dict[str, tuple[dict, str]] = {}
        self.warnings: list[dict] = []
        self.cache: dict[str, RNode] = {}
        self._ext_builders: dict[tuple[Path, str], _Builder] = {}
        top = get(doc, "children")
        if isinstance(top, list):
            for i, n in enumerate(top):
                if isinstance(n, dict):
                    self._index(n, f"/children/{i}")

    def _index(self, n: dict, ptr: str) -> None:
        nid = get(n, "id")
        if isinstance(nid, str) and nid not in self.index:
            self.index[nid] = (n, ptr)
        if get(n, "type") in CONTAINERS and isinstance(get(n, "children"), list):
            for i, c in enumerate(n["children"]):
                if isinstance(c, dict):
                    self._index(c, f"{ptr}/children/{i}")

    def _resolve_target(self, target: str) -> tuple[dict, str, "_Builder", str] | None:
        if target in self.index:
            tnode, tptr = self.index[target]
            return tnode, tptr, self, f"{self.import_prefix}{target}"
        ext = self.registry.resolve_node(target)
        if ext is None:
            return None
        tnode, tptr, imp = ext
        prefix = self.import_prefix + target.rsplit(":", 1)[0] + ":"
        bkey = (imp.path, prefix)
        if bkey not in self._ext_builders:
            self._ext_builders[bkey] = _Builder(imp.doc, imp.path.parent, _registry=imp.registry,
                                                import_prefix=prefix)
        return tnode, tptr, self._ext_builders[bkey], f"{imp.path}:{tnode.get('id', target)}"

    def build(self, n: dict, ptr: str, stack: tuple[str, ...] = ()) -> RNode:
        data = {k: v for k, v in n.items() if k != "children"}
        if get(n, "type") == "ref":
            return self._instance(n, data, ptr, stack)
        node = RNode(data, pointer=ptr, import_prefix=self.import_prefix)
        if get(n, "type") in CONTAINERS:
            ch = get(n, "children")
            if isinstance(ch, list):
                node.children = [self.build(c, f"{ptr}/children/{i}", stack) for i, c in enumerate(ch)
                                 if isinstance(c, dict)]
        return node

    def _instance(self, ref: dict, data: dict, ptr: str, stack: tuple[str, ...]) -> RNode:
        target = get(ref, "ref")
        resolved = self._resolve_target(target) if isinstance(target, str) else None
        if resolved is None:
            # Pen shows a `broken_ref` placeholder at the ref's position.
            node = RNode({"type": "broken_ref", "id": data.get("id"), "x": data.get("x", 0), "y": data.get("y", 0)},
                         pointer=ptr, boundary=True)
            why = "ref.missing-target" if isinstance(target, str) else "ref.invalid"
            detail = "is not in the document or its loaded imports" if isinstance(target, str) else "is invalid"
            node.problems.append(f"{why}: ref {target!r} {detail}")
            return node
        tnode, tptr, owner, cache_key = resolved
        if cache_key in stack:
            node = RNode({"type": "broken_ref", "id": data.get("id"), "x": data.get("x", 0), "y": data.get("y", 0)},
                         pointer=ptr, boundary=True)
            node.problems.append(f"ref.cycle: {' -> '.join(stack + (cache_key,))}")
            return node
        # When referencing a `variants` container, resolve to the matching variant component (Pen `kv`/`QX`/`Rst`).
        chosen_node, chosen_ptr, chosen_key = tnode, tptr, cache_key
        if get(tnode, "type") == "variants":
            picked = resolve_variant_child(tnode, get(ref, "variant"))
            if picked is not None:
                vnode, rel_ptr = picked
                chosen_node = vnode
                chosen_ptr = f"{tptr}{rel_ptr}"
                vid = get(vnode, "id") or ""
                chosen_key = f"{cache_key}::variant::{vid}"
                if chosen_key in stack:
                    node = RNode({"type": "broken_ref", "id": data.get("id"), "x": data.get("x", 0),
                                  "y": data.get("y", 0)}, pointer=ptr, boundary=True)
                    node.problems.append(f"ref.cycle: {' -> '.join(stack + (chosen_key,))}")
                    return node
        if chosen_key not in owner.cache:
            owner.cache[chosen_key] = owner.build(chosen_node, chosen_ptr, stack + (cache_key, chosen_key))
        root = owner.cache[chosen_key].copy()
        root.clone = False
        root.boundary = True
        root.data.pop("reusable", None)
        root.data["id"] = ref.get("id")
        for k in ref:
            if k not in OVERRIDE_SKIP:
                root.data[k] = ref[k]
        root.pointer = ptr
        if "children" in ref:
            ch = ref["children"]
            root.children = [self.build(c, f"{ptr}/children/{i}", stack) for i, c in enumerate(ch)
                             if isinstance(c, dict)] if isinstance(ch, list) else []
        desc = get(ref, "descendants")
        if isinstance(desc, dict) and len(desc):
            pending = {k: desc[k] for k in keys(desc)}
            self._override(root, None, pending, ptr, stack)
            for k in pending:
                self.warnings.append({"code": "ref.missing-descendant", "pointer": f"{ptr}/descendants/{_esc(k)}",
                                      "message": f"override path {k!r} is not inside {target!r}; Pen skips it"})
        return root

    def _override(self, u: RNode, d: str | None, pending: dict, ptr: str, stack) -> None:
        """Pen's Pce walk: apply the entry for path `d` to `u`, then visit its children."""
        if d is not None and d in pending:
            entry = pending.pop(d)
            if isinstance(entry, dict):
                eptr = f"{ptr}/descendants/{_esc(d)}"
                if "type" in entry:
                    rep = self.build(entry, eptr, stack)
                    u.data, u.children, u.pointer = rep.data, rep.children, rep.pointer
                    u.clone, u.boundary, u.problems = False, rep.boundary, rep.problems
                    return
                for k in entry:
                    if k not in OVERRIDE_SKIP:
                        u.data[k] = entry[k]
                if "children" in entry:
                    ch = entry["children"]
                    u.children = [self.build(c, f"{eptr}/children/{i}", stack) for i, c in enumerate(ch)
                                  if isinstance(c, dict)] if isinstance(ch, list) else []
        for m in u.children:
            g = m.id
            if d is not None and m.clone:
                key = f"{d}/{g}" if u.boundary else _yne(d, g)
            else:
                key = g
            self._override(m, key, pending, ptr, stack)


def expand(doc: dict, base: Path | None = None) -> Expansion:
    b = _Builder(doc, base=base)
    pages = []
    top = get(doc, "children")
    if isinstance(top, list):
        for i, n in enumerate(top):
            if isinstance(n, dict):
                pages.append(b.build(n, f"/children/{i}"))
    return Expansion(pages, b.warnings)
