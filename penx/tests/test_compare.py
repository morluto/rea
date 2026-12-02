"""`penx compare`: matching Pen's code export to penx's (Export or render) by `data-pencil-id`."""
from __future__ import annotations

import importlib.util
import json
import shutil
import tempfile
import unittest
from pathlib import Path

from penx.compare import compare, keyed, parse, parse_style, same_value

from .helpers import VALID, run_cli

HAS_PLAYWRIGHT = importlib.util.find_spec("playwright") is not None
CACHE = Path(__file__).resolve().parents[2] / ".cache"
SNAPSHOT = CACHE / "pen-inspection-20261201-075018" / "results" / "extracted-snapshot.zip"
PEN_EXPORT = CACHE / "pen-compare-20261202" / "out" / "pencil-shadcn" / "page.html"  # Pen 2.0.0's own export
PEN_DOC = CACHE / "pen-compare-20261202" / "docs" / "pencil-shadcn.pen"

# Shaped like Pen's html-css export with includeLayerIds: a scaffold with a <style> block, inline styles,
# id-less wrappers, and an instance whose copies keep their prototype's ids.
PEN = """<!DOCTYPE html><html><head><style>body { margin: 0; } .x { color: red; }</style></head><body>
<div data-pencil-id="screen" style="display: flex; width: 400px; background: url('a;b.png'); gap: 8px">
  <div style="position: relative">
    <div data-pencil-id="ok" style="padding: 8px 12px; background-color: #FFAA00">
      <span data-pencil-id="label" style="font-size: 14px">OK</span>
    </div>
  </div>
  <div data-pencil-id="cancel" style="padding: 8px 12px; background-color: #ffaa00">
    <span data-pencil-id="label" style="font-size: 14px">Cancel</span>
  </div>
  <img data-pencil-id="photo" src="p.png" style="width: 20px">
  <div data-pencil-id="note" style="opacity: 0.5"></div>
</div></body></html>"""

PENX = """<div class="penx-canvas"><div class="penx-root">
<div data-pencil-id="screen" style="display:flex;width:400.004px;background:url('a;b.png');gap:10px">
  <div data-pencil-id="ok" style="padding:8px 12px;background-color:#ffaa00">
    <span data-pencil-id="label" style="font-size:14px">OK</span>
  </div>
  <div data-pencil-id="cancel" style="padding:8px 12px;background-color:#ffaa00;overflow:hidden">
    <span data-pencil-id="label" style="font-size:14px">Cancel<br>now</span>
  </div>
  <img data-pencil-id="photo" src="p.png" style="width:20px">
  <div data-pencil-id="extra"></div>
</div></div></div>"""


class Parsing(unittest.TestCase):
    def test_style_split_respects_parentheses_and_quotes(self):
        self.assertEqual(parse_style("background: url('a;b.png'); font-family: \"A;B\", serif;  "),
                         {"background": "url('a;b.png')", "font-family": "\"A;B\", serif"})

    def test_values(self):
        self.assertTrue(same_value("#FFAA00", "#ffaa00"))
        self.assertTrue(same_value("400px", "400.004px"))
        self.assertTrue(same_value("rgba(0,0,0,0.5)", "rgba(0, 0, 0, 0.5)"))
        self.assertFalse(same_value("8px", "10px"))
        self.assertFalse(same_value("8px 12px", "8px"))
        self.assertFalse(same_value("flex", "block"))
        self.assertFalse(same_value("#100", "#100.004"))  # a colour is not a number
        self.assertFalse(same_value("#1e2", "#100"))
        self.assertFalse(same_value('url("A.png")', 'url("a.png")'))  # urls keep their case
        self.assertTrue(same_value("1e2px", "100px"))

    def test_keys_skip_wrappers_and_number_repeats(self):
        keys = list(keyed(parse(PEN)))
        self.assertEqual(keys, ["/screen", "/screen/ok", "/screen/ok/label", "/screen/cancel",
                                "/screen/cancel/label", "/screen/photo", "/screen/note"])
        twice = keyed(parse("<i data-pencil-id='a'></i><i data-pencil-id='a'></i>"))
        self.assertEqual(list(twice), ["/a", "/a#1"])

    def test_style_and_script_bodies_are_not_text(self):
        root = parse("<style>p{}</style><p data-pencil-id='p'>hi<script>x()</script></p>")
        self.assertEqual(keyed(root)["/p"].text, "hi")


class Compare(unittest.TestCase):
    def test_counts(self):
        r = compare(PEN, PENX)
        self.assertEqual(r["elements"], {"pen": 7, "penx": 7, "matched": 6, "penOnly": 1, "penxOnly": 1})
        self.assertAlmostEqual(r["structure"], 6 / 8)
        self.assertEqual(r["tags"], 1.0)
        self.assertEqual(r["text"], {"compared": 2, "same": 1, "agreement": 0.5})
        props = {p["property"]: p for p in r["style"]["properties"]}
        self.assertEqual((props["gap"]["differ"], props["gap"]["same"]), (1, 0))
        self.assertEqual(props["gap"]["examples"][0], {"key": "/screen", "kind": "differ", "pen": "8px",
                                                       "penx": "10px"})
        self.assertEqual(props["overflow"]["penxOnly"], 1)
        self.assertEqual(props["background-color"]["agreement"], 1.0)
        self.assertEqual(props["width"]["same"], 2)
        self.assertEqual(r["examples"], {"penOnly": ["/screen/note"], "penxOnly": ["/screen/extra"]})

    def test_identical(self):
        r = compare(PENX, PENX)
        self.assertEqual((r["structure"], r["style"]["agreement"], r["text"]["agreement"]), (1.0, 1.0, 1.0))


class Command(unittest.TestCase):
    def test_render_and_compare(self):
        with tempfile.TemporaryDirectory() as d:
            html = Path(d) / "v.html"
            self.assertEqual(run_cli("render", VALID, "-o", html)[0], 0)
            md = Path(d) / "r.md"
            code, out, _ = run_cli("compare", "--via", "render", "--json", "--markdown", md, html, VALID)
            r = json.loads(out)
            self.assertEqual(code, 0)
            self.assertEqual(r["via"], "render")
            self.assertEqual(r["structure"], 1.0)
            self.assertEqual(r["elements"]["matched"], 12)
            self.assertIn("| structure (matched / union of element keys) | 100.00% (12 / 12) |",
                          md.read_text(encoding="utf-8"))

    def test_min_structure(self):
        with tempfile.TemporaryDirectory() as d:
            pen, cand = Path(d) / "pen.html", Path(d) / "penx.html"
            pen.write_text(PEN, encoding="utf-8")
            cand.write_text(PENX, encoding="utf-8")
            self.assertEqual(run_cli("compare", "--min-structure", "0.7", pen, cand)[0], 0)
            code, out, _ = run_cli("compare", "--min-structure", "0.9", pen, cand)
            self.assertEqual(code, 1)
            self.assertIn("structure 75.00%", out)

    def test_missing_export_exits_2(self):
        self.assertEqual(run_cli("compare", "nope.html", VALID)[0], 2)

    def test_without_pens_app_auto_says_it_used_render_and_export_refuses(self):
        with tempfile.TemporaryDirectory() as d:
            html = Path(d) / "v.html"
            run_cli("render", VALID, "-o", html)
            missing = Path(d) / "no-pen-app"
            code, out, err = run_cli("compare", "--json", "--pen-app", missing, html, VALID)
            self.assertEqual((code, json.loads(out)["via"]), (0, "render"))
            self.assertIn("compared through render, without the layout pass (", err)  # no Pen app or Playwright
            code, out, err = run_cli("compare", "--via", "export", "--pen-app", missing, html, VALID)
            self.assertEqual((code, out), (2, ""))
            self.assertIn("penx's Export cannot run: ", err)


    def test_font_dir_routes_to_render(self):
        with tempfile.TemporaryDirectory() as d:
            html = Path(d) / "v.html"
            run_cli("render", VALID, "-o", html)
            code, out, err = run_cli("compare", "--json", "--font-dir", d, html, VALID)
            self.assertEqual((code, json.loads(out)["via"]), (0, "render"))
            self.assertIn("(--font-dir reaches render only", err)
            code, out, err = run_cli("compare", "--via", "export", "--font-dir", d, html, VALID)
            self.assertEqual((code, out), (2, ""))
            self.assertIn("penx's Export cannot run: --font-dir", err)


@unittest.skipUnless(SNAPSHOT.is_file() and HAS_PLAYWRIGHT, "needs the inspection snapshot (Pen's app) and playwright")
class ExportWithoutABrowser(unittest.TestCase):
    def test_auto_falls_back_export_refuses_and_unclosed_pieces_fail_the_command(self):
        from penx.tools.app import App
        with tempfile.TemporaryDirectory() as d:
            html = Path(d) / "v.html"
            run_cli("render", VALID, "-o", html)
            no_browser = Path(d) / "no-chromium.exe"
            args = ("--pen-app", SNAPSHOT, "--browser", no_browser, html, VALID)
            code, out, err = run_cli("compare", "--json", *args)
            self.assertEqual((code, json.loads(out)["via"]), (0, "render"), err)
            self.assertIn("compared through render, without the layout pass (browser ", err)
            code, out, err = run_cli("compare", "--via", "export", *args)
            self.assertEqual((code, out), (2, ""))
            self.assertIn("penx's Export cannot run: browser ", err)
            self.assertNotIn("Traceback", err)
            close, calls = App.close, []
            App.close = lambda app: calls.append(close(app)) or ["browser: stuck"]  # really closes, then reports
            try:
                code, out, err = run_cli("compare", "--json", *args)
            finally:
                App.close = close
            self.assertEqual((code, json.loads(out)["via"], len(calls)), (2, "render", 2))  # retried once
            self.assertIn("penx compare: could not close browser: stuck", err)


@unittest.skipUnless(SNAPSHOT.is_file() and PEN_EXPORT.is_file() and HAS_PLAYWRIGHT,
                     "needs the inspection snapshot, a Pen export from pen-compare and playwright")
class AgainstPensExport(unittest.TestCase):
    def test_export_path_matches_pens_html_css_export(self):
        """pencil-shadcn's page as Pen 2.0.0 exported it (html-css, includeLayerIds): rounded-corner shadows,
        empty image fills and laid-out sizes all agree through penx's Export."""
        with tempfile.TemporaryDirectory() as d:
            doc = Path(d) / "pencil-shadcn.pen"
            shutil.copy(PEN_DOC, doc)
            before = doc.read_bytes()
            code, out, err = run_cli("compare", "--json", "--pen-app", SNAPSHOT, PEN_EXPORT, doc)
            self.assertEqual(code, 0, err)
            r = json.loads(out)
            self.assertEqual(r["via"], "export")
            self.assertEqual((r["structure"], r["tags"], r["text"]["agreement"], r["style"]["agreement"]),
                             (1.0, 1.0, 1.0, 1.0))
            self.assertEqual(r["style"]["declarations"], 4613)
            self.assertEqual(doc.read_bytes(), before)
            self.assertEqual(sorted(p.name for p in Path(d).iterdir()), ["pencil-shadcn.pen"])


if __name__ == "__main__":
    unittest.main()
