"""Edits as data: a patch is a JSON array of operations on a document.

    {"op": "set",    "path": "/children/0/name", "value": "Home"}   replace or add an object member,
                                                                     or replace an existing array item
    {"op": "insert", "path": "/children/0/children/2", "value": {...}}  insert into an array at that index
                                                                     ("-" appends)
    {"op": "remove", "path": "/children/0/children/2"}              remove a member or an array item

Paths are RFC 6901 JSON Pointers ("~1" is "/", "~0" is "~"), so descendant keys such as "a/b" are
written "/descendants/a~1b". Operations apply in order; the first failing one stops the patch.
`diff(a, b)` returns a patch that turns `a` into `b`; `apply(a, diff(a, b))` equals `b`, and the diff
of a document with itself is `[]`. Member order is not compared: a reordered object diffs as equal.
"""
from __future__ import annotations

import copy

from .jsval import UNDEF, keys, stringify

OPS = ("set", "insert", "remove")


class PatchError(ValueError):
    def __init__(self, index: int | None, message: str):
        super().__init__(message if index is None else f"operation {index}: {message}")
        self.index = index


def parse_pointer(path: str) -> list[str]:
    if path == "":
        return []
    if not path.startswith("/"):
        raise ValueError(f"path {path!r} must start with '/'")
    return [t.replace("~1", "/").replace("~0", "~") for t in path[1:].split("/")]


def format_pointer(tokens) -> str:
    return "".join("/" + str(t).replace("~", "~0").replace("/", "~1") for t in tokens)


def _index(token: str, size: int, allow_end: bool) -> int:
    if token == "-" and allow_end:
        return size
    if not token.isdigit() or (len(token) > 1 and token[0] == "0"):
        raise ValueError(f"{token!r} is not an array index")
    i = int(token)
    if i > size or (i == size and not allow_end):
        raise ValueError(f"index {i} is out of range (array has {size} items)")
    return i


def _parent(doc, tokens: list[str]):
    cur = doc
    for depth, t in enumerate(tokens[:-1]):
        if isinstance(cur, dict):
            if t not in cur:
                raise ValueError(f"{format_pointer(tokens[:depth + 1])} does not exist")
            cur = cur[t]
        elif isinstance(cur, list):
            cur = cur[_index(t, len(cur), False)]
        else:
            raise ValueError(f"{format_pointer(tokens[:depth])} is not an object or array")
    if not isinstance(cur, (dict, list)):
        raise ValueError(f"{format_pointer(tokens[:-1]) or 'the document'} is not an object or array")
    return cur


def validate_ops(ops) -> list[dict]:
    if not isinstance(ops, list):
        raise PatchError(None, "a patch is a JSON array of operations")
    for i, op in enumerate(ops):
        if not isinstance(op, dict):
            raise PatchError(i, "an operation is an object")
        extra = set(op) - {"op", "path", "value"}
        if extra:
            raise PatchError(i, f"unknown field(s) {sorted(extra)}")
        if op.get("op") not in OPS:
            raise PatchError(i, f"op must be one of {', '.join(OPS)}")
        if not isinstance(op.get("path"), str):
            raise PatchError(i, "path must be a string")
        if op["op"] == "remove" and "value" in op:
            raise PatchError(i, "remove takes no value")
        if op["op"] != "remove" and "value" not in op:
            raise PatchError(i, f"{op['op']} needs a value")
        if op["path"] == "":
            raise PatchError(i, "the whole document cannot be replaced or removed; edit its members")
    return ops


def apply(doc, ops) -> dict:
    """A new document with `ops` applied; `doc` is not modified."""
    validate_ops(ops)
    out = copy.deepcopy(doc)
    for i, op in enumerate(ops):
        try:
            tokens = parse_pointer(op["path"])
            parent = _parent(out, tokens)
            last = tokens[-1]
            kind = op["op"]
            if isinstance(parent, dict):
                if kind == "insert":
                    raise ValueError(f"insert needs an array; {format_pointer(tokens[:-1]) or 'the document'} "
                                     "is an object (use set)")
                if kind == "set":
                    parent[last] = copy.deepcopy(op["value"])
                elif last in parent:
                    del parent[last]
                else:
                    raise ValueError(f"{op['path']} does not exist")
            else:
                if kind == "insert":
                    parent.insert(_index(last, len(parent), True), copy.deepcopy(op["value"]))
                elif kind == "set":
                    parent[_index(last, len(parent), False)] = copy.deepcopy(op["value"])
                else:
                    del parent[_index(last, len(parent), False)]
        except ValueError as exc:
            raise PatchError(i, str(exc)) from None
    return out


def same(a, b) -> bool:
    """JSON equality: true is not 1, 1 is 1.0, object member order does not matter."""
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(same(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(same(x, y) for x, y in zip(a, b))
    if isinstance(a, bool) or isinstance(b, bool) or a is None or b is None or a is UNDEF or b is UNDEF:
        return a is b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return stringify(a) == stringify(b)
    return type(a) is type(b) and a == b


def diff(a, b, path=()) -> list[dict]:
    if same(a, b):
        return []
    if isinstance(a, dict) and isinstance(b, dict):
        ops = []
        for k in keys(a):
            if k not in b:
                ops.append({"op": "remove", "path": format_pointer(path + (k,))})
        for k in keys(b):
            if k not in a:
                ops.append({"op": "set", "path": format_pointer(path + (k,)), "value": copy.deepcopy(b[k])})
            else:
                ops += diff(a[k], b[k], path + (k,))
        return ops
    if isinstance(a, list) and isinstance(b, list):
        start = 0
        while start < min(len(a), len(b)) and same(a[start], b[start]):
            start += 1
        end_a, end_b = len(a), len(b)
        while end_a > start and end_b > start and same(a[end_a - 1], b[end_b - 1]):
            end_a, end_b = end_a - 1, end_b - 1
        ops = []
        paired = min(end_a, end_b) - start
        for i in range(start, start + paired):  # same position on both sides: edit in place
            ops += diff(a[i], b[i], path + (str(i),))
        for i in range(end_a - 1, start + paired - 1, -1):  # extra old items, removed from the back
            ops.append({"op": "remove", "path": format_pointer(path + (str(i),))})
        for i in range(start + paired, end_b):  # extra new items
            ops.append({"op": "insert", "path": format_pointer(path + (str(i),)), "value": copy.deepcopy(b[i])})
        return ops
    if not path:
        raise PatchError(None, "documents must both be objects")
    return [{"op": "set", "path": format_pointer(path), "value": copy.deepcopy(b)}]
