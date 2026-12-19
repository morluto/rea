"""Check that self-closing HTML structure tags stay open for head parsing."""

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest


ROOT = Path(__file__).resolve().parent.parent


def load_script(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


WEBSITE = load_script("website")
PREPARE = load_script("prepare-website")


class SelfClosingStructureChecks(unittest.TestCase):
    def test_self_closing_head_keeps_metadata_for_sharing(self):
        source = (
            '<!doctype html><html lang="en"><head/><title>Guide</title>'
            '<meta property="og:image" content="https://rea.tools/assets/preview.png">'
            '<meta property="og:url" content="https://rea.tools/guides/demo/">'
            '<meta property="og:title" content="Guide">'
            '<meta property="og:type" content="website"></head>'
            '<body><main><h1>Guide</h1></main></body></html>'
        )
        metadata = WEBSITE.PageMetadata()
        metadata.feed(source)
        self.assertEqual(metadata.titles, ["Guide"])
        self.assertEqual(metadata.properties["og:image"], ["https://rea.tools/assets/preview.png"])
        self.assertEqual(metadata.head_end_offset(source), source.index("</head>"))
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text(source, encoding="utf-8")
            PREPARE.prepare_search_images(site)
            result = page.read_text(encoding="utf-8")
            marker = '<script type="application/ld+json">'
            self.assertEqual(result.count(marker), 1)
            payload = json.loads(result.split(marker, 1)[1].split("</script>", 1)[0])
            self.assertEqual(payload["name"], "Guide")
            self.assertLess(result.index(marker), result.rindex("</head>"))

    def test_metadata_after_an_explicit_head_end_stays_head_metadata(self):
        source = (
            '<!doctype html><html lang="en"><head><title>Guide</title></head>'
            '<meta name="description" content="Late description">'
            '<meta property="og:image" content="https://rea.tools/assets/preview.png">'
            '<meta name="robots" content="noindex"><title>Guide copy</title>'
            '<body><main><h1>Guide</h1></main></body></html>'
        )
        metadata = WEBSITE.PageMetadata()
        metadata.feed(source)
        self.assertEqual(metadata.titles, ["Guide", "Guide copy"])
        self.assertEqual(metadata.descriptions, ["Late description"])
        self.assertEqual(metadata.properties["og:image"], ["https://rea.tools/assets/preview.png"])
        self.assertTrue(metadata.noindex)
        self.assertEqual(metadata.head_end_offset(source), source.index("</head>"))

        for opener in ("<body>", "<noscript></noscript>"):
            with self.subTest(opener=opener):
                body = (
                    '<html lang="en"><head><title>Guide</title></head>'
                    f'{opener}<meta name="description" content="Body description">'
                    '<meta name="robots" content="noindex"><title>Body title</title>'
                    '<main><h1>Guide</h1></main></body></html>'
                )
                metadata = WEBSITE.PageMetadata()
                metadata.feed(body)
                self.assertEqual(metadata.titles, ["Guide"])
                self.assertEqual(metadata.descriptions, [])
                self.assertFalse(metadata.noindex)

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/late/index.html"
            page.parent.mkdir(parents=True)
            source = source.replace(
                '<meta name="description" content="Late description">',
                '<meta name="description" content="Late description">'
                '<meta property="og:url" content="https://rea.tools/guides/late/">'
                '<meta property="og:title" content="Late guide">'
                '<meta property="og:type" content="website">',
            )
            page.write_text(source, encoding="utf-8")
            PREPARE.prepare_search_images(site)
            result = page.read_text(encoding="utf-8")
            marker = '<script type="application/ld+json">'
            self.assertEqual(result.count(marker), 1)
            payload = json.loads(result.split(marker, 1)[1].split("</script>", 1)[0])
            self.assertEqual(payload["url"], "https://rea.tools/guides/late/")
            self.assertEqual(payload["name"], "Late guide")
            self.assertLess(result.index(marker), result.index("</head>"))

    def test_self_closing_body_keeps_the_implicit_document_end(self):
        source = '<html lang="en"><head><title>Guide</title></head><body/><main>Body</main></html>'
        metadata = WEBSITE.PageMetadata()
        metadata.feed(source)
        self.assertEqual(metadata.body_end_offset(source), source.index("</html>"))

    def test_self_closing_foreign_templates_do_not_hide_breadcrumbs(self):
        url = "https://rea.tools/guide/"
        visible = '<p class="breadcrumb"><a href="/">Home</a> / Guide</p>'
        for foreign in ("<svg><template/></svg>", "<math><template/></math>", "<svg><g><template/></g></svg>"):
            with self.subTest(foreign=foreign):
                data = PREPARE.breadcrumb_list(foreign + visible, url)
                self.assertIsNotNone(data)
                self.assertEqual([item["name"] for item in data["itemListElement"]], ["Home", "Guide"])
        hidden = '<svg><foreignObject><template/><p class="breadcrumb"><a href="/old/">Old</a> / Draft</p></template></foreignObject></svg>'
        self.assertIsNone(PREPARE.breadcrumb_list(hidden, url))

    def test_self_closing_breadcrumb_parts_stay_open(self):
        url = "https://rea.tools/guide/"
        trails = (
            '<p class="breadcrumb"/><a href="/">Home</a> / Guide</p>',
            '<p class="breadcrumb"><a href="/"/>Home</a> / Guide</p>',
        )
        expected = [
            {"@type": "ListItem", "position": 1, "name": "Home", "item": "https://rea.tools/"},
            {"@type": "ListItem", "position": 2, "name": "Guide"},
        ]
        for trail in trails:
            with self.subTest(trail=trail):
                data = PREPARE.breadcrumb_list(f"<html><body><main>{trail}</main></body></html>", url)
                self.assertEqual(data["itemListElement"], expected)
        visible = '<p hidden/><p class="breadcrumb"><a href="/">Home</a> / Guide</p>'
        self.assertEqual(PREPARE.breadcrumb_list(visible, url)["itemListElement"], expected)
        hidden = '<nav hidden/><p class="breadcrumb"><a href="/">Home</a> / Guide</p>'
        self.assertIsNone(PREPARE.breadcrumb_list(hidden, url))


if __name__ == "__main__":
    unittest.main()
