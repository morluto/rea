"""M4 standalone tests: PenX core workflows run with ZERO Pen installation or snapshot."""
from __future__ import annotations

import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from penx import codegen, guides, pen, styles
from penx.export import Exporter
from penx.tools.app import App
from penx.tools.dom_import import convert_snapshot, prepare_snapshot
from penx.tools.execute import Runtime

from .helpers import VALID, run_cli

HAS_PLAYWRIGHT = importlib.util.find_spec("playwright") is not None


def _forbid_pen_app(*_args, **_kwargs):
    raise pen.PenAppError("Pen app is intentionally unavailable in standalone M4 tests")


class BuiltinGuidesAndStyles(unittest.TestCase):
    def test_builtin_guides_cover_all_core_paths_and_block_traversal(self):
        all_guides = guides.list_guides()
        self.assertGreaterEqual(len(all_guides), 20)
        for p in ("SKILL.md", "pen-schema.md", "execute.md", "guide/design-system.md", "guide/tailwind.md"):
            self.assertIn(p, all_guides)
            text = guides.read_guide(p)
            self.assertIn("#", text)
        self.assertEqual(guides.read_guide("guide/../SKILL.md"), guides.read_guide("SKILL.md"))
        for bad in ("../../package.json", "/etc/passwd", "C:/windows/win.ini", "../outside.md"):
            with self.assertRaisesRegex(guides.GuideError, "Invalid skill path"):
                guides.read_guide(bad)
        with self.assertRaisesRegex(guides.GuideError, "EISDIR"):
            guides.read_guide("")
        with self.assertRaisesRegex(guides.GuideError, "ENOENT"):
            guides.read_guide("does-not-exist.md")

    def test_builtin_styles_progressive_protocol(self):
        listing = styles.get_style({})
        self.assertTrue(listing.startswith("# Available Styles\n\nCall get_style again with a style name\n\n## Styles"))
        names = styles.list_styles()
        self.assertGreaterEqual(len(names), 5)
        req = styles.get_style({"name": names[0]})
        self.assertTrue(req.startswith("## Required arguments"))
        self.assertIn('"colorPalette":', req)
        spec = styles.get_style({"name": names[0], "params": {"colorPalette": "Minimal Ink", "headings": "Space Grotesk"}})
        self.assertIn("## Typography", spec)
        self.assertIn("## Color Palette", spec)
        self.assertIn("## roundness", spec)
        with self.assertRaisesRegex(styles.StyleError, "Unknown style"):
            styles.get_style({"name": "NonexistentStyle"})

    @mock.patch.object(pen.PenApp, "locate", side_effect=_forbid_pen_app)
    def test_mcp_app_runs_without_pen_app(self, _locate):
        with tempfile.TemporaryDirectory() as d:
            app = App(VALID, runtime=Runtime(), workspace=d, enable_start_task=True, enable_open_canvas=True)
            try:
                r_skill = app.call("read_skill", {})
                self.assertFalse(r_skill.is_error, r_skill.text)
                self.assertIn("PenX", r_skill.text)

                r_task = app.call("start_task", {"type": "chat", "skills": ["pen-schema.md", "execute.md"], "style": True})
                self.assertFalse(r_task.is_error, r_task.text)
                self.assertIn("<path>pen-schema.md</path>", r_task.text)
                self.assertIn("<path>execute.md</path>", r_task.text)
                self.assertIn("# Available Styles", r_task.text)

                r_style = app.call("get_style", {"name": "Minimal Daylight", "params": {"colorPalette": "Zinc Crisp"}})
                self.assertFalse(r_style.is_error, r_style.text)
                self.assertIn("## Color Palette (Zinc Crisp)", r_style.text)
            finally:
                app.close()


class StandaloneCodeExport(unittest.TestCase):
    @mock.patch.object(pen.PenApp, "locate", side_effect=_forbid_pen_app)
    def test_html_css_and_tailwind_export_without_pen_or_playwright(self, _locate):
        doc = {
            "version": "2.26",
            "children": [{
                "type": "page", "id": "pg", "name": "Home",
                "children": [{
                    "type": "frame", "id": "hero", "name": "Hero",
                    "x": 0, "y": 0, "width": 400, "height": 200,
                    "fill": "#FAFAFA", "layout": "vertical", "padding": 24, "gap": 12,
                    "children": [
                        {"type": "text", "id": "t1", "name": "Title", "content": "Hello PenX",
                         "fontFamily": "Inter", "fontSize": 28, "fontWeight": "700", "fill": "#111111"},
                        {"type": "rectangle", "id": "btn", "name": "CTA", "width": 120, "height": 40,
                         "cornerRadius": 8, "fill": "#2563EB"},
                    ],
                }],
            }],
        }
        with tempfile.TemporaryDirectory() as d:
            doc_path = Path(d) / "site.pen"
            doc_path.write_text(json.dumps(doc), encoding="utf-8")
            exp = Exporter(doc, doc_path, Path(d), runtime=None, code_factory=None)

            res_css = exp.run([{"id": "pg", "path": "pg"}], "html-css", "out.html", {"includeLayerIds": True})
            html_css = Path(res_css.files[0]).read_text(encoding="utf-8")
            self.assertIn("<!doctype html>", html_css)
            self.assertIn("fonts.googleapis.com/css2?family=Inter", html_css)
            self.assertIn('data-pencil-id="hero"', html_css)
            self.assertIn("background-color: #FAFAFA", html_css)
            self.assertIn("Hello PenX", html_css)

            res_tw = exp.run([{"id": "pg", "path": "pg"}], "html-tailwind", "tw.html",
                             {"includeHtmlScaffold": True, "includeLayerIds": True})
            html_tw = Path(res_tw.files[0]).read_text(encoding="utf-8")
            self.assertIn("@tailwindcss/browser@4", html_tw)
            self.assertIn("flex-col", html_tw)
            self.assertIn("gap-[12px]", html_tw)
            self.assertIn("bg-[#2563EB]", html_tw)
            self.assertIn("rounded-[8px]", html_tw)

    def test_cli_core_workflow_without_pen_env(self):
        env_backup = os.environ.pop("PENX_PEN_APP", None)
        try:
            with tempfile.TemporaryDirectory() as d:
                out_dir = Path(d) / "rep"
                code, out, err = run_cli("report", VALID, "-o", out_dir, "--json")
                self.assertEqual(code, 0, err)
                data = json.loads(out)
                self.assertEqual(data["environment"]["penApp"], "not required (standalone)")
                checks = data["documents"][0]["checks"]
                self.assertEqual(checks["validate"]["status"], "pass")
                self.assertEqual(checks["render"]["status"], "pass")
                self.assertEqual(checks["export"]["status"], "pass")
                self.assertEqual(checks["render-layout"]["status"], "pass")
        finally:
            if env_backup is not None:
                os.environ["PENX_PEN_APP"] = env_backup


class StandaloneDomImportFeatures(unittest.TestCase):
    def test_svg_use_clip_path_mask_and_sprite_sheet_import(self):
        snapshot = {
            "url": "http://127.0.0.1:8080/index.html",
            "title": "Demo",
            "fontFaces": [],
            "root": {
                "tag": "div", "id": "app", "className": "shell",
                "rect": {"x": 0, "y": 0, "w": 400, "h": 300},
                "style": {"display": "flex", "flexDirection": "row", "gap": "16px",
                          "backgroundColor": "rgb(255, 255, 255)"},
                "children": [
                    {
                        "tag": "div", "id": "masked", "className": "",
                        "rect": {"x": 0, "y": 0, "w": 100, "h": 100},
                        "style": {"backgroundColor": "rgb(37, 99, 235)",
                                  "clipPath": "polygon(50% 0%, 100% 100%, 0% 100%)"},
                        "children": [],
                    },
                    {
                        "tag": "div", "id": "sprite", "className": "icon",
                        "rect": {"x": 120, "y": 0, "w": 32, "h": 32},
                        "bgImageUrl": "http://127.0.0.1:8080/sprites.png",
                        "style": {"backgroundSize": "128px 64px", "backgroundPosition": "-32px -32px"},
                        "children": [],
                    },
                    {
                        "tag": "svg", "id": "vec", "className": "",
                        "rect": {"x": 170, "y": 0, "w": 24, "h": 24},
                        "svgSource": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g transform="translate(2 2)"><path d="M0 0 L20 20" stroke="#111111" stroke-width="2" fill="none"/></g></svg>',
                        "style": {"color": "rgb(17, 17, 17)"},
                        "children": [],
                    },
                ],
            },
        }
        prep = prepare_snapshot(snapshot)
        self.assertEqual(prep["images"], ["http://127.0.0.1:8080/sprites.png"])
        out = convert_snapshot(snapshot, {"http://127.0.0.1:8080/sprites.png": "images/127.0.0.1/abc.png"}, {}, {}, [])
        self.assertEqual(out["warnings"], [])
        root = out["nodes"][0]
        self.assertEqual(root["layout"], "horizontal")
        masked, sprite, vec = root["children"]
        # Mask node inserted as first child with polygon geometry
        self.assertTrue(masked["clip"])
        self.assertEqual(masked["children"][0]["type"], "path")
        self.assertIn("M 50 0 L 100 100 L 0 100 Z", masked["children"][0]["geometry"])
        # Sprite crop transform computed accurately
        self.assertEqual(sprite["fill"]["url"], "images/127.0.0.1/abc.png")
        self.assertEqual(sprite["fill"]["transform"], [4.0, 0.0, 0.0, 2.0, -1.0, -1.0])
        # Vector SVG path converted
        self.assertEqual(vec["children"][0]["type"], "path")

    @unittest.skipUnless(HAS_PLAYWRIGHT, "needs playwright")
    @mock.patch.object(pen.PenApp, "locate", side_effect=_forbid_pen_app)
    def test_browser_tool_imports_local_page_with_svg_use_without_pen_app(self, _locate):
        html = """<!doctype html><html><head><title>Standalone</title></head><body>
        <svg style="display:none"><symbol id="star" viewBox="0 0 20 20"><circle cx="10" cy="10" r="8" fill="#f59e0b"/></symbol></svg>
        <div style="padding:16px;background:#ffffff">
          <h1>Zero Pen</h1>
          <svg width="20" height="20" viewBox="0 0 20 20"><use href="#star"/></svg>
        </div></body></html>"""
        doc = {"version": "2.26", "children": [{"type": "page", "id": "pg", "name": "Page 1", "children": []}]}
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)
            (p / "page.html").write_text(html, encoding="utf-8")
            doc_path = p / "doc.pen"
            doc_path.write_text(json.dumps(doc), encoding="utf-8")
            app = App(doc_path, Runtime(timeout=30), enable_browser=True)
            try:
                r1 = app.call("browser", {"uri": doc_path.as_uri(), "action": "load-page", "url": (p / "page.html").as_uri()})
                self.assertFalse(r1.is_error, r1.text)
                r2 = app.call("browser", {"uri": doc_path.as_uri(), "action": "import-to-canvas", "pageId": "pg"})
                self.assertFalse(r2.is_error, r2.text)
                # Ensure <use href="#star"> expanded into an ellipse node inside the imported tree
                types = []
                def walk(n):
                    types.append(n.get("type"))
                    for c in n.get("children") or []:
                        walk(c)
                walk(app.session.doc["children"][0]["children"][-1])
                self.assertIn("ellipse", types)
                self.assertIn("text", types)
            finally:
                app.close()

    def test_third_party_notices_exists(self):
        notices = Path(__file__).resolve().parents[1] / "THIRD_PARTY_NOTICES.md"
        self.assertTrue(notices.is_file())
        text = notices.read_text(encoding="utf-8")
        for kw in ("Lucide", "Phosphor", "Material Symbols", "Feather", "Google Fonts"):
            self.assertIn(kw, text)


if __name__ == "__main__":
    unittest.main()
