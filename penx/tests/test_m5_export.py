"""M5 seven-format export tests: re-open and verify PNG, JPEG, WebP, true vector SVG, PDF, HTML/CSS, and Tailwind."""
from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

from penx import fixture
from penx.export import Exporter, package_assets

from .helpers import run_cli

HAS_PLAYWRIGHT = importlib.util.find_spec("playwright") is not None
HAS_PILLOW = importlib.util.find_spec("PIL") is not None
HAS_FITZ = importlib.util.find_spec("fitz") is not None

SVG_NS = "{http://www.w3.org/2000/svg}"


def _multi_page_doc(img_name: str) -> dict:
    return {
        "version": "2.26",
        "children": [
            {
                "type": "page", "id": "pg1", "name": "Cover",
                "children": [
                    {
                        "type": "frame", "id": "card", "name": "Hero Card",
                        "x": 0, "y": 0, "width": 300, "height": 180,
                        "cornerRadius": 20, "clip": True,
                        "fill": {
                            "type": "gradient", "gradientType": "linear", "rotation": 45,
                            "colors": [{"color": "#2563EB", "position": 0}, {"color": "#7C3AED", "position": 1}],
                        },
                        "effect": {"type": "shadow", "shadowType": "outer", "color": "#00000066",
                                   "offset": {"x": 4, "y": 8}, "blur": 12, "spread": 0, "enabled": True},
                        "children": [
                            {"type": "text", "id": "h1", "name": "Headline", "x": 24, "y": 24, "width": 252, "height": 40,
                             "content": "Page One Title", "fontFamily": "Inter", "fontSize": 24, "fontWeight": "700",
                             "fill": "#FFFFFF"},
                            {"type": "ellipse", "id": "dot", "x": 24, "y": 84, "width": 36, "height": 36,
                             "fill": "#F59E0B", "stroke": "#FFFFFF", "strokeWidth": 2, "strokeAlignment": "inner"},
                            {"type": "path", "id": "vec", "x": 80, "y": 84, "width": 60, "height": 40,
                             "geometry": "M0 20 L30 0 L60 20",
                             "stroke": "#FFFFFF", "strokeWidth": 4, "strokeLinecap": "round", "strokeLinejoin": "round"},
                            {"type": "rectangle", "id": "pic", "x": 160, "y": 80, "width": 64, "height": 64,
                             "cornerRadius": 8,
                             "fill": {"type": "image", "url": img_name, "mode": "cover"}},
                        ],
                    },
                ],
            },
            {
                "type": "page", "id": "pg2", "name": "Mobile",
                "children": [
                    {
                        "type": "frame", "id": "mob", "name": "Mobile Screen",
                        "x": 0, "y": 0, "width": 220, "height": 340,
                        "fill": "#F8FAFC",
                        "children": [
                            {"type": "text", "id": "h2", "x": 16, "y": 20, "width": 188, "height": 32,
                             "content": "Second Page Copy", "fontFamily": "Inter", "fontSize": 18, "fill": "#0F172A"},
                        ],
                    },
                ],
            },
        ],
    }


class VectorSvgExport(unittest.TestCase):
    def test_true_vector_svg_has_zero_foreign_object_and_real_primitives(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "photo.png").write_bytes(fixture.png())
            doc_path = root / "design.pen"
            doc_path.write_text(json.dumps(_multi_page_doc("photo.png")), encoding="utf-8")
            before = doc_path.read_bytes()

            out_dir = root / "svg-out"
            code, out, err = run_cli("export", doc_path, "-f", "svg", "-o", out_dir, "--layer-ids", "--json")
            self.assertEqual(code, 0, err)
            res = json.loads(out)
            self.assertEqual(res["warnings"], [])
            svg_path = Path(res["files"][0])
            svg_text = svg_path.read_text(encoding="utf-8")

            # CRITICAL M5 rule: NEVER count <foreignObject> wrapping as vector SVG
            self.assertNotIn("foreignObject", svg_text)
            self.assertNotIn("foreignobject", svg_text.lower())

            tree = ET.fromstring(svg_text)
            self.assertEqual(tree.tag, f"{SVG_NS}svg")
            tags = {el.tag.replace(SVG_NS, "") for el in tree.iter()}
            for expected in ("defs", "linearGradient", "filter", "feDropShadow", "clipPath",
                             "rect", "ellipse", "path", "text", "tspan", "image"):
                self.assertIn(expected, tags, f"Missing SVG primitive <{expected}> in {sorted(tags)}")

            # Visual bounds expand beyond 300x180 to keep drop shadow unclipped
            self.assertGreater(int(tree.attrib["width"]), 300)
            self.assertGreater(int(tree.attrib["height"]), 180)
            # Embedded image data URI & real text content
            self.assertIn("data:image/png;base64,", svg_text)
            self.assertIn("Page One Title", svg_text)
            # Input file byte-identical
            self.assertEqual(doc_path.read_bytes(), before)

    def test_batch_svg_export_all_pages(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "photo.png").write_bytes(fixture.png())
            doc_path = root / "design.pen"
            doc_path.write_text(json.dumps(_multi_page_doc("photo.png")), encoding="utf-8")
            out_dir = root / "all-svg"
            code, out, err = run_cli("export", doc_path, "-f", "svg", "-o", out_dir, "--all-pages", "--json")
            self.assertEqual(code, 0, err)
            files = [Path(p) for p in json.loads(out)["files"]]
            self.assertEqual(sorted(p.name for p in files), ["pg1.svg", "pg2.svg"])
            self.assertIn("Second Page Copy", (out_dir / "pg2.svg").read_text(encoding="utf-8"))


class HtmlAndAssetPackaging(unittest.TestCase):
    def test_html_css_and_tailwind_with_packaged_assets_and_batch_pages(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "photo.png").write_bytes(fixture.png())
            doc_path = root / "design.pen"
            doc_path.write_text(json.dumps(_multi_page_doc("photo.png")), encoding="utf-8")

            css_out = root / "dist-css" / "index.html"
            code, out, err = run_cli("export", doc_path, "-f", "html-css", "-o", css_out,
                                     "--package-assets", "--layer-ids", "--json")
            self.assertEqual(code, 0, err)
            html = css_out.read_text(encoding="utf-8")
            self.assertIn("assets/photo.png", html)
            self.assertTrue((root / "dist-css" / "assets" / "photo.png").is_file())
            self.assertEqual((root / "dist-css" / "assets" / "photo.png").read_bytes(), fixture.png())

            tw_dir = root / "dist-tw"
            code, out, err = run_cli("export", doc_path, "-f", "html-tailwind", "-o", tw_dir,
                                     "--all-pages", "--package-assets", "--json")
            self.assertEqual(code, 0, err)
            self.assertTrue((tw_dir / "pg1.html").is_file())
            self.assertTrue((tw_dir / "pg2.html").is_file())
            tw_html = (tw_dir / "pg1.html").read_text(encoding="utf-8")
            self.assertIn("@tailwindcss/browser@4", tw_html)
            self.assertIn("assets/photo.png", tw_html)

    def test_package_assets_blocks_unc_network_paths(self):
        with tempfile.TemporaryDirectory() as d:
            html = '<div style="background-image: url(\'\\\\server\\share\\secret.png\')"></div>'
            rewritten, copied = package_assets(html, Path(d), Path(d) / "out")
            self.assertEqual(copied, [])
            self.assertEqual(rewritten, html)


@unittest.skipUnless(HAS_PLAYWRIGHT and HAS_PILLOW, "needs Playwright and Pillow")
class RasterAndPdfReopenVerification(unittest.TestCase):
    def test_png_jpeg_webp_scale_alpha_shadow_bounds_and_quality(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "photo.png").write_bytes(fixture.png())
            doc_path = root / "design.pen"
            doc_path.write_text(json.dumps(_multi_page_doc("photo.png")), encoding="utf-8")

            # 1. PNG at scale 1 and scale 2 — transparent corners & expanded shadow visual bounds
            png1_dir = root / "png1"
            code, out, err = run_cli("export", doc_path, "-f", "png", "-o", png1_dir, "--scale", "1", "--json")
            self.assertEqual(code, 0, err)
            with Image.open(png1_dir / "pg1.png") as im1:
                self.assertEqual(im1.mode, "RGBA")
                w1, h1 = im1.size
                # Shadow extends beyond 300x180 -> unclipped!
                self.assertGreater(w1, 300)
                self.assertGreater(h1, 180)
                # Top-left corner outside shadow/rounded card must be transparent
                self.assertEqual(im1.getpixel((0, 0))[3], 0)

            png2_dir = root / "png2"
            code, out, err = run_cli("export", doc_path, "-f", "png", "-o", png2_dir, "--scale", "2", "--json")
            self.assertEqual(code, 0, err)
            with Image.open(png2_dir / "pg1.png") as im2:
                self.assertEqual(im2.size, (w1 * 2, h1 * 2))

            # 2. JPEG opaque white background & quality effect
            jpg_hi = root / "jpg_hi"
            jpg_lo = root / "jpg_lo"
            self.assertEqual(run_cli("export", doc_path, "-f", "jpeg", "-o", jpg_hi, "--scale", "1", "--quality", "95")[0], 0)
            self.assertEqual(run_cli("export", doc_path, "-f", "jpeg", "-o", jpg_lo, "--scale", "1", "--quality", "20")[0], 0)
            with Image.open(jpg_hi / "pg1.jpeg") as jh:
                self.assertEqual(jh.mode, "RGB")
                self.assertEqual(jh.getpixel((0, 0)), (255, 255, 255))
            self.assertLess((jpg_lo / "pg1.jpeg").stat().st_size, (jpg_hi / "pg1.jpeg").stat().st_size)

            # 3. WebP transparency preserved
            webp_dir = root / "webp"
            self.assertEqual(run_cli("export", doc_path, "-f", "webp", "-o", webp_dir, "--scale", "1", "--quality", "85")[0], 0)
            raw_webp = (webp_dir / "pg1.webp").read_bytes()
            self.assertEqual(raw_webp[:4], b"RIFF")
            self.assertEqual(raw_webp[8:12], b"WEBP")
            with Image.open(webp_dir / "pg1.webp") as wi:
                self.assertEqual(wi.size, (w1, h1))
                self.assertEqual(wi.convert("RGBA").getpixel((0, 0))[3], 0)

    @unittest.skipUnless(HAS_FITZ, "needs PyMuPDF (fitz) to inspect exported PDF pages and text")
    def test_multipage_pdf_reopened_with_pymupdf(self):
        import fitz

        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "photo.png").write_bytes(fixture.png())
            doc_path = root / "design.pen"
            doc_path.write_text(json.dumps(_multi_page_doc("photo.png")), encoding="utf-8")

            pdf_dir = root / "pdf"
            code, out, err = run_cli("export", doc_path, "-f", "pdf", "-o", pdf_dir, "--all-pages", "--json")
            self.assertEqual(code, 0, err)
            pdf_file = pdf_dir / "export.pdf"
            self.assertTrue(pdf_file.is_file())

            with fitz.open(pdf_file) as pdf:
                self.assertEqual(len(pdf), 2)
                p1, p2 = pdf[0], pdf[1]
                self.assertAlmostEqual(p1.rect.width, 300, delta=2)
                self.assertAlmostEqual(p1.rect.height, 180, delta=2)
                self.assertAlmostEqual(p2.rect.width, 220, delta=2)
                self.assertAlmostEqual(p2.rect.height, 340, delta=2)
                self.assertIn("Page One Title", p1.get_text())
                self.assertIn("Second Page Copy", p2.get_text())


if __name__ == "__main__":
    unittest.main()
