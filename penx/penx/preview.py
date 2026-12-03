"""Read-only loopback preview. The MCP thread publishes committed snapshots only."""
from __future__ import annotations

import importlib.util
import json
import queue
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .penio import load
from .render import render


PIECE = 16 * 1024


def paced(out, body: bytes) -> None:
    """Write `body` in pieces with a pause between them. A local HTTP filter (AdGuard, on the machine this was
    written on) holds a loopback answer of a Python server for good once more than about 64 KB reach it in one
    burst; 16 KB pieces 1 ms apart reach the page whole (900 KB in about 0.1 s), and without the pause they do
    not. Small answers go in one write."""
    if len(body) <= 2 * PIECE:
        out.write(body)
        return
    for at in range(0, len(body), PIECE):
        if at:
            time.sleep(0.001)
        out.write(body[at:at + PIECE])
        out.flush()


class _LayoutThread:
    """The layout pass (penx's sandbox, as Export uses) on a thread of its own: Playwright's sync API stays on
    the thread that started it, and HTTP threads only wait for an answer."""

    def __init__(self, browser=None, timeout: float = 60.0):
        self.timeout = timeout
        self.unclosed: list[str] = []
        self._jobs: queue.Queue = queue.Queue()
        self._thread = threading.Thread(target=self._run, args=(browser,), name="penx-layout", daemon=True)
        self._thread.start()

    def _run(self, browser):
        from .tools.execute import Runtime, laid_out  # noqa: PLC0415

        rt = None
        while (job := self._jobs.get()) is not None:
            doc, target, reply = job
            try:
                rt = rt or Runtime(browser, self.timeout)
                reply.put(laid_out(rt, doc, target))
            except Exception as exc:  # noqa: BLE001 - the viewer falls back to the stored geometry and says why
                reply.put((None, f"{type(exc).__name__}: {exc}"))
        if rt is not None:
            self.unclosed = rt.close()
            self.unclosed = self.unclosed and rt.close()

    def boxes(self, doc: dict, target: str):
        reply: queue.Queue = queue.Queue(1)
        self._jobs.put((doc, target, reply))
        try:
            return reply.get(timeout=self.timeout + 30)  # the runtime stops a pass at its own timeout
        except queue.Empty:
            return None, "the layout pass did not answer"

    def close(self) -> list[str]:
        self._jobs.put(None)
        self._thread.join()
        return self.unclosed


class Preview:
    def __init__(self, file=None, page=None, node=None, layout=False, browser=None):
        self.path = Path(file).resolve() if file else None
        self.page, self.node = page, node
        self.layout = layout
        self._browser = browser
        self._layout = None
        self.unclosed: list[str] = []
        self._lock = threading.Lock()  # the published source; publish never waits for a render
        self._render = threading.Lock()  # one render at a time, and the cached answer
        self._source = None
        self._revision = 0
        self._key = None
        self._version = 0
        self._body = b""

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
                source, revision = self._source, self._revision
            try:
                if self.path:
                    stat = self.path.stat()
                    key = (stat.st_mtime_ns, stat.st_size, stat.st_ino, page)
                    if key == self._key:
                        return self._version, self._body
                    path, doc, dirty = self.path, load(self.path).doc, False
                elif source:
                    path, text, dirty = source
                    key = (revision, page)
                    if key == self._key:
                        return self._version, self._body
                    doc = json.loads(text)
                else:
                    raise ValueError("MCP에서 문서를 열면 여기에 표시됩니다.")
                # Embedded: the page's CSP admits data: images and fonts only, never file: or network URLs.
                result = render(doc, base=path.parent, page=page, node=self.node, fit="none", assets="embed")
                how = "stored geometry"
                if self.layout:
                    boxes, why = self._boxes(doc, self.node or result.report["page"]["id"])
                    if boxes is None:
                        how = f"stored geometry ({why})"
                    else:
                        result = render(doc, base=path.parent, page=page, node=self.node, fit="none",
                                        assets="embed", boxes=boxes)
                        how = "layout pass"
                r = result.report
                data = dict(html=result.html, name=path.name, dirty=dirty, page=r["page"],
                            pages=[] if self.node else r["pages"], layout=how,
                            unresolved=r["unresolvedNodes"], dropped=len(r["dropped"]),
                            approximated=sum(x["count"] for x in r["approximations"]),
                            warnings=len(r["warnings"]))
            except Exception as exc:  # A partial write or malformed document must not stop the viewer.
                key = ("error", str(exc), page)
                if key == self._key:
                    return self._version, self._body
                data = {"error": str(exc)}
            self._body = json.dumps(data, ensure_ascii=False).encode("utf-8", "backslashreplace")
            self._key = key
            self._version += 1
            return self._version, self._body

    def _boxes(self, doc: dict, target: str):
        if importlib.util.find_spec("playwright") is None:
            return None, "Playwright is not installed"
        if self._layout is None:
            self._layout = _LayoutThread(self._browser)
        return self._layout.boxes(doc, target)

    def __enter__(self):
        root = "/" + secrets.token_urlsafe(24) + "/"
        shell = Path(__file__).with_name("preview.html").read_bytes()
        preview = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass  # Never mix request logs with MCP output.

            def do_GET(self):
                url = urlsplit(self.path)
                bad_query = url.query and url.path == root
                if self.headers.get("Host") != address or url.path not in (root, root + "state") or bad_query:
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if url.path == root:
                    body, mime, tag = shell, "text/html", None
                else:
                    version, body = preview.snapshot(parse_qs(url.query).get("page", [None])[0])
                    mime, tag = "application/json", f'"{version}"'
                    if self.headers.get("If-None-Match") == tag:
                        self.send_response(304)
                        self.end_headers()
                        return
                self.send_response(200)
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
