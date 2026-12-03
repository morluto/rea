"""Corrupt .pen file salvage and schema normalization (roadmap M1).

Repairs recoverable JSON syntax defects (comments, trailing commas, truncated containers),
migrates legacy versions (1.0..2.25 -> 2.26), fixes page hierarchy (top-level non-pages,
nested pages, missing pages), fills missing node IDs, and deduplicates repeated IDs.
Unknown properties on the document and nodes are preserved untouched.
"""
from __future__ import annotations

import copy
import json
import random
import re
import string
from dataclasses import dataclass, field
from pathlib import Path

from . import check, migrate, schema
from .jsval import get, to_plain
from .model import CONTAINERS, walk
from .penio import UTF8_BOM, PenLoadError, parse_bytes, serialize, strip_json_comments, write_document


@dataclass
class RepairAction:
    code: str
    path: str
    message: str

    def as_dict(self) -> dict:
        return {"code": self.code, "path": self.path, "message": self.message}


@dataclass
class RepairResult:
    doc: dict
    actions: list[RepairAction] = field(default_factory=list)
    remaining_issues: list[dict] = field(default_factory=list)
    changed: bool = False


_TRAILING_COMMA = re.compile(r",(\s*[}\]])")


def _strip_trailing_commas(text: str) -> str:
    """Remove trailing commas outside JSON strings."""
    out = []
    in_str = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == '"':
            back = 0
            k = i - 1
            while k >= 0 and text[k] == "\\":
                back += 1
                k -= 1
            if back % 2 == 0:
                in_str = not in_str
            out.append(ch)
            i += 1
            continue
        if not in_str and ch == ",":
            j = i + 1
            while j < n and text[j] in " \t\r\n":
                j += 1
            if j < n and text[j] in "}]":
                i += 1
                continue
        out.append(ch)
        i += 1
    return "".join(out)


def _close_truncated_json(text: str) -> str:
    """Attempt to close an abruptly truncated JSON object/array by balancing open containers."""
    in_str = False
    stack: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == '"':
            back = 0
            k = i - 1
            while k >= 0 and text[k] == "\\":
                back += 1
                k -= 1
            if back % 2 == 0:
                in_str = not in_str
        elif not in_str:
            if ch == "{":
                stack.append("}")
            elif ch == "[":
                stack.append("]")
            elif ch in "}]" and stack and stack[-1] == ch:
                stack.pop()
        i += 1
    repaired = text
    if in_str:
        repaired += '"'
    repaired = repaired.rstrip()
    # Trim trailing dangling comma or colon before closing
    if repaired.endswith(":"):
        repaired += " null"
    elif repaired.endswith(","):
        repaired = repaired[:-1]
    repaired += "".join(reversed(stack))
    return _strip_trailing_commas(repaired)


def _salvage_json(raw: bytes, actions: list[RepairAction]) -> dict:
    bom = raw.startswith(UTF8_BOM)
    body = raw[len(UTF8_BOM):] if bom else raw
    if bom:
        actions.append(RepairAction("repair.utf8-bom", "", "dropped UTF-8 BOM"))
    try:
        text = body.decode("utf-8")
    except UnicodeDecodeError as exc:
        text = body.decode("utf-8", errors="replace")
        actions.append(RepairAction("repair.invalid-utf8", "", f"replaced invalid UTF-8 bytes starting at {exc.start}"))

    if not text.strip():
        actions.append(RepairAction("repair.empty", "", "initialized empty 2.26 document"))
        return {"version": schema.DOCUMENT_VERSION, "children": []}

    attempts = [
        ("plain", lambda s: s),
        ("comments", strip_json_comments),
        ("trailing-commas", lambda s: _strip_trailing_commas(strip_json_comments(s))),
        ("truncated", lambda s: _close_truncated_json(strip_json_comments(s))),
    ]
    last_exc: Exception | None = None
    for kind, fn in attempts:
        try:
            parsed = json.loads(fn(text))
        except ValueError as exc:
            last_exc = exc
            continue
        if kind != "plain":
            actions.append(RepairAction(f"repair.json-{kind}", "", f"salvaged JSON by fixing {kind}"))
        if not isinstance(parsed, dict):
            raise ValueError("top-level JSON value is not an object")
        return parsed
    raise ValueError(f"cannot salvage JSON: {last_exc}")


def _new_id(taken: set[str]) -> str:
    alphabet = string.ascii_letters + string.digits
    rng = random.Random(len(taken) * 7919 + 17)
    while True:
        cand = "".join(rng.choice(alphabet) for _ in range(5))
        if cand not in taken:
            taken.add(cand)
            return cand


def _fix_structure(doc: dict, actions: list[RepairAction]) -> None:
    if not isinstance(doc.get("children"), list):
        doc["children"] = []
        actions.append(RepairAction("repair.children-list", "/children", "initialized missing children array"))

    # 1. Lift any nested pages to top-level
    lifted_pages: list[dict] = []

    def lift(node: dict, path: str) -> None:
        if get(node, "type") in CONTAINERS and isinstance(node.get("children"), list):
            kept = []
            for i, c in enumerate(node["children"]):
                if isinstance(c, dict) and get(c, "type") == "page":
                    lifted_pages.append(c)
                    actions.append(RepairAction("repair.nested-page", f"{path}/children/{i}",
                                                f"lifted nested page {c.get('id')!r} to top level"))
                else:
                    if isinstance(c, dict):
                        lift(c, f"{path}/children/{i}")
                    kept.append(c)
            node["children"] = kept

    for i, top in enumerate(doc["children"]):
        if isinstance(top, dict):
            lift(top, f"/children/{i}")

    # 2. Move top-level non-page nodes into the first page
    pages = [n for n in doc["children"] if isinstance(n, dict) and get(n, "type") == "page"]
    loose = [n for n in doc["children"] if isinstance(n, dict) and get(n, "type") != "page"]
    pages.extend(lifted_pages)
    if not pages:
        page = {"type": "page", "id": "page", "name": migrate.DEFAULT_PAGE_NAME, "children": []}
        pages.append(page)
        actions.append(RepairAction("repair.add-page", "/children", "added default Page 1"))
    if loose:
        first = pages[0]
        if not isinstance(first.get("children"), list):
            first["children"] = []
        first["children"] = loose + first["children"]
        actions.append(RepairAction("repair.wrap-top-level", "/children",
                                    f"moved {len(loose)} top-level non-page node(s) into {first.get('id')!r}"))
    doc["children"] = pages


def _fix_ids(doc: dict, actions: list[RepairAction]) -> None:
    visits = list(walk(doc))
    taken: set[str] = set()
    for v in visits:
        nid = get(v.node, "id")
        if isinstance(nid, str) and nid:
            taken.add(nid)

    seen: set[str] = set()
    nodes = [v for v in visits if get(v.node, "type") != "page"]
    pages = [v for v in visits if get(v.node, "type") == "page"]
    for v in nodes + pages:
        nid = get(v.node, "id")
        if not isinstance(nid, str) or not nid:
            fresh = _new_id(taken)
            v.node["id"] = fresh
            seen.add(fresh)
            actions.append(RepairAction("repair.missing-id", v.path, f"assigned missing id {fresh!r}"))
        elif nid in seen:
            fresh = _new_id(taken)
            v.node["id"] = fresh
            seen.add(fresh)
            actions.append(RepairAction("repair.duplicate-id", v.path,
                                        f"replaced duplicate id {nid!r} with {fresh!r}"))
        else:
            seen.add(nid)


def repair_bytes(raw: bytes, path: Path | None = None) -> RepairResult:
    """Attempt non-destructive salvage & normalization of raw .pen bytes. Preserves unknown properties."""
    actions: list[RepairAction] = []
    parsed = _salvage_json(raw, actions)
    before = copy.deepcopy(parsed)

    ver = parsed.get("version")
    if ver is None:
        parsed["version"] = schema.DOCUMENT_VERSION
        actions.append(RepairAction("repair.missing-version", "/version",
                                    f"set missing version to {schema.DOCUMENT_VERSION!r}"))
    elif ver != schema.DOCUMENT_VERSION:
        doc, trail = migrate.migrate(parsed)
        parsed = doc
        if trail:
            actions.append(RepairAction("repair.migrated", "/version",
                                        f"migrated version {ver!r} -> {parsed.get('version')!r}"))

    doc = to_plain(parsed)
    _fix_structure(doc, actions)
    _fix_ids(doc, actions)

    out_bytes = serialize(doc)
    changed = (out_bytes != raw) or (doc != before)
    remaining: list[dict] = []
    try:
        ld = parse_bytes(out_bytes, path)
        issues, _ = check.run(ld)
        remaining = [i.as_dict() for i in issues if i.severity == "error"]
    except PenLoadError as exc:
        remaining = [exc.issue.as_dict()]
    return RepairResult(doc=doc, actions=actions, remaining_issues=remaining, changed=changed)


def repair_file(src: str | Path, *, output: str | Path | None = None, dry_run: bool = False) -> tuple[RepairResult, Path | None]:
    """Repair a .pen file on disk. Never modifies the original unless `output` is None and not `dry_run`,
    in which case `write_document` creates an exclusive `.bak-N` backup first."""
    src_path = Path(src)
    res = repair_bytes(src_path.read_bytes(), src_path)
    backup = None
    if not dry_run and (res.changed or output is not None):
        target = Path(output) if output is not None else src_path
        target.parent.mkdir(parents=True, exist_ok=True)
        backup = write_document(target, serialize(res.doc))
    return res, backup


__all__ = ["RepairAction", "RepairResult", "repair_bytes", "repair_file"]
