"""Pen's local recovery backup, read-only.

Pen auto-saves unsaved edits of a regular file into `~/.pencil/backup/<sha1(file URI)>` and, when that
backup is newer than the file and differs from it, opens the backup instead of the file
(out/load-document.js:42-96, out/file-storage.js:20-22, out/constants.js:24,
node_modules/@ha/shared/src/open-document.ts:140-160). Managed documents (`~/.pencil/documents`)
auto-save into the file itself and bundled ones are read-only, so neither has a backup.
penx never deletes, moves or writes these backups (Pen deletes or renames them when it opens the file).

unverified: Pen builds the URI with Node `pathToFileURL(path).href`; penx uses `Path.resolve().as_uri()`.
They agree for ASCII paths and spaces (%20); other characters and drive-letter case were not compared
against a real backup.
"""
from __future__ import annotations

import hashlib
import os
from dataclasses import dataclass
from pathlib import Path

CONFIG_FOLDER = Path.home() / ".pencil"


def backup_folder() -> Path:
    override = os.environ.get("PENX_PEN_CONFIG")  # tests and other profiles
    return (Path(override) if override else CONFIG_FOLDER) / "backup"


def file_uri(path: Path) -> str:
    return path.resolve().as_uri()


def backup_path_for(path: Path) -> Path:
    return backup_folder() / hashlib.sha1(file_uri(path).encode("utf-8")).hexdigest()


@dataclass
class Recovery:
    backup: Path
    content: bytes


def pending_recovery(path: Path) -> Recovery | None:
    """The backup Pen would open instead of `path`, if any (Pen's rule: newer than the file and different)."""
    path = Path(path)
    b = backup_path_for(path)
    try:
        file_stat, backup_stat = path.stat(), b.stat()
    except OSError:
        return None
    if file_stat.st_mtime >= backup_stat.st_mtime:
        return None  # Pen deletes such a backup on open
    content = b.read_bytes()
    if content == path.read_bytes():
        return None
    return Recovery(b, content)
