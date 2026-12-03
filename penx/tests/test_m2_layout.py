"""M2 Shared Layout Engine tests: auto-size, constraints, groups, transforms, themes, CJK/VF, incremental cache & cross-path parity."""
from __future__ import annotations

import copy
import json
import math
import tempfile
import unittest
from pathlib import Path

from penx import fixture, layout, penio
from penx.preview import Preview
from penx.render import render
from penx.tools.execute import layout_boxes

from .helpers import run_cli


class SharedLayoutSemanticsTests(unittest.TestCase):
    def test_auto_size_constraints_and_include_stroke(self):
        doc = {
            "version": "2.26",
            "children": [{"type": "page", "id": "p", "children": [
                {
                    "type": "frame", "id": "row", "layout": "horizontal", "width": 300, "height": "fit_content",
                    "padding": 10, "gap": 10, "stroke": "#000000", "strokeWidth": 4,
                    "strokeAlignment": "inner", "layoutIncludeStroke": True,
                    "children": [
                        {"type": "rectangle", "id": "fixed", "width": 80, "height": 40, "fill": "#111111"},
                        {"type": "rectangle", "id": "flex", "width": "fill_container", "height": 60, "fill": "#222222"},
                        {"type": "rectangle", "id": "abs", "layoutPosition": "absolute", "x": 5, "y": 5,
                         "width": 20, "height": 20, "fill": "#333333"},
                    ],
                },
                {
                    "type": "frame", "id": "clamped", "layout": "vertical", "width": "fit_content",
                    "height": "fit_content", "minWidth": 200, "maxHeight": 50,
                    "children": [
                        {"type": "rectangle", "id": "tall", "width": 40, "height": 120, "fill": "#444444"},
                    ],
                },
            ]}],
        }
        boxes = layout.compute_layout(doc, cache=layout.LayoutCache())
        # inner width = 300 - (10+4)*2 = 272; minus fixed(80) and gap(10) = 182
        self.assertAlmostEqual(boxes["flex"]["width"], 182.0, places=2)
        self.assertAlmostEqual(boxes["fixed"]["x"], 14.0, places=2)
        self.assertAlmostEqual(boxes["flex"]["x"], 104.0, places=2)
        # row height = max child(60) + top/bottom pad+stroke (14+14) = 88
        self.assertAlmostEqual(boxes["row"]["height"], 88.0, places=2)
        # absolute child stays at (5, 5)
        self.assertEqual((boxes["abs"]["x"], boxes["abs"]["y"]), (5.0, 5.0))
        # minWidth/maxHeight constraints respected
        self.assertEqual(boxes["clamped"]["width"], 200.0)
        self.assertEqual(boxes["clamped"]["height"], 50.0)

    def test_groups_transforms_and_themes(self):
        doc = {
            "version": "2.26",
            "themes": {"density": ["compact", "roomy"]},
            "variables": {
                "sp": {"type": "number", "value": [
                    {"value": 8, "theme": {"density": "compact"}},
                    {"value": 24, "theme": {"density": "roomy"}},
                ]},
            },
            "children": [{"type": "page", "id": "p", "children": [
                {
                    "type": "frame", "id": "compactBox", "layout": "horizontal", "gap": "$sp",
                    "width": "fit_content", "height": "fit_content",
                    "children": [
                        {"type": "rectangle", "id": "a1", "width": 50, "height": 20, "fill": "#000"},
                        {"type": "rectangle", "id": "a2", "width": 50, "height": 20, "fill": "#000"},
                    ],
                },
                {
                    "type": "frame", "id": "roomyBox", "layout": "horizontal", "gap": "$sp",
                    "theme": {"density": "roomy"}, "width": "fit_content", "height": "fit_content",
                    "children": [
                        {"type": "rectangle", "id": "b1", "width": 50, "height": 20, "fill": "#000"},
                        {"type": "rectangle", "id": "b2", "width": 50, "height": 20, "fill": "#000"},
                    ],
                },
                {
                    "type": "group", "id": "grp", "x": 10, "y": 100,
                    "children": [
                        {"type": "rectangle", "id": "g1", "x": 0, "y": 0, "width": 40, "height": 20, "rotation": 90},
                        {"type": "rectangle", "id": "g2", "x": 60, "y": 10, "width": 30, "height": 30},
                    ],
                },
            ]}],
        }
        boxes = layout.compute_layout(doc, cache=layout.LayoutCache())
        self.assertEqual(boxes["compactBox"]["width"], 108.0)
        self.assertEqual(boxes["roomyBox"]["width"], 124.0)
        self.assertGreater(boxes["grp"]["width"], 80.0)
        self.assertGreater(boxes["grp"]["height"], 35.0)

    def test_korean_wrapping_and_incremental_cache_hits(self):
        doc = fixture.layout("typography")
        # Add 15 independent frames to test partial recalculation
        page_kids = doc["children"][0]["children"]
        for i in range(15):
            page_kids.append({"type": "frame", "id": f"card{i}", "x": 0, "y": (i + 1) * 100,
                              "width": 200, "height": 60, "layout": "horizontal", "padding": 8,
                              "children": [{"type": "text", "id": f"t{i}", "content": f"항목 {i}", "fontSize": 14}]})
        cache = layout.LayoutCache()
        b1 = layout.compute_layout(doc, cache=cache)
        self.assertEqual(cache.stats["hits"], 0)
        self.assertEqual(cache.stats["misses"], 16)
        self.assertGreater(b1["wrapped"]["height"], 30.0)  # wrapped onto multiple lines

        # Mutate just one frame -> 15 hits, 1 miss!
        doc2 = copy.deepcopy(doc)
        doc2["children"][0]["children"][3]["width"] = 320
        b2 = layout.compute_layout(doc2, cache=cache)
        self.assertEqual(cache.stats["hits"], 15)
        self.assertEqual(cache.stats["misses"], 17)
        self.assertEqual(b2["card2"]["width"], 320.0)
        self.assertEqual(b2["card1"]["width"], b1["card1"]["width"])

    def test_cross_path_parity_render_preview_and_layout_boxes(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "layout.pen"
            self.assertEqual(run_cli("fixture", p, "--case", "typography")[0], 0)
            doc = penio.load(p).doc
            b_direct = layout.compute_layout(doc, base=p.parent)
            b_exec, why, unclosed = layout_boxes(doc, doc["children"][0]["id"], base=p.parent)
            self.assertIsNone(why)
            self.assertEqual(unclosed, [])
            self.assertEqual(b_direct, b_exec)

            html_render = render(doc, base=p.parent, fit="none", assets="embed", use_layout=True).html
            snap = json.loads(Preview(p).snapshot()[1])
            self.assertEqual(snap["layout"], "layout pass")
            self.assertEqual(snap["html"], html_render)


if __name__ == "__main__":
    unittest.main()
