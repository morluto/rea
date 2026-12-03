"""`penx report`: one compatibility report per run (roadmap M0, M2)."""
from __future__ import annotations

import importlib.util
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from penx import report

from .helpers import VALID, run_cli
from .test_compare import REFERENCE, SNAPSHOT

FEATURES = REFERENCE.parent / "pen-compare-20261203"

HAS_PLAYWRIGHT = importlib.util.find_spec("playwright") is not None


class WithoutExport(unittest.TestCase):
    def test_skips_what_cannot_run_and_keeps_inputs(self):
        with tempfile.TemporaryDirectory() as d:
            doc, out = Path(d) / "문서.pen", Path(d) / "report"
            shutil.copy(VALID, doc)
            before = doc.read_bytes()
            code, _, err = run_cli("report", doc, "-o", out, "--pen-app", Path(d) / "missing.asar", "--json")
            self.assertEqual(code, 0, err)
            r = json.loads((out / "report.json").read_text(encoding="utf-8"))
            self.assertEqual(r["environment"]["command"][:2], ["penx", "report"])
            checks = r["documents"][0]["checks"]
            self.assertEqual((checks["validate"]["status"], checks["render"]["status"]), ("pass", "pass"))
            for name in ("export", "html", "layout", "pixels"):
                with self.subTest(name):
                    self.assertEqual(checks[name]["status"], "skipped")
                    self.assertTrue(checks[name]["reason"])
            # the layout pass is penx's own: it runs without Pen's app
            laid = "pass" if HAS_PLAYWRIGHT else "skipped"
            self.assertEqual(checks["render-layout"]["status"], laid)
            self.assertEqual(r["summary"], {"pass": 2 + HAS_PLAYWRIGHT, "differ": 0, "fail": 0,
                                            "skipped": 5 - HAS_PLAYWRIGHT})
            self.assertIn("| export | skipped |", (out / "report.md").read_text(encoding="utf-8"))
            self.assertTrue((out / "문서" / "render.html").is_file())
            self.assertEqual(doc.read_bytes(), before)
            self.assertEqual(run_cli("report", doc, "-o", out)[0], 1)  # never writes into a used folder
            self.assertEqual(run_cli("report", Path(d) / "none.pen", "-o", Path(d) / "new")[0], 2)

    def test_unreadable_document_fails_its_checks_only(self):
        with tempfile.TemporaryDirectory() as d:
            bad, out = Path(d) / "bad.pen", Path(d) / "report"
            bad.write_bytes(b"{")
            code, _, _ = run_cli("report", bad, VALID, "-o", out, "--pen-app", Path(d) / "missing.asar")
            self.assertEqual(code, 1)
            docs = json.loads((out / "report.json").read_text(encoding="utf-8"))["documents"]
            self.assertEqual(docs[0]["checks"]["validate"]["status"], "fail")
            self.assertEqual(docs[1]["checks"]["render"]["status"], "pass")

    def test_document_the_renderer_cannot_handle_fails_its_stage_only(self):
        """Parses, but `colors` is no list: validate names the schema error and render fails with the reason."""
        with tempfile.TemporaryDirectory() as d:
            bad, out = Path(d) / "bad.pen", Path(d) / "report"
            bad.write_text(json.dumps({"version": "2.26", "children": [{"type": "page", "id": "p", "children": [
                {"type": "rectangle", "id": "r", "width": 10, "height": 10,
                 "fill": {"type": "gradient", "gradientType": "linear", "colors": 5}}]}]}), encoding="utf-8")
            code, _, err = run_cli("report", bad, VALID, "-o", out, "--pen-app", Path(d) / "missing.asar")
            self.assertEqual(code, 1, err)
            docs = json.loads((out / "report.json").read_text(encoding="utf-8"))["documents"]
            self.assertEqual(docs[0]["checks"]["validate"]["status"], "fail")
            self.assertEqual(docs[0]["checks"]["render"], {"status": "fail", "reason": "TypeError: 'int' object is not iterable"})
            self.assertEqual(docs[1]["checks"]["render"]["status"], "pass")
            self.assertIn("TypeError", (out / "report.md").read_text(encoding="utf-8"))


class Measures(unittest.TestCase):
    def test_export_is_measured_against_the_document_folder(self):
        with tempfile.TemporaryDirectory() as d:
            docs, html = Path(d) / "문서 폴더", Path(d) / "export.html"
            html.write_text('<html><HEAD><title>x</title></HEAD><body style="background: url(a.png)"></body></html>',
                            encoding="utf-8")
            copy = report.against(html, docs, Path(d) / "shots" / "export-measured.html")
            text = copy.read_text(encoding="utf-8")
            self.assertTrue(text.startswith(f'<html><HEAD><base href="{docs.as_uri()}/"><title>'), text)
            self.assertEqual(html.read_text(encoding="utf-8")[:12], "<html><HEAD>")  # the export stays as written

    def test_layout_is_relative_to_the_top_level_node(self):
        # Pen places top-level nodes absolutely, render stacks them: only boxes inside a node count.
        ref = {"boxes": {"/a": [3000, 200, 100, 50], "/a/b": [3010, 210, 20, 20], "/c": [0, 0, 5, 5]}}
        same = {"boxes": {"/a": [0, 0, 100, 50], "/a/b": [10, 10, 20, 20], "/c": [0, 60, 5, 5]}}
        self.assertEqual(report.layout_check(ref, same)["status"], "pass")
        moved = {"boxes": {"/a": [0, 0, 100, 50], "/a/b": [10, 12, 20, 20], "/d": [0, 60, 5, 5]}}
        r = report.layout_check(ref, moved)
        self.assertEqual((r["status"], r["maxDeviation"], r["missing"], r["extra"]), ("differ", 2, ["/c"], ["/d"]))
        self.assertEqual(r["worst"][0]["key"], "/a/b")

    @unittest.skipUnless(importlib.util.find_spec("PIL"), "needs Pillow")
    def test_pixel_difference_image(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as d:
            a, b, c, out = (Path(d) / n for n in ("a.png", "b.png", "c.png", "diff.png"))
            Image.new("RGB", (4, 4), "white").save(a)
            Image.new("RGB", (4, 4), "white").save(b)
            img = Image.new("RGB", (4, 5), "white")
            img.putpixel((1, 1), (0, 0, 0))
            img.save(c)
            self.assertEqual(report.pixel_diff(a, b, out), {"reference": [4, 4], "candidate": [4, 4],
                                                            "differing": 0, "ratio": 0.0})
            self.assertFalse(out.exists())
            r = report.pixel_diff(a, c, out)  # one changed pixel and a row only the candidate has (white padding)
            self.assertEqual((r["differing"], r["candidate"], r["image"]), (1, [4, 5], "diff.png"))
            with Image.open(out) as diff:
                self.assertEqual(diff.size, (4, 5))
                self.assertEqual(diff.getpixel((1, 1)), (230, 0, 0))

    def test_a_top_level_node_only_one_side_has_differs(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as d:
            shot = Path(d) / "a.png"
            Image.new("RGB", (4, 4), "white").save(shot)
            ref = {"roots": ["/a"], "shots": {"/a": shot}}
            cand = {"roots": ["/a", "/b"], "shots": {"/a": shot, "/b": shot}}
            c = report.pixels_check(ref, cand, Path(d), "x")
            self.assertEqual((c["status"], c["roots"][1]), ("differ", {"root": "/b", "extra": True}))
            self.assertIn("extra 1 top-level node(s)", report._detail("pixels:x", c))
            c = report.pixels_check(cand, ref, Path(d), "y")
            self.assertEqual((c["status"], c["roots"][1]), ("differ", {"root": "/b", "missing": True}))
            self.assertEqual(report.pixels_check(ref, ref, Path(d), "z")["status"], "pass")


@unittest.skipUnless(SNAPSHOT.is_file() and HAS_PLAYWRIGHT and importlib.util.find_spec("PIL"),
                     "needs the Pen snapshot, Playwright and Pillow")
class AgainstPen(unittest.TestCase):
    def test_welcome_against_pens_export_and_fixture_against_export(self):
        original = REFERENCE / "docs" / "pencil-welcome.pen"
        if not (REFERENCE / "out" / "pencil-welcome" / "page.html").is_file() or not original.is_file():
            self.skipTest(f"missing Pen 2.0.0 reference under {REFERENCE}")
        with tempfile.TemporaryDirectory() as d:
            doc, fixture, out = Path(d) / original.name, Path(d) / "layout.pen", Path(d) / "report"
            shutil.copy(original, doc)
            self.assertEqual(run_cli("fixture", fixture)[0], 0)
            before = doc.read_bytes()
            here = os.getcwd()
            os.chdir(d)  # a relative -o: Export must not read it against its own temporary workspace
            try:
                code, _, err = run_cli("report", doc, fixture, "-o", "report", "--pen-exports", REFERENCE / "out",
                                       "--pen-app", SNAPSHOT)
            finally:
                os.chdir(here)
            self.assertEqual(code, 0, err)
            welcome, layout = json.loads((out / "report.json").read_text(encoding="utf-8"))["documents"]
            self.assertEqual(welcome["reference"]["kind"], "Pen's export")
            self.assertTrue(layout["reference"]["kind"].startswith("penx's Export"))
            for rep, candidates in [(welcome, ("render", "export", "render-layout")),
                                    (layout, ("render", "render-layout"))]:
                for check in ("html", "layout", "pixels"):
                    self.assertEqual(sorted(rep["checks"][check]), sorted(candidates))
                    for name, result in rep["checks"][check].items():
                        with self.subTest(file=rep["file"], check=check, candidate=name):
                            # Pen outlines the welcome arrow's stroke (roadmap M3); its pixels still agree
                            known = rep is welcome and check == "html"
                            self.assertEqual(result["status"], "differ" if known else "pass", result)
                            if known:
                                self.assertEqual((result["style"], result["markupDiffer"]), (1.0, ["/YKsGt/AmD9T"]))
            self.assertEqual(welcome["checks"]["layout"]["export"]["matched"], 3)
            self.assertFalse(list((out / "pencil-welcome").glob("diff-*.png")))
            self.assertEqual(doc.read_bytes(), before)
            self.assertEqual(sorted(p.name for p in Path(d).iterdir()), ["layout.pen", "pencil-welcome.pen", "report"])


    def test_fills_masks_and_transforms_against_export(self):
        with tempfile.TemporaryDirectory() as d:
            doc, out = Path(d) / "features.pen", Path(d) / "report"
            self.assertEqual(run_cli("fixture", doc, "--case", "features")[0], 0)
            code, _, err = run_cli("report", doc, "-o", out, "--pen-app", SNAPSHOT)
            self.assertEqual(code, 0, err)
            checks = json.loads((out / "report.json").read_text(encoding="utf-8"))["documents"][0]["checks"]
            self.assertEqual((checks["export"]["status"], checks["render-layout"]["status"]), ("pass", "pass"))
            # The layout pass draws Export's picture to the pixel, images included (relative to the document).
            for check in ("layout", "pixels"):
                self.assertEqual(checks[check]["render-layout"]["status"], "pass", checks[check]["render-layout"])
            html = checks["html"]["render-layout"]
            self.assertEqual(html["markup"], 1.0)
            # Export places the page's top-level frames absolutely; render stacks them, as the layout check knows.
            self.assertEqual(sorted(p["property"] for p in html["properties"]), ["left", "position", "top"])
            # Stored geometry: the rotated text in a row, and the nodes after it, sit where the file says, not
            # where the layout puts them.
            stored = checks["layout"]["render"]
            self.assertEqual(sorted(w["key"] for w in stored["worst"] if w["deviation"] > 0.5),
                             ["/transforms/blurred", "/transforms/faded", "/transforms/shadow", "/transforms/turned"])

    def test_fills_masks_and_transforms_against_pens_export(self):
        """Pen 2.0.0's own export of the features fixture (made by driving Pen through its MCP server)."""
        pen = FEATURES / "out" / "features" / "page.html"
        if not pen.is_file():
            self.skipTest(f"missing Pen 2.0.0's export of the features fixture: {pen}")
        with tempfile.TemporaryDirectory() as d:
            doc, out = Path(d) / "features.pen", Path(d) / "report"
            self.assertEqual(run_cli("fixture", doc, "--case", "features")[0], 0)
            code, _, err = run_cli("report", doc, "-o", out, "--pen-exports", FEATURES / "out", "--pen-app", SNAPSHOT)
            self.assertEqual(code, 0, err)
            rep = json.loads((out / "report.json").read_text(encoding="utf-8"))["documents"][0]
            self.assertEqual(rep["reference"]["kind"], "Pen's export")
            for check in ("html", "layout", "pixels"):
                with self.subTest(check=check):
                    # The rotated "회전 Text" sizes its row only with Pen's Hangul fallback (Noto Sans KR, when
                    # installed) and the unrounded line box of Inter.
                    self.assertEqual(rep["checks"][check]["export"]["status"], "pass", rep["checks"][check]["export"])


@unittest.skipUnless(HAS_PLAYWRIGHT, "needs Playwright")
class RenderWithLayout(unittest.TestCase):
    def test_layout_pass_brings_render_closer_to_pen(self):
        original, pen = REFERENCE / "docs" / "pencil-shadcn.pen", REFERENCE / "out" / "pencil-shadcn" / "page.html"
        if not original.is_file() or not pen.is_file():
            self.skipTest(f"missing Pen 2.0.0 reference under {REFERENCE}")
        with tempfile.TemporaryDirectory() as d:
            doc = Path(d) / original.name
            shutil.copy(original, doc)
            before = doc.read_bytes()
            agreement = {}
            for flags in ((), ("--layout",)):
                out = Path(d) / f"out{len(flags)}.html"
                code, text, err = run_cli("render", doc, "--fit", "none", "-o", out, "--json", *flags)
                self.assertEqual(code, 0, err)
                self.assertEqual(json.loads(text)["layout"], "layout pass" if flags else "stored geometry")
                code, text, err = run_cli("compare", "--json", pen, out)
                self.assertEqual(code, 0, err)
                agreement[flags] = json.loads(text)["style"]["agreement"]
            self.assertGreater(agreement[("--layout",)], agreement[()])
            self.assertEqual(doc.read_bytes(), before)
            self.assertEqual(run_cli("render", Path(d) / "none.pen", "--layout")[0], 2)


class LayoutWithFontFolder(unittest.TestCase):
    def test_refused_before_anything_runs(self):
        """The layout pass measures with this machine's fonts; drawing with a folder's would not fit its boxes."""
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "out.html"
            for command in (("render", VALID, "-o", out), ("shot", VALID, "-o", d)):
                code, _, err = run_cli(*command, "--layout", "--font-dir", d)
                self.assertEqual(code, 2)
                self.assertIn("--font-dir cannot be used with --layout", err)
            self.assertEqual(sorted(p.name for p in Path(d).iterdir()), [])



@unittest.skipUnless(HAS_PLAYWRIGHT, "needs Playwright")
class EmptyPageLayout(unittest.TestCase):
    def test_empty_page_is_laid_out_as_nothing(self):
        """Pen skips an empty page's screenshot with a warning; the layout pass has nothing to place."""
        with tempfile.TemporaryDirectory() as d:
            doc, out = Path(d) / "empty.pen", Path(d) / "empty.html"
            doc.write_text(json.dumps({"version": "2.26", "children": [
                {"type": "page", "id": "p", "children": []}]}), encoding="utf-8")
            code, text, err = run_cli("render", doc, "--layout", "--json", "-o", out)
            self.assertEqual(code, 0, err)
            self.assertEqual(json.loads(text)["layout"], "layout pass")
            self.assertTrue(out.is_file())

if __name__ == "__main__":
    unittest.main()
