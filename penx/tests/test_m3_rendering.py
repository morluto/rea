"""M3 Rendering Precision tests: stroke-to-outline, styled text runs, image transforms, SVG gradients, mesh, security policy."""
from __future__ import annotations

import unittest

from penx import fixture
from penx.render import render
from penx.render.mesh import mesh_gradient_data_uri
from penx.render.stroke import stroke_to_outline


class StrokeToOutlineTests(unittest.TestCase):
    def test_open_and_closed_stroke_outlines_caps_joins_alignments_and_dash(self):
        # Open path with round cap + round join (same shape as pencil-welcome arrow)
        d = stroke_to_outline("M7 0l0 14m7-7l-7 7-7-7", 50, cap="round", join="round", sx=366 / 14, sy=366 / 14)
        self.assertTrue(d.startswith("M"))
        self.assertIn("q", d.lower())  # round caps/joins emit quadratic Bezier arcs
        self.assertIn("z", d.lower())

        # Closed path inner/outer/center alignment
        sq = "M0 0L100 0L100 100L0 100Z"
        for align in ("inside", "center", "outside"):
            out = stroke_to_outline(sq, 10, align=align, join="miter")
            self.assertEqual(out.lower().count("z"), 2, f"closed stroke ({align}) must emit outer + inner contours")

        # Dashed stroke splits into multiple outlined subpaths
        dashed = stroke_to_outline("M0 0L100 0", 4, cap="butt", dash=[10, 10])
        self.assertGreaterEqual(dashed.lower().count("z"), 4)

    def test_svg_shape_uses_outline_and_real_svg_gradients(self):
        doc = {
            "version": "2.26",
            "children": [{"type": "page", "id": "p", "children": [
                {
                    "type": "path", "id": "arrow", "x": 0, "y": 0, "width": 100, "height": 100,
                    "geometry": "M0 0L100 100",
                    "fill": {"type": "gradient", "gradientType": "linear", "rotation": 90,
                             "colors": [{"color": "#FF0000", "position": 0}, {"color": "#0000FF", "position": 1}]},
                    "stroke": {"type": "gradient", "gradientType": "radial",
                               "colors": [{"color": "#00FF00", "position": 0}, {"color": "#000000", "position": 1}]},
                    "strokeWidth": 8, "strokeLinecap": "round", "strokeAlignment": "outer",
                },
            ]}],
        }
        res = render(doc, fit="none")
        self.assertEqual(res.report["unresolvedNodes"], 0)
        self.assertIn("<defs>", res.html)
        self.assertIn("<linearGradient", res.html)
        self.assertIn("<radialGradient", res.html)
        self.assertIn('fill="url(#penx-lin-', res.html)
        self.assertIn('fill="url(#penx-rad-', res.html)
        self.assertNotIn("vector-effect", res.html)  # outlined as filled path, not stroked line


class StyledTextImageMeshAndPolicyTests(unittest.TestCase):
    def test_styled_text_runs_decorations_and_safe_hrefs(self):
        doc = fixture.layout("typography")
        # Add an unsafe javascript: href and a safe https: href
        doc["children"][0]["children"][0]["children"].append({
            "type": "text", "id": "links", "fontSize": 14, "fill": "#000000",
            "content": [
                {"content": "Safe", "href": "https://example.com", "underline": True},
                {"content": "Unsafe", "href": "javascript:alert(1)"},
            ],
        })
        res = render(doc, fit="none", use_layout=True)
        self.assertEqual(res.report["unresolvedNodes"], 0)
        self.assertIn("<span", res.html)
        self.assertIn("text-decoration: underline", res.html)
        self.assertIn("text-decoration: line-through", res.html)
        self.assertIn('href="https://example.com"', res.html)
        self.assertNotIn("javascript:alert", res.html)

    def test_image_fill_affine_crop_transform_applied(self):
        doc = {
            "version": "2.26",
            "children": [{"type": "page", "id": "p", "children": [
                {"type": "rectangle", "id": "crop", "width": 200, "height": 100,
                 "fill": {"type": "image", "url": "photo.png", "mode": "cover",
                          "transform": [2, 0, 0, 1, -0.5, 0]}},
            ]}],
        }
        res = render(doc, fit="none")
        self.assertIn("matrix(2, 0, 0, 1, -100, 0)", res.html)
        self.assertFalse(any("image fill transform not applied" in a["reason"] for a in res.report["approximations"]))

    def test_mesh_gradient_renders_and_script_shader_policy_enforced(self):
        mesh = {"type": "mesh_gradient", "columns": 2, "rows": 2,
                "colors": ["#FF0000", "#00FF00", "#0000FF", "#FFFF00"], "opacityPercent": 100.0}
        uri = mesh_gradient_data_uri(mesh, 120, 80)
        self.assertTrue(uri.startswith("data:image/png;base64,"))

        doc = {
            "version": "2.26",
            "children": [{"type": "page", "id": "p", "children": [
                {"type": "rectangle", "id": "meshBox", "x": 0, "y": 0, "width": 120, "height": 80, "fill": mesh},
                {"type": "rectangle", "id": "shaderBox", "x": 0, "y": 90, "width": 100, "height": 50,
                 "fill": {"type": "shader", "url": "fx.glsl"}},
                {"type": "script", "id": "sc", "x": 0, "y": 150, "width": 100, "height": 50,
                 "scriptUri": "evil.js", "children": []},
            ]}],
        }
        res = render(doc, fit="none")
        self.assertIn("data:image/png;base64,", res.html)
        self.assertNotIn("<script", res.html)  # fit="none" + script nodes MUST NOT emit <script>
        reasons = {u["id"]: u["reason"] for u in res.report["unresolved"]}
        self.assertNotIn("meshBox", reasons)  # mesh is rendered, not unresolved
        self.assertIn("shaderBox", reasons)
        self.assertIn("script.policy-no-auto-exec", reasons["sc"])


if __name__ == "__main__":
    unittest.main()
