"""The browser tool on a local page (file: URL): Pen's contract (penx/tools/browser.py) with Pen's page API and
DOM-snapshot import run from the inspection snapshot ZIP."""
from __future__ import annotations

import functools
import hashlib
import http.server
import importlib.util
import json
import tempfile
import threading
import unittest
from pathlib import Path

from penx import schema
from penx.tools.app import App
from penx.render.png import fence
from penx.tools.browser import Browser, import_file, is_local, sanitize_site
from penx.tools.execute import Runtime, image_content

HAS_PLAYWRIGHT = importlib.util.find_spec("playwright") is not None
ROOT = Path(__file__).resolve().parents[1]
SNAPSHOT = ROOT.parent / ".cache" / "pen-inspection-20261201-075018" / "results" / "extracted-snapshot.zip"

PAGE = """<!doctype html><html><head><title>Card</title><style>
body{margin:0;font-family:Arial;background:#f4f4f8}
.card{display:flex;flex-direction:column;gap:12px;padding:24px;margin:40px;width:320px;background:#fff;border-radius:12px}
h1{font-size:24px;margin:0;color:#222} p{margin:0;color:#555}
.btn{padding:8px 16px;background:#3b5bdb;color:#fff;border-radius:6px}
</style></head><body><div class="card"><h1>Hello penx</h1><p>A local page.</p>
<span class="btn">OK</span><img src="dot.png" width="8" height="8">
<svg width="24" height="24" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#e03131"/></svg>
<img src="https://example.com/remote.png" width="8" height="8"></div></body></html>"""
# a 1x1 PNG
DOT = bytes.fromhex("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f8cf"
                    "c0f01f0005000201a4d1a3f00000000049454e44ae426082")
DOC = {"version": schema.DOCUMENT_VERSION, "children": [{"type": "page", "id": "pg", "name": "Page 1", "children": [
    {"type": "frame", "id": "f1", "x": 0, "y": 0, "width": 100, "height": 100},
    {"type": "browser", "id": "bn", "x": 200, "y": 0, "width": 400, "height": 300}]}]}


class Rules(unittest.TestCase):
    def test_only_local_urls(self):
        for url in ("file:///C:/x/index.html", "http://localhost:3000/", "http://127.0.0.1/a", "http://[::1]:8080/",
                    "https://app.localhost/", "data:text/html,hi"):
            self.assertTrue(is_local(url), url)
        for url in ("https://example.com/", "http://localhost.example.com/", "ftp://localhost/", "http://10.0.0.1/"):
            self.assertFalse(is_local(url), url)

    def test_downloads_follow_only_local_redirects(self):
        class Resp:
            def __init__(self, status, location=None, body=b""):
                self.status, self.ok, self._body = status, 200 <= status < 300, body
                self.headers = {"location": location} if location else {"content-type": "image/png"}

            def body(self):
                return self._body

        class Request:
            def __init__(self, routes):
                self.routes, self.asked = routes, []

            def get(self, url, **kw):
                self.asked.append(url)
                assert kw.get("max_redirects") == 0, kw
                return self.routes[url]

        req = Request({"http://127.0.0.1:9/a": Resp(302, "/b"), "http://127.0.0.1:9/b": Resp(200, body=DOT),
                       "http://127.0.0.1:9/out": Resp(301, "https://example.com/x.png")})
        self.assertEqual(Browser._fetch(req, "http://127.0.0.1:9/a"), (DOT, "image/png"))
        self.assertIsNone(Browser._fetch(req, "http://127.0.0.1:9/out"))
        self.assertNotIn("https://example.com/x.png", req.asked)

    def test_fence_covers_requests_and_websockets(self):
        class Ctx:
            def route(self, pattern, handler):
                self.request = handler

            def route_web_socket(self, pattern, handler):
                self.socket = handler

        class Socket:
            def __init__(self, url):
                self.url, self.did = url, None

            def connect_to_server(self):
                self.did = "connected"

            def close(self):
                self.did = "closed"

        ctx, blocked = Ctx(), []
        fence(ctx, is_local, blocked)
        remote, local = Socket("wss://example.com/live"), Socket("ws://127.0.0.1:9/live")
        ctx.socket(remote)
        ctx.socket(local)
        self.assertEqual((remote.did, local.did), ("closed", "connected"))
        self.assertEqual(blocked, ["wss://example.com/live"])
        self.assertTrue(fence.__module__.endswith("render.png"))  # the one policy every context uses

    def test_site_names_and_import_files(self):
        self.assertEqual(sanitize_site("https://www.Example.com/x"), "example.com")
        self.assertEqual(sanitize_site("file:///C:/x.html"), "site")
        with tempfile.TemporaryDirectory() as d:
            a = import_file(Path(d), "shot.png", b"1")
            self.assertEqual(import_file(Path(d), "shot.png", b"1"), a)  # the same bytes reuse the file
            self.assertEqual(import_file(Path(d), "shot.png", b"2").name, "shot-1.png")
            self.assertEqual(import_file(Path(d), "shot.png", b"3").name, "shot-2.png")

    def test_image_blocks_carry_the_bytes_type(self):
        self.assertEqual(image_content(b"\xff\xd8\xff\xe0")["mimeType"], "image/jpeg")
        self.assertEqual(image_content(DOT)["mimeType"], "image/png")

    def test_listed_only_with_the_switch(self):
        self.assertNotIn("browser", App(runtime=Runtime()).tool_names())
        self.assertIn("browser", App(runtime=Runtime(), enable_browser=True).tool_names())


@unittest.skipUnless(SNAPSHOT.is_file() and HAS_PLAYWRIGHT, "needs the inspection snapshot and playwright")
class LocalPage(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        root = Path(cls.tmp.name)
        (root / "site").mkdir()
        (root / "site" / "index.html").write_text(PAGE, encoding="utf-8")
        (root / "site" / "dot.png").write_bytes(DOT)
        cls.url = (root / "site" / "index.html").as_uri()
        cls.doc = root / "doc.pen"
        cls.doc.write_text(json.dumps(DOC), encoding="utf-8")
        cls.app = App(cls.doc, Runtime(timeout=60), pen_app=SNAPSHOT, enable_browser=True)
        r = cls.app.call("browser", {"uri": cls.doc.as_uri(), "action": "load-page", "url": cls.url})
        assert not r.is_error, r.text
        cls.loaded = r.text

    @classmethod
    def tearDownClass(cls):
        cls.app.close()
        cls.tmp.cleanup()

    def call(self, **args):
        return self.app.call("browser", {"uri": self.doc.as_uri(), **args})

    def test_load_page_and_app_state(self):
        self.assertEqual(self.loaded, f'Loaded {self.url} ("Card") in the integrated browser.')
        self.assertIn(f"- Currently loaded URL: `{self.url}`\n- Selected element path in the browser: no element "
                      "selected in the browser", self.app.app_state())

    def test_argument_errors_are_pens(self):
        cases = [({"action": "load-page"}, "action 'load-page' requires a 'url'."),
                 ({"action": "cdp"}, "action 'cdp' requires a 'method'."),
                 ({"action": "import-to-canvas"}, "action 'import-to-canvas' requires a 'pageId', the page the result "
                                                  "is added to. get_app_state lists the pages."),
                 ({"action": "return-element", "target": "selection"}, "No element is selected in the browser. Ask "
                  "the user to pick one with the element picker, or use target 'query' with a CSS selector."),
                 ({"action": "return-element", "target": "query"}, "target 'query' requires a 'querySelector' CSS "
                                                                   "selector."),
                 ({"action": "return-element", "target": "query", "querySelector": ".nope"},
                  'No element matched the CSS selector ".nope".'),
                 ({"action": "screenshot-to-canvas", "pageId": "zz"}, "There is no page 'zz'. get_app_state lists "
                                                                      "the pages."),
                 ({"action": "load-page", "nodeId": "f1", "url": self.url}, 'No browser node with id "f1" in this '
                  "document. Check the current canvas browser ids and retry with the matching nodeId."),
                 ({"action": "return-screenshot", "nodeId": "bn"}, 'Browser node "bn" has no page loaded. Use action '
                                                                   "'load-page' with a url first."),
                 ({"action": "fly"}, "Unknown browser action: fly")]
        for args, text in cases:
            r = self.call(**args)
            self.assertTrue(r.is_error, args)
            self.assertEqual(r.text, text)

    def test_another_documents_uri_is_refused(self):
        r = self.app.call("browser", {"uri": "file:///elsewhere.pen", "action": "return-element", "target": "query",
                                      "querySelector": "h1"})
        self.assertTrue(r.is_error)
        self.assertIn("not file:///elsewhere.pen", r.text)

    def test_remote_pages_do_not_load(self):
        r = self.call(action="load-page", url="https://example.com/")
        self.assertTrue(r.is_error)
        self.assertIn("penx loads local pages only", r.text)

    def test_cdp(self):
        r = self.call(action="cdp", method="Runtime.evaluate", params={"expression": "document.title",
                                                                        "returnByValue": True})
        self.assertFalse(r.is_error, r.text)
        self.assertEqual(r.text, f'{{"result":{{"type":"string","value":"Card"}}}}\nPage: {self.url} ("Card")')
        r = self.call(action="cdp", method="Network.enable")
        self.assertEqual(r.text, "The Network CDP domain is not available to the browser tool. Available: DOM, "
                                 "Input, Page, Runtime, Emulation, CSS, Accessibility.")
        self.assertEqual(self.call(action="cdp", method="Page.close").text,
                         "Page.close is not available to the browser tool.")
        r = self.call(action="cdp", method="DOM.getBoxModel")
        self.assertTrue(r.is_error)
        self.assertTrue(r.text.startswith("DOM.getBoxModel failed: "), r.text)
        self.assertTrue(r.text.endswith(' (no params were sent). Send the method\'s parameters in "params" as the '
                                        "protocol defines them."), r.text)
        r = self.call(action="cdp", method="Page.captureScreenshot")
        self.assertEqual(r.text, f'Page.captureScreenshot returned a screenshot. Page: {self.url} ("Card")')
        self.assertTrue(r.images[0].startswith(b"\x89PNG"))

    def test_return_element_and_screenshot(self):
        r = self.call(action="return-element", target="query", querySelector="h1")
        self.assertFalse(r.is_error, r.text)
        self.assertIn("Hello penx", r.text)
        r = self.call(action="return-screenshot")
        self.assertFalse(r.is_error, r.text)
        self.assertEqual(r.text, "Screenshot of the full page (1 image).")
        self.assertTrue(r.images[0].startswith(b"\xff\xd8\xff"))
        r = self.call(action="return-screenshot", target="query", querySelector=".btn")
        self.assertEqual(r.text, "Screenshot of the element matching `.btn` (1 image).")

    def test_screenshot_and_import_to_canvas(self):
        s = self.app.session
        r = self.call(action="screenshot-to-canvas", pageId="pg", target="query", querySelector=".card")
        self.assertFalse(r.is_error, r.text)
        self.assertEqual(r.text, "Added a screenshot of the element matching `.card` to the canvas.")
        shot = s.doc["children"][0]["children"][-1]
        self.assertEqual((shot["type"], shot["name"]), ("rectangle", "Card"))
        self.assertEqual(shot["fill"][1], {"type": "image", "url": "screenshot-site.png", "mode": "cover"})
        self.assertTrue((self.doc.parent / "screenshot-site.png").is_file())
        self.assertGreaterEqual(shot["x"], 640)  # right of the browser node, 40 apart

        r = self.call(action="import-to-canvas", pageId="pg")
        self.assertFalse(r.is_error, r.text)
        self.assertTrue(r.text.startswith("Imported the full page onto the canvas as editable layers. The imported "
                                          "frame's id is \""), r.text)
        root = s.doc["children"][0]["children"][-1]
        self.assertIn(f'"{root["id"]}"', r.text)
        self.assertEqual(root["type"], "frame")
        self.assertNotIn("Warnings:", r.text)  # the inline SVG converted through Pen's svgo and JSe
        nodes = list(_walk(root))
        self.assertIn("Hello penx", [n.get("content") for n in nodes])
        self.assertNotIn("svg", [n.get("content") for n in nodes])  # not the placeholder of a failed SVG
        fills = [n["fill"]["url"] for n in nodes if isinstance(n.get("fill"), dict) and n["fill"].get("type") == "image"]
        # Pen downloads http(s) images only (`cX`): a file: image keeps its URL, a remote one is not fetched
        self.assertEqual(fills, [(self.doc.parent / "site" / "dot.png").as_uri(), "https://example.com/remote.png"])
        self.assertTrue(s.dirty)
        ids = [n["id"] for n in _walk(s.doc)]
        self.assertEqual(len(ids), len(set(ids)))

    def test_localhost_images_are_saved_by_hash(self):
        handler = functools.partial(_Quiet, directory=str(self.doc.parent / "site"))
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            url = f"http://127.0.0.1:{server.server_address[1]}/index.html"
            r = self.call(action="load-page", nodeId="bn", url=url)
            if r.is_error and "Timeout" in r.text:
                # A local HTTP filter (AdGuard, on the machine these tests were written on) now and then holds a
                # loopback answer of a Python server, so Chromium never sees `load`; see test_preview._open.
                r = self.call(action="load-page", nodeId="bn", url=url)
            self.assertFalse(r.is_error, r.text)
            r = self.call(action="import-to-canvas", nodeId="bn", pageId="pg", target="query", querySelector="img")
            self.assertFalse(r.is_error, r.text)
        finally:
            server.shutdown()
            server.server_close()
        root = self.app.session.doc["children"][0]["children"][-1]
        name = hashlib.sha1(DOT).hexdigest()[:16] + ".png"
        self.assertEqual(root["fill"]["url"], f"images/127.0.0.1/{name}")  # relative to the document
        self.assertEqual((self.doc.parent / "images" / "127.0.0.1" / name).read_bytes(), DOT)


class _Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def _walk(n):
    for c in n.get("children") or []:
        yield c
        yield from _walk(c)


if __name__ == "__main__":
    unittest.main()
