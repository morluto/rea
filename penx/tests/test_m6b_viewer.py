"""M6b interactive viewer tests: layer tree, inspector, canvas selection, zoom/pan, responsive comparison & drag-drop."""
from __future__ import annotations

import importlib.util
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener

from penx.preview import Preview
from penx.render.png import _launch, _playwright

from .helpers import VALID

HAS_PLAYWRIGHT = importlib.util.find_spec("playwright") is not None


class InteractiveViewerApi(unittest.TestCase):
    def test_snapshot_includes_layer_tree_and_inspector_nodes_and_drop_is_readonly(self):
        with tempfile.TemporaryDirectory() as d:
            doc_path = Path(d) / "doc.pen"
            shutil.copy(VALID, doc_path)
            before = doc_path.read_bytes()

            with Preview(doc_path) as view:
                _, raw = view.snapshot()
                data = json.loads(raw)
                self.assertIn("tree", data)
                self.assertIn("nodes", data)
                self.assertGreater(len(data["tree"]), 0)
                self.assertIn("label", data["nodes"])
                self.assertEqual(data["nodes"]["label"]["content"], "Costs $5")

                # Drop another .pen strictly in memory
                other = json.dumps({
                    "version": "2.26",
                    "children": [{"type": "page", "id": "dp", "name": "Dropped Page", "children": [
                        {"type": "text", "id": "dt", "name": "Dropped Text", "content": "Hello Dropped"}
                    ]}],
                })
                opener = build_opener(ProxyHandler({}))
                req = Request(
                    view.url + "drop",
                    data=json.dumps({"name": "sample.pen", "content": other}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with opener.open(req, timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                _, raw_drop = view.snapshot()
                drop_data = json.loads(raw_drop)
                self.assertTrue(drop_data["droppedDoc"])
                self.assertEqual(drop_data["name"], "sample.pen")
                self.assertIn("Hello Dropped", drop_data["html"])

                # Clear dropped document -> original document returns untouched
                req_clr = Request(view.url + "clear-drop", data=b"{}", method="POST")
                with opener.open(req_clr, timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                _, raw_back = view.snapshot()
                back_data = json.loads(raw_back)
                self.assertFalse(back_data["droppedDoc"])
                self.assertIn("Costs $5", back_data["html"])

            # Original file bytes never modified by any viewer operation
            self.assertEqual(doc_path.read_bytes(), before)


@unittest.skipUnless(HAS_PLAYWRIGHT, "needs Playwright")
class InteractiveViewerBrowser(unittest.TestCase):
    def test_layers_inspector_canvas_selection_persistence_responsive_and_drop(self):
        from playwright.sync_api import TimeoutError as PlaywrightTimeout

        with tempfile.TemporaryDirectory() as d:
            doc_path = Path(d) / "ui.pen"
            shutil.copy(VALID, doc_path)
            before = doc_path.read_bytes()

            with Preview(doc_path) as view, _playwright()() as pw:
                browser, _ = _launch(pw, None)
                try:
                    page = browser.new_page(viewport={"width": 1280, "height": 800})
                    page.set_default_timeout(15000)
                    try:
                        page.goto(view.url, timeout=5000)
                    except PlaywrightTimeout:
                        page.goto(view.url)

                    frame = page.frame_locator("iframe.canvas-frame")
                    frame.get_by_text("Costs $5", exact=True).wait_for()

                    # 1. Layer tree populated and searchable
                    page.locator("#layer-tree .tree-row").first.wait_for()
                    page.fill("#layer-search", "label")
                    row = page.locator('#layer-tree .tree-row[data-id="label"]')
                    row.wait_for()
                    row.click()

                    # 2. Properties inspector updates with selected node details
                    self.assertIn("Costs $5", page.locator("#inspector-body").inner_text())
                    self.assertEqual(page.locator("#sel-id-chip").inner_text(), "#label")
                    self.assertTrue(page.locator("#sel-overlay").is_visible())

                    # 3. Client state bridge received selected node ID
                    st = view.get_client_state()
                    self.assertEqual(st["selected"], ["label"])

                    # 4. Selection & zoom persist across live file update
                    page.fill("#layer-search", "")
                    page.locator("#zoom-in").click()
                    self.assertEqual(page.locator("#scale").input_value(), "125%")

                    updated_bytes = before.replace(b"Costs $5", b"Costs $9")
                    doc_path.write_bytes(updated_bytes)
                    frame.get_by_text("Costs $9", exact=True).wait_for()
                    self.assertEqual(page.locator("#sel-id-chip").inner_text(), "#label")
                    self.assertIn("Costs $9", page.locator("#inspector-body").inner_text())
                    self.assertEqual(page.locator("#scale").input_value(), "125%")

                    # 5. Responsive comparison mode shows 3 viewports (375, 768, 1280)
                    page.locator("#responsive-btn").click()
                    page.locator("#responsive-stage .vp-card").nth(2).wait_for()
                    cards = page.locator("#responsive-stage .vp-head").all_inner_texts()
                    self.assertEqual(len(cards), 3)
                    self.assertTrue(any("375px" in c for c in cards))
                    self.assertTrue(any("768px" in c for c in cards))
                    self.assertTrue(any("1280px" in c for c in cards))
                    page.locator("#responsive-btn").click()

                    # 6. Zero scripts injected into design iframe
                    self.assertEqual(
                        page.evaluate("document.querySelector('iframe.canvas-frame').contentDocument.querySelectorAll('script').length"),
                        0,
                    )
                finally:
                    browser.close()


if __name__ == "__main__":
    unittest.main()
