"""M7 AI editing integration tests: selection/viewport sync, selection-only guard, multi-canvas, staged review & linter."""
from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener

from penx import lint
from penx.preview import Preview
from penx.tools.app import App
from penx.tools.execute import Runtime

from .helpers import run_cli

HAS_PLAYWRIGHT = importlib.util.find_spec("playwright") is not None


def _sample_doc() -> dict:
    return {
        "version": "2.26",
        "variables": {
            "brand": {"type": "color", "value": "#2563EB"},
            "ink": {"type": "color", "value": "#0F172A"},
        },
        "children": [
            {
                "type": "page", "id": "pg1", "name": "Main",
                "children": [
                    {
                        "type": "frame", "id": "header", "name": "Header",
                        "x": 0, "y": 0, "width": 400, "height": 80, "fill": "#FFFFFF",
                        "children": [
                            {"type": "text", "id": "title", "name": "Title", "x": 16, "y": 20, "width": 200, "height": 30,
                             "content": "Welcome", "fontFamily": "Inter", "fontSize": 20, "fill": "$ink"},
                        ],
                    },
                    {
                        "type": "frame", "id": "footer", "name": "Footer",
                        "x": 0, "y": 1200, "width": 400, "height": 80, "fill": "#0F172A",
                        "children": [
                            {"type": "text", "id": "copy", "name": "Copyright", "x": 16, "y": 24, "width": 200, "height": 20,
                             "content": "PenX 2026", "fontFamily": "Inter", "fontSize": 14, "fill": "#FFFFFF"},
                        ],
                    },
                ],
            },
            {
                "type": "page", "id": "pg2", "name": "Settings",
                "children": [
                    {"type": "text", "id": "s1", "name": "Heading", "x": 0, "y": 0, "content": "Settings"},
                ],
            },
        ],
    }


class LiveSelectionViewportAndMultiCanvas(unittest.TestCase):
    def test_selection_and_viewport_reflect_in_get_app_state(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "app.pen"
            p.write_text(json.dumps(_sample_doc()), encoding="utf-8")
            with Preview(p) as preview:
                app = App(p, Runtime())
                app.bind_preview(preview)
                try:
                    # Simulate viewer posting live selection + viewport (showing top 0..600 only)
                    preview.update_client_state({
                        "selected": ["header"],
                        "pageId": "pg1",
                        "viewport": {"x": 0, "y": 0, "width": 800, "height": 600, "zoom": 1.0},
                    })
                    state = app.call("get_app_state", {}).text
                    self.assertIn("- Selected nodes on the active page: `header` (frame): Header", state)
                    self.assertIn("`header` (frame): Header [user visible]", state)
                    # Footer sits at y=1200 -> outside viewport 0..600!
                    self.assertNotIn("`footer` (frame): Footer [user visible]", state)
                    self.assertIn("`footer` (frame): Footer", state)

                    # Switch active page in viewer -> get_app_state reflects pg2 [active]
                    preview.update_client_state({"pageId": "pg2", "selected": ["s1"]})
                    state2 = app.call("get_app_state", {}).text
                    self.assertIn("`pg2`: Settings [active]", state2)
                    self.assertIn("`s1` (text): Heading", state2)
                finally:
                    app.close()

    def test_multi_canvas_open_switch_and_uri_routing(self):
        with tempfile.TemporaryDirectory() as d:
            p1, p2 = Path(d) / "a.pen", Path(d) / "b.pen"
            p1.write_text(json.dumps(_sample_doc()), encoding="utf-8")
            p2.write_text(json.dumps({
                "version": "2.26",
                "children": [{"type": "page", "id": "p2", "name": "Doc B", "children": []}],
            }), encoding="utf-8")
            app = App(p1, Runtime(), enable_open_canvas=True, allow_multi_canvas=True)
            try:
                r = app.call("open_canvas", {"type": "existing", "canvasUri": p2.as_uri()})
                self.assertFalse(r.is_error, r.text)
                self.assertEqual(len(app.sessions), 2)
                self.assertEqual(app.active_uri, p2.resolve().as_uri())
                state = app.app_state()
                self.assertIn("- Open canvases:", state)
                self.assertIn(p1.resolve().as_uri(), state)
                self.assertIn(p2.resolve().as_uri(), state)

                # Switch back to p1
                app.switch_canvas(p1.resolve().as_uri())
                self.assertEqual(app.active_uri, p1.resolve().as_uri())
            finally:
                app.close()


@unittest.skipUnless(HAS_PLAYWRIGHT, "needs Playwright for execute sandbox")
class SelectionGuardAndStagedReview(unittest.TestCase):
    def test_selection_only_allows_inside_subtree_and_blocks_outside(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "guard.pen"
            p.write_text(json.dumps(_sample_doc()), encoding="utf-8")
            before_disk = p.read_bytes()
            app = App(p, Runtime(timeout=15), selection_only=True)
            try:
                uri = app.session.uri
                # No selection -> rejected
                r0 = app.call("execute", {"uri": uri, "input": 'Update("title", {content: "NoSel"})'})
                self.assertTrue(r0.is_error)
                self.assertIn("no nodes are selected", r0.text)

                # Select `header` -> editing child `title` succeeds!
                app.set_selection(["header"])
                r1 = app.call("execute", {"uri": uri, "input": 'Update("title", {content: "Updated Title"})'})
                self.assertFalse(r1.is_error, r1.text)
                self.assertEqual(app.session.doc["children"][0]["children"][0]["children"][0]["content"], "Updated Title")

                # Editing outside selection (`copy` inside `footer`) -> rejected & rolled back!
                r2 = app.call("execute", {"uri": uri, "input": 'Update("copy", {content: "Hacked"})'})
                self.assertTrue(r2.is_error)
                self.assertIn("selection-only", r2.text)
                self.assertIn("copy", r2.text)
                self.assertEqual(app.session.doc["children"][0]["children"][1]["children"][0]["content"], "PenX 2026")
                self.assertEqual(p.read_bytes(), before_disk)
            finally:
                app.close()

    def test_staged_review_diff_approve_and_reject_via_http(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "review.pen"
            p.write_text(json.dumps(_sample_doc()), encoding="utf-8")
            before_disk = p.read_bytes()
            with Preview() as preview:
                app = App(p, Runtime(timeout=15), review_mode=True)
                app.bind_preview(preview)
                preview.publish(app.session)
                opener = build_opener(ProxyHandler({}))
                try:
                    uri = app.session.uri
                    # 1. Stage edit #1 -> canvas & file untouched until approved
                    r1 = app.call("execute", {"uri": uri, "description": "change title",
                                              "input": 'Update("title", {content: "Proposed A"})'})
                    self.assertFalse(r1.is_error, r1.text)
                    self.assertIn("Staged change", r1.text)
                    self.assertEqual(app.session.doc["children"][0]["children"][0]["children"][0]["content"], "Welcome")
                    self.assertFalse(app.session.dirty)

                    with opener.open(preview.url + "pending", timeout=5) as resp:
                        pending = json.loads(resp.read())["pending"]
                    self.assertEqual(len(pending), 1)
                    cid1 = pending[0]["id"]
                    self.assertGreater(pending[0]["opsCount"], 0)

                    # Reject change #1 via HTTP -> discarded cleanly!
                    req_rej = Request(preview.url + "review/reject",
                                      data=json.dumps({"id": cid1}).encode("utf-8"),
                                      headers={"Content-Type": "application/json"}, method="POST")
                    with opener.open(req_rej, timeout=5) as resp:
                        self.assertTrue(json.loads(resp.read())["discarded"])
                    self.assertEqual(app.session.doc["children"][0]["children"][0]["children"][0]["content"], "Welcome")
                    self.assertFalse(app.session.dirty)

                    # 2. Stage edit #2 -> Approve via HTTP -> committed & published to preview!
                    r2 = app.call("execute", {"uri": uri, "description": "approve title",
                                              "input": 'Update("title", {content: "Approved B"})'})
                    self.assertFalse(r2.is_error, r2.text)
                    cid2 = app.pending_summary()["pending"][0]["id"]
                    req_app = Request(preview.url + "review/approve",
                                      data=json.dumps({"id": cid2}).encode("utf-8"),
                                      headers={"Content-Type": "application/json"}, method="POST")
                    with opener.open(req_app, timeout=5) as resp:
                        self.assertTrue(json.loads(resp.read())["ok"])
                    self.assertEqual(app.session.doc["children"][0]["children"][0]["children"][0]["content"], "Approved B")
                    self.assertTrue(app.session.dirty)
                    snap = json.loads(preview.snapshot()[1])
                    self.assertIn("Approved B", snap["html"])
                    self.assertEqual(p.read_bytes(), before_disk)  # save not called yet
                finally:
                    app.close()


class DesignLinter(unittest.TestCase):
    def test_wcag_contrast_math(self):
        self.assertAlmostEqual(lint.contrast_ratio("#000000", "#FFFFFF"), 21.0, places=1)
        self.assertAlmostEqual(lint.contrast_ratio("#FFFFFF", "#FFFFFF"), 1.0, places=1)
        self.assertLess(lint.contrast_ratio("#CCCCCC", "#FFFFFF"), 2.0)

    def test_lint_detects_overflow_contrast_raw_token_and_spacing_via_cli(self):
        doc = {
            "version": "2.26",
            "variables": {"brand": {"type": "color", "value": "#2563EB"}},
            "children": [{
                "type": "page", "id": "pg", "name": "Audit",
                "children": [
                    {
                        "type": "frame", "id": "clipped", "name": "ClippedCard",
                        "x": 0, "y": 0, "width": 100, "height": 60, "clip": True, "fill": "#FFFFFF",
                        "children": [
                            {"type": "rectangle", "id": "too_wide", "name": "WideBar",
                             "x": 0, "y": 0, "width": 180, "height": 20, "fill": "#2563EB"},
                            {"type": "text", "id": "low_contrast", "name": "FaintText",
                             "x": 4, "y": 24, "width": 90, "height": 20,
                             "content": "Hard to read", "fontSize": 14, "fill": "#CCCCCC"},
                            {"type": "text", "id": "good_contrast", "name": "ClearText",
                             "x": 4, "y": 44, "width": 90, "height": 16,
                             "content": "Readable", "fontSize": 14, "fill": "#111111"},
                        ],
                    },
                    {
                        "type": "frame", "id": "row", "name": "Rows", "x": 0, "y": 100, "width": 300, "height": 100,
                        "children": [
                            {"type": "frame", "id": "a", "width": 80, "height": 40, "gap": 12, "children": []},
                            {"type": "frame", "id": "b", "width": 80, "height": 40, "gap": 12, "children": []},
                            {"type": "frame", "id": "c", "width": 80, "height": 40, "gap": 14, "children": []},
                        ],
                    },
                ],
            }],
        }
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "audit.pen"
            p.write_text(json.dumps(doc), encoding="utf-8")
            before = p.read_bytes()
            code, out, err = run_cli("lint", p, "--json")
            self.assertEqual(code, 1, err)  # error from WCAG contrast failure
            data = json.loads(out)
            codes = {f["code"] for f in data["findings"]}
            self.assertIn("lint.overflow", codes)
            self.assertIn("lint.contrast-aa", codes)
            self.assertIn("lint.raw-color-token", codes)
            self.assertIn("lint.spacing-inconsistent", codes)
            # ClearText must NOT trigger contrast error
            contrast_ids = {f["node_id"] for f in data["findings"] if f["code"] == "lint.contrast-aa"}
            self.assertEqual(contrast_ids, {"low_contrast"})
            # Read-only guarantee
            self.assertEqual(p.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
