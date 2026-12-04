"""Unified DocumentSession, undo/redo history, save conflict detection, and crash recovery (roadmap M1, M7-M10).

Shared across CLI, MCP, interactive viewer, and canvas editor:
- Preserves unknown properties by operating on the full parsed JSON document.
- Detects external disk modifications before saving (`ConflictError`).
- Keeps undo/redo history with labels.
- Writes PenX's own crash-recovery snapshots under `~/.penx/recovery/` (or `PENX_RECOVERY_DIR`),
  never touching Pen's `~/.pencil/backup/`.
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
import random
import string
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path

from .paths import local_path
from .penio import Loaded, PenLoadError, load, serialize, write_document
from .tools.store import file_uri

MAX_HISTORY = 100
MAX_RECOVERY_SNAPS = 20


class ConflictError(Exception):
    """Raised when the file on disk changed since the session opened or last saved it."""

    def __init__(self, path: Path, expected_sha256: str, disk_sha256: str | None):
        self.path = path
        self.expected_sha256 = expected_sha256
        self.disk_sha256 = disk_sha256
        detail = "was deleted or unreadable" if disk_sha256 is None else "changed on disk"
        super().__init__(f"Save conflict: {path} {detail} since it was opened (expected {expected_sha256[:12]}, "
                         f"disk {(disk_sha256 or 'missing')[:12]}). Reload, save to a new path, or force save.")


@dataclass
class HistoryEntry:
    label: str
    timestamp: float
    doc: dict


@dataclass
class RecoveryEntry:
    path: Path
    snapshot_file: Path
    timestamp: float
    label: str
    base_sha256: str
    content: bytes


def short_node_id() -> str:
    """A 5-character alphanumeric node id in the style Pen generates."""
    return "".join(random.choice(string.ascii_letters + string.digits) for _ in range(5))


def seed_first_page(doc: dict) -> bool:
    """Give a document with no top-level children the first page Pen starts every document with.

    Pen's document manager starts each document with `createNode(undefined, "page", {name: "Page 1"})`
    (index.js:360 `createDocument`), so a new file (`{"children": []}`) opens with one page.
    unverified: that loading an empty file keeps this page rather than replacing it.
    Returns True when a page was added; the change is in memory until the document is saved.
    """
    if doc.get("children"):
        return False
    doc["children"] = [{"type": "page", "id": short_node_id(), "name": "Page 1", "children": []}]
    return True


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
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


class RecoveryStore:
    """PenX-owned crash-recovery and edit snapshot store (isolated from Pen's ~/.pencil/backup)."""

    def __init__(self, root: str | Path | None = None):
        env = os.environ.get("PENX_RECOVERY_DIR")
        self.root = Path(root) if root is not None else (Path(env) if env else Path.home() / ".penx" / "recovery")

    def _key(self, path: Path) -> str:
        return hashlib.sha1(file_uri(path.resolve()).encode("utf-8")).hexdigest()

    def _dir(self, path: Path) -> Path:
        return self.root / self._key(path)

    def _active_file(self, path: Path) -> Path:
        return self._dir(path) / "active.json"

    def write(self, path: Path, content: bytes, base_sha256: str, label: str = "edit") -> Path:
        d = self._dir(path)
        d.mkdir(parents=True, exist_ok=True)
        now = time.time()
        payload = {
            "uri": file_uri(path.resolve()),
            "path": str(path.resolve()),
            "timestamp": now,
            "label": label,
            "baseSha256": base_sha256,
            "contentSha256": _sha256(content),
            "content": content.decode("utf-8"),
        }
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        active = self._active_file(path)
        _atomic_write(active, raw)
        # Keep rolling history entries
        hist = d / f"snap-{int(now * 1000)}.json"
        _atomic_write(hist, raw)
        snaps = sorted(d.glob("snap-*.json"))
        for old in snaps[:-MAX_RECOVERY_SNAPS]:
            old.unlink(missing_ok=True)
        return active

    def pending(self, path: Path) -> RecoveryEntry | None:
        """Pending recovery snapshot if one exists and differs from the current file on disk."""
        active = self._active_file(path)
        if not active.is_file():
            return None
        try:
            data = json.loads(active.read_text(encoding="utf-8"))
            content = data["content"].encode("utf-8")
        except (OSError, ValueError, KeyError):
            return None
        try:
            if path.is_file() and path.read_bytes() == content:
                return None
        except OSError:
            pass
        return RecoveryEntry(
            path=path.resolve(),
            snapshot_file=active,
            timestamp=float(data.get("timestamp", 0.0)),
            label=str(data.get("label", "")),
            base_sha256=str(data.get("baseSha256", "")),
            content=content,
        )

    def history(self, path: Path) -> list[RecoveryEntry]:
        d = self._dir(path)
        if not d.is_dir():
            return []
        out: list[RecoveryEntry] = []
        for f in sorted(d.glob("snap-*.json"), reverse=True):
            try:
                data = json.loads(f.read_text(encoding="utf-8"))
                out.append(RecoveryEntry(
                    path=path.resolve(),
                    snapshot_file=f,
                    timestamp=float(data.get("timestamp", 0.0)),
                    label=str(data.get("label", "")),
                    base_sha256=str(data.get("baseSha256", "")),
                    content=data["content"].encode("utf-8"),
                ))
            except (OSError, ValueError, KeyError):
                continue
        return out

    def clear_active(self, path: Path) -> None:
        self._active_file(path).unlink(missing_ok=True)


@dataclass
class DocumentSession:
    """In-memory editing session for one .pen file with undo/redo, conflict detection, and recovery."""

    path: Path
    doc: dict
    loaded: Loaded
    base_sha256: str
    dirty: bool = False
    undo_stack: list[HistoryEntry] = field(default_factory=list)
    redo_stack: list[HistoryEntry] = field(default_factory=list)
    recovery: RecoveryStore = field(default_factory=RecoveryStore)
    record_recovery: bool = True

    @classmethod
    def open(cls, path: str | Path, *, recovery: RecoveryStore | None = None,
             record_recovery: bool = True) -> "DocumentSession":
        checked = local_path(path)
        if checked is None:
            raise OSError(f"Refusing network or non-local document path: {path!r}")
        p = checked.resolve()
        ld = load(p)
        for issue in ld.issues:
            if issue.code == "version.unsupported":
                raise PenLoadError(issue)
        doc = json.loads(serialize(ld.doc))
        seed_first_page(doc)
        return cls(
            path=p,
            doc=doc,
            loaded=ld,
            base_sha256=_sha256(ld.raw),
            recovery=recovery or RecoveryStore(),
            record_recovery=record_recovery,
        )

    @property
    def uri(self) -> str:
        return file_uri(self.path)

    @property
    def can_undo(self) -> bool:
        return bool(self.undo_stack)

    @property
    def can_redo(self) -> bool:
        return bool(self.redo_stack)

    def commit(self, next_doc: dict, label: str = "edit") -> None:
        """Push current state onto undo stack, replace `doc`, mark dirty, and record recovery snapshot."""
        self.undo_stack.append(HistoryEntry(label=label, timestamp=time.time(), doc=copy.deepcopy(self.doc)))
        if len(self.undo_stack) > MAX_HISTORY:
            self.undo_stack.pop(0)
        self.redo_stack.clear()
        self.doc = copy.deepcopy(next_doc)
        self.dirty = True
        if self.record_recovery:
            self.recovery.write(self.path, serialize(self.doc), self.base_sha256, label)

    def undo(self) -> str | None:
        if not self.undo_stack:
            return None
        entry = self.undo_stack.pop()
        self.redo_stack.append(HistoryEntry(label=entry.label, timestamp=time.time(), doc=copy.deepcopy(self.doc)))
        self.doc = entry.doc
        self.dirty = True
        if self.record_recovery:
            self.recovery.write(self.path, serialize(self.doc), self.base_sha256, f"undo: {entry.label}")
        return entry.label

    def redo(self) -> str | None:
        if not self.redo_stack:
            return None
        entry = self.redo_stack.pop()
        self.undo_stack.append(HistoryEntry(label=entry.label, timestamp=time.time(), doc=copy.deepcopy(self.doc)))
        self.doc = entry.doc
        self.dirty = True
        if self.record_recovery:
            self.recovery.write(self.path, serialize(self.doc), self.base_sha256, f"redo: {entry.label}")
        return entry.label

    def disk_sha256(self) -> str | None:
        try:
            return _sha256(self.path.read_bytes())
        except OSError:
            return None

    def has_conflict(self) -> bool:
        current = self.disk_sha256()
        return current != self.base_sha256

    def save(self, *, force: bool = False, target: str | Path | None = None) -> Path | None:
        """Atomically save document with backup. Raises `ConflictError` if disk changed since open/save."""
        if target is not None:
            checked = local_path(target)
            if checked is None:
                raise OSError(f"Refusing network or non-local save path: {target!r}")
            dest = checked.resolve()
        else:
            dest = self.path
        if dest == self.path and not force and self.has_conflict():
            raise ConflictError(self.path, self.base_sha256, self.disk_sha256())
        data = serialize(self.doc)
        backup = write_document(dest, data)
        if dest == self.path:
            self.base_sha256 = _sha256(data)
            self.dirty = False
            if self.record_recovery:
                self.recovery.clear_active(self.path)
        return backup

    def restore_recovery(self) -> bool:
        """Load pending crash-recovery snapshot into memory (keeps disk file untouched until save)."""
        entry = self.recovery.pending(self.path)
        if entry is None:
            return False
        next_doc = json.loads(entry.content.decode("utf-8"))
        self.commit(next_doc, label=f"restore recovery ({entry.label})")
        return True


__all__ = ["ConflictError", "DocumentSession", "HistoryEntry", "RecoveryEntry", "RecoveryStore", "seed_first_page",
           "short_node_id"]
