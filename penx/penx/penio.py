"""Reading .pen files the way Pen 2.0.0 opens them, keeping what a later save needs to reproduce the bytes.

Pen's open path (`out/editor/assets/index.js` offset ~6066700, snapshot sha256 bc792fbc...):
1. Decode UTF-8 (TextDecoder: BOM dropped, invalid bytes replaced).
2. Whitespace-only text becomes `{"version": "2.26", "children": []}`.
3. `JSON.parse`; on failure, parse again after blanking `//` and `/* */` comments (`xgn`).
4. Migrate when `version !== "2.26"`, then validate. Validation errors are logged, not fatal.
5. A version still not "2.26" after migration is refused ("Unsupported file format").
"""
from __future__ import annotations

import copy
import json
import os
import shutil
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

from . import migrate as migrations
from .jsval import stringify
from .schema import DOCUMENT_VERSION

UTF8_BOM = b"\xef\xbb\xbf"


@dataclass
class Issue:
    code: str
    severity: str  # "error" | "warning" | "info"
    path: str  # JSON pointer into the (migrated) document; "" for the whole file
    message: str
    source: str = "penx"  # "pen" when the rule is Pen's own behaviour, "penx" when penx adds it
    node_id: str | None = None

    def as_dict(self) -> dict:
        d = {"code": self.code, "severity": self.severity, "path": self.path, "message": self.message,
             "source": self.source}
        if self.node_id is not None:
            d["nodeId"] = self.node_id
        return d


class PenLoadError(Exception):
    """The file cannot be read as a document at all (Pen would also fail to open it)."""

    def __init__(self, issue: Issue):
        super().__init__(issue.message)
        self.issue = issue


@dataclass
class Loaded:
    path: Path | None
    raw: bytes
    text: str
    doc: dict  # after migration; this is what Pen validates and edits
    original: object  # parsed JSON before migration (deep copy)
    source_version: object
    migrated_through: list = field(default_factory=list)
    bom: bool = False
    newline: str = "\n"
    indent: str | None = None
    final_newline: bool = False
    issues: list = field(default_factory=list)


def strip_json_comments(text: str) -> str:
    """Port of `xgn` (strip-json-comments, whitespace mode): comments become spaces, line breaks stay."""
    out = []
    i = 0
    in_string = False
    mode = None  # None | "line" | "block"
    start = 0

    def blank(seg: str) -> str:
        return "".join(ch if ch in " \t\r\n" else " " for ch in seg)

    n = len(text)
    d = 0
    while d < n:
        h = text[d]
        f = text[d + 1] if d + 1 < n else ""
        if mode is None and h == '"':
            back, k = 0, d - 1
            while k >= 0 and text[k] == "\\":
                back, k = back + 1, k - 1
            if back % 2 == 0:
                in_string = not in_string
        if not in_string:
            if mode is None and h + f == "//":
                out.append(text[start:d])
                start, mode = d, "line"
                d += 2
                continue
            if mode == "line" and h + f == "\r\n":
                d += 1
                mode = None
                out.append(blank(text[start:d]))
                start = d
                d += 1
                continue
            if mode == "line" and h == "\n":
                mode = None
                out.append(blank(text[start:d]))
                start = d
            elif mode is None and h + f == "/*":
                out.append(text[start:d])
                start, mode = d, "block"
                d += 2
                continue
            elif mode == "block" and h + f == "*/":
                d += 1
                mode = None
                out.append(blank(text[start:d + 1]))
                start = d + 1
                d += 1
                continue
        d += 1
    out.append(blank(text[start:]) if mode == "line" else text[start:])
    return "".join(out)


def _reject_constant(name: str):
    raise ValueError(f"{name} is not valid JSON")


def _pairs_hook(duplicates: list):
    def hook(pairs):
        obj = {}
        for k, v in pairs:
            if k in obj:
                duplicates.append(k)
            obj[k] = v
        return obj
    return hook


def _parse(text: str, duplicates: list):
    return json.loads(text, object_pairs_hook=_pairs_hook(duplicates), parse_constant=_reject_constant)


def _layout(text: str) -> tuple[str, str | None, bool]:
    newline = "\r\n" if "\r\n" in text else "\n"
    indent = None
    for line in text.splitlines()[1:]:
        stripped = line.lstrip(" \t")
        if stripped and len(stripped) != len(line):
            indent = line[: len(line) - len(stripped)]
            break
    return newline, indent, text.endswith(("\n", "\r"))


def parse_bytes(raw: bytes, path: Path | None = None) -> Loaded:
    issues: list[Issue] = []
    bom = raw.startswith(UTF8_BOM)
    body = raw[len(UTF8_BOM):] if bom else raw
    try:
        text = body.decode("utf-8")
    except UnicodeDecodeError as exc:
        text = body.decode("utf-8", errors="replace")
        issues.append(Issue("json.invalid-utf8", "warning", "", f"invalid UTF-8 at byte {exc.start}; Pen replaces "
                            "such bytes with U+FFFD and a save would write the replacement", "pen"))
    duplicates: list[str] = []
    if text.strip() == "":
        parsed = {"version": DOCUMENT_VERSION, "children": []}
        issues.append(Issue("json.empty", "info", "", "empty file; Pen opens it as an empty 2.26 document", "pen"))
    else:
        try:
            parsed = _parse(text, duplicates)
        except ValueError as first:
            try:
                parsed = _parse(strip_json_comments(text), duplicates)
            except ValueError:
                where = (f"line {first.lineno} column {first.colno}" if isinstance(first, json.JSONDecodeError)
                         else "")
                raise PenLoadError(Issue("json.parse", "error", "", f"not valid JSON {where}: "
                                         f"{getattr(first, 'msg', str(first))}".strip(), "pen")) from first
            issues.append(Issue("json.comments", "warning", "", "file has // or /* */ comments; Pen accepts them "
                                "and drops them on the next save", "pen"))
    for k in duplicates:
        issues.append(Issue("json.duplicate-key", "warning", "", f"duplicate object key {k!r}; the last value wins "
                            "(JSON.parse does the same)", "pen"))
    if not isinstance(parsed, dict):
        raise PenLoadError(Issue("json.not-object", "error", "", "top-level JSON value is not an object", "pen"))
    original = copy.deepcopy(parsed)
    source_version = parsed.get("version")
    try:
        doc, trail = migrations.migrate(parsed) if source_version != DOCUMENT_VERSION else (parsed, [])
    except migrations.MigrationError as exc:
        raise PenLoadError(Issue("version.migration-failed", "error", "/version", f"Pen's migration from "
                                 f"{json.dumps(source_version)} throws on this document ({exc}), so Pen cannot open "
                                 "it", "pen")) from exc
    if trail:
        issues.append(Issue("version.migrated", "info", "/version", f"migrated from {source_version} to "
                            f"{doc.get('version')} in memory, as Pen does on open", "pen"))
    if doc.get("version") != DOCUMENT_VERSION:
        issues.append(Issue("version.unsupported", "error", "/version", f"Pen refuses to open version "
                            f"{json.dumps(doc.get('version'))}{_version_hint(source_version)}", "pen"))
    newline, indent, final_newline = _layout(text)
    return Loaded(path, raw, text, doc, original, source_version, trail, bom, newline, indent, final_newline, issues)


def _version_hint(version) -> str:
    parts = version.split(".") if isinstance(version, str) else []
    if not parts or not all(p.isdigit() for p in parts):
        return ""
    number = tuple(int(p) for p in parts)
    if number < (1, 0):
        return " (1.0 미만 미지원: versions below 1.0 are not supported)"
    if number == (1, 0):
        return " (1.0 conversion is not ported)"
    return ""


def load(path: str | Path) -> Loaded:
    p = Path(path)
    try:
        raw = p.read_bytes()
    except OSError as exc:
        raise PenLoadError(Issue("file.read", "error", "", f"cannot read {p}: {exc.strerror or exc}")) from exc
    return parse_bytes(raw, p)


def serialize(doc) -> bytes:
    """The bytes Pen writes for a document: `JSON.stringify(doc, null, 2)` as UTF-8, LF, no BOM, no final
    newline (`fileManager.export` -> `writeFileAtomic`, out/editor/assets/index.js:1218, out/file-storage.js)."""
    return stringify(doc, "  ").encode("utf-8")


def is_pen_format(ld: Loaded) -> bool:
    """The file is exactly what Pen would write for its parsed content (before migration)."""
    return ld.raw == serialize(ld.original)


def next_backup(path: Path) -> Path:
    """`<name>.bak-N` with N one past the highest existing number (the name is matched literally, so
    `[`, `*` or `?` in a file name are not patterns)."""
    prefix = path.name + ".bak-"
    taken = [int(p.name[len(prefix):]) for p in path.parent.iterdir()
             if p.name.startswith(prefix) and p.name[len(prefix):].isdigit()]
    return path.with_name(f"{prefix}{max(taken, default=0) + 1}")


def _reserve_backup(path: Path) -> Path:
    """Copy `path` to a new `<name>.bak-N`, created exclusively so no backup is ever overwritten, even by
    a save running at the same time."""
    while True:
        backup = next_backup(path)
        try:
            with open(backup, "xb") as out, open(path, "rb") as src:
                shutil.copyfileobj(src, out)
        except FileExistsError:
            continue
        shutil.copystat(path, backup)
        return backup


def write_document(path: str | Path, data: bytes) -> Path | None:
    """Write `data` to `path` through a temporary file in the same folder and `os.replace`. An existing
    file is first copied to `<name>.bak-N`; returns that backup path (None when nothing was replaced)."""
    path = Path(path)
    backup = None
    if path.exists():
        backup = _reserve_backup(path)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return backup
