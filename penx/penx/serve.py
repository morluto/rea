"""`penx serve [FILE.pen]`: an MCP server on stdio with Pen's tools (tools/app.py lists which).

JSON-RPC 2.0, one message per line (MCP stdio transport). Tool names, descriptions and input schemas are
Pen's own (penx/tools/mcp-tools.json, from Pen's tools/list); the server name is penx's. Execute edits the
document in memory, as Pen's canvas does; `save` writes it (temporary file -> os.replace, `.pen.bak-N`).
"""
from __future__ import annotations

import json
import sys

from . import schema
from .tools.app import App
from .tools.execute import image_content

PROTOCOLS = ("2025-06-18", "2025-03-26", "2024-11-05")
INSTRUCTIONS = ("This MCP server is penx: it reads and edits local .pen design files without the pen.dev app. "
                "Use get_app_state first; read_skill serves pen.dev's guides (load pen-schema.md and execute.md "
                "before using execute). Changes stay in memory until save.")


def handle(app: App, msg: dict) -> dict | None:
    method, mid = msg.get("method"), msg.get("id")
    if mid is None:  # notification
        return None
    params = msg.get("params") or {}
    if method == "initialize":
        asked = params.get("protocolVersion")
        result = {"protocolVersion": asked if asked in PROTOCOLS else PROTOCOLS[1],
                  "capabilities": {"tools": {}},
                  "serverInfo": {"name": "penx", "version": f"0.3 (document schema {schema.DOCUMENT_VERSION})"},
                  "instructions": INSTRUCTIONS}
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": app.tools()}
    elif method == "tools/call":
        name = params.get("name")
        args = params.get("arguments") or {}
        if not isinstance(args, dict):
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": "arguments must be an object"}}
        r = app.call(name, args)
        content = [{"type": "text", "text": r.text}] + [image_content(png) for png in r.images]
        result = {"content": content, "isError": r.is_error}
    else:
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"Method not found: {method}"}}
    return {"jsonrpc": "2.0", "id": mid, "result": result}


def serve(app: App, inp=None, out=None) -> int:
    inp = inp or sys.stdin.buffer
    out = out or sys.stdout.buffer
    try:
        for line in inp:
            if not line.strip():
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}
            else:
                if not isinstance(msg, dict):
                    reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}}
                else:
                    try:
                        reply = handle(app, msg)
                    except Exception as exc:  # noqa: BLE001 - report, keep serving
                        reply = {"jsonrpc": "2.0", "id": msg.get("id"),
                                 "error": {"code": -32603, "message": f"{type(exc).__name__}: {exc}"}}
            if reply is not None:
                out.write(json.dumps(reply, ensure_ascii=False).encode("utf-8") + b"\n")
                out.flush()
    finally:
        app.close()
    return 0
