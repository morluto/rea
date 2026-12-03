"""Regression tests covering code-review findings (trust boundaries, XSS, crashes, review composition, Studio, SVG, DS)."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

from penx import check, codegen, design_system as ds, editor_ops, export, export_svg, geometry, guides, lint, paths
from penx.penio import load
from penx.preview import Preview
from penx.render import render
from penx.session import DocumentSession
from penx.studio import Studio
from penx.tools import dom_import
from penx.tools.app import App
from penx.tools.execute import Runtime, ToolError

from .helpers import run_cli


def _minimal_doc() -> dict:
    return {
        "version": "2.26",
        "children": [
            {
                "type": "page",
                "id": "pg",
                "name": "Page 1",
                "children": [
                    {"type": "rectangle", "id": "r1", "name": "Box1", "x": 0, "y": 0, "width": 100, "height": 50, "fill": "#111111"},
                    {"type": "rectangle", "id": "r2", "name": "Box2", "x": 150, "y": 0, "width": 100, "height": 50, "fill": "#222222"},
                ],
            }
        ],
    }


class TrustBoundaryAndSecurityFixes(unittest.TestCase):
    def test_unc_and_percent_encoded_unc_rejected_everywhere(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            doc_path = root / "doc.pen"
            doc_path.write_text(json.dumps(_minimal_doc()), encoding="utf-8")

            # Shared paths.py guards (including percent-encoded %5c%5chost & protocol-relative //evil.com)
            for bad in (r"\\evil\share\a.pen", "//evil/share/a.pen", "file://evil/share/a.pen",
                        "file:////evil/share/a.pen", "%5c%5cevil%5cshare%5ca.png", "%2f%2fevil/share/a.png"):
                self.assertIsNone(paths.local_url_path(bad, base=root), bad)

            # safe_href blocks protocol-relative //evil.com and javascript:
            self.assertIsNone(paths.safe_href("//evil.com/phish"))
            self.assertIsNone(paths.safe_href("/\\evil.com"))
            self.assertIsNone(paths.safe_href("javascript:alert(1)"))
            self.assertEqual(paths.safe_href("/local/page"), "/local/page")
            self.assertEqual(paths.safe_href("https://example.com"), "https://example.com")

            # package_assets refuses percent-encoded UNC without touching network
            html_in = '<img src="%5c%5cevil%5cshare%5cpic.png"><div style="background:url(\'%2f%2fevil/share/a.png\')"></div>'
            out_html, copied = export.package_assets(html_in, root, root / "out")
            self.assertEqual(copied, [])
            self.assertEqual(out_html, html_in)

            # export_svg returns empty string for unsafe/remote/UNC URLs (never echoes raw URL into <image href>)
            self.assertEqual(export_svg._data_uri_for_image("%5c%5cevil%5cshare%5cx.png", root), "")
            self.assertEqual(export_svg._data_uri_for_image("https://evil.example/a.png", root), "")

            # DocumentSession.open / save refuse UNC
            with self.assertRaises(OSError):
                DocumentSession.open(r"\\evil\share\doc.pen", record_recovery=False)
            sess = DocumentSession.open(doc_path, record_recovery=False)
            with self.assertRaises(OSError):
                sess.save(target=r"\\evil\share\out.pen")

            # Studio HTTP POST /tabs/open refuses outside-workspace and non-.pen files
            outside = Path(tempfile.gettempdir()) / "outside-secret.txt"
            with Studio([doc_path], recovery_dir=root / "rec") as st:
                with self.assertRaises(editor_ops.EditorError):
                    st.open_tab(r"\\evil\share\doc.pen")
                opener = build_opener(ProxyHandler({}))
                for bad_path in (str(outside), r"\\evil\share\a.pen", str(root / "notpen.txt")):
                    req = Request(
                        st.url + "tabs/open",
                        data=json.dumps({"path": bad_path}).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                        method="POST",
                    )
                    with self.assertRaises(HTTPError) as ctx:
                        opener.open(req, timeout=5)
                    self.assertEqual(ctx.exception.code, 400)

            # App open_canvas refuses UNC/remote canvasUri
            app = App(workspace=root, enable_open_canvas=True)
            res = app.call("open_canvas", {"type": "existing", "canvasUri": "file://evil/share/a.pen"})
            self.assertTrue(res.is_error)

    def test_preview_drop_never_embeds_local_cwd_files(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            secret_img = root / "secret.png"
            # Minimal valid PNG bytes
            secret_img.write_bytes(bytes.fromhex(
                "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
                "0000000d49444154789c63f8cfc0f01f0005000201a4d1a3f00000000049454e44ae426082"
            ))
            malicious_doc = {
                "version": "2.26",
                "children": [{
                    "type": "page", "id": "pg", "name": "Drop",
                    "children": [{
                        "type": "rectangle", "id": "img1", "width": 50, "height": 50,
                        "fill": {"type": "image", "url": secret_img.as_uri(), "mode": "cover"},
                    }],
                }],
            }
            preview = Preview(layout=False)
            preview.load_dropped("malicious.pen", json.dumps(malicious_doc).encode("utf-8"))
            _, body = preview.snapshot()
            snap = json.loads(body.decode("utf-8"))
            self.assertNotIn("data:image/png;base64,", snap["html"])

    def test_style_breakout_and_css_selector_injection_neutralized(self):
        # codegen.finalize neutralizes </style> breakout inside font_face_css
        html_out = codegen.finalize(
            "html-css", [], {"includeHtmlScaffold": True}, None, [],
            "@font-face { font-family: 'x'; } </style><script>alert(1)</script>",
        )
        self.assertNotIn("</style><script>", html_out.lower())

        # design_system CSS/HTML neutralizes </style> and quotes in theme selectors/values
        doc = {
            "version": "2.26",
            "themes": {'mode" onclick="x': ["light", 'dark"]</style><script>alert(1)</script>']},
            "variables": {
                "bg": {
                    "type": "string",
                    "value": [
                        {"value": "white</style><script>alert(1)</script>", "theme": {'mode" onclick="x': "light"}},
                        {"value": "black", "theme": {'mode" onclick="x': 'dark"]</style><script>alert(1)</script>'}},
                    ],
                }
            },
            "children": [{"type": "page", "id": "pg", "children": []}],
        }
        css = ds.export_tokens_css(doc)
        html_doc = ds.export_system_html(doc)
        self.assertNotIn("</style><script>", css.lower())
        self.assertNotIn("</style><script>", html_doc.lower())


class RuntimeCrashAndSpecFixes(unittest.TestCase):
    def test_export_svg_icon_text_wrap_and_path_scaling(self):
        doc = {
            "version": "2.26",
            "children": [{
                "type": "page", "id": "pg", "name": "SVG",
                "children": [
                    {"type": "icon", "id": "ic1", "library": "lucide", "icon": "home", "x": 10, "y": 10, "width": 24, "height": 24, "fill": "#2563EB"},
                    {"type": "text", "id": "tx1", "x": 50, "y": 10, "width": 60, "height": 80, "textGrowth": "fixed-width-height",
                     "textAlignVertical": "middle", "content": "One Two Three Four Five", "fontSize": 14, "fill": "#111111"},
                    {"type": "path", "id": "pt1", "x": 10, "y": 100, "width": 100, "height": 50,
                     "geometry": "M0 0 L10 0 L10 10 Z", "fill": "#EF4444", "stroke": "#000000", "strokeWidth": 2},
                ],
            }],
        }
        from penx.export import _scene
        pages = _scene(doc)
        svg = export_svg.render_svg(pages[0].children, None).decode("utf-8")
        self.assertNotIn("<foreignObject", svg)
        # Wrapped fixed-width text produces multiple <tspan> lines
        self.assertGreaterEqual(svg.count("<tspan"), 2)
        # Scaled path emits matrix transform for 10x10 -> 100x50
        self.assertIn("matrix(10 0 0 5", svg)

    def test_geometry_boolean_on_path_nodes_no_crash(self):
        p1 = {"type": "path", "x": 0, "y": 0, "geometry": "M0 0 L60 0 L60 60 L0 60 Z"}
        p2 = {"type": "path", "x": 30, "y": 0, "geometry": "M0 0 L60 0 L60 60 L0 60 Z"}
        d, (x, y, w, h) = geometry.boolean_nodes_geometry([p1, p2], "union")
        self.assertTrue(d.startswith("M"))
        self.assertAlmostEqual(w, 90.0, delta=1.0)
        self.assertAlmostEqual(h, 60.0, delta=1.0)

    def test_lint_handles_malformed_hex_color(self):
        doc = {
            "version": "2.26",
            "children": [{
                "type": "page", "id": "pg",
                "children": [{"type": "text", "id": "t1", "content": "Bad Color", "fill": "#ZZZZZZ"}],
            }],
        }
        findings = lint.lint_document(doc)
        self.assertIsInstance(findings, list)

    def test_studio_close_tab_reindexes_active_page_and_theme_targets_active_page(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            f1 = root / "a.pen"
            f2 = root / "b.pen"
            doc2 = {
                "version": "2.26",
                "themes": {"mode": ["light", "dark"]},
                "children": [
                    {"type": "page", "id": "p0", "name": "First", "children": []},
                    {"type": "page", "id": "p1", "name": "Second", "children": []},
                ],
            }
            f1.write_text(json.dumps(_minimal_doc()), encoding="utf-8")
            f2.write_text(json.dumps(doc2), encoding="utf-8")
            st = Studio([f1, f2], recovery_dir=root / "rec")
            st.switch_tab(1)
            st.state(page="p1")
            self.assertEqual(st.active_page_by_tab.get(1), "p1")
            st.close_tab(0)
            self.assertEqual(st.active_index, 0)
            self.assertEqual(st.active_page_by_tab.get(0), "p1")
            st.apply_op({"op": "theme", "theme": {"mode": "dark"}})
            self.assertNotIn("theme", st.current.doc["children"][0])
            self.assertEqual(st.current.doc["children"][1]["theme"], {"mode": "dark"})

    def test_guides_and_dom_import_match_pen_226_schema(self):
        schema_md = guides.read_guide("pen-schema.md")
        exec_md = guides.read_guide("execute.md")
        self.assertIn("`icon`", schema_md)
        self.assertIn("strokeAlignment", schema_md)
        self.assertNotIn("icon_font", schema_md)
        self.assertIn("`Get(nodeId", exec_md)
        self.assertNotIn("BatchGet", exec_md)

        snap = {
            "url": "http://localhost/",
            "root": {
                "tag": "div",
                "rect": {"x": 0, "y": 0, "w": 100, "h": 50},
                "style": {
                    "display": "block",
                    "backgroundColor": "rgb(255, 255, 255)",
                    "borderTopWidth": "2px", "borderRightWidth": "2px",
                    "borderBottomWidth": "2px", "borderLeftWidth": "2px",
                    "borderTopStyle": "solid", "borderTopColor": "rgb(17, 24, 39)",
                },
                "children": [],
            },
        }
        res = dom_import.convert_snapshot(snap, {}, {}, {}, [])
        node = res["nodes"][0]
        self.assertIsInstance(node["stroke"], str)
        self.assertEqual(node["strokeWidth"], 2.0)
        self.assertEqual(node["strokeAlignment"], "inner")
        # Confirm imported node passes Pen 2.26 schema validation with zero errors!
        node["id"] = "dom1"
        from penx.penio import parse_bytes
        ld = parse_bytes(json.dumps({
            "version": "2.26",
            "children": [{"type": "page", "id": "pg", "children": [node]}],
        }).encode("utf-8"))
        self.assertEqual(check.summarize(check.run(ld)[0])["counts"]["error"], 0)

    def test_cli_export_and_tokens_json_load_error(self):
        code, out, _ = run_cli("export", "nonexistent-missing.pen", "-f", "svg", "-o", "out", "--json")
        self.assertEqual(code, 2)
        self.assertFalse(json.loads(out)["loaded"])

        code2, out2, _ = run_cli("tokens", "nonexistent-missing.pen", "-o", "out", "--json")
        self.assertEqual(code2, 2)
        self.assertFalse(json.loads(out2)["loaded"])

    def test_review_mode_composes_multiple_approvals_and_rolls_back_globals_and_exports(self):
        import importlib.util
        if importlib.util.find_spec("playwright") is None:
            self.skipTest("Playwright not installed")
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            doc_path = root / "review.pen"
            doc_path.write_text(json.dumps(_minimal_doc()), encoding="utf-8")
            rt = Runtime()
            try:
                app = App(doc_path, rt, workspace=root, review_mode=True)
                uri = app.session.uri
                # Stage 1: update r1 fill AND attempt Export + set global `leaked = 1`
                r1 = app.call("execute", {
                    "uri": uri,
                    "description": "update r1",
                    "input": 'var leaked = 99; Update("r1", {fill: "#FF0000"}); Export(["r1"], "svg", "should-not-exist");',
                })
                self.assertFalse(r1.is_error, r1.text)
                # Export was NOT written to disk while staged!
                self.assertFalse((root / "should-not-exist").exists())
                # Worker global `leaked` was rolled back!
                chk = app.call("execute", {"uri": uri, "input": 'Print(typeof leaked);'})
                self.assertIn("undefined", chk.text)

                # Stage 2: update r2 fill
                r2 = app.call("execute", {
                    "uri": uri,
                    "description": "update r2",
                    "input": 'Update("r2", {fill: "#00FF00"});',
                })
                self.assertFalse(r2.is_error, r2.text)

                pending = app.pending_summary()["pending"]
                self.assertEqual(len(pending), 2)
                # Approve BOTH sequentially -> both edits must compose without overwriting each other!
                app.approve_change(pending[0]["id"])
                app.approve_change(pending[1]["id"])
                kids = app.session.doc["children"][0]["children"]
                self.assertEqual(kids[0]["fill"], "#FF0000")
                self.assertEqual(kids[1]["fill"], "#00FF00")
            finally:
                rt.close()


if __name__ == "__main__":
    unittest.main()
