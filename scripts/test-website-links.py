"""Exercise how external website links are prepared for transport."""

import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parent.parent


def load_script(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


AUDIT = load_script("audit-website-links")
VERIFY = load_script("verify-website")


class WebsiteLinkTransportChecks(unittest.TestCase):
    def test_international_hosts_are_idna_encoded_only_for_transport(self):
        for value, transport in (
            ("https://例え.テスト/guide?q=café#part", "https://xn--r8jz45g.xn--zckzah/guide?q=caf%C3%A9"),
            ("https://例え.テスト:8443/guide", "https://xn--r8jz45g.xn--zckzah:8443/guide"),
            ("https://faß.test/guide", "https://xn--fa-hia.test/guide"),
        ):
            with self.subTest(value=value), patch.object(AUDIT, "urlopen") as probe:
                reply = probe.return_value.__enter__.return_value
                reply.status = 200
                reply.url = transport
                reports = AUDIT.audit_links({value: {AUDIT.AuthoredReference("guide.md", value)}})
                self.assertEqual(probe.call_args.args[0].full_url, transport)
                self.assertEqual(reports[0]["url"], value)
                self.assertEqual(reports[0]["status"], "ok")


    def test_github_app_pages_are_ui_routes_not_repositories(self):
        for value in (
            "https://github.com/apps/github-actions",
            "https://github.com/apps/dependabot?tab=installations",
        ):
            with self.subTest(value=value), patch.object(
                AUDIT, "github_api", side_effect=AssertionError("Unexpected repository lookup")
            ) as lookup:
                report = AUDIT.probe_url(value)
            lookup.assert_not_called()
            self.assertEqual(report, {
                "status": "unknown",
                "reason": "GitHub UI route; check in a browser",
            })

    def test_repository_urls_keep_the_repository_lookup(self):
        sha = "a" * 40
        for value, endpoint in (
            ("https://github.com/morluto/rea", "repos/morluto/rea"),
            ("https://github.com/admin/example", "repos/admin/example"),
            (
                f"https://raw.githubusercontent.com/example/project/{sha}/README.md",
                f"repos/example/project/contents/README.md?ref={sha}",
            ),
        ):
            with self.subTest(value=value), patch.object(
                AUDIT, "github_api", return_value={}
            ) as lookup:
                self.assertEqual(AUDIT.probe_url(value)["status"], "ok")
            lookup.assert_called_once_with(endpoint)

    def test_normalized_raw_github_host_keeps_the_file_check(self):
        sha = "a" * 40
        value = f"https://ｒａｗ.githubusercontent.com/morluto/rea/{sha}/README.md"
        with (
            patch.object(AUDIT, "github_api", return_value={"type": "file"}) as lookup,
            patch.object(AUDIT, "urlopen", side_effect=AssertionError("Unexpected direct HTTP probe")) as probe,
        ):
            reports = AUDIT.audit_links({value: {AUDIT.AuthoredReference("guide.md", value)}})
        probe.assert_not_called()
        lookup.assert_called_once_with(f"repos/morluto/rea/contents/README.md?ref={sha}")
        self.assertEqual(reports[0]["url"], value)
        self.assertEqual(reports[0]["status"], "ok")


class WebsiteReferenceTemplateChecks(unittest.TestCase):
    def test_inert_template_content_is_not_page_structure(self):
        page = VERIFY.HtmlReferences()
        page.feed(
            '<html lang="en"><head><title>Guide</title></head><body>'
            '<h1>Guide</h1><div id="example"></div>'
            '<template><h1>Example</h1><div id="example" data-copy="ghost"></div>'
            '<img src=""><a href="missing.html">Missing</a></template>'
            '<a href="#example" data-copy="example">Example</a></body></html>'
        )
        self.assertEqual(page.h1_count, 1)
        self.assertEqual(page.ids, {"example"})
        self.assertEqual(page.duplicate_ids, [])
        self.assertEqual(page.copy_targets, ["example"])
        self.assertEqual(page.empty_sources, [])
        self.assertEqual(page.references, ["#example"])


if __name__ == "__main__":
    unittest.main()
