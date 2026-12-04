"""M8 interactive canvas editor tests: geometry/boolean ops, authoring web & mobile screens from empty doc, undo/redo/save/reopen & Studio E2E."""
from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

from penx import check, editor_ops, fixture, geometry
from penx.layout import compute_layout
from penx.penio import load
from penx.render import render
from penx.render.png import _launch, _playwright
from penx.session import DocumentSession
from penx.studio import Studio
from penx.tools.app import empty_document

HAS_PLAYWRIGHT = importlib.util.find_spec("playwright") is not None


class GeometryAndBooleanOps(unittest.TestCase):
    def test_boolean_union_intersect_subtract_exclude_exact_areas(self):
        a = [geometry.rect_ring(0, 0, 100, 100)]
        b = [geometry.rect_ring(50, 0, 100, 100)]

        def total_area(rings):
            return sum(abs(geometry.ring_area(r)) for r in rings)

        u = geometry.boolean_rings(a, b, "union")
        i = geometry.boolean_rings(a, b, "intersect")
        s = geometry.boolean_rings(a, b, "subtract")
        x = geometry.boolean_rings(a, b, "exclude")

        self.assertAlmostEqual(total_area(u), 15000.0, delta=1.0)
        self.assertAlmostEqual(total_area(i), 5000.0, delta=1.0)
        self.assertAlmostEqual(total_area(s), 5000.0, delta=1.0)
        self.assertAlmostEqual(total_area(x), 10000.0, delta=1.0)

        d, bounds = geometry.rings_to_svg_path(u)
        self.assertTrue(d.startswith("M"))
        self.assertEqual(bounds, (0.0, 0.0, 150.0, 100.0))

    def test_align_distribute_and_snap_guides(self):
        boxes = {"a": (10, 20, 40, 20), "b": (100, 60, 60, 40), "c": (220, 10, 40, 20)}
        left = geometry.align_boxes(boxes, "left")
        self.assertEqual({k: v[0] for k, v in left.items()}, {"a": 10, "b": 10, "c": 10})
        mid = geometry.align_boxes(boxes, "middle")
        self.assertAlmostEqual(mid["a"][1] + 10, 55.0)
        dist = geometry.distribute_boxes(boxes, "horizontal")
        # Outer left=10, outer right=260 -> span 250, widths=40+60+40=140, gap=(250-140)/2=55
        self.assertAlmostEqual(dist["b"][0], 10 + 40 + 55)
        nx, ny, guides = geometry.compute_snap_guides((97, 58, 50, 30), [(100, 60, 60, 40)], threshold=5.0)
        self.assertEqual((nx, ny), (100.0, 60.0))
        self.assertEqual(len(guides), 2)


class AuthorWebAndMobileFromEmptyDocument(unittest.TestCase):
    def test_full_authoring_undo_redo_save_reopen_roundtrip(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "hero.png").write_bytes(fixture.png())
            doc_path = root / "product.pen"
            doc_path.write_text(empty_document(), encoding="utf-8")

            sess = DocumentSession.open(doc_path, record_recovery=False)
            # Ensure initial page exists
            if not sess.doc.get("children"):
                p_web = editor_ops.create_node(sess, None, "page", {"name": "Web Desktop"})
            else:
                p_web = sess.doc["children"][0]
                editor_ops.update_props(sess, [p_web["id"]], {"name": "Web Desktop"})

            # 1. Build Web Desktop screen (1280x800 auto-layout)
            web_frame = editor_ops.create_node(sess, p_web["id"], "frame", {
                "name": "Desktop Screen", "x": 0, "y": 0, "width": 1280, "height": 800,
                "fill": "#FFFFFF", "layout": "vertical", "padding": 32, "gap": 24,
            })
            nav = editor_ops.create_node(sess, web_frame["id"], "frame", {
                "name": "Navbar", "width": "fill_container", "height": 56, "fill": "#0F172A",
                "layout": "horizontal", "padding": [12, 20], "alignItems": "center", "justifyContent": "space_between",
            })
            brand = editor_ops.create_node(sess, nav["id"], "text", {
                "name": "Brand", "content": "PenX Studio", "fontSize": 18, "fontWeight": "700", "fill": "#FFFFFF",
            })
            hero_img = editor_ops.create_node(sess, web_frame["id"], "image", {
                "name": "Hero Photo", "url": "hero.png", "width": 320, "height": 180, "cornerRadius": 12,
            })
            pen_curve = editor_ops.create_node(sess, web_frame["id"], "path", {
                "name": "Sparkline", "width": 200, "height": 60,
                "points": [{"x": 0, "y": 50}, {"x": 100, "y": 10, "cx1": 30, "cy1": 50, "cx2": 70, "cy2": 10}, {"x": 200, "y": 30}],
                "stroke": "#2563EB", "strokeWidth": 3,
            })

            # Shapes for boolean op, mask, group/ungroup, duplicate, copy/paste, align & distribute
            canvas_art = editor_ops.create_node(sess, web_frame["id"], "frame", {
                "name": "Art Canvas", "width": 400, "height": 200, "layout": "none", "fill": "#F8FAFC",
            })
            r1 = editor_ops.create_node(sess, canvas_art["id"], "rectangle", {"x": 10, "y": 10, "width": 60, "height": 60, "fill": "#3B82F6"})
            r2 = editor_ops.create_node(sess, canvas_art["id"], "ellipse", {"x": 40, "y": 10, "width": 60, "height": 60, "fill": "#10B981"})
            bool_id = editor_ops.boolean_nodes(sess, [r1["id"], r2["id"]], "union", name="Badge Union")

            c1 = editor_ops.create_node(sess, canvas_art["id"], "rectangle", {"x": 150, "y": 20, "width": 40, "height": 40})
            c2 = editor_ops.create_node(sess, canvas_art["id"], "rectangle", {"x": 220, "y": 50, "width": 40, "height": 40})
            c3 = editor_ops.create_node(sess, canvas_art["id"], "rectangle", {"x": 310, "y": 30, "width": 40, "height": 40})
            editor_ops.align_nodes(sess, [c1["id"], c2["id"], c3["id"]], "top")
            editor_ops.distribute_nodes(sess, [c1["id"], c2["id"], c3["id"]], "horizontal")
            grp_id = editor_ops.group_nodes(sess, [c1["id"], c2["id"], c3["id"]], name="Indicators")
            editor_ops.rotate_nodes(sess, [grp_id], 5)
            dup_ids = editor_ops.duplicate_nodes(sess, [bool_id], offset=(0, 80))
            mask_id = editor_ops.apply_mask(sess, [dup_ids[0]], name="Masked Badge")

            # 2. Build Mobile Screen page (390x844)
            p_mob = editor_ops.create_node(sess, None, "page", {"name": "Mobile App"})
            mob_frame = editor_ops.create_node(sess, p_mob["id"], "frame", {
                "name": "iPhone Screen", "x": 0, "y": 0, "width": 390, "height": 844,
                "fill": "#F8FAFC", "layout": "vertical", "padding": 20, "gap": 16,
            })
            mob_title = editor_ops.create_node(sess, mob_frame["id"], "text", {
                "name": "Mobile Heading", "content": "Mobile Dashboard", "fontSize": 22, "fontWeight": "700", "fill": "#0F172A",
            })
            clip = editor_ops.copy_nodes(sess, [brand["id"]])
            pasted = editor_ops.paste_nodes(sess, clip, mob_frame["id"])
            self.assertEqual(len(pasted), 1)

            # 3. Undo -> verify rollback -> Redo -> verify exact restoration!
            snap_before_edit = json.dumps(sess.doc, sort_keys=True)
            editor_ops.update_props(sess, [mob_title["id"]], {"content": "Mobile Dashboard v2"})
            snap_after_edit = json.dumps(sess.doc, sort_keys=True)
            self.assertNotEqual(snap_before_edit, snap_after_edit)

            self.assertIsNotNone(sess.undo())
            self.assertEqual(json.dumps(sess.doc, sort_keys=True), snap_before_edit)
            self.assertIsNotNone(sess.redo())
            self.assertEqual(json.dumps(sess.doc, sort_keys=True), snap_after_edit)

            # 4. Save -> Reopen -> Validate (0 errors) -> Compare layout & render identically!
            boxes_before = compute_layout(sess.doc, base=root)
            html_web_before = render(sess.doc, base=root, page="0", use_layout=True).html
            html_mob_before = render(sess.doc, base=root, page="1", use_layout=True).html

            sess.save()
            reopened = load(doc_path)
            issues, _ = check.run(reopened)
            errors = [i for i in issues if i.severity == "error"]
            self.assertEqual(errors, [], [i.as_dict() for i in errors])

            boxes_after = compute_layout(reopened.doc, base=root)
            html_web_after = render(reopened.doc, base=root, page="0", use_layout=True).html
            html_mob_after = render(reopened.doc, base=root, page="1", use_layout=True).html

            self.assertEqual(boxes_before, boxes_after)
            self.assertEqual(html_web_before, html_web_after)
            self.assertEqual(html_mob_before, html_mob_after)
            self.assertIn("PenX Studio", html_web_after)
            self.assertIn("Mobile Dashboard v2", html_mob_after)
            self.assertTrue(mask_id)


@unittest.skipUnless(HAS_PLAYWRIGHT, "needs Playwright")
class StudioInteractiveBrowser(unittest.TestCase):
    def test_create_edit_duplicate_undo_redo_and_save_in_browser(self):
        from playwright.sync_api import TimeoutError as PlaywrightTimeout

        with tempfile.TemporaryDirectory() as d:
            doc_path = Path(d) / "canvas.pen"
            doc_path.write_text(json.dumps({
                "version": "2.26",
                "children": [{"type": "page", "id": "p1", "name": "Page 1", "children": []}],
            }), encoding="utf-8")

            with Studio([doc_path], recovery_dir=Path(d) / "rec") as studio, _playwright()() as pw:
                browser, _ = _launch(pw, None)
                try:
                    page = browser.new_page(viewport={"width": 1280, "height": 800})
                    page.set_default_timeout(15000)
                    try:
                        page.goto(studio.url, timeout=5000)
                    except PlaywrightTimeout:
                        page.goto(studio.url)

                    page.locator("#tool-rectangle").wait_for()
                    # Canvas clicks only register once the rendered page has loaded into the iframe.
                    page.wait_for_function(
                        "() => document.getElementById('canvas-frame').dataset.ready === 'true'"
                    )
                    # Create a rectangle on canvas
                    page.click("#tool-rectangle")
                    box = page.locator("#canvas-frame").bounding_box()
                    page.mouse.click(box["x"] + 60, box["y"] + 60)
                    page.locator("#layer-tree .tree-row").first.wait_for()
                    self.assertEqual(page.locator("#layer-count").inner_text(), "1")

                    # Edit its name in property inspector
                    page.fill("#prop-name", "Hero Box")
                    page.locator("#prop-name").press("Enter")
                    page.locator("#prop-name").dispatch_event("change")
                    page.locator("#layer-tree").get_by_text("Hero Box").wait_for()

                    # Duplicate -> 2 layers; Undo -> 1 layer; Redo -> 2 layers
                    page.click("#btn-dup")
                    page.wait_for_function("() => document.getElementById('layer-count').textContent === '2'")
                    page.click("#btn-undo")
                    page.wait_for_function("() => document.getElementById('layer-count').textContent === '1'")
                    page.click("#btn-redo")
                    page.wait_for_function("() => document.getElementById('layer-count').textContent === '2'")

                    # Save to disk
                    page.click("#btn-save")
                    page.wait_for_function("() => document.getElementById('status-pill').textContent === '저장됨'")
                finally:
                    browser.close()

            saved = load(doc_path).doc
            kids = saved["children"][0]["children"]
            self.assertEqual(len(kids), 2)
            self.assertEqual(kids[0]["name"], "Hero Box")


if __name__ == "__main__":
    unittest.main()
