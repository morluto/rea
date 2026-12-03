"""MCP server lifecycle management, graceful shutdown, and client configuration generator (roadmap M10)."""
from __future__ import annotations

import json
import os
import secrets
import signal
import sys
import time
from pathlib import Path

from .session import _atomic_write


def default_runtime_dir() -> Path:
    env = os.environ.get("PENX_RUNTIME_DIR")
    if env:
        return Path(env)
    return Path.home() / ".penx" / "runtime"


class McpLifecycle:
    """Tracks live MCP server session identity/status and coordinates graceful signal-driven shutdown."""

    def __init__(self, runtime_dir: Path | None = None, *, doc_path: Path | None = None):
        self.dir = Path(runtime_dir) if runtime_dir is not None else default_runtime_dir()
        self.pid = os.getpid()
        self.session_id = secrets.token_hex(6)
        self.doc_path = str(doc_path.resolve()) if doc_path else None
        self.started_at = time.time()
        self.status_file = self.dir / f"mcp-{self.pid}-{self.session_id}.json"
        self.stopping = False
        self._prev_handlers: dict[int, object] = {}

    def start(self, *, preview_url: str | None = None) -> Path:
        payload = {
            "sessionId": self.session_id,
            "pid": self.pid,
            "startedAt": self.started_at,
            "document": self.doc_path,
            "previewUrl": preview_url,
            "state": "running",
        }
        _atomic_write(self.status_file, (json.dumps(payload, indent=2) + "\n").encode("utf-8"))
        return self.status_file

    def install_signal_handlers(self, on_stop=None) -> None:
        def _handle(signum, _frame):
            self.stopping = True
            if on_stop is not None:
                on_stop()

        for sig_name in ("SIGINT", "SIGTERM"):
            sig = getattr(signal, sig_name, None)
            if sig is None:
                continue
            try:
                self._prev_handlers[sig] = signal.getsignal(sig)
                signal.signal(sig, _handle)
            except (ValueError, OSError):
                pass  # non-main thread

    def stop(self) -> None:
        self.stopping = True
        for sig, prev in self._prev_handlers.items():
            try:
                signal.signal(sig, prev)
            except (ValueError, OSError):
                pass
        self._prev_handlers.clear()
        try:
            self.status_file.unlink(missing_ok=True)
        except OSError:
            pass

    @classmethod
    def list_sessions(cls, runtime_dir: Path | None = None) -> list[dict]:
        d = Path(runtime_dir) if runtime_dir is not None else default_runtime_dir()
        if not d.is_dir():
            return []
        out = []
        for f in sorted(d.glob("mcp-*.json")):
            try:
                out.append(json.loads(f.read_text(encoding="utf-8")))
            except (OSError, ValueError):
                continue
        return out


def mcp_client_config(
    client: str = "generic",
    *,
    file_path: str | Path | None = None,
    workspace: str | Path | None = None,
    python_exe: str | None = None,
    enable_start_task: bool = True,
    enable_open_canvas: bool = True,
    enable_browser: bool = False,
    preview: bool = False,
    review: bool = False,
) -> dict:
    """Generate a ready-to-use MCP client configuration snippet for Claude/Cursor/Codex/Antigravity."""
    exe = python_exe or sys.executable
    args = ["-m", "penx", "serve"]
    if file_path:
        args.append(str(Path(file_path).resolve()))
    if workspace:
        args.extend(["--workspace", str(Path(workspace).resolve())])
    if enable_start_task:
        args.append("--enable-start-task")
    if enable_open_canvas:
        args.append("--enable-open-canvas")
    if enable_browser:
        args.append("--enable-browser")
    if preview:
        args.append("--preview")
    if review:
        args.append("--review")

    server_entry = {"command": exe, "args": args}
    if client in ("claude", "cursor", "antigravity", "generic"):
        return {"mcpServers": {"penx": server_entry}}
    if client == "codex":
        return {"mcp_servers": {"penx": server_entry}}
    raise ValueError(f"Unknown MCP client preset: {client!r}")


__all__ = ["McpLifecycle", "default_runtime_dir", "mcp_client_config"]
