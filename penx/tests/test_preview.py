"""Read-only preview through Chromium and the MCP stdio transport."""
import base64
import importlib.util
import io
import json
import shutil
import tempfile
import threading
import unittest
import unittest.mock
from types import SimpleNamespace
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

from penx import preview as preview_module
from penx.penio import load
from penx.preview import Preview
from penx.render.png import _launch, _playwright
from penx.serve import serve
from penx.tools.app import App
from penx.tools.execute import Runtime

from .helpers import VALID, run_cli


def _open(opener, request):
    """A local HTTP filter (AdGuard, on the machine these tests were written on) occasionally resets loopback
    connections of any Python HTTP server, about 1 in 300; the page retries the same way. HTTP statuses still
    raise HTTPError on the first try."""
    for attempt in range(3):
        try:
            return opener.open(request, timeout=3)
        except ConnectionResetError:
            if attempt == 2:
                raise


class LiveView(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "문서.pen"
        shutil.copy(VALID, self.path)

    def test_snapshot_and_recovery(self):
        view = Preview(self.path, node="label")
        first, raw = view.snapshot()
        self.assertIn("Costs $5", json.loads(raw)["html"])
        self.assertNotIn("Cancel", json.loads(raw)["html"])
        self.assertEqual(view.snapshot()[0], first)
        self.path.write_bytes(b"{")
        self.assertIn("error", json.loads(view.snapshot()[1]))
        shutil.copy(VALID, self.path)
        version, raw = view.snapshot()
        self.assertGreater(version, first)
        self.assertIn("Costs $5", json.loads(raw)["html"])
        self.assertEqual(run_cli("view", self.path.with_suffix(".missing"))[0], 2)

    def test_in_place_change_while_dirty_is_published(self):
        """A browser tool appends to the open document in place: same object, already dirty."""
        session = SimpleNamespace(path=self.path, doc=load(self.path).doc, dirty=True)
        view = Preview()
        view.publish(session)
        first, raw = view.snapshot()
        self.assertNotIn("Placed later", json.loads(raw)["html"])
        page = session.doc["children"][0]
        page["children"].append({"type": "text", "id": "later", "x": 0, "y": 900, "content": "Placed later"})
        view.publish(session)
        version, raw = view.snapshot()
        self.assertGreater(version, first)
        self.assertIn("Placed later", json.loads(raw)["html"])
        view.publish(session)  # nothing changed: the cached answer stays
        self.assertEqual(view.snapshot()[0], version)

    def test_publish_does_not_wait_for_a_render(self):
        session = SimpleNamespace(path=self.path, doc=load(self.path).doc, dirty=False)
        view = Preview()
        view.publish(session)
        rendering, release = threading.Event(), threading.Event()
        real = preview_module.render

        def slow(*args, **kwargs):
            rendering.set()
            release.wait(10)
            return real(*args, **kwargs)

        with unittest.mock.patch.object(preview_module, "render", slow):
            reader = threading.Thread(target=view.snapshot)
            reader.start()
            self.assertTrue(rendering.wait(10))
            session.dirty = True
            publisher = threading.Thread(target=view.publish, args=(session,))
            publisher.start()
            publisher.join(2)
            alive = publisher.is_alive()
            release.set()
            reader.join(10)
            publisher.join(10)
        self.assertFalse(alive, "publish waited for the render")
        self.assertTrue(json.loads(view.snapshot()[1])["dirty"])

    @unittest.skipUnless(importlib.util.find_spec("playwright"), "needs Playwright")
    def test_layout_pass_matches_render(self):
        from penx.penio import load
        from penx.render import render
        from penx.tools.execute import layout_boxes

        doc = load(self.path).doc
        page = doc["children"][0]["id"]
        boxes, why, unclosed = layout_boxes(doc, page)
        self.assertIsNone(why)
        self.assertEqual(unclosed, [])
        want = render(doc, base=self.path.parent, fit="none", assets="embed", boxes=boxes).html
        with Preview(self.path, layout=True) as view:
            data = json.loads(view.snapshot()[1])
            self.assertEqual(data["layout"], "layout pass")
            self.assertEqual(data["html"], want)
            self.assertEqual(json.loads(Preview(self.path, layout=False).snapshot()[1])["layout"], "stored geometry")
            self.assertEqual(json.loads(Preview(self.path).snapshot()[1])["layout"], "layout pass")
        self.assertEqual(view.unclosed, [])

    @unittest.skipUnless(importlib.util.find_spec("playwright"), "needs Playwright")
    def test_live_file_in_chromium(self):
        from playwright.sync_api import TimeoutError as PlaywrightTimeout

        with Preview(self.path) as view, _playwright()() as pw:
            # Before any write, so the ETag cannot move on.
            local = build_opener(ProxyHandler({}))
            with _open(local, view.url + "state") as response:
                tag = response.headers["ETag"]
                response.read()
            for request, expected in [(Request(view.url + "state", headers={"If-None-Match": tag}), 304),
                                      (view.url + "other", 404), (Request(view.url, headers={"Host": "other"}), 404)]:
                with self.subTest(request=str(request), expected=expected):
                    with self.assertRaises(HTTPError) as caught:
                        _open(local, request)
                    self.assertEqual(caught.exception.code, expected)
                    caught.exception.close()
            browser, _ = _launch(pw, None)
            try:
                page = browser.new_page()
                page.set_default_timeout(15000)
                try:
                    page.goto(view.url, timeout=5000)
                except PlaywrightTimeout:  # the same loopback fault as _open; the page itself retries polls
                    page.goto(view.url)
                frame = page.frame_locator("iframe")
                frame.get_by_text("Costs $5", exact=True).wait_for()
                page.select_option("#scale", "50%")
                self.path.write_bytes(b"{")
                page.locator("#problem").wait_for()
                frame.get_by_text("Costs $5", exact=True).wait_for()
                self.path.write_bytes(VALID.read_bytes().replace(b"Costs $5", "변경됨".encode()))
                frame.get_by_text("변경됨", exact=True).wait_for()
                self.assertEqual(page.locator("#scale").input_value(), "50%")
                self.assertFalse(page.locator("#problem").is_visible())
            finally:
                browser.close()

    @unittest.skipUnless(importlib.util.find_spec("playwright"), "needs Playwright")
    def test_large_document_arrives(self):
        """Hundreds of KB of state: a local HTTP filter that holds bursts over about 64 KB must still pass it."""
        from playwright.sync_api import TimeoutError as PlaywrightTimeout

        rows = [{"type": "text", "id": f"t{i}", "content": f"줄 {i} " + "가나다라 abcd " * 20} for i in range(400)]
        self.path.write_text(json.dumps({"version": "2.26", "children": [{"type": "page", "id": "p", "children": [
            {"type": "frame", "id": "list", "width": 900, "height": 20000, "layout": "vertical", "children": rows}]}]},
            ensure_ascii=False), encoding="utf-8")
        with Preview(self.path) as view, _playwright()() as pw:
            self.assertGreater(len(view.snapshot()[1]), 200_000)
            browser, _ = _launch(pw, None)
            try:
                page = browser.new_page()
                page.set_default_timeout(15000)
                try:
                    page.goto(view.url, timeout=5000)
                except PlaywrightTimeout:  # see _open
                    page.goto(view.url)
                page.frame_locator("iframe").locator('[data-pencil-id="t399"]').wait_for(state="attached")
                self.assertFalse(page.locator("#problem").is_visible())
            finally:
                browser.close()

    @unittest.skipUnless(importlib.util.find_spec("playwright"), "needs Playwright")
    def test_changed_answer_is_named(self):
        """What a local HTTP filter does to a large answer: the page says it changed in transit and recovers."""
        from playwright.sync_api import TimeoutError as PlaywrightTimeout

        def cut(route):
            response = route.fetch()
            body = response.body()
            route.fulfill(status=200, headers={**response.headers, "content-length": str(len(body) // 2)},
                          body=body[:len(body) // 2])

        with Preview(self.path) as view, _playwright()() as pw:
            browser, _ = _launch(pw, None)
            try:
                page = browser.new_page()
                page.set_default_timeout(15000)
                page.route("**/state*", cut)
                try:
                    page.goto(view.url, timeout=5000)
                except PlaywrightTimeout:  # see _open
                    page.goto(view.url)
                problem = page.locator("#problem")
                problem.get_by_text("바뀌었습니다").wait_for()
                self.assertIn("AdGuard", problem.inner_text())
                page.unroute("**/state*")
                page.frame_locator("iframe").get_by_text("Costs $5", exact=True).wait_for()
                problem.wait_for(state="hidden")
            finally:
                browser.close()

    @unittest.skipUnless(importlib.util.find_spec("playwright"), "needs Playwright")
    def test_pages_local_image_scroll_and_zoom(self):
        from playwright.sync_api import TimeoutError as PlaywrightTimeout

        Path(self.path.parent, "dot.png").write_bytes(base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="))

        def doc(label):
            tall = {"type": "frame", "id": "tall", "width": 300, "height": 3000, "layout": "vertical",
                    "children": [{"type": "rectangle", "id": "pic", "width": 40, "height": 40,
                                  "fill": {"type": "image", "url": "dot.png", "mode": "fill"}},
                                 {"type": "text", "id": "label", "content": label}]}
            other = {"type": "text", "id": "second", "content": "둘째 페이지"}
            return json.dumps({"version": "2.26", "children": [
                {"type": "page", "id": "p1", "name": "첫째", "children": [tall]},
                {"type": "page", "id": "p2", "name": "둘째", "children": [other]}]}, ensure_ascii=False)

        self.path.write_text(doc("처음"), encoding="utf-8")
        with Preview(self.path) as view, _playwright()() as pw:
            browser, _ = _launch(pw, None)
            try:
                page = browser.new_page(viewport={"width": 800, "height": 600})
                page.set_default_timeout(15000)
                try:
                    page.goto(view.url, timeout=5000)
                except PlaywrightTimeout:  # see _open
                    page.goto(view.url)
                frame = page.frame_locator("iframe")
                frame.get_by_text("처음", exact=True).wait_for()
                image = frame.locator('[data-pencil-id="pic"]').evaluate("e => getComputedStyle(e).backgroundImage")
                self.assertTrue(image.startswith('url("data:image/png;base64,'), image)
                self.assertEqual(page.locator("#page option").all_inner_texts(), ["첫째", "둘째"])
                page.select_option("#scale", "75%")
                page.frame_locator("iframe").locator("body").evaluate("() => window.scrollTo(0, 900)")
                self.path.write_text(doc("갱신"), encoding="utf-8")
                frame.get_by_text("갱신", exact=True).wait_for()
                page.wait_for_function("() => document.querySelector('iframe').contentWindow.scrollY === 900")
                self.assertEqual(page.locator("#scale").input_value(), "75%")
                page.select_option("#page", "1")
                frame.get_by_text("둘째 페이지", exact=True).wait_for()
                self.assertEqual(page.evaluate("document.querySelector('iframe').contentWindow.scrollY"), 0)
                self.assertIn("둘째", page.locator("#name").inner_text())
                page.wait_for_timeout(1600)  # two more polls stay on the chosen page
                self.assertEqual(page.locator("#page").input_value(), "1")
                self.assertEqual(page.evaluate("document.querySelector('iframe').contentWindow.document."
                                               "querySelectorAll('script').length"), 0)
            finally:
                browser.close()
            with _open(build_opener(ProxyHandler({})), view.url + "state?page=1") as response:
                self.assertEqual(json.loads(response.read())["page"]["id"], "p2")

    @unittest.skipUnless(importlib.util.find_spec("playwright"), "needs Playwright")
    def test_mcp_unsaved_edit_and_rollback(self):
        app = App(self.path, Runtime(None, 10))
        preview = Preview()
        def execute(i, code):
            args = {"uri": app.session.uri, "description": "preview", "input": code}
            return json.dumps({"id": i, "method": "tools/call",
                               "params": {"name": "execute", "arguments": args}}).encode() + b"\n"
        inp = io.BytesIO(execute(1, 'Update("label",{content:"Unpublished"})') +
                         execute(2, 'Update("label",{content:"Discarded"}); throw Error("stop")'))
        out = io.BytesIO()
        self.assertEqual(serve(app, inp=inp, out=out, preview=preview), 0)
        replies = [json.loads(line)["result"] for line in out.getvalue().splitlines()]
        self.assertFalse(replies[0]["isError"], replies)
        self.assertTrue(replies[1]["isError"])
        data = json.loads(preview.snapshot()[1])
        self.assertTrue(data["dirty"])
        self.assertIn("Unpublished", data["html"])
        self.assertNotIn("Discarded", data["html"])
        self.assertEqual(self.path.read_bytes(), VALID.read_bytes())
