"""Exercise site verification when authored files cannot be read as UTF-8."""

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
            (site / "index.html").write_text('<a href="missing.png">Missing</a>', encoding="utf-8")
            (site / "sitemap.xml").write_text(
                '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"/>',
                encoding="utf-8",
            )
            (site / "robots.txt").write_bytes(b"User-agent: *\n\xff\n")
            (site / "broken.html").write_bytes(b"<html><body>\xff</body></html>")
            errors = VERIFY.check_site(site)[3]
        for expected in (
            "broken.html: cannot read file",
            "robots.txt: cannot read file",
            "missing local target: missing.png",
        ):
            with self.subTest(expected=expected):
                self.assertTrue(any(expected in error for error in errors), errors)


if __name__ == "__main__":
    unittest.main()
