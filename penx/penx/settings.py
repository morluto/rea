"""Persistent atomic user settings for PenX Studio and CLI (roadmap M10)."""
from __future__ import annotations

import copy
import json
import os
from pathlib import Path

from .session import _atomic_write

MAX_RECENT = 20

DEFAULTS: dict = {
    "version": 1,
    "theme": "dark",
    "defaultZoom": 100,
    "gridSnap": True,
    "snapThreshold": 5,
    "backupRetention": 10,
    "recentFiles": [],
    "mcpDefaults": {
        "enableStartTask": False,
        "enableOpenCanvas": False,
        "enableBrowser": False,
        "reviewMode": False,
        "selectionOnly": False,
    },
}


def default_settings_path() -> Path:
    env = os.environ.get("PENX_SETTINGS_PATH")
    if env:
        return Path(env)
    return Path.home() / ".penx" / "settings.json"


class SettingsStore:
    """Atomic JSON settings store with safe fallback on missing or corrupt files."""

    def __init__(self, path: str | Path | None = None):
        self.path = Path(path) if path is not None else default_settings_path()

    def load(self) -> dict:
        data = copy.deepcopy(DEFAULTS)
        if not self.path.is_file():
            return data
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return data
        if not isinstance(raw, dict):
            return data
        for k, v in raw.items():
            if k == "mcpDefaults" and isinstance(v, dict):
                data["mcpDefaults"].update(v)
            else:
                data[k] = v
        return data

    def save(self, data: dict) -> dict:
        merged = self.load()
        for k, v in data.items():
            if k == "mcpDefaults" and isinstance(v, dict):
                merged["mcpDefaults"].update(v)
            else:
                merged[k] = v
        if isinstance(merged.get("recentFiles"), list):
            merged["recentFiles"] = merged["recentFiles"][:MAX_RECENT]
        raw = (json.dumps(merged, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        _atomic_write(self.path, raw)
        return merged

    def add_recent(self, file_path: str | Path) -> list[str]:
        s = str(Path(file_path).resolve())
        cur = self.load()
        rec = [x for x in cur.get("recentFiles") or [] if x != s]
        rec.insert(0, s)
        cur["recentFiles"] = rec[:MAX_RECENT]
        self.save(cur)
        return cur["recentFiles"]


__all__ = ["DEFAULTS", "SettingsStore", "default_settings_path"]
