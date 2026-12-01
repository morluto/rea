"""A scripted OpenAI-style /v1/chat/completions endpoint for driving harness.py `run` in tests.

It is not a language model: each turn it answers with the next step of a fixed plan (get_app_state, two
execute calls of which the first fails and is patched with `edits`, save, then a final message), reading
the document URI and editId from the tool results it receives, as an agent would.
"""
from __future__ import annotations

import json
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FIRST = 'card=Insert("page1",{type:"frame",name:"Harness Card",x:900,y:0,width:240,height:120,layout:"vertical",gap:8})\nInsert(missingParent,{type:"text",name:"Harness Title",content:"From the harness"})'


def _plan(messages: list[dict]) -> dict:
    tools = [m for m in messages if m.get("role") == "tool"]
    text = "\n".join(m.get("content") or "" for m in messages)
    uri = re.search(r"Currently active canvas editor URI: `([^`]+)`", text)
    step = len(tools)
    if step == 0:
        return {"tool": "get_app_state", "args": {}}
    if uri is None:
        return {"content": "No document URI in the app state."}
    uri = uri.group(1)
    if step == 1:
        return {"tool": "execute", "args": {"uri": uri, "description": "Add harness card", "input": FIRST}}
    if step == 2:
        edit = re.search(r'`editId`: "([^"]+)"', tools[-1]["content"])
        if edit is None:
            return {"content": "Expected the first execute call to fail."}
        return {"tool": "execute", "args": {"uri": uri, "description": "Fix harness card parent",
                                            "editId": edit.group(1),
                                            "edits": [{"find": "missingParent", "replace": "card"}]}}
    if step == 3:
        return {"tool": "save", "args": {"uri": uri}}
    return {"content": "OK"}


class _Handler(BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802 - http.server API
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(body)
        step = _plan(body["messages"])
        if "tool" in step:
            n = len(self.server.requests)
            message = {"role": "assistant", "content": None,
                       "tool_calls": [{"id": f"call_{n}", "type": "function",
                                       "function": {"name": step["tool"], "arguments": json.dumps(step["args"])}}]}
        else:
            message = {"role": "assistant", "content": step["content"]}
        data = json.dumps({"choices": [{"index": 0, "message": message, "finish_reason": "stop"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


def start() -> ThreadingHTTPServer:
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    server.requests = []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server
