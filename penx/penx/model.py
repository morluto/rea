"""Walking a 2.26 document the way Pen does, with Pen-style paths ("/children/0/children/2")."""
from __future__ import annotations

from dataclasses import dataclass

from .jsval import UNDEF, get, keys

CONTAINERS = ("frame", "variants", "group", "page")


@dataclass
class Visit:
    node: dict
    path: str
    depth: int  # pages are depth 0
    parent: dict | None
    via: str  # "page" | "child" | "ref-child" | "replacement"
    pointer: str = ""  # RFC 6901 form of `path` ("/" inside a key is "~1"); what `penx apply` takes


def walk(doc: dict):
    """Yield every node Pen visits on open: top-level entries, then `Ly` order inside each.

    `Ly` descends into frame/variants/group/page children; for a ref it visits the ref's own `children`
    if the key exists, otherwise each `descendants` replacement (an entry with `type`) or the children of
    an override entry.
    """
    top = get(doc, "children")
    if not isinstance(top, list):
        return
    for i, n in enumerate(top):
        if isinstance(n, dict):
            yield from _ly(n, f"/children/{i}", 0, None, "page", f"/children/{i}")


def _esc(key: str) -> str:
    return key.replace("~", "~0").replace("/", "~1")


def _ly(t: dict, path: str, depth: int, parent, via: str, ptr: str):
    yield Visit(t, path, depth, parent, via, ptr)
    kind = get(t, "type")
    if kind in CONTAINERS:
        ch = get(t, "children")
        if isinstance(ch, list):
            for i, c in enumerate(ch):
                if isinstance(c, dict):
                    yield from _ly(c, f"{path}/children/{i}", depth + 1, t, "child", f"{ptr}/children/{i}")
    elif kind == "ref":
        if "children" in t:
            ch = t["children"]
            if isinstance(ch, list):
                for i, c in enumerate(ch):
                    if isinstance(c, dict):
                        yield from _ly(c, f"{path}/children/{i}", depth + 1, t, "ref-child", f"{ptr}/children/{i}")
        else:
            d = get(t, "descendants")
            if isinstance(d, dict):
                for k in keys(d):
                    r = d[k]
                    if not isinstance(r, dict):
                        continue
                    if "type" in r:
                        yield from _ly(r, f"{path}/descendants/{k}", depth + 1, t, "replacement",
                                       f"{ptr}/descendants/{_esc(k)}")
                    elif isinstance(r.get("children"), list):
                        for i, c in enumerate(r["children"]):
                            if isinstance(c, dict):
                                yield from _ly(c, f"{path}/descendants/{k}/children/{i}", depth + 1, t,
                                               "replacement", f"{ptr}/descendants/{_esc(k)}/children/{i}")


def node_children(n: dict) -> list:
    """Children in the document tree (not ref expansion)."""
    kind = get(n, "type")
    if kind in CONTAINERS or (kind == "ref" and "children" in n):
        ch = get(n, "children")
        return [c for c in ch if isinstance(c, dict)] if isinstance(ch, list) else []
    return []


def resolve(doc: dict, pointer: str):
    """Follow a Pen-style path; descendant keys may contain '/', so they are matched greedily."""
    if pointer == "":
        return doc
    parts = pointer.split("/")[1:]
    cur = doc
    i = 0
    while i < len(parts):
        p = parts[i]
        if isinstance(cur, list):
            if not p.isdigit() or int(p) >= len(cur):
                return UNDEF
            cur = cur[int(p)]
            i += 1
        elif isinstance(cur, dict):
            if p in cur:
                if p == "descendants" and isinstance(cur[p], dict):
                    d = cur[p]
                    for j in range(len(parts), i + 1, -1):
                        k = "/".join(parts[i + 1:j])
                        if k in d:
                            cur, i = d[k], j
                            break
                    else:
                        return UNDEF
                    continue
                cur = cur[p]
                i += 1
            else:
                return UNDEF
        else:
            return UNDEF
    return cur
