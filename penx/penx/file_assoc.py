"""Additive, idempotent per-user Windows `.pen` file association installer with backup (roadmap M10).

Strictly obeys repository configuration guidelines:
- Per-user HKCU registry keys only (never requires admin elevation or modifies system-wide HKLM).
- Never installs or upgrades unrelated software.
- Always produces an inspectable plan first; writes only when explicitly approved (`dry_run=False`).
- Writes a unique timestamped JSON backup of prior HKCU values before modifying anything.
"""
from __future__ import annotations

import json
import secrets
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path

from .session import _atomic_write

PROG_ID = "PenX.Document"
EXT_KEY = r"Software\Classes\.pen"
PROG_KEY = rf"Software\Classes\{PROG_ID}"
CMD_KEY = rf"Software\Classes\{PROG_ID}\shell\open\command"


@dataclass(frozen=True)
class AssocAction:
    key: str
    value_name: str
    new_value: str
    previous_value: str | None = None

    def as_dict(self) -> dict:
        return asdict(self)


def default_command(executable: str | None = None) -> str:
    exe = executable or sys.executable
    if exe.lower().endswith("penx-desktop.exe"):
        return f'"{exe}" "%1"'
    if exe.lower().endswith("penx.exe"):
        return f'"{exe}" studio "%1"'
    return f'"{exe}" -m penx studio "%1"'


def _read_hkcu_value(subkey: str, name: str = "") -> str | None:
    if sys.platform != "win32":
        return None
    import winreg  # noqa: PLC0415

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, subkey, 0, winreg.KEY_READ) as k:
            val, _ = winreg.QueryValueEx(k, name)
            return str(val)
    except OSError:
        return None


def plan_association(executable: str | None = None) -> list[AssocAction]:
    """Compute the exact idempotent HKCU registry changes without writing anything."""
    cmd = default_command(executable)
    return [
        AssocAction(EXT_KEY, "", PROG_ID, _read_hkcu_value(EXT_KEY, "")),
        AssocAction(EXT_KEY, "Content Type", "application/json", _read_hkcu_value(EXT_KEY, "Content Type")),
        AssocAction(PROG_KEY, "", "PenX Design Document (.pen)", _read_hkcu_value(PROG_KEY, "")),
        AssocAction(CMD_KEY, "", cmd, _read_hkcu_value(CMD_KEY, "")),
    ]


def apply_association(actions: list[AssocAction], *, backup_dir: Path | None = None, dry_run: bool = True) -> dict:
    """Apply planned HKCU file association changes after backing up prior values (or simulate when `dry_run=True`)."""
    bdir = backup_dir or (Path.home() / ".penx" / "backups")
    backup_file: Path | None = None
    if dry_run:
        return {
            "platform": sys.platform,
            "dryRun": True,
            "applied": False,
            "backup": None,
            "actions": [a.as_dict() for a in actions],
        }
    if sys.platform != "win32":
        raise OSError("Windows HKCU file association is only supported on win32")

    import winreg  # noqa: PLC0415

    backup_file = bdir / f"file-assoc-{int(time.time() * 1000)}-{secrets.token_hex(3)}.json"
    _atomic_write(backup_file, (json.dumps([a.as_dict() for a in actions], indent=2) + "\n").encode("utf-8"))

    for act in actions:
        with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, act.key, 0, winreg.KEY_SET_VALUE) as k:
            winreg.SetValueEx(k, act.value_name, 0, winreg.REG_SZ, act.new_value)

    return {
        "platform": sys.platform,
        "dryRun": False,
        "applied": True,
        "backup": str(backup_file.resolve()),
        "actions": [a.as_dict() for a in actions],
    }


__all__ = ["AssocAction", "PROG_ID", "apply_association", "default_command", "plan_association"]
