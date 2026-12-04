"""PenX Desktop tests: serverless Studio routing, the pywebview bridge, and the desktop page end to end.

The real pywebview window (WebView2) cannot run headless here, so the page test loads the exact
desktop shell in Chromium and binds `window.pywebview.api` to the real `DesktopBridge`.
"""
from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

from penx import desktop, file_assoc
from penx.penio import load
from penx.render.png import _launch, _playwright
from penx.studio import Studio, studio_shell

HAS_PLAYWRIGHT = importlib.util.find_spec("playwright") is not None
HAS_WEBVIEW = importlib.util.find_spec("webview") is not None


def _write_doc(path: Path) -> Path:
    path.write_text(json.dumps({
        "version": "2.26",
        "children": [{"type": "page", "id": "p1", "name": "Page 1", "children": []}],
    }), encoding="utf-8")
    return path


class _DialogWindow:
    """Stands in for a pywebview window: answers dialogs with fixed choices and records titles."""

    def __init__(self, picks):
        self.picks = list(picks)
        self.titles: list[str] = []

    def create_file_dialog(self, *args, **kwargs):
        return self.picks.pop(0)

    def set_title(self, title: str) -> None:
        self.titles.append(title)


class DesktopBridgeRouting(unittest.TestCase):
    def test_bridge_runs_studio_routes_in_process(self):
        with tempfile.TemporaryDirectory() as d:
            doc = _write_doc(Path(d) / "a.pen")
            studio = Studio([doc], recovery_dir=Path(d) / "rec", settings_path=Path(d) / "settings.json")
            bridge = desktop.DesktopBridge(studio)
            win = _DialogWindow([])
            bridge._bind(win)

            st = bridge.request("state?page=0", None)
            self.assertEqual(st["status"], 200)
            self.assertEqual(st["data"]["name"], "a.pen")

            made = bridge.request("op", {"op": "create", "parentId": "p1", "type": "rectangle", "props": {"x": 5}})
            self.assertEqual(made["status"], 200)
            self.assertTrue(made["data"]["created"])
            self.assertEqual(win.titles[-1], "● a.pen — PenX")

            self.assertEqual(bridge.request("op", {"op": "nope"})["status"], 400)
            self.assertEqual(bridge.request("missing", None)["status"], 404)
            self.assertEqual(bridge.request("missing", {})["status"], 404)

            # Saving over a file changed on disk is a conflict, reported like HTTP 409.
            doc.write_text(json.dumps({"version": "2.26", "children": []}), encoding="utf-8")
            conflict = bridge.request("save", {})
            self.assertEqual(conflict["status"], 409)
            self.assertTrue(conflict["data"]["conflict"])
            self.assertEqual(bridge.request("save", {"force": True})["status"], 200)
            self.assertEqual(win.titles[-1], "a.pen — PenX")

    @unittest.skipUnless(HAS_WEBVIEW, "pywebview not installed")
    def test_native_dialogs_open_and_create_documents(self):
        with tempfile.TemporaryDirectory() as d:
            a = _write_doc(Path(d) / "a.pen")
            other = Path(d) / "elsewhere"
            other.mkdir()
            b = _write_doc(other / "b.pen")
            studio = Studio([], recovery_dir=Path(d) / "rec", settings_path=Path(d) / "settings.json")
            bridge = desktop.DesktopBridge(studio)
            created = Path(d) / "new" / "fresh"
            bridge._bind(_DialogWindow([None, (str(a), str(b)), str(created)]))

            self.assertEqual(bridge.open_files(), {"cancelled": True})
            opened = bridge.open_files()
            self.assertIsNone(opened["error"])
            # Dialog-chosen files open from any folder, unlike the HTTP tabs/open route.
            self.assertEqual([t["name"] for t in opened["opened"]], ["a.pen", "b.pen"])

            res = bridge.new_file()
            self.assertIsNone(res.get("error"))
            fresh = created.with_name("fresh.pen")
            self.assertTrue(fresh.is_file())
            self.assertEqual(load(fresh).doc["children"], [])
            self.assertEqual(studio.tabs_state()["activeIndex"], 2)

            # The new empty file opens with Pen's first page, so it renders and accepts edits right away.
            st = bridge.request("state", None)
            self.assertEqual(st["status"], 200, st["data"])
            self.assertEqual([p["name"] for p in st["data"]["pages"]], ["Page 1"])
            self.assertFalse(st["data"]["dirty"])
            made = bridge.request("op", {"op": "create", "parentId": st["data"]["page"]["id"], "type": "rectangle",
                                         "props": {"x": 10, "y": 10}})
            self.assertEqual(made["status"], 200, made["data"])
            self.assertEqual(bridge.request("save", {})["status"], 200)
            saved = load(fresh).doc["children"]
            self.assertEqual([(p["type"], p["name"]) for p in saved], [("page", "Page 1")])
            self.assertEqual([c["type"] for c in saved[0]["children"]], ["rectangle"])

            self.assertIn("error", bridge.open_path(str(Path(d) / "gone.pen")))
            self.assertEqual(bridge.open_path(str(a))["opened"][0]["index"], 0)

    def test_missing_files_need_new_flag(self):
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / "sub" / "x.pen"
            with self.assertRaises(FileNotFoundError):
                desktop.resolve_files([str(target)], create=False)
            self.assertEqual(desktop.resolve_files([str(target)], create=True), [target])
            self.assertTrue(target.is_file())

    def test_shells_and_file_association(self):
        browser = studio_shell("browser").decode("utf-8")
        shell = studio_shell("desktop").decode("utf-8")
        self.assertIn('<meta name="penx-host" content="browser">', browser)
        self.assertNotIn("Content-Security-Policy", browser)
        self.assertIn('<meta name="penx-host" content="desktop">', shell)
        self.assertIn("connect-src 'none'", shell)
        with self.assertRaises(ValueError):
            studio_shell("server")
        exe = r"C:\Apps\PenX\penx-desktop.exe"
        self.assertEqual(file_assoc.default_command(exe), f'"{exe}" "%1"')
        self.assertEqual(file_assoc.default_command(r"C:\x\penx.exe"), r'"C:\x\penx.exe" studio "%1"')


@unittest.skipUnless(HAS_PLAYWRIGHT, "playwright not installed")
class DesktopPageEndToEnd(unittest.TestCase):
    def test_desktop_page_edits_and_saves_through_bridge_without_network(self):
        with tempfile.TemporaryDirectory() as d:
            doc = _write_doc(Path(d) / "canvas.pen")
            studio = Studio([], recovery_dir=Path(d) / "rec", settings_path=Path(d) / "settings.json")
            bridge = desktop.DesktopBridge(studio)
            bridge._bind(_DialogWindow([(str(doc),)]))
            requests: list[str] = []

            with _playwright()() as pw:
                browser, _ = _launch(pw, None)
                try:
                    page = browser.new_page(viewport={"width": 1400, "height": 860})
                    page.set_default_timeout(15000)
                    page.on("request", lambda r: requests.append(r.url))
                    page.expose_function("__penxRequest", bridge.request)
                    page.expose_function("__penxOpen", bridge.open_files)
                    page.set_content(studio_shell("desktop").decode("utf-8"))
                    # Like pywebview: the API appears after the page loads, then `pywebviewready` fires.
                    page.evaluate(
                        "window.pywebview = {api: {"
                        "request: (p, b) => window.__penxRequest(p, b),"
                        "open_files: () => window.__penxOpen(),"
                        "}}; window.dispatchEvent(new Event('pywebviewready'));"
                    )

                    # Starts empty, then opens a document through the native-dialog bridge.
                    page.locator("#empty-state").wait_for()
                    self.assertTrue(page.locator("#btn-open").is_visible())
                    page.click("#empty-open")
                    page.locator("#empty-state").wait_for(state="hidden")
                    page.locator(".tab.active").get_by_text("canvas.pen").wait_for()
                    page.wait_for_function(
                        "() => document.getElementById('canvas-frame').dataset.ready === 'true'"
                    )

                    page.click("#tool-rectangle")
                    box = page.locator("#canvas-frame").bounding_box()
                    page.mouse.click(box["x"] + 80, box["y"] + 80)
                    page.wait_for_function("() => document.getElementById('layer-count').textContent === '1'")
                    # The edit reloads the canvas; keys pressed before it is ready again would be lost.
                    page.wait_for_function(
                        "() => document.getElementById('canvas-frame').dataset.ready === 'true'"
                    )
                    page.keyboard.press("Control+s")
                    page.wait_for_function("() => document.getElementById('status-pill').textContent === '저장됨'")
                finally:
                    browser.close()

            kids = load(doc).doc["children"][0]["children"]
            self.assertEqual([k["type"] for k in kids], ["rectangle"])
            # Everything went through the bridge: the page made no HTTP request at all.
            self.assertEqual([u for u in requests if u.startswith(("http:", "https:"))], [])


if __name__ == "__main__":
    unittest.main()
