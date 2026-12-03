"""Read-only interactive loopback preview (roadmap M6a + M6b + M7 state bridge).

Serves the live document, structured layer tree, node properties inspector payload,
responsive preview data, in-memory drag-and-drop inspection (read-only), and viewer
selection/viewport state reporting for MCP integration.
"""
from __future__ import annotations

import json
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .penio import load, parse_bytes
from .render import render

PIECE = 16 * 1024
MAX_POST_BYTES = 16 * 1024 * 1024  # 16 MB cap for in-memory drag-and-drop preview


def paced(out, body: bytes) -> None:
    """Write `body` in pieces with a pause between them. A local HTTP filter (AdGuard, on the machine this was
    written on) holds a loopback answer of a Python server for good once more than about 64 KB reach it in one
    burst; 16 KB pieces 1 ms apart reach the page whole (900 KB in about 0.1 s), and without the pause they do
    not. Small answers go in one write."""
    if len(body) <= PIECE:
        out.write(body)
        return
    for at in range(0, len(body), PIECE):
        if at:
            time.sleep(0.001)
        out.write(body[at:at + PIECE])
        out.flush()


def _extract_inspector(doc: dict, page_id: str | None, boxes: dict | None) -> tuple[list[dict], dict[str, dict]]:
    """Build compact hierarchical layer tree and node property dictionary for the active page."""
    pages = [p for p in (doc.get("children") or []) if isinstance(p, dict) and p.get("type") == "page"]
    active = next((p for p in pages if p.get("id") == page_id), pages[0] if pages else None)
    if active is None:
        return [], {}
    nodes: dict[str, dict] = {}

    def walk(node: dict) -> dict:
        nid = str(node.get("id") or "")
        ntype = str(node.get("type") or "")
        name = str(node.get("name") or "")
        enabled = node.get("enabled", True) is not False
        box = boxes.get(nid) if (boxes and nid) else None
        props: dict = {
            "id": nid,
            "type": ntype,
            "name": name,
            "enabled": enabled,
            "x": node.get("x"),
            "y": node.get("y"),
            "width": node.get("width"),
            "height": node.get("height"),
            "box": ({k: round(float(box[k]), 2) for k in ("x", "y", "width", "height") if k in box}
                    if isinstance(box, dict) else None),
            "rotation": node.get("rotation"),
            "opacity": node.get("opacity"),
            "clip": node.get("clip"),
            "layout": node.get("layout"),
            "gap": node.get("gap"),
            "padding": node.get("padding"),
            "alignItems": node.get("alignItems"),
            "justifyContent": node.get("justifyContent"),
            "fill": node.get("fill"),
            "stroke": node.get("stroke"),
            "strokeWidth": node.get("strokeWidth"),
            "strokeAlignment": node.get("strokeAlignment"),
            "cornerRadius": node.get("cornerRadius"),
            "effect": node.get("effect"),
            "fontFamily": node.get("fontFamily"),
            "fontSize": node.get("fontSize"),
            "fontWeight": node.get("fontWeight"),
            "fontStyle": node.get("fontStyle"),
            "lineHeight": node.get("lineHeight"),
            "letterSpacing": node.get("letterSpacing"),
            "textAlign": node.get("textAlign"),
            "content": node.get("content") if isinstance(node.get("content"), str) else None,
            "ref": node.get("ref"),
            "reusable": node.get("reusable"),
            "theme": node.get("theme"),
            "slot": node.get("slot"),
        }
        # Strip None values to keep payload lean
        compact = {k: v for k, v in props.items() if v is not None}
        if nid and nid not in nodes:
            nodes[nid] = compact
        children = [walk(c) for c in (node.get("children") or []) if isinstance(c, dict)]
        return {
            "id": nid,
            "type": ntype,
            "name": name or nid or ntype,
            "enabled": enabled,
            "children": children,
        }

    tree = [walk(c) for c in (active.get("children") or []) if isinstance(c, dict)]
    return tree, nodes


class Preview:
    def __init__(self, file=None, page=None, node=None, layout=True, browser=None):
        self.path = Path(file).resolve() if file else None
        self.page, self.node = page, node
        self.layout = layout
        self._browser = browser
        self._layout = None
        self.unclosed: list[str] = []
        self._lock = threading.Lock()  # the published source; publish never waits for a render
        self._render = threading.Lock()  # one render at a time, and the cached answer
        self._source = None
        self._dropped: tuple[str, dict, int] | None = None  # (name, doc, seq) for read-only drag-and-drop
        self._drop_seq = 0
        self._revision = 0
        self._key = None
        self._version = 0
        self._body = b""
        # M6b/M7 client interaction state (selected node IDs, active page, viewport bounds)
        self._client_state: dict = {"selected": [], "pageId": None, "viewport": None, "selectionLock": False}
        # Optional M7 review hooks (bound by serve/app when review mode is active)
        self._review_provider = None

    def set_review_provider(self, provider) -> None:
        self._review_provider = provider

    def get_client_state(self) -> dict:
        with self._lock:
            return dict(self._client_state)

    def update_client_state(self, patch: dict) -> dict:
        with self._lock:
            if "selected" in patch and isinstance(patch["selected"], list):
                self._client_state["selected"] = [str(x) for x in patch["selected"] if isinstance(x, str)]
            if "pageId" in patch:
                self._client_state["pageId"] = str(patch["pageId"]) if patch["pageId"] is not None else None
            if "viewport" in patch and (patch["viewport"] is None or isinstance(patch["viewport"], dict)):
                self._client_state["viewport"] = patch["viewport"]
            if "selectionLock" in patch:
                self._client_state["selectionLock"] = bool(patch["selectionLock"])
            return dict(self._client_state)

    def load_dropped(self, name: str, raw_bytes: bytes) -> dict:
        """Load a dropped `.pen` document strictly in memory (read-only; never touches disk)."""
        ld = parse_bytes(raw_bytes, Path(name or "dropped.pen"))
        with self._lock:
            self._drop_seq += 1
            self._dropped = (Path(name or "dropped.pen").name, ld.doc, self._drop_seq)
        return {"ok": True, "name": self._dropped[0]}

    def clear_dropped(self) -> None:
        with self._lock:
            self._dropped = None

    def publish(self, session):
        """Called on the MCP thread after each tool call. A copy, as text: a browser tool adds nodes to the
        session's document in place, so neither its identity nor `dirty` says whether it changed, and an HTTP
        thread must never read a document the MCP thread is changing. Never run Playwright on HTTP threads."""
        source = (session.path, json.dumps(session.doc, ensure_ascii=False), session.dirty) if session else None
        with self._lock:
            if source != self._source:
                self._source = source
                self._revision += 1

    def snapshot(self, page=None):
        """The state as JSON for `page` (index, id or name; default: the one the viewer started with)."""
        page = self.page if page is None or self.node else page
        with self._render:
            with self._lock:
                source, revision, dropped = self._source, self._revision, self._dropped
                client_state = dict(self._client_state)
            try:
                is_dropped = False
                if dropped is not None:
                    drop_name, doc, drop_seq = dropped
                    key = ("dropped", drop_seq, page)
                    if key == self._key:
                        return self._version, self._body
                    path = Path(drop_name)
                    base_dir = None  # untrusted dropped document: never resolve local filesystem assets
                    dirty = False
                    is_dropped = True
                elif self.path:
                    stat = self.path.stat()
                    key = (stat.st_mtime_ns, stat.st_size, stat.st_ino, page)
                    if key == self._key:
                        return self._version, self._body
                    path, doc, dirty = self.path, load(self.path).doc, False
                    base_dir = path.parent
                elif source:
                    path, text, dirty = source
                    key = (revision, page)
                    if key == self._key:
                        return self._version, self._body
                    doc = json.loads(text)
                    base_dir = path.parent
                else:
                    raise ValueError("MCP에서 문서를 열면 여기에 표시됩니다.")
                # Embedded for trusted local/MCP docs; `none` for untrusted dropped docs so local disk files are never read.
                asset_mode = "none" if is_dropped else "embed"
                how = "stored geometry"
                boxes = None
                if self.layout:
                    boxes, why = self._boxes(doc, base_dir)
                    if boxes is None:
                        result = render(doc, base=base_dir, page=page, node=self.node, fit="none", assets=asset_mode)
                        how = f"stored geometry ({why})"
                    else:
                        result = render(doc, base=base_dir, page=page, node=self.node, fit="none",
                                        assets=asset_mode, boxes=boxes)
                        how = "layout pass"
                else:
                    result = render(doc, base=base_dir, page=page, node=self.node, fit="none", assets=asset_mode)
                r = result.report
                tree, nodes = _extract_inspector(doc, r["page"].get("id"), boxes)
                data = dict(
                    html=result.html, name=path.name, dirty=dirty, droppedDoc=is_dropped,
                    page=r["page"], pages=[] if self.node else r["pages"], layout=how,
                    unresolved=r["unresolvedNodes"], dropped=len(r["dropped"]),
                    approximated=sum(x["count"] for x in r["approximations"]),
                    warnings=len(r["warnings"]),
                    tree=tree, nodes=nodes,
                    themes=doc.get("themes") if isinstance(doc.get("themes"), dict) else {},
                    variablesCount=len(doc.get("variables") or {}) if isinstance(doc.get("variables"), dict) else 0,
                    selectionLock=client_state.get("selectionLock", False),
                )
            except Exception as exc:  # A partial write or malformed document must not stop the viewer.
                key = ("error", str(exc), page)
                if key == self._key:
                    return self._version, self._body
                data = {"error": str(exc)}
            self._body = json.dumps(data, ensure_ascii=False).encode("utf-8", "backslashreplace")
            self._key = key
            self._version += 1
            return self._version, self._body

    def _boxes(self, doc: dict, base: Path):
        """Compute layout with PenX's shared pure-Python layout engine (fast, no Playwright required)."""
        from .layout import compute_layout  # noqa: PLC0415

        try:
            return compute_layout(doc, base=base), None
        except Exception as exc:  # noqa: BLE001
            return None, f"{type(exc).__name__}: {exc}"

    def __enter__(self):
        root = "/" + secrets.token_urlsafe(24) + "/"
        shell = Path(__file__).with_name("preview.html").read_bytes()
        preview = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass  # Never mix request logs with MCP output.

            def _send(self, status: int, body: bytes, mime: str = "application/json", tag: str | None = None):
                self.send_response(status)
                self.send_header("Content-Type", mime + "; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("Referrer-Policy", "no-referrer")
                self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; "
                                 "style-src 'unsafe-inline'; connect-src 'self'; frame-src 'self'; "
                                 "img-src data:; font-src data:; frame-ancestors 'none'; base-uri 'none'")
                if tag:
                    self.send_header("ETag", tag)
                    # The page checks the body against this: a local HTTP filter rewrites Content-Length.
                    self.send_header("X-Penx-Length", str(len(body)))
                self.end_headers()
                paced(self.wfile, body)

            def _read_json(self) -> dict | None:
                try:
                    length = int(self.headers.get("Content-Length") or "0")
                except ValueError:
                    return None
                if length <= 0 or length > MAX_POST_BYTES:
                    return None
                raw = self.rfile.read(length)
                try:
                    obj = json.loads(raw.decode("utf-8"))
                    return obj if isinstance(obj, dict) else None
                except (UnicodeDecodeError, ValueError):
                    return None

            def do_GET(self):
                url = urlsplit(self.path)
                bad_query = url.query and url.path == root
                allowed = (root, root + "state", root + "client-state", root + "pending")
                if self.headers.get("Host") != address or url.path not in allowed or bad_query:
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if url.path == root:
                    self._send(200, shell, "text/html")
                    return
                if url.path == root + "client-state":
                    body = json.dumps(preview.get_client_state(), ensure_ascii=False).encode("utf-8")
                    self._send(200, body)
                    return
                if url.path == root + "pending":
                    prov = preview._review_provider
                    payload = prov.pending_summary() if prov is not None else {"pending": []}
                    self._send(200, json.dumps(payload, ensure_ascii=False).encode("utf-8"))
                    return
                version, body = preview.snapshot(parse_qs(url.query).get("page", [None])[0])
                tag = f'"{version}"'
                if self.headers.get("If-None-Match") == tag:
                    self.send_response(304)
                    self.end_headers()
                    return
                self._send(200, body, "application/json", tag=tag)

            def do_POST(self):
                url = urlsplit(self.path)
                allowed = (root + "client-state", root + "drop", root + "clear-drop",
                           root + "review/approve", root + "review/reject")
                if self.headers.get("Host") != address or url.path not in allowed:
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if url.path == root + "clear-drop":
                    preview.clear_dropped()
                    self._send(200, b'{"ok":true}')
                    return
                payload = self._read_json()
                if payload is None:
                    self._send(400, b'{"error":"invalid json"}')
                    return
                if url.path == root + "client-state":
                    st = preview.update_client_state(payload)
                    self._send(200, json.dumps(st, ensure_ascii=False).encode("utf-8"))
                    return
                if url.path == root + "drop":
                    name = str(payload.get("name") or "dropped.pen")
                    content = payload.get("content")
                    if not isinstance(content, str):
                        self._send(400, b'{"error":"missing content"}')
                        return
                    try:
                        res = preview.load_dropped(name, content.encode("utf-8"))
                        self._send(200, json.dumps(res, ensure_ascii=False).encode("utf-8"))
                    except Exception as exc:  # noqa: BLE001
                        self._send(400, json.dumps({"error": str(exc)}, ensure_ascii=False).encode("utf-8"))
                    return
                prov = preview._review_provider
                if prov is None:
                    self._send(400, b'{"error":"no active review session"}')
                    return
                change_id = payload.get("id")
                try:
                    if url.path == root + "review/approve":
                        res = prov.approve_change(change_id)
                    else:
                        res = prov.reject_change(change_id)
                    self._send(200, json.dumps(res, ensure_ascii=False).encode("utf-8"))
                except Exception as exc:  # noqa: BLE001
                    self._send(400, json.dumps({"error": str(exc)}, ensure_ascii=False).encode("utf-8"))

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        address = f"127.0.0.1:{self.server.server_port}"
        self.url = "http://" + address + root
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.close()

    def close(self) -> list[str]:
        """Stop the layout thread; returns what its browser could not close."""
        if self._layout is not None:
            self.unclosed = self._layout.close()
            self._layout = None
        return self.unclosed
