"""Exercise website verification and publication with incomplete authored inputs."""

import importlib.util
from pathlib import Path
import tempfile
import unittest


ROOT = Path(__file__).resolve().parent.parent


def load_script(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


VERIFY = load_script("verify-website")


class WebsiteUnreadableFileChecks(unittest.TestCase):
    def test_unreadable_html_and_robots_keep_other_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_bytes(b"<html><body>\xff</body></html>")
            (site / "guide.html").write_text('<a href="missing.png">Missing</a>', encoding="utf-8")
            (site / "sitemap.xml").write_text(
                '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"/>',
                encoding="utf-8",
            )
            (site / "robots.txt").write_bytes(b"User-agent: *\n\xff\n")
            errors = VERIFY.check_site(site)[3]
        for expected in (
            "index.html: cannot read file",
            "robots.txt: cannot read file",
            "missing local target: missing.png",
        ):
            with self.subTest(expected=expected):
                self.assertTrue(any(expected in error for error in errors), errors)
        self.assertFalse(any("/index.html is missing" in error for error in errors), errors)

    def test_unreadable_authored_html_keeps_other_repository_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            (site / "broken.html").write_bytes(b"<p>\xff</p>")
            (site / "guide.html").write_text(
                '<a href="https://github.com/morluto/rea/blob/main/missing.md">Missing</a>',
                encoding="utf-8",
            )
            errors = VERIFY.check_repository_links(root)
        self.assertEqual(len(errors), 2, errors)
        self.assertIn("website/public/broken.html: cannot read file", errors[0])
        self.assertIn("website/public/guide.html: missing repository target", errors[1])


    def test_unreadable_pages_leave_indexing_and_reciprocity_unknown(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "fr").mkdir()
            (site / "fr/index.html").write_bytes(b"<p>\xff</p>")
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<link rel="alternate" hreflang="en" href="https://rea.tools/">'
                '<link rel="alternate" hreflang="fr" href="https://rea.tools/fr/">'
                '<link rel="alternate" hreflang="de" href="https://rea.tools/de/">'
                '</head><body><h1>Guide</h1></body></html>',
                encoding="utf-8",
            )
            sitemap = site / "sitemap.xml"

            def check(routes):
                sitemap.write_text(
                    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
                    + "".join(f"<url><loc>https://rea.tools/{route}</loc></url>" for route in routes)
                    + "</urlset>",
                    encoding="utf-8",
                )
                errors = VERIFY.check_site(site)[3]
                self.assertTrue(any("fr/index.html: cannot read file" in error for error in errors), errors)
                self.assertFalse(any("nonreciprocal" in error and "/fr/" in error for error in errors), errors)
                self.assertTrue(any("nonreciprocal" in error and "/de/" in error for error in errors), errors)
                return any("sitemap.xml: must contain each indexable page" in error for error in errors)

            for routes, invalid in ((["", "fr/"], False), ([""], False),
                                    (["fr/"], True), (["", "fr/", "fr/"], True), (["", "de/"], True)):
                with self.subTest(routes=routes):
                    self.assertEqual(check(routes), invalid)


    def test_incomplete_sharing_metadata_names_the_page_and_field(self):
        prepare = load_script("prepare-website")
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text(
                '<html lang="en"><head><meta property="og:image" content="preview.png">'
                '<meta property="og:url" content="https://rea.tools/guides/demo/">'
                '<meta property="og:title" content="Guide"></head></html>',
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, r"guides/demo/index.html: incomplete sharing metadata: og:type"):
                prepare.prepare_search_images(site)


if __name__ == "__main__":
    unittest.main()
