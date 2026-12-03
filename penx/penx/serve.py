"""`penx serve [FILE.pen]`: an MCP server on stdio with Pen's tools (tools/app.py lists which).

JSON-RPC 2.0, one message per line (MCP stdio transport). Tool names, descriptions and input schemas are
Pen's own (penx/tools/mcp-tools.json, from Pen's tools/list); the server name is penx's. Execute edits the
document in memory, as Pen's canvas does; `save` writes it (temporary file -> os.replace, `.pen.bak-N`).

Tool calls run one at a time on the main thread (Playwright's sync API is bound to it). A reader thread keeps
reading stdin meanwhile: it answers `ping`, and `notifications/cancelled` drops a request that has not
started. A request already running finishes and is answered (MCP lets a receiver ignore a cancellation it
can no longer act on; the runtime's timeout bounds a snippet).
"""
from __future__ import annotations

import json
import queue
import sys
import threading

from . import __version__, schema
from .tools.app import App
from .tools.execute import image_content

PROTOCOLS = ("2025-06-18", "2025-03-26", "2024-11-05")
INSTRUCTIONS = ("This MCP server is penx: it reads and edits local .pen design files without the pen.dev app. "
                "Use get_app_state first; read_skill serves pen.dev's guides (load pen-schema.md and execute.md "
                "before using execute). Changes stay in memory until save.")

_TYPES = {"string": str, "boolean": bool, "object": dict, "array": list}


def _is_type(v, t: str) -> bool:
    if t in ("number", "integer"):
        ok = isinstance(v, (int, float)) and not isinstance(v, bool)
        return ok and (t == "number" or float(v).is_integer())
    if t == "null":
        return v is None
    return isinstance(v, _TYPES.get(t, object))


def invalid(s: dict, v, at: str = "arguments") -> str | None:
    """The first way `v` breaks the JSON Schema `s`, for the keywords Pen's tool schemas use (type, enum,
    required, properties, additionalProperties, items)."""
    t = s.get("type")
    if t is not None and not any(_is_type(v, x) for x in (t if isinstance(t, list) else [t])):
        return f"{at}: expected {t if isinstance(t, str) else ' or '.join(t)}"
    if "enum" in s and v not in s["enum"]:
        return f"{at}: must be one of {', '.join(json.dumps(x) for x in s['enum'])}"
    if isinstance(v, dict):
        props = s.get("properties") or {}
        for k in s.get("required") or []:
            if k not in v:
                return f"{at}: '{k}' is required"
        for k, x in v.items():
            if k in props:
                why = invalid(props[k], x, f"{at}.{k}")
                if why:
                    return why
            elif s.get("additionalProperties") is False:
                return f"{at}: unexpected property '{k}'"
            elif isinstance(s.get("additionalProperties"), dict):
                why = invalid(s["additionalProperties"], x, f"{at}.{k}")
                if why:
                    return why
    if isinstance(v, list) and isinstance(s.get("items"), dict):
        for i, x in enumerate(v):
            why = invalid(s["items"], x, f"{at}[{i}]")
            if why:
                return why
    return None


def _error(mid, code: int, message: str) -> dict:
    return {"jsonrpc": "2.0", "id": mid, "error": {"code": code, "message": message}}


def handle(app: App, msg: dict) -> dict | None:
    method, mid = msg.get("method"), msg.get("id")
    if mid is None:  # notification
        return None
    params = msg.get("params") or {}
    if method == "initialize":
        asked = params.get("protocolVersion")
        result = {"protocolVersion": asked if asked in PROTOCOLS else PROTOCOLS[1],
                  "capabilities": {"tools": {}},
                  "serverInfo": {"name": "penx", "version": f"{__version__} (document schema {schema.DOCUMENT_VERSION})"},
                  "instructions": INSTRUCTIONS}
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": app.tools()}
    elif method == "tools/call":
        name = params.get("name")
        args = params.get("arguments") or {}
        if not isinstance(args, dict):
            return _error(mid, -32602, "arguments must be an object")
        tool = next((t for t in app.tools() if t["name"] == name), None)
        # unverified: Pen's MCP server binary relays calls without a recorded validation message; this is
        # MCP's "invalid arguments" protocol error
        why = tool and invalid(tool["inputSchema"], args)
        if why:
            return _error(mid, -32602, f"Invalid arguments for tool {name}: {why}")
        r = app.call(name, args)
        content = [{"type": "text", "text": r.text}] + [image_content(png) for png in r.images]
        result = {"content": content, "isError": r.is_error}
    else:
        return _error(mid, -32601, f"Method not found: {method}")
    return {"jsonrpc": "2.0", "id": mid, "result": result}


def _key(mid):
    return json.dumps(mid, sort_keys=True)


def serve(app: App, inp=None, out=None, err=None, *, preview=None, lifecycle=None) -> int:
    inp = inp or sys.stdin.buffer
    out = out or sys.stdout.buffer
    err = err or sys.stderr
    write_lock, state_lock = threading.Lock(), threading.Lock()
    pending: queue.Queue = queue.Queue()
    cancelled: set[str] = set()  # requests cancelled before they started

    def write(reply: dict) -> None:
        with write_lock:
            out.write(json.dumps(reply, ensure_ascii=False).encode("utf-8") + b"\n")
            out.flush()

    def read() -> None:
        try:
            for line in inp:
                if not line.strip():
                    continue
                try:
                    msg = json.loads(line)
                except ValueError:
                    write(_error(None, -32700, "Parse error"))
                    continue
                if not isinstance(msg, dict):
                    write(_error(None, -32600, "Invalid Request"))
                    continue
                method = msg.get("method")
                if method == "notifications/cancelled":
                    params = msg.get("params")
                    rid = params.get("requestId") if isinstance(params, dict) else None
                    if isinstance(rid, (str, int)) and not isinstance(rid, bool):  # JSON-RPC ids
                        with state_lock:
                            cancelled.add(_key(rid))
                    continue
                if method == "ping" and msg.get("id") is not None:
                    write({"jsonrpc": "2.0", "id": msg["id"], "result": {}})
                    continue
                pending.put(msg)
        finally:
            pending.put(None)

    try:
        if lifecycle is not None:
            lifecycle.start(preview_url=getattr(preview, "url", None))
            lifecycle.install_signal_handlers(lambda: pending.put(None))
        if preview:
            app.bind_preview(preview)
            preview.publish(app.session)
        threading.Thread(target=read, name="penx-stdin", daemon=True).start()
        while (msg := pending.get()) is not None:
            if msg.get("id") is not None:
                with state_lock:
                    if _key(msg["id"]) in cancelled:
                        cancelled.discard(_key(msg["id"]))
                        continue
            try:
                reply = handle(app, msg)
                if preview and msg.get("method") == "tools/call":
                    preview.publish(app.session)
            except Exception as exc:  # noqa: BLE001 - report, keep serving
                reply = _error(msg.get("id"), -32603, f"{type(exc).__name__}: {exc}")
            if msg.get("id") is not None:
                with state_lock:
                    cancelled.discard(_key(msg["id"]))  # too late to cancel: it was answered
            if reply is not None:
                write(reply)
    finally:
        failed = app.close()
        if lifecycle is not None:
            lifecycle.stop()
    for why in failed:
        print(f"penx serve: could not close {why}", file=err)
    return 1 if failed else 0
