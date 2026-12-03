"""Document checks: Pen's structural validator plus the reference, identity and range rules Pen applies on open.

Rule sources (Pen 2.0.0 `out/editor/assets/index.js`, snapshot sha256 bc792fbc...):
- schema.*: the generated validator `$mn` (penx.schema).
- structure.*: `dNn` moves top-level non-page nodes into the first page and lifts nested pages.
- id.*: `Ly` gives id-less nodes a new id; `pNn` regenerates every repeated id (nodes first, then pages),
  which detaches refs and overrides that pointed at the original.
- ref.missing-target / ref.missing-descendant: `insertNodesIntoParents` reports "Invalid ref" and
  "Invalid override path".
- variable.unbound: properties read through `vne` resolve "$name" against the document variables.
  Text and note `content` is copied as a literal (`NZ`), and script inputs fall back to the literal, so
  neither counts as a binding.
Rules penx adds: ref.cycle (expansion that never ends) and range.coordinate (a warning; see MAX_COORD).
"""
from __future__ import annotations

import math
from urllib.parse import unquote

from . import schema
from .imports import ImportRegistry
from .jsval import UNDEF, get, is_number, keys, number_to_string
from .model import Visit, node_children, walk
from .penio import Issue, Loaded
from .render.tree import resolve_variant_child

# Pen's validator checks only that x/y are numbers (no minimum or maximum in `$mn`), so this is a
# warning, not an error. unverified: Pen does not document a coordinate range. Its renderer works in 32-bit floats, which stop
# representing whole pixels exactly beyond 2**24; 1e6 keeps a wide margin under that. Adjustable per run.
MAX_COORD = 1_000_000.0


def run(loaded: Loaded, max_coord: float = MAX_COORD) -> tuple[list[Issue], schema.Ctx]:
    doc = loaded.doc
    issues: list[Issue] = list(loaded.issues)
    ctx = schema.validate(doc)
    for e in ctx.errors:
        unexpected = e.get("unexpectedProperty", False)
        issues.append(Issue("schema.unexpected-property" if unexpected else "schema.invalid",
                            "warning" if unexpected else "error", e["path"], e["message"], "pen"))
    visits = list(walk(doc))
    issues += _structure(doc, visits)
    index, id_issues = _identity(visits)
    issues += id_issues
    registry = ImportRegistry(doc, loaded.path.parent if loaded.path is not None else None, doc_path=loaded.path)
    issues += _references(doc, visits, index, loaded, registry)
    issues += _cycles(visits, index)
    issues += _bindings(doc, ctx.bindings | _unchecked_bindings(visits, index), registry)
    issues += _coordinates(visits, max_coord)
    return issues, ctx


def _node_id(n: dict) -> str | None:
    v = get(n, "id")
    return v if isinstance(v, str) else None


def _structure(doc, visits: list[Visit]) -> list[Issue]:
    out = []
    top = get(doc, "children")
    if isinstance(top, list):
        pages = [n for n in top if isinstance(n, dict) and get(n, "type") == "page"]
        for i, n in enumerate(top):
            if isinstance(n, dict) and get(n, "type") != "page":
                out.append(Issue("structure.outside-page", "warning", f"/children/{i}", "node is outside any page; "
                                 "Pen moves it into the first page on open", "pen", _node_id(n)))
        if not pages:
            out.append(Issue("structure.no-page", "info", "/children", "document has no page; Pen adds one on open",
                             "pen"))
    for v in visits:
        if v.depth > 0 and get(v.node, "type") == "page":
            out.append(Issue("structure.nested-page", "warning", v.path, "page nested inside a node; Pen moves it "
                             "to the top level on open", "pen", _node_id(v.node)))
    return out


def _identity(visits: list[Visit]) -> tuple[dict, list[Issue]]:
    out = []
    index: dict[str, Visit] = {}
    nodes = [v for v in visits if get(v.node, "type") != "page"]
    pages = [v for v in visits if get(v.node, "type") == "page"]
    for v in nodes:
        if _is_nullish(get(v.node, "id")):
            out.append(Issue("id.missing", "warning", v.path, "node has no id; Pen generates one on open", "pen"))
    for v in nodes + pages:  # pNn checks nodes across all pages, then page ids
        nid = _node_id(v.node)
        if nid is None:
            continue
        if nid in index:
            first = index[nid]
            out.append(Issue("id.duplicate", "error", v.path, f"id {nid!r} is already used at {first.path}; Pen gives "
                             "this node a new id on open, so refs and overrides lose it", "pen", nid))
        else:
            index[nid] = v
    return index, out


def _is_nullish(v) -> bool:
    return v is UNDEF or v is None


def _imports(doc) -> dict:
    imp = get(doc, "imports")
    return {k: imp[k] for k in keys(imp)} if isinstance(imp, dict) else {}


def _external(name: str, imports: dict) -> str | None:
    """Alias when `name` is `alias:rest` for a declared import (Pen qualifies imported ids as `alias:id`)."""
    if ":" in name:
        alias = name.split(":", 1)[0]
        if alias in imports:
            return alias
    return None


def _references(doc, visits: list[Visit], index: dict, loaded: Loaded,
                registry: ImportRegistry | None = None) -> list[Issue]:
    out = []
    imports = _imports(doc)
    for v in visits:
        if get(v.node, "type") != "ref":
            continue
        target = get(v.node, "ref")
        if not isinstance(target, str):
            continue  # schema already reports it
        rid = _node_id(v.node)
        if target in index:
            t = index[target].node
            if get(t, "type") == "variants":
                picked = resolve_variant_child(t, get(v.node, "variant"))
                if picked is not None:
                    t = picked[0]
            d = get(v.node, "descendants")
            if isinstance(d, dict):
                for k in keys(d):
                    if _find_descendant(t, k, index) is None:
                        out.append(Issue("ref.missing-descendant", "warning", f"{v.path}/descendants/{k}",
                                         f"override path {k!r} is not inside {target!r}; Pen reports an invalid "
                                         "override path and skips it", "pen", rid))
        else:
            alias = _external(target, imports)
            if alias is None:
                hint = ""
                if ":" in target:
                    hint = f" (no import named {target.split(':', 1)[0]!r})"
                out.append(Issue("ref.missing-target", "error", f"{v.path}/ref", f"ref points at {target!r}, which is not "
                                 f"in the document{hint}", "pen", rid))
            elif registry is not None and alias in registry.imports and registry.resolve_node(target) is None:
                out.append(Issue("ref.missing-target", "error", f"{v.path}/ref",
                                 f"ref points at {target!r}, which is not in imported library {alias!r}", "pen", rid))
    if registry is not None:
        for err in registry.errors:
            sev = "error" if err.code in ("import.cycle", "import.network-refused") else "warning"
            out.append(Issue(err.code, sev, f"/imports/{err.alias}", err.message, "pen"))
    else:
        for alias, uri in imports.items():
            if not isinstance(uri, str) or uri.startswith("pencil:") or "://" in uri or loaded.path is None:
                continue
            f = (loaded.path.parent / unquote(uri)).resolve()
            if not f.exists():
                out.append(Issue("import.missing-file", "warning", f"/imports/{alias}", f"import {alias!r} points at "
                                 f"{uri!r}, which does not exist next to the document; Pen reports it as a problem",
                                 "pen"))
    return out


def _subtree(n: dict):
    stack = list(reversed(node_children(n)))
    while stack:
        c = stack.pop()
        yield c
        stack.extend(reversed(node_children(c)))


def _instance_nodes(node: dict, index: dict):
    """Nodes an instance shows. A ref without its own `children` shows its target's tree (the target may be a
    ref too), plus nodes its `descendants` overrides put in: replacement nodes (entries with `type`) and
    replacement `children` lists."""
    seen = set()
    while id(node) not in seen:
        seen.add(id(node))
        if get(node, "type") != "ref":
            yield from _subtree(node)
            return
        d = get(node, "descendants")
        if isinstance(d, dict):
            for k in keys(d):
                entry = d[k]
                if not isinstance(entry, dict):
                    continue
                roots = [entry] if "type" in entry else [c for c in get(entry, "children") or []
                                                         if isinstance(c, dict)] if isinstance(
                    get(entry, "children"), list) else []
                for r in roots:
                    yield r
                    yield from _subtree(r)
        if "children" in node:
            yield from _subtree(node)
            return
        t = get(node, "ref")
        if not (isinstance(t, str) and t in index):
            return
        node = index[t].node


def _find_descendant(target: dict, key: str, index: dict) -> dict | None:
    scope = target
    for seg in key.split("/"):
        found = next((c for c in _instance_nodes(scope, index) if _node_id(c) == seg), None)
        if found is None:
            return None
        scope = found
    return scope


def _cycles(visits: list[Visit], index: dict) -> list[Issue]:
    """Strongly connected components over tree edges plus ref -> target edges."""
    order = [v for v in visits]
    pos = {id(v.node): i for i, v in enumerate(order)}
    edges: dict[int, list[int]] = {i: [] for i in range(len(order))}
    for i, v in enumerate(order):
        for c in node_children(v.node):
            if id(c) in pos:
                edges[i].append(pos[id(c)])
        if get(v.node, "type") == "ref":
            d = get(v.node, "descendants")
            if "children" not in v.node and isinstance(d, dict):
                for k in keys(d):
                    r = d[k]
                    if isinstance(r, dict) and "type" in r and id(r) in pos:
                        edges[i].append(pos[id(r)])
            t = get(v.node, "ref")
            if isinstance(t, str) and t in index:
                edges[i].append(pos[id(index[t].node)])
    out = []
    for comp in _scc(len(order), edges):
        if len(comp) == 1 and comp[0] not in edges[comp[0]]:
            continue
        refs = [i for i in sorted(comp) if get(order[i].node, "type") == "ref"]
        first = order[refs[0] if refs else min(comp)]
        chain = " -> ".join(repr(_node_id(order[i].node)) for i in refs) or "?"
        out.append(Issue("ref.cycle", "error", f"{first.path}/ref", f"ref expansion never ends: {chain} reach "
                         "themselves through their targets", "penx", _node_id(first.node)))
    return out


def _scc(n: int, edges: dict[int, list[int]]) -> list[list[int]]:
    """Iterative Tarjan."""
    index_of = [-1] * n
    low = [0] * n
    on_stack = [False] * n
    stack: list[int] = []
    comps = []
    counter = 0
    for root in range(n):
        if index_of[root] != -1:
            continue
        work = [(root, 0)]
        while work:
            v, i = work.pop()
            if i == 0:
                index_of[v] = low[v] = counter
                counter += 1
                stack.append(v)
                on_stack[v] = True
            recurse = False
            succ = edges[v]
            while i < len(succ):
                w = succ[i]
                i += 1
                if index_of[w] == -1:
                    work.append((v, i))
                    work.append((w, 0))
                    recurse = True
                    break
                if on_stack[w]:
                    low[v] = min(low[v], index_of[w])
            if recurse:
                continue
            if low[v] == index_of[v]:
                comp = []
                while True:
                    w = stack.pop()
                    on_stack[w] = False
                    comp.append(w)
                    if w == v:
                        break
                comps.append(comp)
            if work:
                parent = work[-1][0]
                low[parent] = min(low[parent], low[v])
    return comps


def _unchecked_bindings(visits: list[Visit], index: dict) -> dict:
    """Variable references in parts Pen's document validator accepts without looking inside: a ref's own
    `children`, replacement nodes in `descendants`, and property overrides (read against the type of the
    node they override). Pen resolves these when it builds the instance, so they bind like any property."""
    found: dict = {}
    for v in visits:
        if v.via in ("ref-child", "replacement"):
            schema.node(v.node, schema.Ctx([], False, found), v.path)
        if get(v.node, "type") != "ref" or not isinstance(get(v.node, "descendants"), dict):
            continue
        target = get(v.node, "ref")
        if not (isinstance(target, str) and target in index):
            continue
        target_node = index[target].node
        if get(target_node, "type") == "variants":
            picked = resolve_variant_child(target_node, get(v.node, "variant"))
            if picked is not None:
                target_node = picked[0]
        d = v.node["descendants"]
        for k in keys(d):
            entry = d[k]
            if not isinstance(entry, dict) or "type" in entry:
                continue
            node = _find_descendant(target_node, k, index)
            if node is None or not isinstance(get(node, "type"), str):
                continue
            probe = {p: entry[p] for p in entry if p != "children"}
            probe["type"] = node["type"]
            schema.node(probe, schema.Ctx([], True, found), f"{v.path}/descendants/{k}")
    return found


def _bindings(doc, bindings: dict, registry: ImportRegistry | None = None) -> list[Issue]:
    out = []
    variables = get(doc, "variables")
    names = set(keys(variables)) if isinstance(variables, dict) else set()
    imports = _imports(doc)
    for path, name in bindings.items():
        last = path.rsplit("/", 1)[-1]
        if last == "content" or "/inputs/" in path:
            continue
        if name in names:
            continue
        alias = _external(name, imports)
        if alias is not None:
            if registry is None or alias not in registry.imports or registry.resolve_variable(name) is not None:
                continue
            out.append(Issue("variable.unbound", "error", path,
                             f"${name} is not a variable of imported library {alias!r}", "pen"))
            continue
        out.append(Issue("variable.unbound", "error", path, f"${name} is not a variable of this document"
                         + (f" (no import named {name.split(':', 1)[0]!r})" if ":" in name else ""), "pen"))
    return out


def _coordinates(visits: list[Visit], limit: float) -> list[Issue]:
    out = []
    for v in visits:
        if get(v.node, "type") == "page":
            continue
        for axis in ("x", "y"):
            val = get(v.node, axis)
            if not is_number(val):
                continue
            if not math.isfinite(val) or abs(val) > limit:
                out.append(Issue("range.coordinate", "warning", f"{v.path}/{axis}", f"{axis}={number_to_string(val)} is "
                                 f"outside +/-{number_to_string(limit)} (penx limit, set with --max-coord; Pen's schema has no numeric range, unverified for its renderer)", "penx", _node_id(v.node)))
    return out


def summarize(issues: list[Issue]) -> dict:
    counts = {"error": 0, "warning": 0, "info": 0}
    by_code: dict[str, int] = {}
    for i in issues:
        counts[i.severity] += 1
        by_code[i.code] = by_code.get(i.code, 0) + 1
    return {"counts": counts, "byCode": dict(sorted(by_code.items()))}


__all__ = ["run", "summarize", "MAX_COORD"]
