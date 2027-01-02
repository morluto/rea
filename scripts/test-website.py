"""Exercise automatic route discovery and mistakes that break search metadata."""

import contextlib
from html import unescape
import importlib.util
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from textwrap import dedent
from threading import Thread
import unittest
from unittest.mock import patch
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.parse import parse_qsl, quote, urljoin, urlsplit
from urllib.request import build_opener, ProxyHandler, urlopen
import xml.etree.ElementTree as ET

import polib
import website_i18n
from website_i18n import FALLBACK_NOTICE, SUGGESTION_DISMISS, SUGGESTION_OFFER, Document, language_markup, required_messages, build_translations, checked_catalog, extract_catalogs, languages, prose_units, reading_pages, read_runtime


ROOT = Path(__file__).resolve().parent.parent


def load_script(name):
    """Load a repository script without executing its command-line entrypoint."""
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PREPARE = load_script("prepare-website")
VERIFY = load_script("verify-website")
WEBSITE = load_script("website")
AUDIT = load_script("audit-website-links")


def audit_fixture_url(url):
    report, = AUDIT.audit_links({url: {AUDIT.AuthoredReference("fixture.html", url)}})
    return report


@contextlib.contextmanager
def website_project(*directories):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        for name in directories:
            shutil.copytree(ROOT / "website" / name, root / "website" / name)
        yield root


class WebsiteLinkAuditChecks(unittest.TestCase):
    """Check GitHub transport and URL classification without live network access."""

    def test_github_json_is_decoded_as_utf8_under_a_legacy_locale(self):
        program = dedent('''\
            import importlib.util
            import json
            from pathlib import Path
            import subprocess
            import sys
            from unittest.mock import patch

            scripts = Path(sys.argv[1])
            sys.path.insert(0, str(scripts))
            spec = importlib.util.spec_from_file_location("audit", scripts / "audit-website-links.py")
            audit = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(audit)
            payload = json.dumps({"title": "Release \\u2603"}, ensure_ascii=False).encode("utf-8")
            run = subprocess.run

            def gh(command, **options):
                assert command == ["gh", "api", "repos/example/project"]
                return run([sys.executable, "-c", "import sys; sys.stdout.buffer.write(" + repr(payload) + ")"], **options)

            with patch("locale.getencoding", return_value="cp936"), patch.object(audit.subprocess, "run", side_effect=gh):
                print(json.dumps(audit.github_api("repos/example/project")))
        ''')
        result = subprocess.run(
            [sys.executable, "-X", "utf8=0", "-c", program, str(ROOT / "scripts")],
            capture_output=True, encoding="utf-8", timeout=20,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"title": "Release \u2603"})

    def test_raw_and_browser_links_resolve_the_same_ref_and_encoded_path(self):
        references = {
            "repos/example/project/git/matching-refs/heads/topic": [
                {"ref": "refs/heads/topic"},
                {"ref": "refs/heads/topic/nested"},
                {"ref": "refs/heads/topic/nestedness"},
            ],
            "repos/example/project/git/matching-refs/tags/topic": [
                {"ref": "refs/tags/topic/nested/v1"},
            ],
            "repos/example/project/git/matching-refs/heads/topic%2Fnested": [
                {"ref": "refs/heads/topic/nested"},
                {"ref": "refs/heads/topic/nestedness"},
            ],
            "repos/example/project/git/matching-refs/tags/topic%2Fnested": [
                {"ref": "refs/tags/topic/nested/v1"},
            ],
        }
        cases = (
            ("topic/nested/guide%20%23%3F.md", "guide%20%23%3F.md", "topic%2Fnested"),
            ("topic/nested/v1/README.md", "README.md", "topic%2Fnested%2Fv1"),
            ("topic%2Fnested/README.md", "README.md", "topic%2Fnested"),
            ("refs/heads/topic/nested/v1/README.md", "v1/README.md", "refs%2Fheads%2Ftopic%2Fnested"),
            ("refs/tags/topic/nested/v1/README.md", "README.md", "refs%2Ftags%2Ftopic%2Fnested%2Fv1"),
        )
        for suffix, path, ref in cases:
            endpoint = f"repos/example/project/contents/{path}?ref={ref}"
            for base, contents in (
                ("https://raw.githubusercontent.com/example/project/", {"type": "file"}),
                ("https://github.com/example/project/blob/", {"type": "file"}),
                ("https://github.com/example/project/tree/", {"type": "dir", "entries": []}),
            ):
                responses = {**references, endpoint: contents}
                with self.subTest(url=base + suffix), patch.object(AUDIT, "github_api", side_effect=responses.__getitem__):
                    report = audit_fixture_url(base + suffix)
                    self.assertEqual(report["status"], "ok")
                    self.assertEqual(report["endpoint"], endpoint)

    def test_incomplete_ref_inventory_does_not_guess_a_shorter_branch(self):
        url = "https://github.com/example/project/blob/topic/next/file.md"
        for inventory in (None, {}, [{"ref": "refs/heads/topic"}, {}], [{"ref": None}], [None]):
            with self.subTest(inventory=inventory), patch.object(AUDIT, "github_api", return_value=inventory) as api:
                report = audit_fixture_url(url)
                self.assertEqual(report["status"], "unknown")
                self.assertEqual(api.call_count, 1)

    def test_repeated_link_checks_do_not_mutate_cached_github_refs(self):
        heads = [{"ref": "refs/heads/topic"}]
        tags = [{"ref": "refs/tags/topic/nested"}]
        ref_endpoint = "repos/example/project/git/matching-refs/"
        responses = {
            ref_endpoint + "heads/topic": heads,
            ref_endpoint + "tags/topic": tags,
        }
        with patch.object(AUDIT, "github_api", side_effect=responses.__getitem__):
            for file in ("README.md", "guide.md", "examples/a.md"):
                url = urlsplit(f"https://github.com/example/project/blob/topic/nested/{file}")
                self.assertEqual(
                    AUDIT.github_target(url).endpoint,
                    f"repos/example/project/contents/{file}?ref=topic%2Fnested",
                )
        self.assertEqual(heads, [{"ref": "refs/heads/topic"}])
        self.assertEqual(tags, [{"ref": "refs/tags/topic/nested"}])

    def test_repeated_audits_refresh_the_latest_release_inventory(self):
        url = "https://github.com/example/repeated/releases/latest/download/tool.zip"
        links = {url: {AUDIT.AuthoredReference("guide.md", url)}}
        uploaded = {"name": "tool.zip", "state": "uploaded"}
        responses = [
            subprocess.CompletedProcess([], 0, stdout=json.dumps({"assets": assets}))
            for assets in ([uploaded], [])
        ]
        self.addCleanup(AUDIT.github_api.cache_clear)
        with patch.object(AUDIT.subprocess, "run", side_effect=responses) as gh:
            first, = AUDIT.audit_links(links)
            second, = AUDIT.audit_links(links)
        self.assertEqual(first["status"], "ok")
        self.assertEqual(second["status"], "broken")
        self.assertEqual(gh.call_count, 2)

    def test_release_asset_audit_requires_a_complete_negative_result(self):
        url = "https://github.com/example/project/releases/latest/download/pkg.zip"
        for data, status in [
            ({}, "unknown"), ({"assets": None}, "unknown"), ({"assets": [{}]}, "unknown"),
            ({"assets": [None, {"name": "pkg.zip", "state": "uploaded"}]}, "ok"),
            ({"assets": []}, "broken"),
        ]:
            with self.subTest(data=data), patch.object(AUDIT, "github_api", return_value=data):
                self.assertEqual(audit_fixture_url(url)["status"], status)

    def test_github_draft_release_pages_are_not_public_links(self):
        base = "https://github.com/example/project/"
        for route in ("releases/tag/v1", "releases/latest"):
            for draft, status in ((True, "broken"), (False, "ok")):
                with self.subTest(route=route, draft=draft), patch.object(
                    AUDIT, "github_api", return_value={"draft": draft}
                ):
                    self.assertEqual(audit_fixture_url(base + route)["status"], status)
        with patch.object(AUDIT, "github_api", return_value={"draft": True}):
            self.assertEqual(audit_fixture_url(base + "pull/42")["status"], "ok")

    def test_uploaded_asset_in_a_draft_is_not_a_public_download(self):
        url = "https://github.com/example/project/releases/download/v1/tool.zip"
        release = {"draft": True, "assets": [{"name": "tool.zip", "state": "uploaded"}]}
        with patch.object(AUDIT, "github_api", return_value=release):
            report = audit_fixture_url(url)
        self.assertEqual(report["status"], "broken")
        self.assertIn("draft", report["reason"])

    def test_release_download_requires_an_uploaded_match(self):
        uploaded = {"name": "pkg.zip", "state": "uploaded"}
        pending = {"name": "pkg.zip", "state": "starter"}
        for route in ("latest/download", "download/v1"):
            url = f"https://github.com/example/project/releases/{route}/pkg.zip"
            for assets, status in [
                ([pending, {"name": "other.zip", "state": "uploaded"}], "unknown"),
                ([{"name": "pkg.zip"}], "unknown"),
                ([pending, uploaded], "ok"),
            ]:
                with self.subTest(route=route, assets=assets), patch.object(
                    AUDIT, "github_api", return_value={"assets": assets},
                ):
                    self.assertEqual(audit_fixture_url(url)["status"], status)

    def test_latest_download_requires_one_asset_name(self):
        with patch.object(AUDIT, "github_api") as api:
            report = audit_fixture_url("https://github.com/example/project/releases/latest/download/dist/tool.zip")
            self.assertEqual(report["status"], "broken")
            api.assert_not_called()

    def test_release_routes_check_the_requested_tag_and_asset(self):
        cases = (
            ('tag/series/v1', 'tags/series%2Fv1', 'ok'),
            ('download/series/v1/tool%20kit.zip', 'tags/series%2Fv1', 'ok'),
            ('download/series%2Fv1/absent.zip', 'tags/series%2Fv1', 'broken'),
            ('latest', 'latest', 'ok'),
            ('latest/download/tool%20kit.zip', 'latest', 'ok'),
            ('latest/download/absent.zip', 'latest', 'broken'),
            ('latest/%64ownload/absent.zip', 'latest', 'broken'),
            ('%64ownload/series/v1/absent.zip', 'tags/series%2Fv1', 'broken'),
            ('latest/%64ownload/tool%20kit.zip', 'latest', 'ok'),
        )
        release = {"assets": [{"name": "tool kit.zip", "state": "uploaded"}]}
        for route, endpoint, status in cases:
            with self.subTest(route=route), patch.object(AUDIT, "github_api", return_value=release) as request:
                url = 'https://github.com/example/project/releases/' + route
                report = audit_fixture_url(url)
                self.assertEqual(report['status'], status)
                request.assert_called_once_with('repos/example/project/releases/' + endpoint)

    def test_plain_refs_and_pinned_commits_keep_their_contents_target(self):
        for ref in ("main", "a" * 40):
            responses = {
                "repos/example/project/git/matching-refs/heads/main": [{"ref": "refs/heads/main"}],
                "repos/example/project/git/matching-refs/tags/main": [],
                f"repos/example/project/contents/README.md?ref={ref}": {"type": "file", "name": "README.md"},
            }
            for base in ("https://raw.githubusercontent.com/example/project/", "https://github.com/example/project/blob/"):
                with self.subTest(ref=ref, base=base), patch.object(AUDIT, "github_api", side_effect=responses.__getitem__):
                    report = audit_fixture_url(base + ref + "/README.md")
                    self.assertEqual(report["status"], "ok")
                    self.assertEqual(report["endpoint"], f"repos/example/project/contents/README.md?ref={ref}")

    def test_raw_github_urls_distinguish_repository_files_from_other_routes(self):
        ref = "a" * 40
        responses = {
            f"repos/example/project/contents/scripts?ref={ref}": [{"name": "tool.py", "type": "file"}],
            f"repos/example/project/contents/vendor/library?ref={ref}": {
                "type": "file", "submodule_git_url": "https://github.com/example/library.git",
            },
            f"repos/example/project/contents/vendor/typed-library?ref={ref}": {"type": "submodule"},
            "repos/example/project/git/matching-refs/heads/releases": [{"ref": "refs/heads/releases"}],
            "repos/example/project/git/matching-refs/tags/releases": [],
            "repos/example/project/contents/download/packages/tool.zip?ref=releases": {"type": "file"},
            "repos/example/project/releases/tags/v1": {"assets": [{"name": "tool.zip", "state": "uploaded"}]},
        }
        cases = (
            (f"https://raw.githubusercontent.com/example/project/{ref}/scripts", "broken"),
            (f"https://github.com/example/project/tree/{ref}/scripts", "ok"),
            ("https://raw.githubusercontent.com/example/project/releases/download/packages/tool.zip", "ok"),
            ("https://github.com/example/project/releases/download/v1/tool.zip", "ok"),
            ("https://github.com/example/project/releases/download/v1/missing.zip", "broken"),
            ("https://raw.githubusercontent.com/example/project", "broken"),
        )
        with patch.object(AUDIT, "github_api", side_effect=responses.__getitem__):
            for url, expected in cases:
                with self.subTest(url=url):
                    self.assertEqual(audit_fixture_url(url)["status"], expected)
            source_routes = (
                (f"https://github.com/example/project/blob/{ref}/", "GitHub blob URL"),
                (f"https://github.com/example/project/tree/{ref}/", "GitHub tree URL"),
                (f"https://github.com/example/project/raw/{ref}/", "Raw GitHub URL"),
                (f"https://raw.githubusercontent.com/example/project/{ref}/", "Raw GitHub URL"),
            )
            for prefix, label in source_routes:
                for name in ("library", "typed-library"):
                    url = prefix + "vendor/" + name
                    with self.subTest(url=url):
                        report = audit_fixture_url(url)
                        self.assertEqual(report["status"], "broken")
                        self.assertEqual(report["reason"], f"{label} points to a submodule")


    def test_audit_closes_http_error_responses(self):
        url = "https://example.org/guide"
        for code, expected in ((404, "broken"), (429, "unknown")):
            with self.subTest(code=code):
                body = io.BytesIO(b"unavailable")
                error = HTTPError(url, code, "Unavailable", {}, body)
                with patch.object(AUDIT, "urlopen", side_effect=error):
                    report = AUDIT.probe_url(url)
                self.assertEqual(report["status"], expected)
                self.assertTrue(body.closed)
        error = HTTPError(url, 410, "Gone", {}, None)
        with patch.object(AUDIT, "urlopen", side_effect=error), patch.object(error, "close", side_effect=OSError("I/O")):
            report = AUDIT.probe_url(url)
        self.assertEqual(report["status"], "broken")
        self.assertIn("410", report["reason"])
        self.assertIn("cannot close response: I/O", report["reason"])

    def test_protocol_failures_leave_other_audit_results_available(self):
        from http.client import BadStatusLine, LineTooLong

        urls = ["https://example.org/" + name for name in ("bad", "long", "missing")]
        failures = [BadStatusLine("invalid"), LineTooLong("header"),
                    HTTPError(urls[-1], 404, "Not Found", {}, None)]
        errors_by_url = dict(zip(urls, failures, strict=True))

        def fail(request, **_options):
            raise errors_by_url[request.full_url]

        links = {url: {AUDIT.AuthoredReference("guide.md", url)} for url in urls}
        with patch.object(AUDIT, "urlopen", side_effect=fail):
            reports = AUDIT.audit_links(links)
        self.assertEqual([report["status"] for report in reports], ["unknown", "unknown", "broken"])
        self.assertEqual([report["url"] for report in reports], urls)

    def test_fragments_share_one_probe_and_keep_distinct_provenance(self):
        base = "https://example.org/guide"
        links = {
            base + "#first": {AUDIT.AuthoredReference("one.md", "//example.org/guide#first")},
            base + "?v=2": {AUDIT.AuthoredReference("two.md", base + "?v=2")},
            base + "#last": {AUDIT.AuthoredReference("three.md", base + "#last")},
        }
        def missing(request, **options):
            raise HTTPError(request.full_url, 404, "Missing", {}, None)

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "report.json"
            with (
                patch.object(AUDIT, "urlopen", side_effect=missing) as probe,
                patch.object(AUDIT, "external_links", return_value=AUDIT.ExternalLinkDiscovery(links, [])),
                patch.object(sys, "argv", ["audit", "--report", str(path)]),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                self.assertEqual(AUDIT.main(), 1)
            reports = json.loads(path.read_text())
        self.assertCountEqual([call.args[0].full_url for call in probe.call_args_list], [base, base + "?v=2"])
        self.assertEqual([report["url"] for report in reports], list(links))
        self.assertEqual([report["sources"] for report in reports], [["one.md"], ["two.md"], ["three.md"]])
        self.assertEqual([report["status"] for report in reports], ["broken"] * 3)
        self.assertEqual(reports[0]["authored_references"][0]["url"], "//example.org/guide#first")
        self.assertNotIn("authored_references", reports[-1])

    def test_link_report_stays_out_of_the_served_preview(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            preview = root / "website/_site"
            preview.mkdir(parents=True)
            page = preview / "index.html"
            page.write_text("previous")
            for path in (page, preview / "report.json"):
                with (
                    patch.object(AUDIT, "__file__", str(root / "scripts/audit-website-links.py")),
                    patch.object(sys, "argv", ["audit", "--report", str(path)]),
                    patch.object(AUDIT, "external_links", return_value=AUDIT.ExternalLinkDiscovery({}, [])) as discover,
                    contextlib.redirect_stderr(io.StringIO()),
                    self.assertRaises(SystemExit) as caught,
                ):
                    AUDIT.main()
                self.assertEqual(caught.exception.code, 2)
                discover.assert_not_called()
            self.assertEqual(page.read_text(), "previous")
            self.assertFalse((preview / "report.json").exists())

    def test_link_report_protects_resolved_site_directories_before_discovery(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website").mkdir()
            for name in ("public", "_site"):
                actual = root / name
                actual.mkdir()
                alias = root / "website" / name
                alias.symlink_to(actual, target_is_directory=True)
                target = actual / "guide-search.json"
                target.write_text("original")
                for path in (target, alias / target.name):
                    with (
                        self.subTest(path=path),
                        patch.object(AUDIT, "__file__", str(root / "scripts/audit-website-links.py")),
                        patch.object(sys, "argv", ["audit", "--report", str(path)]),
                        patch.object(AUDIT, "external_links", return_value=AUDIT.ExternalLinkDiscovery({}, [])) as discover,
                        contextlib.redirect_stderr(io.StringIO()),
                        self.assertRaises(SystemExit),
                    ):
                        AUDIT.main()
                    discover.assert_not_called()
                    self.assertEqual(target.read_text(), "original")

    def test_link_report_cannot_replace_publication_inputs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("locales/languages.json", "locales/fr/messages.po", "templates/page.html",
                         "artwork/rea-social-preview.png"):
                target = root / "website" / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(b"original")
                with (
                    patch.object(AUDIT, "__file__", str(root / "scripts/audit-website-links.py")),
                    patch.object(sys, "argv", ["audit", "--report", str(target)]),
                    patch.object(AUDIT, "external_links", return_value=AUDIT.ExternalLinkDiscovery({}, [])) as discover,
                    contextlib.redirect_stderr(io.StringIO()),
                    self.assertRaises(SystemExit) as caught,
                ):
                    AUDIT.main()
                self.assertEqual(caught.exception.code, 2)
                discover.assert_not_called()
                self.assertEqual(target.read_bytes(), b"original")

    def test_link_report_preserves_authored_markdown_and_symlink_targets(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            guide = root / "website/guide.MD"
            guide.parent.mkdir()
            guide.write_bytes(b"# Guide")
            target = root / "other.json"
            target.write_bytes(b"original")
            alias = root / "report.json"
            alias.symlink_to(target)
            (guide.parent / "linked.md").symlink_to(target)
            for path in (guide, alias, target):
                with (
                    patch.object(AUDIT, "__file__", str(root / "scripts/audit-website-links.py")),
                    patch.object(sys, "argv", ["audit", "--report", str(path)]),
                    patch.object(AUDIT, "external_links", return_value=AUDIT.ExternalLinkDiscovery({}, [])) as discover,
                    contextlib.redirect_stderr(io.StringIO()),
                    self.assertRaises(SystemExit) as caught,
                ):
                    AUDIT.main()
                self.assertEqual(caught.exception.code, 2)
                discover.assert_not_called()
            self.assertEqual(guide.read_bytes(), b"# Guide")
            self.assertTrue(alias.is_symlink())
            self.assertEqual(target.read_bytes(), b"original")

    def test_malformed_external_links_do_not_hide_other_audit_results(self):
        invalid = (
            "https://[::1/guide",
            "https://github.com:bad/example/project",
            "https:///no-host",
            "http://bad host.invalid/guide",
            "http://example.invalid/not escaped",
        )
        valid = "https://github.com/example/project"
        html = "website/public/index.html"
        markdown = "website/guide.md"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / html
            page.parent.mkdir(parents=True)
            page.write_text("".join(f'<a href="{url}">Link</a>' for url in (*invalid, valid, "https://rea.tools/")))
            (root / markdown).write_text(f"[Guide]({invalid[0]})")
            opener = build_opener(ProxyHandler({}))
            with (
                patch.object(AUDIT, "github_api", return_value={"name": "project"}) as probe,
                patch.object(AUDIT, "urlopen", opener.open),
            ):
                reports = {report["url"]: report for report in AUDIT.audit_links(AUDIT.external_links(root).links)}

        probe.assert_called_once_with("repos/example/project")
        self.assertEqual(set(reports), {*invalid, valid})
        self.assertEqual(reports[valid]["status"], "ok")
        for index, url in enumerate(invalid):
            with self.subTest(url=url):
                self.assertEqual(reports[url]["status"], "broken")
                self.assertEqual(reports[url]["sources"], sorted([html, markdown] if index == 0 else [html]))
                self.assertIn("Invalid URL", reports[url]["reason"])

    def test_international_paths_are_encoded_only_for_transport(self):
        for query, encoded in (("?q=café&v=1", "?q=caf%C3%A9&v=1"), ("?", "?")):
            with self.subTest(query=query):
                value = f"https://example.org/指南/a%20b{query}#章节"
                with patch.object(AUDIT, "urlopen") as probe:
                    reply = probe.return_value.__enter__.return_value
                    reply.status = 200
                    reply.url = "https://example.org/final"
                    reports = AUDIT.audit_links({value: {AUDIT.AuthoredReference("guide.md", value)}})
                self.assertEqual(probe.call_args.args[0].selector, f"/%E6%8C%87%E5%8D%97/a%20b{encoded}")
                self.assertEqual(reports[0]["url"], value)
                self.assertEqual(reports[0]["status"], "ok")

    def test_network_paths_use_the_published_site_scheme(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            public = root / "website/public"
            public.mkdir(parents=True)
            relative = "//cdn.example.org/icon.png"
            target = "https:" + relative
            (public / "index.html").write_text(
                f'<img src="{relative}"><img src="{target}"><a href="/local">'
            )
            (root / "website/doc.md").write_text(f"[icon]({target})")
            links = AUDIT.external_links(root).links
            self.assertEqual(set(links), {target})
            with patch.object(AUDIT, "urlopen") as request:
                response = request.return_value.__enter__.return_value
                response.status = 200
                response.url = target
                report, = AUDIT.audit_links(links)
            self.assertEqual(request.call_count, 1)
            self.assertEqual(request.call_args.args[0].full_url, target)
            self.assertEqual(report["url"], target)
            self.assertEqual(report["sources"], ["website/doc.md", "website/public/index.html"])
            self.assertEqual(report["authored_references"], [
                {"source": "website/doc.md", "url": target},
                {"source": "website/public/index.html", "url": relative},
                {"source": "website/public/index.html", "url": target},
            ])

    def test_mixed_case_assets_reach_both_link_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            (site / "theme.CsS").write_text(
                'a { background: url(missing.png), url(https://example.org/bg.png) }'
            )
            (site / "icon.SVG").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg"><image href="absent.png"/>'
                '<image href="https://example.org/icon.png"/></svg>'
            )
            self.assertCountEqual(AUDIT.external_links(root).links, [
                "https://example.org/bg.png", "https://example.org/icon.png",
            ])
            errors = VERIFY.check_site(site)[3]
            self.assertIn("theme.CsS: missing local target: missing.png", errors)
            self.assertIn("icon.SVG: missing local target: absent.png", errors)

    def test_markdown_destinations_reach_both_link_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website").mkdir()
            (root / "docs").mkdir()
            (root / "docs/releases(v1).md").write_text("# Release notes\n")
            source = root / "website/guide.md"
            source.write_text(dedent('''\
                [Release](../docs/releases(v1).md#release-notes)
                [Upstream][ref]
                [Malformed](https:/missing-authority)
                [IPv6](https://[::1/guide)
                <https://example.invalid/docs(1)>
                <img src="HTTPS://example.invalid/figure(1).png">

                `[Code example](https://example.invalid/ignore-inline)`

                ```md
                [Code example](../missing.md)
                [Code example](https://example.invalid/ignore-fenced)
                ```

                [ref]: HTTPS://example.invalid/release(v1)
            '''))
            self.assertCountEqual(AUDIT.external_links(root).links, [
                "HTTPS://example.invalid/release(v1)", "https:/missing-authority",
                "https://[::1/guide", "https://example.invalid/docs(1)",
                "HTTPS://example.invalid/figure(1).png",
            ])
            errors = VERIFY.check_repository_links(root)
            self.assertEqual(len(errors), 2)
            for malformed in ("https:/missing-authority", "https://[::1/guide"):
                self.assertTrue(any(f"website/guide.md: invalid URL '{malformed}'" in error for error in errors))

    def test_missing_contents_and_unavailable_github_probes_remain_distinct(self):
        cases = (
            (ValueError("gh: Not Found (HTTP 404)"), "broken"),
            (ValueError("gh: Gone (HTTP 410)"), "broken"),
            (ValueError("gh: Too Many Requests (HTTP 429)"), "unknown"),
            (ValueError("gh: Forbidden (HTTP 403)"), "unknown"),
            (subprocess.TimeoutExpired(["gh", "api"], 20), "unknown"),
        )
        for failure, status in cases:
            for base in ("https://raw.githubusercontent.com/example/project/", "https://github.com/example/project/blob/"):
                with self.subTest(failure=str(failure), base=base), patch.object(AUDIT, "github_api", side_effect=failure):
                    report = audit_fixture_url(base + "a" * 40 + "/missing.md")
                    self.assertEqual(report["status"], status)
                    self.assertEqual(report["reason"], str(failure))


class WebsiteSearchChecks(unittest.TestCase):
    """Use authored pages and temporary fixtures to check the publishing boundary."""

    def test_head_start_is_implied_by_metadata_before_body(self):
        head = (
            '<title>Guide</title>'
            '<meta property="og:image" content="https://rea.tools/assets/preview.png">'
            '<meta property="og:url" content="https://rea.tools/guides/demo/">'
            '<meta property="og:title" content="Guide">'
            '<meta property="og:type" content="website">'
        )
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            source = (
                '<!doctype html><html lang="en">' + head
                + '<body><main><h1>Guide</h1></main></body></html>'
            )
            page.write_text(source, encoding="utf-8")
            metadata = WEBSITE.PageMetadata()
            metadata.feed(source)
            self.assertEqual(metadata.titles, ["Guide"])
            self.assertEqual(metadata.head_end_offset(source), source.index("<body>"))

            PREPARE.prepare_search_images(site)
            result = page.read_text(encoding="utf-8")
            before_body, marker, script = result.partition("<body>")
            self.assertTrue(marker)
            _, marker, script = before_body.partition('<script type="application/ld+json">')
            self.assertTrue(marker)
            payload = json.loads(script.split("</script>", 1)[0])
            self.assertEqual(payload["@type"], "WebPage")
            self.assertEqual(payload["inLanguage"], "en")
            self.assertEqual(payload["name"], "Guide")

            body_only = '<!doctype html><html lang="en"><body><meta property="og:title" content="Body"></body></html>'
            metadata = WEBSITE.PageMetadata()
            metadata.feed(body_only)
            self.assertIsNone(metadata.head_end_offset(body_only))

    def test_body_text_closes_an_implied_head(self):
        head = (
            '<title>Guide</title><style>body{margin:0}</style>'
            '<script>window.guide = true;</script>'
            '<meta property="og:image" content="https://rea.tools/assets/preview.png">'
            '<meta property="og:url" content="https://rea.tools/guides/demo/">'
            '<meta property="og:title" content="Guide">'
            '<meta property="og:type" content="website">'
        )
        source = (
            '<html lang="en">' + head + 'Visible body'
            '<meta property="og:title" content="Body title">'
            '<meta name="robots" content="noindex">'
            '<main><h1>Guide</h1></main></html>'
        )
        metadata = WEBSITE.PageMetadata()
        metadata.feed(source)
        self.assertEqual(metadata.head_end_offset(source), source.index('Visible body'))
        self.assertEqual(metadata.properties['og:title'], ['Guide'])
        self.assertFalse(metadata.noindex)

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text(source, encoding="utf-8")
            PREPARE.prepare_search_images(site)
            result = page.read_text(encoding="utf-8")
            before_body, marker, _ = result.partition("Visible body")
            self.assertTrue(marker)
            _, marker, script = before_body.partition('<script type="application/ld+json">')
            self.assertTrue(marker)
            payload = json.loads(script.split("</script>", 1)[0])
            self.assertEqual(payload["name"], "Guide")

    def test_self_closing_title_and_script_keep_their_browser_content(self):
        head = (
            '<meta property="og:image" content="https://rea.tools/assets/preview.png">'
            '<meta property="og:url" content="https://rea.tools/guides/demo/">'
            '<meta property="og:title" content="Guide">'
            '<meta property="og:type" content="website">'
            '<meta property="og:description" content="Demo guide">'
            '<meta name="description" content="Demo guide">'
        )
        title = '<title/>Guide</title>'
        script = '<script/>window.example = "</head>";</script>'
        for opening in (title, script + title):
            with self.subTest(opening=opening):
                source = (
                    '<!doctype html><html lang="en"><head>' + opening + head
                    + '</head><body><main><h1>Guide</h1></main></body></html>'
                )
                metadata = WEBSITE.PageMetadata()
                metadata.feed(source)
                self.assertEqual(metadata.titles, ["Guide"])
                self.assertEqual(metadata.descriptions, ["Demo guide"])
                self.assertEqual(metadata.head_end_offset(source), source.rindex("</head>"))
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            source = (
                '<!doctype html><html lang="en"><head>' + script + title + head
                + '</head><body><main><h1>Guide</h1></main></body></html>'
            )
            page.write_text(source, encoding="utf-8")
            PREPARE.prepare_search_images(site)
            result = page.read_text(encoding="utf-8")
            marker = '<script type="application/ld+json">'
            self.assertIn(script, result)
            self.assertEqual(result.count(marker), 1)
            self.assertLess(result.index(marker), result.rindex("</head>"))
            payload = json.loads(result.split(marker, 1)[1].split("</script>", 1)[0])
            self.assertEqual(payload["name"], "Guide")
            self.assertEqual(payload["inLanguage"], "en")

    def test_a_self_closing_svg_title_in_a_template_keeps_head_metadata(self):
        source = ('<head><template><svg><title/></svg></template>'
                  '<title>Guide</title><meta name="description" content="Demo">'
                  '</head><body>Page text</body>')
        metadata = WEBSITE.PageMetadata()
        metadata.feed(source)
        self.assertEqual(metadata.titles, ["Guide"])
        self.assertEqual(metadata.descriptions, ["Demo"])
        self.assertEqual(metadata.head_end_offset(source), source.index("</head>"))

    def test_an_html_script_inside_a_template_keeps_head_metadata(self):
        script = '<script/>const label = "</template>";</script>'
        for body in (
            script,
            '<svg><foreignObject>' + script + '</foreignObject></svg>',
            '<math><annotation-xml encoding="text/html">' + script + '</annotation-xml></math>',
            '<svg><p>HTML resumes here</p>' + script,
            '<svg><template/></svg>' + script,
            '<template/>' + script + '</template>',
        ):
            with self.subTest(body=body):
                source = ('<head><template>' + body + '</template>'
                          '<title>Guide</title><meta name="description" content="Demo">'
                          '</head><body>Page text</body>')
                metadata = WEBSITE.PageMetadata()
                metadata.feed(source)
                self.assertEqual(metadata.titles, ["Guide"])
                self.assertEqual(metadata.descriptions, ["Demo"])
                self.assertEqual(metadata.head_end_offset(source), source.index("</head>"))

    def test_an_svg_followed_by_html_keeps_the_body_end_offset(self):
        source = ('<html><head><title>Guide</title></head><body>'
                  '<svg><p>Visible body</p></body></html>')
        metadata = WEBSITE.PageMetadata()
        metadata.feed(source)
        self.assertEqual(metadata.body_end_offset(source), source.index("</body>"))

    def test_leading_utf8_mark_preserves_explicit_and_implied_head_offsets(self):
        for opening, boundary in (("<head>", "</head>"), ("", "<body>")):
            with self.subTest(opening=opening):
                closing = "</head>" if opening else ""
                source = (
                    "\ufeff<!doctype html><html>" + opening + "<title>Guide</title>"
                    + closing + "<body><p>Visible body</p></body></html>"
                )
                metadata = WEBSITE.PageMetadata()
                metadata.feed(source)
                self.assertEqual(metadata.titles, ["Guide"])
                self.assertEqual(metadata.head_end_offset(source), source.index(boundary))

    def test_template_can_imply_head_while_its_metadata_stays_inert(self):
        for opening in ("<template>", "<template/>"):
            with self.subTest(opening=opening), tempfile.TemporaryDirectory() as directory:
                source = (
                    '<html lang="en">' + opening + '<meta property="og:image" content="draft.png">'
                    '</template><body><main><h1>Guide</h1></main></body></html>'
                )
                metadata = WEBSITE.PageMetadata()
                metadata.feed(source)
                self.assertEqual(metadata.head_end_offset(source), source.index('<body>'))
                self.assertNotIn('og:image', metadata.properties)
                site = Path(directory)
                page = site / "index.html"
                page.write_text(source, encoding="utf-8")
                PREPARE.prepare_search_images(site)
                self.assertEqual(page.read_text(encoding="utf-8"), source)

    def test_breadcrumb_uses_visible_trail_instead_of_hidden_variant(self):
        url = "https://rea.tools/guide/"
        visible = '<p class="breadcrumb"><a href="/">Home</a> / Guide</p>'
        variants = (
            '<p class="breadcrumb" hidden><a href="/old/">Old</a> / Draft</p>',
            '<p class="breadcrumb" aria-hidden="true"><a href="/old/">Old</a> / Draft</p>',
            '<nav hidden><div><p class="breadcrumb"><a href="/old/">Old</a> / Draft</p></div></nav>',
            '<div aria-hidden="TRUE"><p class="breadcrumb"><a href="/old/">Old</a> / Draft</p></div>',
            '<template><p class="breadcrumb"><a href="/old/">Old</a> / Draft</p></template>',
            '<template/><p class="breadcrumb"><a href="/old/">Old</a> / Draft</p></template>',
        )
        for hidden in variants:
            with self.subTest(hidden=hidden):
                self.assertIsNone(PREPARE.breadcrumb_list(hidden, url))
                data = PREPARE.breadcrumb_list(hidden + visible, url)
                self.assertEqual([item["name"] for item in data["itemListElement"]], ["Home", "Guide"])

    def test_self_closing_template_does_not_expose_hidden_breadcrumb(self):
        url = "https://rea.tools/guide/"
        draft = '<template class="draft"/><p class="breadcrumb"><a href="/old/">Old</a> / Draft</p></template>'
        visible = '<p class="breadcrumb"><a href="/">Home</a> / Guide</p>'
        for source, names in ((draft, None), (draft + visible, ["Home", "Guide"])):
            with self.subTest(source=source):
                data = PREPARE.breadcrumb_list(source, url)
                got = None if data is None else [item["name"] for item in data["itemListElement"]]
                self.assertEqual(got, names)
        upper = '<TEMPLATE class="draft"/><p class="breadcrumb"><a href="/old/">Old</a> / Draft</p></TEMPLATE>'
        self.assertIsNone(PREPARE.breadcrumb_list(upper, url))

    def test_breadcrumb_template_detection_preserves_quoted_link_values(self):
        url = "https://rea.tools/guide/"
        href = "/guide/<template/>/page"
        draft = '<template\n class="draft"/><p class="breadcrumb"><a href="/old/">Old</a> / Draft</p></template>'
        visible = f'<p class="breadcrumb"><a href="{href}">Guide</a> / Current</p>'
        data = PREPARE.breadcrumb_list(draft + visible, url)
        self.assertEqual(data["itemListElement"][0]["item"], f"https://rea.tools{href}")

    def test_breadcrumb_current_label_can_follow_a_wrapped_link(self):
        source = ('<p class="breadcrumb"><a href="/">Home</a> / '
                  '<span><strong><a href="../">Guides</a></strong></span>'
                  ' / <span>Quick <em>start</em></span></p><p>Unrelated</p>')
        data = PREPARE.breadcrumb_list(source, "https://rea.tools/guides/start/")
        items = data["itemListElement"]
        self.assertEqual([item["name"] for item in items], ["Home", "Guides", "Quick start"])
        self.assertEqual(items[1]["item"], "https://rea.tools/guides/")

    def test_breadcrumb_keeps_icon_links_with_an_accessible_name(self):
        source = ('<p class="breadcrumb"><a href="/" aria-label="  Accueil  ">'
                  '<svg aria-hidden="true"><title>Icon</title></svg></a>'
                  ' / <a href="../" aria-label="Other">Guides</a> / Installation</p>')
        data = PREPARE.breadcrumb_list(source, "https://rea.tools/guides/setup/")
        self.assertEqual(data["itemListElement"], [
            {"@type": "ListItem", "position": 1, "name": "Accueil", "item": "https://rea.tools/"},
            {"@type": "ListItem", "position": 2, "name": "Guides", "item": "https://rea.tools/guides/"},
            {"@type": "ListItem", "position": 3, "name": "Installation"},
        ])

    def test_image_only_breadcrumb_links_retain_their_alternative_names(self):
        source = ('<p class="breadcrumb"><a href="/"><img alt="Home" src="home.png"></a>'
                  ' / <a href="../"><img hidden alt="Old"><img alt="Guides"></a>'
                  ' / <img alt="Setup"><img alt=""></p>')
        data = PREPARE.breadcrumb_list(source, "https://rea.tools/guides/setup/")
        self.assertEqual([item["name"] for item in data["itemListElement"]], ["Home", "Guides", "Setup"])
        self.assertEqual(data["itemListElement"][0]["item"], "https://rea.tools/")

    def test_breadcrumb_metadata_preserves_explicit_empty_query_and_fragment(self):
        source = ('<p class="breadcrumb"><a href="/?">Home</a> / <a href="../?#topics">Topics</a>'
                  ' / <a href="list?q=why?#">List</a> / Demo</p>')
        data = PREPARE.breadcrumb_list(source, "https://rea.tools/guides/demo/")
        self.assertEqual([item["item"] for item in data["itemListElement"][:-1]], [
            "https://rea.tools/?", "https://rea.tools/guides/?#topics", "https://rea.tools/guides/demo/list?q=why?#",
        ])

    def test_breadcrumb_metadata_follows_visible_inline_labels(self):
        source = ('<p class="breadcrumb"><a href="/decorative"><span aria-hidden="true">Icon</span></a>'
                  '<a href="../">Ho<span>me</span><span hidden>Old</span>'
                  '<span aria-hidden="TRUE">Preview</span><template>Draft</template></a>'
                  '<span aria-hidden="true"> → </span><!-- build note --><template>Draft name</template>Start<br>here'
                  '<a href="/other-decoration"><span hidden>Icon</span></a></p>')
        data = PREPARE.breadcrumb_list(source, "https://rea.tools/guide/")
        self.assertEqual(data["itemListElement"], [
            {"@type": "ListItem", "position": 1, "name": "Home", "item": "https://rea.tools/"},
            {"@type": "ListItem", "position": 2, "name": "Start here"},
        ])

    def test_generated_images_and_discovery_cannot_replace_authored_files(self):
        for name in (
            "favicon.ico", "assets/rea-social-card.png", "assets/share/aegis.png",
            ".well-known/agent-skills/reverse-engineer-anything.zip",
            ".well-known/agent-skills/index.json", ".well-known/ai-catalog.json", ".well-known/ard.json",
        ):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                site = Path(directory)
                target = site / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(b"authored image")
                stylesheet = site / "assets/styles.css"
                stylesheet.parent.mkdir(exist_ok=True)
                stylesheet.write_text("a { color: red; }")
                with (
                    patch.object(PREPARE, "prepare_search_images", side_effect=AssertionError("started publishing")),
                    self.assertRaisesRegex(FileExistsError, name),
                ):
                    PREPARE.prepare_assets(site)
                self.assertEqual(target.read_bytes(), b"authored image")
                self.assertEqual(stylesheet.read_text(), "a { color: red; }")

    def test_publish_collision_keeps_authored_sitemap_and_download(self):
        for name in ("sitemap.xml", "examples/notes-example.zip"):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                site = Path(directory)
                target = site / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(b"authored")
                stylesheet = site / "assets/styles.css"
                stylesheet.parent.mkdir()
                stylesheet.write_text("a { color: red; }")
                example = site / "examples/notes-electron"
                example.mkdir(parents=True)
                for member in PREPARE.EXAMPLE_FILES:
                    (example / member).write_bytes(b"sample")
                with (
                    patch.object(PREPARE, "prepare_images"),
                    patch.object(PREPARE, "prepare_redirects"),
                    patch.object(PREPARE, "prepare_search_images"),
                    patch.object(PREPARE, "prepare_discovery"),
                    patch.object(PREPARE, "prepare_markdown"),
                    self.assertRaisesRegex(FileExistsError, name),
                ):
                    PREPARE.prepare_assets(site)
                self.assertEqual(target.read_bytes(), b"authored")
                self.assertEqual(stylesheet.read_text(), "a { color: red; }")

    def test_redirects_reject_a_draft_destination_before_writing_aliases(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            for target, _ in PREPARE.REDIRECT_ROUTES.values():
                page = site / target / "index.html"
                page.parent.mkdir(parents=True)
                page.write_text("<html><head></head></html>")
            page.write_text('<html><head><meta name="robots" content="noindex, follow"></head></html>')
            with self.assertRaisesRegex(ValueError, "noindex"):
                PREPARE.prepare_redirects(site)
            self.assertFalse((site / "_redirects").exists())
            for alias in PREPARE.REDIRECT_ROUTES:
                self.assertFalse((site / alias).exists())
            page.write_text('<html><head><template><meta name="robots" content="noindex"></template></head></html>')
            PREPARE.prepare_redirects(site)
            self.assertTrue((site / "_redirects").is_file())

    def test_redirect_write_failure_preserves_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            for target, _ in PREPARE.REDIRECT_ROUTES.values():
                page = site / target / "index.html"
                page.parent.mkdir(parents=True, exist_ok=True)
                page.write_text("<html><head></head></html>")
            rules = site / "_redirects"
            replace = Path.replace
            write = Path.write_text

            def fail_replace(path, destination):
                if destination == rules:
                    raise OSError("locked")
                return replace(path, destination)

            def fail_write(path, *args, **kwargs):
                if path == rules:
                    raise OSError("locked")
                return write(path, *args, **kwargs)

            with patch.object(Path, "replace", fail_replace), patch.object(Path, "write_text", fail_write):
                with self.assertRaisesRegex(OSError, "locked"):
                    PREPARE.prepare_redirects(site)
            self.assertFalse(rules.exists())
            self.assertFalse(any((site / alias).exists() for alias in PREPARE.REDIRECT_ROUTES))
            retained = site / next(iter(PREPARE.REDIRECT_ROUTES))
            remove = Path.rmdir

            def fail_cleanup(path):
                if path == retained:
                    raise PermissionError("cleanup denied")
                return remove(path)

            with patch.object(Path, "replace", fail_replace), patch.object(Path, "rmdir", fail_cleanup):
                with self.assertRaisesRegex(OSError, "locked") as caught:
                    PREPARE.prepare_redirects(site)
            self.assertTrue(any(str(retained) in note and "cleanup denied" in note
                                for note in caught.exception.__notes__))
            self.assertEqual([site / name for name in PREPARE.REDIRECT_ROUTES if (site / name).exists()], [retained])
            retained.rmdir()
            PREPARE.prepare_redirects(site)
            self.assertTrue(rules.is_file())

    def test_late_redirect_failure_leaves_no_partial_aliases(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            for alias, (target, _) in PREPARE.REDIRECT_ROUTES.items():
                page = site / target / "index.html"
                page.parent.mkdir(parents=True)
                page.write_text("<html><head></head></html>")
            page.unlink()
            with self.assertRaises(FileNotFoundError):
                PREPARE.prepare_redirects(site)
            for name in PREPARE.REDIRECT_ROUTES:
                self.assertFalse((site / name).exists())
            page.write_text("<html><head></head></html>")
            occupied = site / alias
            occupied.write_text("authored")
            with self.assertRaises(FileExistsError):
                PREPARE.prepare_redirects(site)
            self.assertEqual(occupied.read_text(), "authored")
            self.assertFalse((site / "_redirects").exists())
            for name in PREPARE.REDIRECT_ROUTES:
                if name != alias:
                    self.assertFalse((site / name).exists())
            occupied.unlink()
            PREPARE.prepare_redirects(site)
            for name in PREPARE.REDIRECT_ROUTES:
                self.assertTrue((site / name / "index.html").is_file())
            self.assertTrue((site / "_redirects").is_file())

    def test_redirect_collision_preserves_authored_rules_and_skips_aliases(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            for route in ("showcase", "guides/rl-environments"):
                page = site / route / "index.html"
                page.parent.mkdir(parents=True)
                page.write_text("<html><head></head></html>")
            rules = site / "_redirects"
            rules.write_text("/old /new 301\n")
            with self.assertRaisesRegex(FileExistsError, "_redirects"):
                PREPARE.prepare_redirects(site)
            self.assertEqual(rules.read_text(), "/old /new 301\n")
            self.assertFalse((site / "showcases").exists())
            self.assertFalse((site / "environments").exists())

    def test_missing_image_content_cannot_silently_skip_search_generation(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "index.html"
            source = ('<html lang="en"><head><meta property="OG:IMAGE">'
                      '<meta property="og:title" content="Guide"></head><body>Guide</body></html>')
            page.write_text(source)
            with self.assertRaisesRegex(ValueError, "index.html.*og:image"):
                PREPARE.prepare_search_images(site)
            self.assertEqual(page.read_text(), source)
            page.write_text("<html><head></head><body>Unlisted</body></html>")
            PREPARE.prepare_search_images(site)
            self.assertNotIn("application/ld+json", page.read_text())

    def test_sharing_batch_can_retry_after_late_metadata_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            first = site / "a.html"
            last = site / "z.html"

            def page(name):
                return ('<html lang="en"><head><meta property="og:image" content="card.png">'
                        f'<meta property="og:url" content="https://rea.tools/{name}">'
                        '<meta property="og:title" content="Notes"><meta property="og:type" content="website">'
                        '</head><body>Notes</body></html>')

            first.write_text(page(first.name))
            last.write_text('<html lang="en"><head><meta property="og:image" content="card.png"></head></html>')
            with self.assertRaisesRegex(ValueError, "z.html.*incomplete"):
                PREPARE.prepare_search_images(site)
            self.assertEqual(first.read_text(), page(first.name))
            last.write_text(page(last.name))
            replace = Path.replace

            def fail_last(path, target):
                if target == last:
                    raise OSError("locked")
                return replace(path, target)

            with patch.object(Path, "replace", fail_last), self.assertRaisesRegex(OSError, "locked"):
                PREPARE.prepare_search_images(site)
            for path in (first, last):
                self.assertEqual(path.read_text(), page(path.name))
            PREPARE.prepare_search_images(site)
            for path in (first, last):
                self.assertEqual(path.read_text().count("application/ld+json"), 1)

    def test_duplicate_sharing_url_does_not_publish_conflicting_json_ld(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "index.html"
            source = ('<html lang="en"><head><meta property="og:image" content="card.png">'
                      '<meta property="og:url" content="https://rea.tools/first/">'
                      '<meta property="OG:URL" content="https://rea.tools/second/">'
                      '<meta property="og:title" content="Guide">'
                      '<meta property="og:type" content="website"></head></html>')
            page.write_text(source)
            with self.assertRaisesRegex(ValueError, "index.html.*duplicate.*og:url"):
                PREPARE.prepare_search_images(site)
            self.assertEqual(page.read_text(), source)

    def test_mixed_extension_page_gets_sharing_data(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "Notes.HtMl"
            page.write_text('<html lang="en"><head><meta property="og:image" content="card.png">'
                            '<meta property="og:url" content="https://rea.tools/Notes.HtMl">'
                            '<meta property="og:title" content="Notes"><meta property="og:type" content="website">'
                            '</head><body><main>Notes</main></body></html>')
            PREPARE.prepare_search_images(site)
            self.assertIn('application/ld+json', page.read_text())
            self.assertIn('"url": "https://rea.tools/Notes.HtMl"', page.read_text())

    def test_mixed_case_sharing_fields_reach_search_and_redirect_pages(self):
        from bs4 import BeautifulSoup

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            for route in ("showcase", "guides/rl-environments"):
                page = site / route / "index.html"
                page.parent.mkdir(parents=True)
                page.write_text(f'<html lang="en"><head><meta property="OG:Image" content="card.png">'
                                f'<meta property="og:URL" content="https://rea.tools/{route}/">'
                                '<meta property="OG:TITLE" content="Guide &amp; reference">'
                                '<meta property="og:type" content="website">'
                                '<meta name="Twitter:Card" content="summary">'
                                '<template/><meta property="og:image" content="draft.png">'
                                '<meta name="twitter:card" content="draft"></template></head></html>')
            PREPARE.prepare_search_images(site)
            PREPARE.prepare_redirects(site)
            data = BeautifulSoup(page.read_text(), "html.parser").find(type="application/ld+json")
            self.assertEqual(json.loads(data.string)["primaryImageOfPage"], "card.png")
            alias = BeautifulSoup((site / "environments/index.html").read_text(), "html.parser")
            self.assertEqual(alias.find(property="OG:TITLE")["content"], "Guide & reference")
            self.assertEqual(alias.find("meta", attrs={"name": "Twitter:Card"})["content"], "summary")
            self.assertEqual([tag["content"] for tag in alias.select('meta[property="og:image" i]')], ["card.png"])
            self.assertEqual([tag["content"] for tag in alias.select('meta[name="twitter:card" i]')], ["summary"])

    def test_reciprocal_alternates_cannot_redirect_default_readers_to_another_edition(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory).resolve()
            (site / "fr").mkdir()
            pages = {}
            for language, route in (("en", ""), ("fr", "fr")):
                page = VERIFY.HtmlReferences()
                page.feed(f'<html lang="{language}"><head>'
                          '<link rel="alternate" hreflang="en" href="https://rea.tools/">'
                          '<link rel="alternate" hreflang="fr" href="https://rea.tools/fr/">'
                          '<link rel="alternate" hreflang="x-default" href="https://rea.tools/fr/">'
                          '</head></html>')
                pages[site / route / "index.html"] = page
            _, errors = VERIFY.check_search_metadata(site, pages)
            self.assertEqual(sum("x-default" in error for error in errors), 2)
            for page in pages.values():
                page.alternates["x-default"] = "https://rea.tools/"
            _, errors = VERIFY.check_search_metadata(site, pages)
            self.assertFalse(any("hreflang" in error for error in errors))

    def test_new_rtl_editions_use_the_inventory_direction(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            folder = site / "ckb"
            folder.mkdir()
            page = folder / "index.html"
            for direction in ("ltr", "RTL"):
                page.write_text(f'<html lang="ckb" dir="{direction}"><h1>Guide</h1></html>')
                errors = VERIFY.check_site(site, edition_codes={"ckb"}, rtl_codes={"ckb"})[3]
                self.assertEqual("ckb/index.html: needs dir=rtl" in errors, direction == "ltr")

    def test_translated_page_cannot_form_an_isolated_hreflang_group(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory).resolve()
            (site / "fr").mkdir()
            page = VERIFY.HtmlReferences()
            page.feed('<html lang="fr"><head><link rel="alternate" hreflang="fr" '
                      'href="https://rea.tools/fr/"></head></html>')
            _, errors = VERIFY.check_search_metadata(site, {site / "fr/index.html": page})
            self.assertIn("fr/index.html: hreflang=en must point to https://rea.tools/", errors)

    def test_english_short_routes_keep_their_prefix_in_search_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory).resolve()
            for route, lang in (("ai/guides", "en"), ("fr/ai/guides", "fr")):
                page = site / route / "index.html"
                page.parent.mkdir(parents=True)
                page.write_text(
                    f'<html lang="{lang}"><head><title>AI</title>'
                    '<link rel="alternate" hreflang="en" href="https://rea.tools/ai/guides/">'
                    '<link rel="alternate" hreflang="fr" href="https://rea.tools/fr/ai/guides/">'
                    '<meta property="og:image" content="https://rea.tools/assets/rea-social-card.png">'
                    '<meta name="twitter:image" content="https://rea.tools/assets/rea-social-card.png">'
                    '</head><body><h1>AI</h1></body></html>', encoding="utf-8")
            errors = VERIFY.check_site(site, edition_codes={"fr"})[3]
            checked = ("needs lang=", "hreflang", "og:image must", "twitter:image must")
            self.assertEqual([e for e in errors if any(field in e for field in checked)], [])
            (site / "fr/ai/guides/index.html").write_text(
                '<html lang="en"><head><title>AI</title></head><body><h1>AI</h1></body></html>', encoding="utf-8")
            errors = VERIFY.check_site(site, edition_codes={"fr"})[3]
            self.assertIn("fr/ai/guides/index.html: needs lang=fr and exactly one h1", errors)

    def test_hreflang_matching_ignores_language_tag_case_but_preserves_urls(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory).resolve()
            (site / "zh-CN").mkdir()
            pages = {}
            for language, route, codes in (
                ("en", "", ("EN", "zh-cn", "X-Default")),
                ("zh-CN", "zh-CN", ("en", "zh-CN", "x-default")),
            ):
                page = VERIFY.HtmlReferences()
                page.feed(
                    f'<html lang="{language}"><head>'
                    f'<link rel="alternate" hreflang="{codes[0]}" href="https://rea.tools/">'
                    f'<link rel="alternate" hreflang="{codes[1]}" href="https://rea.tools/zh-CN/">'
                    f'<link rel="alternate" hreflang="{codes[2]}" href="https://rea.tools/">'
                    '</head></html>'
                )
                pages[site / route / "index.html"] = page
            _, errors = VERIFY.check_search_metadata(site, pages)
            self.assertEqual([error for error in errors if "hreflang" in error], [])
            duplicate = VERIFY.HtmlReferences()
            duplicate.feed(
                '<link rel="alternate" hreflang="zh-CN" href="https://rea.tools/zh-CN/">'
                '<link rel="alternate" hreflang="zh-cn" href="https://rea.tools/other/">'
            )
            self.assertIn("hreflang:zh-cn", duplicate.duplicate_ids)

    def test_alternate_relation_tokens_reach_reciprocity_checks(self):
        for relations in ("ALTERNATE", "stylesheet AlTeRnAtE"):
            with self.subTest(relations=relations), tempfile.TemporaryDirectory() as directory:
                page = VERIFY.HtmlReferences()
                page.feed(f'<html lang="en"><head><link rel="{relations}" hreflang="fr" '
                          'href="https://rea.tools/fr/"></head></html>')
                site = Path(directory).resolve()
                _, errors = VERIFY.check_search_metadata(site, {site / "index.html": page})
                self.assertIn("index.html: nonreciprocal or nonindexable hreflang: https://rea.tools/fr/", errors)

    def test_contributor_grid_requires_decodable_pixels_and_matching_ids(self):
        from struct import pack
        from PIL import Image, PngImagePlugin

        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            grid = folder / "avatars.png"
            people = {"contributors": [{"id": 7, "commits": 1, "login": "demo"}]}
            with patch.object(VERIFY, "read_contributors", return_value=people):
                info = PngImagePlugin.PngInfo()
                info.add_text("contributor_ids", "7")
                Image.new("RGBA", (42, 42)).save(grid, pnginfo=info)
                VERIFY.check_contributor_grid(folder)
                original = grid.read_bytes()
                Image.new("RGBA", (1, 1)).save(grid, pnginfo=info)
                with self.assertRaisesRegex(ValueError, "42 × 42"):
                    VERIFY.check_contributor_grid(folder)
                grid.write_bytes(original)
                for broken in (original[:original.index(b"IDAT") + 7], original[:-1]):
                    grid.write_bytes(broken)
                    with self.assertRaisesRegex(ValueError, "avatars.png"):
                        VERIFY.check_contributor_grid(folder)
                with grid.open("wb") as stream:
                    stream.write(b"\x89PNG\r\n\x1a\n")
                    PngImagePlugin.putchunk(stream, b"IHDR", pack(">IIBBBBB", 42, 42, 8, 6, 0, 0, 0))
                    PngImagePlugin.putchunk(stream, b"tEXt", b"contributor_ids\x007")
                    PngImagePlugin.putchunk(stream, b"IDAT", b"invalid compressed pixels")
                    PngImagePlugin.putchunk(stream, b"IEND")
                with Image.open(grid) as image:
                    self.assertEqual(image.info["contributor_ids"], "7")
                    image.verify()
                with self.assertRaisesRegex(ValueError, "avatars.png"):
                    VERIFY.check_contributor_grid(folder)
                grid.write_bytes(original)
                people["contributors"][0]["id"] = 8
                with self.assertRaisesRegex(ValueError, "differs from the directory"):
                    VERIFY.check_contributor_grid(folder)

    def test_social_preview_requires_an_intact_png(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            card = site / "assets/rea-social-card.png"
            card.parent.mkdir()
            Image.new("RGB", (1200, 630)).save(card)
            self.assertFalse(any("Social preview" in e for e in VERIFY.check_search_metadata(site, {})[1]))
            original = card.read_bytes()
            for broken in (original[:24], original[:-12], original[:-1]):
                card.write_bytes(broken)
                errors = VERIFY.check_search_metadata(site, {})[1]
                self.assertTrue(any("rea-social-card.png" in e for e in errors))

    def test_social_preview_requires_decodable_pixels_even_with_valid_checksums(self):
        from struct import pack
        from PIL import Image, PngImagePlugin

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            card = site / "assets/rea-social-card.png"
            card.parent.mkdir()
            with card.open("wb") as stream:
                stream.write(b"\x89PNG\r\n\x1a\n")
                PngImagePlugin.putchunk(stream, b"IHDR", pack(">IIBBBBB", 1200, 630, 8, 2, 0, 0, 0))
                PngImagePlugin.putchunk(stream, b"IDAT", b"invalid compressed pixels")
                PngImagePlugin.putchunk(stream, b"IEND")
            with Image.open(card) as image:
                image.verify()
            errors = VERIFY.check_search_metadata(site, {})[1]
            self.assertTrue(any("Social preview PNG is invalid: assets/rea-social-card.png" in e for e in errors))

    def test_sitemap_and_verifier_use_active_head_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            guide = site / "guide.html"
            draft = site / "draft.html"
            template_draft = site / "template-draft.html"
            path_data = {
                guide: '<template><template><title>Sample</title></template>'
                       '<meta name="robots" content="noindex"><link rel="canonical" href="/sample">'
                       '</template><title>Guide &amp; Help</title>'
                       '<link rel="canonical" href="https://rea.tools/guide.html">',
                draft: '<title>Using <br/> <MARK>HTML</MARK> <template> &amp; examples</title>'
                       '<meta name="robots" content="noindex">',
                template_draft: '<template><textarea><template> &amp; text</textarea>'
                                '<iframe><template></iframe></template>'
                                '<title>Template draft</title><meta name="robots" content="noindex">',
            }
            pages = {}
            for path, head in path_data.items():
                source = (
                    f'<html lang="en"><head>{head}</head><body><h1>Page</h1>'
                    '<textarea><template> &amp; live text</textarea></body></html>'
                )
                path.write_text(source)
                parser = VERIFY.HtmlReferences()
                parser.feed(source)
                pages[path] = parser
            self.assertEqual(pages[guide].titles, ["Guide & Help"])
            self.assertEqual(pages[guide].canonicals, ["https://rea.tools/guide.html"])
            self.assertEqual(pages[draft].titles, ["Using <br/> <MARK>HTML</MARK> <template> & examples"])
            self.assertTrue(pages[draft].noindex)
            self.assertTrue(pages[template_draft].noindex)
            self.assertNotIn("<template> & text", pages[template_draft].text)
            self.assertIn("<template> & live text", pages[template_draft].text)

            PREPARE.prepare_sitemap(site)
            sitemap = ET.parse(site / "sitemap.xml")
            urls = {node.text for node in sitemap.findall(".//{*}loc")}
            indexable, errors = VERIFY.check_search_metadata(site, pages)
            self.assertEqual(indexable, 1)
            self.assertEqual(urls, {"https://rea.tools/guide.html"})
            self.assertFalse(any("sitemap.xml:" in error for error in errors))

    def test_publish_scans_html_once_and_keeps_sitemap_only_pages(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "assets").mkdir()
            (site / "assets/styles.css").write_text("body { color: black; }")
            pages = {
                "index.html": "<main>Home</main>",
                "empty.html": "<main hidden>Hidden</main>",
                "examples/notes-web/index.html": "<main>Fixture</main>",
                "draft.html": '<meta name="robots" content="noindex"><main>Draft</main>',
            }
            for name, source in pages.items():
                path = site / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(source)
            read_text = Path.read_text
            with (
                patch.object(PREPARE, "prepare_search_images"),
                patch.object(PREPARE, "prepare_redirects"),
                patch.object(PREPARE, "prepare_images"),
                patch.object(PREPARE, "prepare_notes_example"),
                patch.object(PREPARE, "prepare_discovery"),
                patch.object(Path, "read_text", autospec=True, side_effect=read_text) as reads,
            ):
                PREPARE.prepare_assets(site)
            html = [call.args[0] for call in reads.call_args_list if call.args[0].suffix == ".html"]
            self.assertCountEqual(html, [site / name for name in pages])
            sitemap = ET.parse(site / "sitemap.xml")
            self.assertEqual(
                [node.text for node in sitemap.findall(".//{*}loc")],
                ["https://rea.tools/empty.html", "https://rea.tools/examples/notes-web/", "https://rea.tools/"],
            )
            self.assertEqual(list(site.rglob("*.md")), [site / "index.md"])

    def test_sitemap_tracks_added_moved_removed_and_nonindexable_pages(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)

            def page(name, head="", body=""):
                path = site / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(f"<html><head>{head}</head><body>{body}</body></html>")
                return path

            page("index.html")
            nested = page("guides/new/index.html")
            page(
                "examples/fixture/index.html",
                '<meta name="robots" content="NOINDEX, follow">',
            )
            page("draft.html", '<meta name="googlebot" content="none">')
            page("code & notes.html")
            page("visible/index.html", body='<meta name="robots" content="noindex">')
            (site / "asset.json").write_text("{}")

            def urls():
                with contextlib.redirect_stdout(io.StringIO()):
                    PREPARE.prepare_sitemap(site)
                sitemap = ET.parse(site / "sitemap.xml")
                return {node.text for node in sitemap.findall(".//{*}loc")}

            self.assertEqual(
                urls(),
                {
                    "https://rea.tools/",
                    "https://rea.tools/guides/new/",
                    "https://rea.tools/code%20%26%20notes.html",
                    "https://rea.tools/visible/",
                },
            )
            nested.rename(site / "moved.html")
            moved = urls()
            self.assertIn("https://rea.tools/moved.html", moved)
            self.assertNotIn("https://rea.tools/guides/new/", moved)
            (site / "moved.html").unlink()
            self.assertNotIn("https://rea.tools/moved.html", urls())

    def test_verifier_reports_broken_metadata_links_and_copy_controls(self):
        cases = (
            (
                "index.html",
                'rel="canonical" href="https://rea.tools/"',
                'rel="canonical" href="https://morluto.github.io/rea/"',
                "needs exactly one head canonical",
            ),
            (
                "faq/index.html",
                'hreflang="zh-CN" href="https://rea.tools/zh-CN/faq/"',
                'hreflang="zh-CN" href="https://[::1/faq/"',
                "invalid hreflang URL",
            ),
            (
                "showcase/aegis/index.html",
                'rel="canonical" href="https://rea.tools/showcase/aegis/"',
                'rel="canonical" href="https://rea.tools/"',
                "needs exactly one head canonical",
            ),
            (
                "sitemap.xml",
                "https://rea.tools/faq/",
                "https://rea.tools/deleted/",
                "must contain each indexable page once",
            ),
            (
                "faq/index.html",
                'name="twitter:card" content="summary_large_image"',
                'name="twitter:card" content="summary"',
                "twitter:card",
            ),
        )
        link_cases = (
            ('<a href="https://rea.tools/deleted/">Broken</a>', "missing local target: https://rea.tools/deleted/"),
            ('<code>https://rea.tools/guides/native/#deleted</code>', "missing HTML fragment: https://rea.tools/guides/native/#deleted"),
            ('<code>https://morluto.github.io/rea/examples/notes-web/</code>', "obsolete website URL: https://morluto.github.io/rea/examples/notes-web/"),
            ('<button data-copy="deleted">Copy</button>', "missing copy target: deleted"),
            ('<a href="https://[">Malformed</a>', "invalid URL 'https://[':"),
        )
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory) / "public"
            preview = "assets/rea-social-card.png"
            fixtures = {name for name, *_ in cases if name.endswith(".html")}
            fixtures.update({"guides/native/index.html", "zh-CN/faq/index.html", preview})
            for name in fixtures:
                target = site / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / "website/_site" / name, target)
            PREPARE.prepare_sitemap(site)
            expected = [
                *(f"{name}: {message}" for name, _, _, message in cases),
                *(f"faq/index.html: {message}" for _, message in link_cases),
                f"Social preview PNG is missing: {preview}",
            ]
            before = "\n".join(VERIFY.check_site(site)[3])
            for message in expected:
                self.assertNotIn(message, before)
            for name, old, new, _ in cases:
                path = site / name
                source = path.read_text()
                self.assertIn(old, source)
                path.write_text(source.replace(old, new, 1))
            page = site / "faq/index.html"
            source = page.read_text()
            self.assertIn("</main>", source)
            inserted = "".join(html for html, _ in link_cases)
            page.write_text(source.replace("</main>", inserted + "</main>", 1))
            (site / preview).unlink()
            diagnostics = "\n".join(VERIFY.check_site(site)[3])
            for message in expected:
                with self.subTest(message=message):
                    self.assertIn(message, diagnostics)

    def test_verifier_rejects_indexable_example_application(self):
        relative = "examples/notes-electron/index.html"
        source = (ROOT / "website/_site" / relative).read_text()
        self.assertIn('content="noindex"', source)
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory) / "public"
            example = site / relative
            example.parent.mkdir(parents=True)
            example.write_text(source.replace('content="noindex"', 'content="index"', 1))
            self.assertIn(f"{relative}: example application must have a head noindex directive", VERIFY.check_site(site)[3])


class WebsiteMaintenanceChecks(unittest.TestCase):
    def test_check_overlaps_readers_and_optional_browser_setup_after_preparation(self):
        for prepare, verify, tests, browser in (
            (0, 0, 0, None), (5, 0, 0, 0), (0, 7, 0, 0), (0, 0, 9, None),
            (0, 7, 9, 0), (0, 0, 0, 0), (0, 0, 0, 11), (0, 0, 9, 11),
        ):
            steps = []
            args = ["website.py", "check"]
            if browser is not None:
                args.append("--install-chromium")

            def run(command, *, cwd, check=False):
                self.assertEqual(cwd, ROOT)
                if command[0] == "./node_modules/.bin/playwright-core":
                    self.assertEqual(command[1:], ["install", "--with-deps", "--only-shell", "chromium"])
                    name = "browser"
                else:
                    name = "node" if command[0] == "node" else Path(command[1]).name
                steps.append(name)
                status = {"prepare-website.py": prepare, "verify-website.py": verify, "browser": browser}.get(name, 0)
                result = subprocess.CompletedProcess(command, status)
                if check:
                    result.check_returncode()
                return result

            def wait():
                steps.append("wait")
                return tests

            def launch(command, *, cwd):
                self.assertEqual(cwd, ROOT)
                steps.append(Path(command[1]).name)
                child.args = command
                child.wait.side_effect = wait
                return child

            with (
                self.subTest(prepare=prepare, verify=verify, tests=tests, browser=browser),
                patch.object(sys, "argv", args),
                patch.object(WEBSITE, "sync_pages") as sync,
                patch.object(WEBSITE.subprocess, "run", run),
                patch.object(WEBSITE.subprocess, "Popen", side_effect=launch) as start,
            ):
                child = start.return_value
                self.assertEqual(WEBSITE.main(), prepare or verify or tests or browser or 0)
                sync.assert_called_once_with(ROOT, check=True)
                expected = ["prepare-website.py"]
                if not prepare:
                    expected.extend(["test-website.py", "verify-website.py"])
                    if not verify and browser is not None:
                        expected.append("browser")
                    expected.append("wait")
                if not (prepare or verify or tests or browser):
                    expected.extend([
                        "test-website-agents.py", "test-website-files.py",
                        "test-website-head.py", "test-website-links.py", "node",
                    ])
                self.assertEqual(steps, expected)
                child.kill.assert_not_called()

    def test_interrupted_website_reader_stops_and_reaps_regressions(self):
        for during in ("verification", "browser", "wait"):
            with (
                self.subTest(during=during),
                patch.object(sys, "argv", ["website.py", "check", "--install-chromium"]),
                patch.object(WEBSITE, "sync_pages"),
                patch.object(WEBSITE, "run_script") as prepare,
                patch.object(WEBSITE.subprocess, "Popen") as start,
                patch.object(WEBSITE.subprocess, "run") as verify,
                contextlib.redirect_stderr(io.StringIO()),
            ):
                child = start.return_value
                if during == "verification":
                    verify.side_effect = KeyboardInterrupt
                elif during == "browser":
                    verify.side_effect = [subprocess.CompletedProcess([], 0), KeyboardInterrupt()]
                else:
                    child.wait.side_effect = [KeyboardInterrupt, -9]
                self.assertEqual(WEBSITE.main(), 130)
                self.assertEqual([call[0] for call in child.method_calls][-2:], ["kill", "wait"])
                prepare.assert_called_once_with(ROOT, "prepare-website.py")

    def test_form_owners_and_suggestion_lists_require_the_right_element(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<button form="panel">Save</button><input list="panel"><div id="panel"></div>'
                '<input form="editor" list="choices"><form id="editor"></form><datalist id="choices"></datalist>'
                '<textarea form="gone"></textarea><div form="ignored"></div>'
                '<input form="foreign-form" list="foreign-list">'
                '<svg><form id="foreign-form"/><datalist id="foreign-list"/>'
                '<input form="ignored-svg-owner" list="ignored-svg-list"/>'
                '<foreignObject><form id="html-form"></form><datalist id="html-list"></datalist></foreignObject>'
                '</svg><input form="html-form" list="html-list">')
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([error for error in errors if "form association" in error], [
                "index.html: form association button[form] requires a form: panel",
                "index.html: form association input[list] requires a datalist: panel",
                "index.html: missing form association textarea[form]: gone",
                "index.html: form association input[form] requires a form: foreign-form",
                "index.html: form association input[list] requires a datalist: foreign-list",
            ])

    """Exercise contributor edits and the static preview through real consumers."""

    def test_home_navigation_starts_closed(self):
        document = Document((ROOT / "website/public/index.html").read_text(encoding="utf-8"))
        menus = [node for node in document.nodes if "home-page-nav" in node.attrs.get("class", "").split()]
        self.assertEqual([node.tag for node in menus], ["details"])
        self.assertNotIn("open", menus[0].attrs)
        self.assertIn("data-home-nav", menus[0].attrs)

    def test_notes_download_rejects_non_file_members_with_matching_bytes(self):
        from zipfile import ZipFile

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            source = site / "examples/notes-electron"
            source.mkdir(parents=True)
            for name in PREPARE.EXAMPLE_FILES:
                (source / name).write_bytes(b"same")
            PREPARE.prepare_notes_example(site)
            path = site / "examples/notes-example.zip"
            with ZipFile(path) as archive:
                members = archive.infolist()
            members[0].external_attr = 0o120777 << 16
            with ZipFile(path, "w") as archive:
                for member in members:
                    archive.writestr(member, b"same")
            self.assertEqual(VERIFY.check_example_archive(site), [
                f"Notes example ZIP needs a regular file: {members[0].filename}",
            ])

    def test_notes_download_rejects_dos_directory_flags_with_matching_bytes(self):
        from zipfile import ZipFile

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            source = site / "examples/notes-electron"
            source.mkdir(parents=True)
            for name in PREPARE.EXAMPLE_FILES:
                (source / name).write_bytes(b"same")
            PREPARE.prepare_notes_example(site)
            path = site / PREPARE.NOTES_DOWNLOAD_PATH
            with ZipFile(path) as archive:
                members = archive.infolist()
            members[0].create_system = members[1].create_system = 0
            members[0].external_attr = 0x10
            members[1].external_attr = 0x20
            members[2].external_attr |= 0x10
            with ZipFile(path, "w") as archive:
                for member in members:
                    archive.writestr(member, b"same")
            self.assertCountEqual(VERIFY.check_example_archive(site), [
                f"Notes example ZIP needs a regular file: {member.filename}" for member in (members[0], members[2])
            ])

    def test_damaged_compressed_member_preserves_later_download_diagnostics(self):
        from zipfile import ZipFile

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            source = site / "examples/notes-electron"
            source.mkdir(parents=True)
            for name in PREPARE.EXAMPLE_FILES:
                (source / name).write_bytes(b"original" * 30)
            PREPARE.prepare_notes_example(site)
            path = site / "examples/notes-example.zip"
            with ZipFile(path) as archive:
                member = archive.getinfo("notes-example/package.json")
                offset = member.header_offset + 30 + len(member.filename.encode()) + len(member.extra)
            payload = bytearray(path.read_bytes())
            payload[offset] |= 0b110
            path.write_bytes(payload)
            (source / "main.js").unlink()
            errors = VERIFY.check_example_archive(site)
            self.assertTrue(any("cannot be read" in error and member.filename in error for error in errors))
            self.assertIn("Notes example ZIP has missing source: notes-example/main.js", errors)

    def test_notes_download_survives_partial_write(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            source = site / "examples/notes-electron"
            source.mkdir(parents=True)
            for name in PREPARE.EXAMPLE_FILES:
                (source / name).write_bytes(b"example")
            archive = site / PREPARE.NOTES_DOWNLOAD_PATH
            archive.write_bytes(b"published")
            write = Path.write_bytes

            def partial_write(path, data):
                write(path, data[:4])
                raise OSError("disk full")

            with patch.object(Path, "write_bytes", partial_write), self.assertRaisesRegex(OSError, "disk full"):
                PREPARE.prepare_notes_example(site)
            self.assertEqual(archive.read_bytes(), b"published")
            self.assertCountEqual(archive.parent.iterdir(), [source, archive])
            PREPARE.prepare_notes_example(site)
            self.assertEqual(VERIFY.check_example_archive(site), [])

    def test_invalid_utf8_archive_names_are_reported(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            source = site / "examples/notes-electron"
            source.mkdir(parents=True)
            for name in PREPARE.EXAMPLE_FILES:
                (source / name).write_bytes(b"original")
            PREPARE.prepare_notes_example(site)
            path = site / "examples/notes-example.zip"
            original = path.read_bytes()
            (source / "main.js").unlink()
            for header, flags, filename in ((b"PK\x03\x04", 6, 30), (b"PK\x01\x02", 8, 46)):
                with self.subTest(header=header):
                    payload = bytearray(original)
                    start = payload.index(header)
                    payload[start + flags + 1] |= 0x08
                    payload[start + filename] = 0xff
                    path.write_bytes(payload)
                    errors = VERIFY.check_example_archive(site)
                    self.assertTrue(any("ZIP cannot be read" in error for error in errors))
                    if header == b"PK\x03\x04":
                        self.assertIn("Notes example ZIP has missing source: notes-example/main.js", errors)

    def test_lzma_member_errors_do_not_hide_later_source_drift(self):
        with tempfile.TemporaryDirectory() as directory:
            from lzma import LZMAError

            site = Path(directory)
            source = site / "examples/notes-electron"
            source.mkdir(parents=True)
            for name in PREPARE.EXAMPLE_FILES:
                (source / name).write_bytes(b"original")
            PREPARE.prepare_notes_example(site)
            (source / "renderer.js").write_bytes(b"changed")
            read = VERIFY.ZipFile.read

            def read_member(archive, name):
                if name == "notes-example/main.js":
                    raise LZMAError("invalid stream")
                return read(archive, name)

            with patch.object(VERIFY.ZipFile, "read", read_member):
                self.assertEqual(VERIFY.check_example_archive(site), [
                    "Notes example ZIP cannot be read: notes-example/main.js: invalid stream",
                    "Notes example ZIP has stale source: notes-example/renderer.js",
                ])

    def test_archive_io_failures_keep_later_mismatches(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            source = site / "examples/notes-electron"
            source.mkdir(parents=True)
            for name in PREPARE.EXAMPLE_FILES:
                (source / name).write_bytes(b"initial")
            PREPARE.prepare_notes_example(site)
            (source / "renderer.js").write_bytes(b"changed")
            read = Path.read_bytes

            def read_source(path):
                if path.name == "main.js":
                    raise PermissionError("denied")
                return read(path)

            with patch.object(Path, "read_bytes", read_source):
                self.assertCountEqual(VERIFY.check_example_archive(site), [
                    "Notes example ZIP cannot read source: notes-example/main.js: denied",
                    "Notes example ZIP has stale source: notes-example/renderer.js",
                ])
            with patch.object(VERIFY.ZipFile, "read", side_effect=OSError("disk error")):
                errors = VERIFY.check_example_archive(site)
                self.assertEqual(len(errors), len(PREPARE.EXAMPLE_FILES))
                self.assertIn("Notes example ZIP cannot be read: notes-example/main.js: disk error", errors)

    def test_archive_metadata_failures_keep_later_mismatches(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            source = site / "examples/notes-electron"
            source.mkdir(parents=True)
            for name in PREPARE.EXAMPLE_FILES:
                (source / name).write_bytes(b"initial")
            PREPARE.prepare_notes_example(site)
            (source / "renderer.js").write_bytes(b"changed")
            (source / "package.json").write_bytes(b"changed")
            stat = Path.stat

            def denied(path):
                def stat_path(candidate, *args, **kwargs):
                    if candidate == path:
                        raise PermissionError("denied")
                    return stat(candidate, *args, **kwargs)
                return patch.object(Path, "stat", stat_path)

            with denied(source / "main.js"):
                self.assertCountEqual(VERIFY.check_example_archive(site), [
                    "Notes example ZIP has stale source: notes-example/package.json",
                    "Notes example ZIP cannot read source: notes-example/main.js: denied",
                    "Notes example ZIP has stale source: notes-example/renderer.js",
                ])
            with denied(site / "examples/notes-example.zip"):
                self.assertEqual(VERIFY.check_example_archive(site), [
                    "Notes example ZIP cannot be read: denied",
                ])

    def test_archive_check_reports_missing_and_stale_sources_together(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            source = site / "examples/notes-electron"
            source.mkdir(parents=True)
            for name in PREPARE.EXAMPLE_FILES:
                (source / name).write_bytes(b"initial")
            PREPARE.prepare_notes_example(site)
            self.assertEqual(VERIFY.check_example_archive(site), [])
            (source / "main.js").unlink()
            (source / "renderer.js").write_bytes(b"changed")
            self.assertCountEqual(VERIFY.check_example_archive(site), [
                "Notes example ZIP has missing source: notes-example/main.js",
                "Notes example ZIP has stale source: notes-example/renderer.js",
            ])

            read_member = VERIFY.ZipFile.read

            def read_with_crc_error(archive, name):
                if name == "notes-example/main.js":
                    raise VERIFY.BadZipFile("Bad CRC-32 for main.js")
                return read_member(archive, name)

            with patch.object(VERIFY.ZipFile, "read", autospec=True, side_effect=read_with_crc_error):
                self.assertCountEqual(VERIFY.check_example_archive(site), [
                    "Notes example ZIP cannot be read: Bad CRC-32 for main.js",
                    "Notes example ZIP has missing source: notes-example/main.js",
                    "Notes example ZIP has stale source: notes-example/renderer.js",
                ])

    def test_electron_guide_renderer_matches_download(self):
        public = ROOT / "website/public"
        source = (public / "guides/javascript/index.html").read_text(encoding="utf-8")
        document = Document(source)
        blocks = [node for node in document.nodes if node.attrs.get("id") == "notes-renderer-source"]
        self.assertEqual(len(blocks), 1)
        self.assertEqual(blocks[0].tag, "code")
        displayed = unescape(source[blocks[0].open_end:blocks[0].end_start]) + "\n"
        self.assertEqual(displayed, (public / "examples/notes-electron/renderer.js").read_text(encoding="utf-8"))

    def test_contributors_render_from_snapshot_and_reject_drift_without_rewriting(self):
        with website_project("public", "templates") as root:
            page = root / "website/public/contributors/index.html"
            snapshot = root / "website/public/contributors/people.json"
            data = json.loads(snapshot.read_text())
            people = data["contributors"][:3]
            for person, name, commits in zip(people, ("Zulu", "beta", "Amber"), (1, 4, 4)):
                person.update(login=name, html_url=f"https://github.com/{name}", commits=commits)
            data["contributors"] = people
            data["updated"] = "2026-10-15"
            snapshot.write_text(json.dumps(data))
            original = page.read_text()
            with self.assertRaisesRegex(ValueError, "Shared HTML is stale"):
                WEBSITE.sync_pages(root, check=True)
            self.assertEqual(page.read_text(), original)
            WEBSITE.sync_pages(root)
            source = page.read_text()
            doc = Document(source)
            cards = [node for node in doc.nodes if "data-contributor" in node.attrs]
            self.assertEqual([node.attrs["data-contributor"] for node in cards], ["Amber", "beta", "Zulu"])
            links = [node.attrs["href"] for node in doc.nodes if node.attrs.get("class") == "contributor-card"]
            self.assertCountEqual(links, [person["html_url"] for person in people])
            avatars = [node.attrs["src"] for node in doc.nodes if node.tag == "img"]
            self.assertTrue(avatars)
            self.assertTrue(all(dict(parse_qsl(urlsplit(src).query)).get("s") == "112" for src in avatars))
            self.assertEqual(WEBSITE.sync_pages(root), [])
            translated_units = [unit[1] for unit in prose_units(source, "contributors/index.html")]
            for person in people:
                self.assertFalse(any(person["login"] in unit for unit in translated_units))

    def test_commit_authors_reject_colliding_non_integer_ids_before_deduplication(self):
        sha = "a" * 40
        author = {"id": 1, "login": "main", "type": "User", "html_url": "https://github.com/main",
                  "avatar_url": "https://avatars.githubusercontent.com/u/1"}
        commit = json.dumps({"sha": sha, "author": author})
        for identity in (True, 1.0):
            other = {**author, "id": identity, "login": "other"}
            authors = {"totalCount": 1, "nodes": [{"user": other}]}
            history = {"pageInfo": {"hasNextPage": False}, "nodes": [{"oid": sha, "authors": authors}]}
            page = {"data": {"repository": {"object": {"history": history}}}}
            with (
                self.subTest(identity=identity),
                patch.object(WEBSITE, "github_json", side_effect=[{"object": {"sha": sha}}, [page]]),
                patch.object(WEBSITE.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, commit)),
                self.assertRaisesRegex(ValueError, "Contributor ID"),
            ):
                WEBSITE.collect_contributors()

    def test_commit_authors_from_both_sources_are_credited_once_per_commit(self):
        people = json.loads((ROOT / "website/public/contributors/people.json").read_text())["contributors"][:3]
        a, b, c = ({k: v for k, v in person.items() if k != "commits"} for person in people)
        revision = "a" * 40
        primary = [{"sha": revision, "author": a}, {"sha": "second", "author": c}]
        commits = subprocess.CompletedProcess([], 0, stdout="\n".join(map(json.dumps, primary)))

        def page(sha, authors, has_next):
            commit = {"oid": sha, "authors": {"totalCount": len(authors), "nodes": [{"user": p} for p in authors]}}
            history = {"pageInfo": {"hasNextPage": has_next}, "nodes": [commit]}
            return {"data": {"repository": {"object": {"history": history}}}}

        pages = [page(revision, [a, b], True), page("second", [None, b], False)]
        with patch.object(WEBSITE, "github_json", side_effect=[{"object": {"sha": revision}}, pages]), \
                patch.object(WEBSITE.subprocess, "run", return_value=commits):
            data = WEBSITE.collect_contributors()
        self.assertEqual(data["revision"], revision)
        self.assertEqual({p["id"]: p["commits"] for p in data["contributors"]}, {
            a["id"]: 1, b["id"]: 2, c["id"]: 1,
        })
        with patch.object(WEBSITE, "github_json", side_effect=[{"object": {"sha": revision}}, [page(revision, [a, b], False)]]), \
                patch.object(WEBSITE.subprocess, "run", return_value=commits):
            with self.assertRaisesRegex(ValueError, "^Incomplete GitHub commit history$"):
                WEBSITE.collect_contributors()

    def test_interrupted_refresh_restores_grid_before_propagating_cancel(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            snapshot = root / "website/public/contributors/people.json"
            snapshot.parent.mkdir(parents=True)
            grid = snapshot.with_name("avatars.png")
            replace = Path.replace

            def interrupt_snapshot(source, destination):
                if destination == interrupt_at and source.name != "previous.png":
                    if completed:
                        replace(source, destination)
                    raise KeyboardInterrupt
                return replace(source, destination)

            for interrupt_at, completed, previous in (
                (snapshot, True, b"previous"),
                (grid, False, b"previous"), (grid, True, b"previous"), (grid, True, None),
                (snapshot, False, None), (snapshot, False, b"previous"),
            ):
                snapshot.write_bytes(b"old snapshot")
                grid.unlink(missing_ok=True)
                committed = interrupt_at == snapshot and completed
                if previous is not None:
                    grid.write_bytes(previous)
                with (
                    self.subTest(previous=previous, target=interrupt_at, completed=completed),
                    patch.object(WEBSITE, "collect_contributors", return_value={"contributors": []}),
                    patch("website_contributor_grid.write_avatar_grid", side_effect=lambda people, path: path.write_bytes(b"new")),
                    patch.object(Path, "replace", interrupt_snapshot),
                    self.assertRaises(KeyboardInterrupt),
                ):
                    WEBSITE.refresh_contributors(root)
                if committed:
                    self.assertEqual(json.loads(snapshot.read_text()), {"contributors": []})
                    self.assertEqual(grid.read_bytes(), b"new")
                else:
                    self.assertEqual(snapshot.read_bytes(), b"old snapshot")
                    self.assertEqual(grid.read_bytes() if grid.exists() else None, previous)

    def test_interrupted_refresh_reports_retained_stage(self):
        for during_cleanup in (False, True):
            with self.subTest(during_cleanup=during_cleanup), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                snapshot = root / "website/public/contributors/people.json"
                snapshot.parent.mkdir(parents=True)
                snapshot.write_bytes(b"old snapshot")
                grid = snapshot.with_name("avatars.png")
                grid.write_bytes(b"old grid")
                replace = Path.replace
                remove = shutil.rmtree

                def interrupt_publication(source, destination):
                    if not during_cleanup:
                        if source.name == "previous.png":
                            raise PermissionError("restore locked")
                        if destination == snapshot:
                            raise KeyboardInterrupt
                    return replace(source, destination)

                def interrupt_cleanup(path, *args, **kwargs):
                    if during_cleanup and Path(path).name.startswith(".people.json-"):
                        raise KeyboardInterrupt
                    return remove(path, *args, **kwargs)

                with (
                    patch.object(sys, "argv", ["website.py", "contributors"]),
                    patch.object(WEBSITE, "__file__", str(root / "scripts/website.py")),
                    patch.object(WEBSITE, "collect_contributors", return_value={"contributors": []}),
                    patch("website_contributor_grid.write_avatar_grid", side_effect=lambda people, path: path.write_bytes(b"new")),
                    patch.object(Path, "replace", interrupt_publication),
                    patch.object(shutil, "rmtree", interrupt_cleanup),
                    contextlib.redirect_stderr(io.StringIO()) as error,
                ):
                    self.assertEqual(WEBSITE.main(), 130)

                staging, = (root / "website").glob(".people.json-*")
                self.assertEqual((staging / "previous.png").read_bytes(), b"old grid")
                self.assertEqual(grid.read_bytes(), b"new")
                self.assertEqual(list((root / "website/public").rglob(".people.json-*")), [])
                self.assertIn(str(staging), error.getvalue())
                if during_cleanup:
                    self.assertEqual(json.loads(snapshot.read_text()), {"contributors": []})
                    self.assertIn("Contributor files were published", error.getvalue())
                else:
                    self.assertEqual(snapshot.read_bytes(), b"old snapshot")
                    self.assertIn("restore locked", error.getvalue())

    def test_linked_refresh_parents_cannot_redirect_writes(self):
        assets = Path("website/public/contributors")
        for parent in (Path("website"), Path("website/public"), assets):
            with self.subTest(parent=parent), tempfile.TemporaryDirectory() as directory:
                root = Path(directory) / "checkout"
                outside = Path(directory) / "outside"
                target = outside / assets.relative_to(parent)
                target.mkdir(parents=True)
                snapshot = target / "people.json"
                grid = target / "avatars.png"
                snapshot.write_bytes(b"old snapshot")
                grid.write_bytes(b"old grid")
                link = root / parent
                link.parent.mkdir(parents=True)
                link.symlink_to(outside, target_is_directory=True)
                with patch.object(WEBSITE, "collect_contributors") as collect:
                    with self.assertRaisesRegex(ValueError, "link"):
                        WEBSITE.refresh_contributors(root)
                    collect.assert_not_called()
                self.assertEqual(snapshot.read_bytes(), b"old snapshot")
                self.assertEqual(grid.read_bytes(), b"old grid")

    def test_linked_refresh_destinations_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            assets = root / "website/public/contributors"
            assets.mkdir(parents=True)
            for link in (assets / "avatars.png", assets / "people.json", assets):
                if link == assets:
                    assets.rmdir()
                link.symlink_to("missing")
                with patch.object(WEBSITE, "collect_contributors") as collect:
                    with self.assertRaisesRegex(ValueError, "link"):
                        WEBSITE.refresh_contributors(root)
                    collect.assert_not_called()
                self.assertTrue(link.is_symlink())
                link.unlink()

    def test_failed_refresh_preserves_the_directory_and_readme_grid(self):
        data = json.loads((ROOT / "website/public/contributors/people.json").read_text())
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            snapshot = root / "website/public/contributors/people.json"
            snapshot.parent.mkdir(parents=True)
            grid = snapshot.with_name("avatars.png")
            snapshot.write_bytes(b"old snapshot")
            grid.write_bytes(b"old grid")
            replace = Path.replace

            def fail_snapshot(source, dest):
                if dest == snapshot:
                    raise PermissionError("snapshot unavailable")
                return replace(source, dest)

            with patch.object(WEBSITE, "collect_contributors", return_value=data), \
                    patch("website_contributor_grid.write_avatar_grid", side_effect=lambda people, path: path.write_bytes(b"new grid")), \
                    patch.object(Path, "replace", fail_snapshot):
                with self.assertRaises(PermissionError):
                    WEBSITE.refresh_contributors(root)
            self.assertEqual(snapshot.read_bytes(), b"old snapshot")
            self.assertEqual(grid.read_bytes(), b"old grid")
            self.assertEqual(set(snapshot.parent.iterdir()), {snapshot, grid})

    def test_matching_histories_must_include_the_pinned_revision(self):
        author = {"id": 1, "login": "main", "type": "User", "html_url": "https://github.com/main",
                  "avatar_url": "https://avatars.githubusercontent.com/u/1"}
        older = "b" * 40
        commit = json.dumps({"sha": older, "author": author})
        authors = {"totalCount": 1, "nodes": [{"user": author}]}
        history = {"pageInfo": {"hasNextPage": False}, "nodes": [{"oid": older, "authors": authors}]}
        page = {"data": {"repository": {"object": {"history": history}}}}
        with (
            patch.object(WEBSITE, "github_json", side_effect=[{"object": {"sha": "a" * 40}}, [page]]),
            patch.object(WEBSITE.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, commit)),
            self.assertRaisesRegex(ValueError, "Incomplete GitHub commit history"),
        ):
            WEBSITE.collect_contributors()

    def test_matching_truncated_histories_cannot_replace_contributor_snapshot(self):
        sha = "a" * 40
        author = {"id": 1, "login": "main", "type": "User", "html_url": "https://github.com/main",
                  "avatar_url": "https://avatars.githubusercontent.com/u/1"}
        commit = json.dumps({"sha": sha, "author": author})
        authors = {"totalCount": 1, "nodes": [{"user": author}]}
        history = {"pageInfo": {"hasNextPage": True, "endCursor": "more"},
                   "nodes": [{"oid": sha, "authors": authors}]}
        page = {"data": {"repository": {"object": {"history": history}}}}
        with (
            patch.object(WEBSITE, "github_json", side_effect=[{"object": {"sha": sha}}, [page]]),
            patch.object(WEBSITE.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, commit)),
            self.assertRaisesRegex(ValueError, "Incomplete GitHub commit history"),
        ):
            WEBSITE.collect_contributors()

    @unittest.skipUnless(shutil.which("jq"), "requires jq for the REST projection")
    def test_rest_projection_distinguishes_false_from_null(self):
        run = subprocess.run

        def project(command, **kwargs):
            expression = command[command.index("--jq") + 1]
            rows = [{"sha": str(index), "author": value} for index, value in enumerate((False, None))]
            result = run(["jq", "-r", expression], input=json.dumps(rows), **kwargs)
            authors = [json.loads(line)["author"] for line in result.stdout.splitlines()]
            self.assertIs(authors[0], False)
            self.assertIsNone(authors[1])
            raise StopIteration

        with (
            patch.object(WEBSITE, "github_json", return_value={"object": {"sha": "a" * 40}}),
            patch.object(WEBSITE.subprocess, "run", side_effect=project),
            self.assertRaises(StopIteration),
        ):
            WEBSITE.collect_contributors()

    def test_malformed_contributor_profiles_are_not_anonymous(self):
        sha = "a" * 40
        author = {"id": 1, "login": "main", "type": "User", "html_url": "https://github.com/main",
                  "avatar_url": "https://avatars.githubusercontent.com/u/1"}
        for primary, secondary in ((author, {}), ({}, author), (author, False), (False, author), ([], author)):
            with self.subTest(primary=primary, secondary=secondary):
                commit = json.dumps({"sha": sha, "author": primary})
                authors = {"totalCount": 1, "nodes": [{"user": secondary}]}
                history = {"pageInfo": {"hasNextPage": False}, "nodes": [{"oid": sha, "authors": authors}]}
                page = {"data": {"repository": {"object": {"history": history}}}}
                with (
                    patch.object(WEBSITE, "github_json", side_effect=[{"object": {"sha": sha}}, [page]]),
                    patch.object(WEBSITE.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, commit)),
                    self.assertRaisesRegex(ValueError, "Contributor"),
                ):
                    WEBSITE.collect_contributors()

    def test_partial_graphql_errors_cannot_silently_drop_coauthors(self):
        sha = "a" * 40
        author = {"id": 1, "login": "main", "type": "User", "html_url": "https://github.com/main",
                  "avatar_url": "https://avatars.githubusercontent.com/u/1"}
        authors = {"totalCount": 2, "nodes": [{"user": author}, {"user": None}]}
        history = {"pageInfo": {"hasNextPage": False}, "nodes": [{"oid": sha, "authors": authors}]}
        page = {"data": {"repository": {"object": {"history": history}}}}
        commit = json.dumps({"sha": sha, "author": author})
        with (
            patch.object(WEBSITE, "github_json", side_effect=[
                {"object": {"sha": sha}}, [page],
                {"object": {"sha": sha}}, [{**page, "errors": [{"message": "Field unavailable"}]}],
            ]),
            patch.object(WEBSITE.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, commit)),
        ):
            self.assertEqual(WEBSITE.collect_contributors()["contributors"], [{**author, "commits": 1}])
            with self.assertRaisesRegex(ValueError, "GraphQL"):
                WEBSITE.collect_contributors()

    def test_contributor_collection_decodes_both_gh_feeds_as_utf8(self):
        if sys.flags.utf8_mode:
            result = subprocess.run(
                [sys.executable, "-X", "utf8=0", __file__, f"{type(self).__name__}.{self._testMethodName}"],
                capture_output=True, encoding="utf-8", errors="replace", timeout=20,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            return
        sha = "a" * 40
        person = {"id": 1, "login": "author", "type": "User", "html_url": "https://github.com/author",
                  "avatar_url": "https://avatars.githubusercontent.com/u/1?label=雪"}
        history = {"pageInfo": {"hasNextPage": False}, "nodes": [{"oid": sha, "authors": {"totalCount": 1, "nodes": [{"user": person}]}}]}
        responses = iter([{"object": {"sha": sha}}, {"sha": sha, "author": person},
                          [{"data": {"repository": {"object": {"history": history}}}}]])
        run = subprocess.run

        def gh(command, **options):
            payload = json.dumps(next(responses), ensure_ascii=False).encode("utf-8")
            return run([sys.executable, "-c", "import sys; sys.stdout.buffer.write(" + repr(payload) + ")"], **options)

        with patch("locale.getencoding", return_value="ascii"), patch.object(WEBSITE.subprocess, "run", side_effect=gh):
            snapshot = WEBSITE.collect_contributors()
        self.assertEqual(snapshot["contributors"], [{**person, "commits": 1}])

    def test_avatar_sizes_preserve_other_query_fields(self):
        import website_contributor_grid

        base = "https://avatars.githubusercontent.com/u/1"
        address = base + "?v=4&s=12&tag=a&empty=&tag=b&%73=18"
        expected = base + "?v=4&tag=a&empty=&tag=b&s="
        self.assertEqual(WEBSITE.sized_avatar(address, 112), expected + "112")
        with patch.object(website_contributor_grid, "urlopen", side_effect=OSError) as request:
            with self.assertRaises(OSError):
                website_contributor_grid.avatar({"avatar_url": address})
            request.assert_called_once_with(expected + "64", timeout=30)

    def test_invalid_user_avatar_paths_do_not_bypass_identity_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            person = {"id": 42, "type": "User", "login": "reader", "commits": 1,
                      "html_url": "https://github.com/reader"}
            snapshot = {"repository": "morluto/rea", "revision": "a" * 40, "updated": "2026-01-01"}
            for route in ("u", "u/", "u/not-an-id", "u/43/extra", "u/42%2Fextra"):
                with self.subTest(route=route), self.assertRaisesRegex(ValueError, "avatar"):
                    record = {**person, "avatar_url": "https://avatars.githubusercontent.com/" + route}
                    WEBSITE.checked_contributors({**snapshot, "contributors": [record]})
            for route in ("u/42?v=4", "in/15368?v=4"):
                record = {**person, "avatar_url": "https://avatars.githubusercontent.com/" + route}
                WEBSITE.checked_contributors({**snapshot, "contributors": [record]})

    def test_snapshot_revision_preserves_commit_identity(self):
        snapshot = {
            "repository": "morluto/rea", "updated": "2026-01-01", "revision": "1" * 40,
            "contributors": [{"id": 1, "login": "example", "type": "User", "commits": 1,
                              "html_url": "https://github.com/example",
                              "avatar_url": "https://avatars.githubusercontent.com/u/1"}],
        }
        WEBSITE.checked_contributors(snapshot)
        with self.assertRaisesRegex(ValueError, "source commit SHA"):
            WEBSITE.checked_contributors({**snapshot, "revision": int(snapshot["revision"])})

    def test_contributor_avatar_matches_user_id_without_rejecting_app_images(self):
        snapshot = json.loads((ROOT / "website/public/contributors/people.json").read_text())
        person = snapshot["contributors"][0]
        base = "https://avatars.githubusercontent.com"
        other_id = person["id"] + 1
        for path in (f"/u/{other_id}", f"/u/./{other_id}", f"/u/%2e/{other_id}", rf"/u\{other_id}"):
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "avatar"):
                wrong = {**person, "avatar_url": f"{base}{path}?v=4"}
                WEBSITE.checked_contributors({**snapshot, "contributors": [wrong]})
        for path in (f"/u/{person['id']}?v=4", "/in/15368?v=4"):
            record = {**person, "avatar_url": base + path}
            WEBSITE.checked_contributors({**snapshot, "contributors": [record]})

    def test_contributor_profile_cannot_match_a_multi_segment_login(self):
        snapshot = json.loads((ROOT / "website/public/contributors/people.json").read_text())
        person = {**snapshot["contributors"][0], "type": "User"}
        for login, path in (("user/project", "user/project"), ("user/project", "user%2Fproject"),
                            ("..", "%2E%2E"), ("user\\project", "user%5Cproject")):
            record = {**person, "login": login, "html_url": "https://github.com/" + path}
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "username"):
                WEBSITE.checked_contributors({**snapshot, "contributors": [record]})

    def test_contributor_profile_matches_login_and_keeps_app_urls(self):
        snapshot = json.loads((ROOT / "website/public/contributors/people.json").read_text())
        WEBSITE.checked_contributors(snapshot)
        person = {**snapshot["contributors"][0], "type": "User", "login": "Reader"}
        for link in ("https://github.com/other", "https://github.com/reader/project"):
            with self.subTest(link=link), self.assertRaisesRegex(ValueError, "profile"):
                WEBSITE.checked_contributors({**snapshot, "contributors": [{**person, "html_url": link}]})
        for login, link in (("Reader", "reader"), ("demo[bot]", "demo%5Bbot%5D")):
            record = {**person, "login": login, "html_url": "https://github.com/" + link}
            WEBSITE.checked_contributors({**snapshot, "contributors": [record]})

    def test_contributor_cards_reject_ambiguous_snapshot_fields(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "website/public/contributors/people.json"
            path.parent.mkdir(parents=True)
            template = root / "website/templates/contributors.html.tmpl"
            template.parent.mkdir()
            template.write_text("$cards", encoding="utf-8")
            person = {"id": 7, "login": "demo", "type": "User", "commits": 3,
                      "html_url": "https://github.com/demo", "avatar_url": "https://avatars.githubusercontent.com/u/7"}
            source = json.dumps({"repository": "morluto/rea", "revision": "a" * 40,
                                 "updated": "2026-01-01", "contributors": [person]})
            path.write_text(source, encoding="utf-8")
            self.assertIn("@demo", WEBSITE.contributor_block(root))
            for field, extra in (("commits", "99"), ("contributors", "[]")):
                with self.subTest(field=field):
                    token = f'"{field}":'
                    path.write_text(source.replace(token, f"{token} {extra}, {token}"), encoding="utf-8")
                    with self.assertRaisesRegex(ValueError, f"duplicate contributor field: {field}"):
                        WEBSITE.contributor_block(root)

    def test_contributor_snapshot_rejects_non_json_numbers_in_extra_fields(self):
        data = json.loads((ROOT / "website/public/contributors/people.json").read_text())
        data["contributors"] = data["contributors"][:1]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "website/public/contributors/people.json"
            path.parent.mkdir(parents=True)
            for value in ("NaN", "Infinity", "-Infinity"):
                with self.subTest(value=value):
                    data["contributors"][0]["extra"] = float(value)
                    path.write_text(json.dumps(data))
                    with self.assertRaisesRegex(ValueError, "invalid JSON constant"):
                        WEBSITE.read_contributors(path)
            path.write_text("previous")
            with patch.object(WEBSITE, "collect_contributors", return_value=data), \
                    patch("website_contributor_grid.write_avatar_grid", side_effect=lambda _, dest: dest.touch()) as render:
                with self.assertRaises(ValueError):
                    WEBSITE.refresh_contributors(root)
                render.assert_not_called()
            self.assertEqual(path.read_text(), "previous")

    def test_contributor_snapshot_rejects_malformed_identity_and_unsafe_links(self):
        original = json.loads((ROOT / "website/public/contributors/people.json").read_text())
        for field, value in (("commits", 0), ("id", True), ("id", 0), ("login", ""), ("type", "unknown"),
                             ("html_url", "javascript:alert(1)"), ("html_url", "https://github.com.evil.test/person"),
                             ("avatar_url", "https://token@avatars.githubusercontent.com/u/1")):
            with self.subTest(field=field, value=value):
                data = {**original, "contributors": [{**original["contributors"][0], field: value}]}
                with self.assertRaises(ValueError):
                    WEBSITE.checked_contributors(data)

    def test_shared_edits_preserve_body_and_catch_drift_before_rewriting(self):
        with website_project("public", "templates") as root:
            page = root / "website/public/blog/touhou-reconstruction/index.html"
            original = page.read_text()
            body = original.split('<main id="main"', 1)[1].split("</main>", 1)[0]
            template = root / "website/templates/header.html.tmpl"
            template.write_text(template.read_text().replace("Reverse Engineer Anything", "REA test navigation"))
            with self.assertRaisesRegex(ValueError, "Shared HTML is stale"):
                WEBSITE.sync_pages(root, check=True)
            self.assertEqual(page.read_text(), original)
            WEBSITE.sync_pages(root)
            updated = page.read_text()
            self.assertIn("REA test navigation", updated)
            self.assertEqual(updated.split('<main id="main"', 1)[1].split("</main>", 1)[0], body)
            self.assertEqual(WEBSITE.sync_pages(root), [])
            page.write_text(updated.replace('    <!-- website:header:end -->', '', 1))
            with self.assertRaisesRegex(ValueError, "needs one header region"):
                WEBSITE.sync_pages(root)

    def test_status_reuses_catalog_reads_and_strict_check_still_rejects_missing_text(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            locales = root / "website/locales"
            locales.mkdir(parents=True)
            inventory = [{"code": code} for code in ("en", "de", "fr")]
            template = polib.POFile()
            template.append(polib.POEntry(msgctxt="page", msgid="Read"))
            with (
                patch.object(WEBSITE, "__file__", str(root / "scripts/website.py")),
                patch.object(website_i18n, "languages", return_value=inventory),
                patch.object(website_i18n, "source_catalog", return_value=template),
                contextlib.redirect_stdout(io.StringIO()) as output,
            ):
                extract_catalogs(root)
                with (
                    patch.object(polib, "pofile", wraps=polib.pofile) as read,
                    patch.object(sys, "argv", ["website.py", "translations", "status", "--language", "fr"]),
                ):
                    self.assertEqual(WEBSITE.main(), 0)
                    self.assertEqual(read.call_count, 2)
                self.assertIn("fr: 0/1 translated", output.getvalue())
                self.assertNotIn("de: 0/1 translated", output.getvalue())
                with (
                    patch.object(sys, "argv", ["website.py", "translations", "check", "--strict"]),
                    contextlib.redirect_stderr(io.StringIO()) as error,
                ):
                    self.assertEqual(WEBSITE.main(), 1)
                    self.assertIn("untranslated/fuzzy", error.getvalue())

                french_path = locales / "fr/messages.po"
                french = polib.pofile(french_path, encoding="utf-8")
                french.append(polib.POEntry(msgctxt="page", msgid="Stale"))
                french.save(french_path)
                with (
                    patch.object(sys, "argv", ["website.py", "translations", "check", "--strict"]),
                    contextlib.redirect_stderr(io.StringIO()) as error,
                ):
                    self.assertEqual(WEBSITE.main(), 1)
                    self.assertIn("Translation sources changed:", error.getvalue())
                    self.assertIn("messages.po", error.getvalue())
                    self.assertNotIn("untranslated/fuzzy", error.getvalue())

    def test_strict_check_reports_all_selected_catalogs_and_later_successes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            inventory = [{"code": code} for code in ("en", "de", "fr", "es")]
            template = polib.POFile()
            template.append(polib.POEntry(msgctxt="page", msgid="Read"))
            with (
                patch.object(WEBSITE, "__file__", str(root / "scripts/website.py")),
                patch.object(website_i18n, "languages", return_value=inventory),
                patch.object(website_i18n, "source_catalog", return_value=template),
            ):
                extract_catalogs(root)
                locales = root / "website/locales"
                spanish = locales / "es/messages.po"
                catalog = polib.pofile(spanish, encoding="utf-8")
                catalog[0].msgstr = "Leer"
                catalog.save(spanish)
                for options, failures in (([], ["de", "fr"]), (["--language", "fr"], ["fr"])):
                    with (
                        self.subTest(options=options),
                        patch.object(sys, "argv", ["website.py", "translations", "check", "--strict", *options]),
                        contextlib.redirect_stdout(io.StringIO()) as output,
                        contextlib.redirect_stderr(io.StringIO()) as error,
                    ):
                        self.assertEqual(WEBSITE.main(), 1)
                        lines = error.getvalue().splitlines()
                        self.assertEqual(len(lines), len(failures))
                        for code, line in zip(failures, lines, strict=True):
                            self.assertIn(str(locales / code / "messages.po"), line)
                        self.assertEqual("es: 1/1 translated" in output.getvalue(), not options)

    def test_blank_language_selector_does_not_check_every_catalog(self):
        for action in ("status", "check"):
            for value in ("", " \t"):
                with (
                    self.subTest(action=action, value=value),
                    patch.object(sys, "argv", ["website.py", "translations", action, "--language", value]),
                    patch.object(website_i18n, "extract_catalogs") as extract,
                    contextlib.redirect_stderr(io.StringIO()) as error,
                ):
                    with self.assertRaises(SystemExit) as failure:
                        WEBSITE.main()
                    self.assertEqual(failure.exception.code, 2)
                    self.assertIn("--language", error.getvalue())
                    extract.assert_not_called()

    def test_extract_rejects_check_only_flags_before_writing_catalogs(self):
        for flags in (["--language", "fr"], ["--strict"]):
            with (
                self.subTest(flags=flags),
                patch.object(sys, "argv", ["website.py", "translations", "extract", *flags]),
                patch.object(website_i18n, "extract_catalogs") as extract,
                contextlib.redirect_stderr(io.StringIO()),
            ):
                with self.assertRaises(SystemExit) as failure:
                    WEBSITE.main()
                self.assertEqual(failure.exception.code, 2)
                extract.assert_not_called()

    def test_publisher_cannot_lose_a_job_to_yaml_null_coercion(self):
        with tempfile.TemporaryDirectory() as directory:
            workflows = Path(directory) / ".github/workflows"
            workflows.mkdir(parents=True)
            path = workflows / "website-pages.yml"
            path.write_text("jobs:\n  null:\n    steps: [{uses: actions/deploy-pages@v4}]\n"
                            "  NULL:\n    steps: [{uses: actions/deploy-pages@v4}]\n")
            self.assertEqual(VERIFY.check_publisher(Path(directory)), [
                ".github/workflows/website-pages.yml: found 2 deployment steps for Pages"
            ])

    def test_publisher_keeps_yes_and_on_jobs_distinct(self):
        with tempfile.TemporaryDirectory() as directory:
            workflows = Path(directory) / ".github/workflows"
            workflows.mkdir(parents=True)
            path = workflows / "website-pages.yml"
            path.write_text("jobs:\n  yes:\n    steps: [{uses: actions/deploy-pages@v4}]\n"
                            "  on:\n    steps: [{uses: actions/deploy-pages@v4}]\n")
            self.assertEqual(VERIFY.check_publisher(Path(directory)), [
                ".github/workflows/website-pages.yml: found 2 deployment steps for Pages"
            ])

    def test_multiple_deploy_steps_in_one_workflow_are_reported(self):
        with tempfile.TemporaryDirectory() as directory:
            workflows = Path(directory) / ".github/workflows"
            workflows.mkdir(parents=True)
            path = workflows / "website-pages.yml"
            deploy = "{uses: actions/deploy-pages@v4}"
            for jobs in (f"publish: {{steps: [{deploy}, {deploy}]}}",
                         f"first: {{steps: [{deploy}]}}, second: {{steps: [{deploy}]}}"):
                with self.subTest(jobs=jobs):
                    path.write_text("jobs: {" + jobs + "}")
                    errors = VERIFY.check_publisher(Path(directory))
                    self.assertEqual(len(errors), 1)
                    self.assertIn("website-pages.yml", errors[0])
                    self.assertIn("2 deployment steps", errors[0])

    def test_publisher_check_reports_an_unavailable_workflow_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for failure in (FileNotFoundError("missing"), PermissionError("denied")):
                with self.subTest(failure=failure), patch.object(Path, "iterdir", side_effect=failure):
                    errors = VERIFY.check_publisher(root)
                    self.assertEqual(len(errors), 1)
                    self.assertIn(".github/workflows", errors[0])
                    self.assertIn(str(failure), errors[0])

    def test_bad_workflow_nesting_does_not_hide_a_second_deployment(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            workflows = root / ".github/workflows"
            workflows.mkdir(parents=True)
            (workflows / "broken.yml").write_text("jobs: " + "[" * 1200 + "]" * 1200)
            for name in ("extra.yaml", "website-pages.yml"):
                (workflows / name).write_text("jobs: {ship: {steps: [{uses: actions/deploy-pages@v4}]}}")
            errors = VERIFY.check_publisher(root)
            self.assertTrue(any("broken.yml" in e for e in errors))
            self.assertTrue(any("extra.yaml" in e and "website-pages.yml" in e for e in errors))

    def test_bad_workflow_duplicate_jobs_cannot_hide_publisher(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            workflows = root / ".github/workflows"
            workflows.mkdir(parents=True)
            (workflows / "website-pages.yml").write_text("jobs: {ship: {steps: [{uses: actions/deploy-pages@v4}]}}")
            extra = workflows / "extra.yml"
            extra.write_text("jobs: {ship: {steps: [{uses: actions/deploy-pages@v4}]}}\njobs: {}")
            errors = VERIFY.check_publisher(root)
            self.assertTrue(any("extra.yml" in error and "jobs" in error for error in errors))
            extra.write_text("jobs: {<<: {ship: {steps: [{uses: actions/deploy-pages@v4}]}, ship: {steps: []}}}")
            errors = VERIFY.check_publisher(root)
            self.assertTrue(any("extra.yml" in error and "ship" in error for error in errors))
            extra.write_text("defaults: &base {steps: []}\njobs: {test: {<<: *base, steps: []}}")
            self.assertEqual(VERIFY.check_publisher(root), [])

    def test_bad_workflow_timestamp_keeps_other_publisher_diagnostics(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            workflows = root / ".github/workflows"
            workflows.mkdir(parents=True)
            (workflows / "dated.yml").write_text("name: 2026-02-30")
            for name in ("extra.yaml", "website-pages.yml"):
                (workflows / name).write_text("jobs: {ship: {steps: [{uses: actions/deploy-pages@v4}]}}")
            errors = VERIFY.check_publisher(root)
            self.assertTrue(any("dated.yml" in error for error in errors))
            self.assertTrue(any("extra.yaml" in error and "website-pages.yml" in error for error in errors))

    def test_bad_workflow_does_not_hide_duplicate_publishers(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            workflows = root / ".github/workflows"
            workflows.mkdir(parents=True)
            (workflows / "broken.yml").write_text("jobs: [")
            for name in ("extra.yaml", "website-pages.yml"):
                (workflows / name).write_text("jobs: {ship: {steps: [{uses: actions/deploy-pages@v4}]}}")
            errors = VERIFY.check_publisher(root)
            self.assertIn("broken.yml", errors[0])
            self.assertTrue(any("extra.yaml" in error and "website-pages.yml" in error for error in errors))

    def test_publisher_check_distinguishes_unreadable_from_empty_scans(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            workflows = root / ".github/workflows"
            workflows.mkdir(parents=True)
            path = workflows / "broken.yml"
            path.write_text("jobs: [")
            errors = VERIFY.check_publisher(root)
            self.assertEqual(len(errors), 1)
            self.assertIn("Cannot check publisher in .github/workflows/broken.yml", errors[0])

            path.write_text("jobs: {}")
            self.assertEqual(VERIFY.check_publisher(root), [
                "Pages must have one publisher, website-pages.yml; found: none",
            ])

    def test_publisher_check_distinguishes_steps_from_run_text(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            workflows = root / ".github/workflows"
            workflows.mkdir(parents=True)
            publisher = workflows / "website-pages.yml"
            publisher.write_text("jobs:\n  publish:\n    steps:\n      - uses: actions/deploy-pages@v4\n")
            other = workflows / "examples.yaml"
            other.write_text("jobs:\n  show:\n    steps:\n      - run: |\n          uses: actions/deploy-pages@v4\n")
            self.assertEqual(VERIFY.check_publisher(root), [])
            other.write_text('jobs: {ship: {steps: [{"uses": "actions/deploy-pages@v4"}]}}')
            self.assertIn("examples.yaml", VERIFY.check_publisher(root)[0])
            other.write_text("jobs: {ship: {steps: [{uses: Actions/Deploy-Pages@v4}]}}")
            self.assertIn("examples.yaml", VERIFY.check_publisher(root)[0])
            other.write_text("jobs: {ship: {steps: [{uses: Actions/Deploy-Pages-preview@v4}]}}")
            self.assertEqual(VERIFY.check_publisher(root), [])
            other.write_text("jobs: [")
            self.assertIn("examples.yaml", VERIFY.check_publisher(root)[0])

    def test_sync_mixed_case_html_matches_sitemap_verification(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            page = site / "Guide.HtMl"
            page.write_text("    <!-- website:footer:start -->\n    <!-- website:footer:end -->")
            with patch.object(website_i18n, "languages", return_value=[]), patch.object(
                WEBSITE, "shared_blocks", return_value={"footer": "Updated\n"}
            ):
                with self.assertRaisesRegex(ValueError, "Guide.HtMl"):
                    WEBSITE.sync_pages(root, check=True)
                self.assertEqual(WEBSITE.sync_pages(root), [page])
                self.assertIn("Updated", page.read_text())
                self.assertEqual(WEBSITE.sync_pages(root), [])
            PREPARE.prepare_sitemap(site)
            self.assertIn("Guide.HtMl", (site / "sitemap.xml").read_text())
            self.assertFalse(any(e.startswith("sitemap.xml:") for e in VERIFY.check_site(site)[3]))

    def test_sync_preserves_authored_line_endings(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            page = site / "index.html"
            before = b"<main>One\r\nTwo\nThree</main>\r\n    <!-- website:footer:start -->"
            after = b"    <!-- website:footer:end -->\r\n</html>"
            with (
                patch.object(website_i18n, "languages", return_value=[]),
                patch.object(WEBSITE, "shared_blocks", return_value={"footer": "New\nFooter\n"}),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                for newline in (b"\r\n", b"\n", b"\r"):
                    with self.subTest(newline=newline):
                        original = before + newline + b"Old" + newline + after
                        page.write_bytes(original)
                        with self.assertRaisesRegex(ValueError, "Shared HTML is stale"):
                            WEBSITE.sync_pages(root, check=True)
                        self.assertEqual(page.read_bytes(), original)
                        self.assertEqual(WEBSITE.sync_pages(root), [page])
                        expected = original.replace(b"Old", b"New" + newline + b"Footer")
                        self.assertEqual(page.read_bytes(), expected)
                        self.assertEqual(WEBSITE.sync_pages(root, check=True), [])

    def test_sync_rolls_back_earlier_pages_when_a_later_page_is_locked(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            first, last = site / "a.html", site / "z.html"
            original = "    <!-- website:footer:start -->\nOld\n    <!-- website:footer:end -->"
            for page in (first, last):
                page.write_text(original)
            replace = Path.replace

            def fail_last(path, destination):
                if destination == last:
                    raise PermissionError("page locked")
                return replace(path, destination)

            with (
                patch.object(website_i18n, "languages", return_value=[]),
                patch.object(WEBSITE, "shared_blocks", return_value={"footer": "New\n"}),
                patch.object(Path, "replace", fail_last),
                self.assertRaisesRegex(PermissionError, "page locked"),
            ):
                WEBSITE.sync_pages(root)
            self.assertEqual(first.read_text(), original)
            self.assertEqual(last.read_text(), original)
            self.assertEqual(list(site.parent.iterdir()), [site])

    def test_interrupted_sync_reports_retained_staging(self):
        for command in ("sync", "serve"):
            for after_publish in (False, True):
                with self.subTest(command=command, after_publish=after_publish), tempfile.TemporaryDirectory() as directory:
                    root = Path(directory).resolve()
                    site = root / "website/public"
                    site.mkdir(parents=True)
                    first, last = site / "a.html", site / "z.html"
                    original = "    <!-- website:footer:start -->\nOld\n    <!-- website:footer:end -->"
                    for page in (first, last):
                        page.write_text(original, encoding="utf-8")
                    replace = Path.replace

                    def replace_page(path, destination):
                        if not after_publish and destination == last:
                            raise KeyboardInterrupt
                        return replace(path, destination)

                    cleanup = KeyboardInterrupt() if after_publish else OSError("staging locked")
                    with (
                        patch.object(sys, "argv", ["website.py", command]),
                        patch.object(WEBSITE, "ThreadingHTTPServer") as server,
                        patch.object(WEBSITE, "__file__", str(root / "scripts/website.py")),
                        patch.object(website_i18n, "languages", return_value=[]),
                        patch.object(WEBSITE, "shared_blocks", return_value={"footer": "New\n"}),
                        patch.object(Path, "replace", replace_page),
                        patch.object(website_i18n.shutil, "rmtree", side_effect=cleanup),
                        contextlib.redirect_stderr(io.StringIO()) as error,
                    ):
                        self.assertEqual(WEBSITE.main(), 130)

                    if command == "serve":
                        server.return_value.__exit__.assert_called_once()
                        server.return_value.__enter__.return_value.serve_forever.assert_not_called()
                    staging, = site.parent.glob(".sync-*")
                    expected = original.replace("Old", "New") if after_publish else original
                    for page in (first, last):
                        self.assertEqual(page.read_text(encoding="utf-8"), expected)
                    self.assertEqual(list(site.glob(".sync-*")), [])
                    self.assertIn(str(staging), error.getvalue())
                    self.assertIn("Pages were published." if after_publish else "staging locked", error.getvalue())

    def test_preview_bind_failure_does_not_rewrite_sources_or_publish(self):
        with (
            patch.object(sys, "argv", ["website.py", "serve"]),
            patch.object(WEBSITE, "sync_pages") as sync,
            patch.object(WEBSITE, "run_script") as build,
            patch.object(WEBSITE, "ThreadingHTTPServer", side_effect=OSError("address in use")),
            contextlib.redirect_stderr(io.StringIO()) as error,
        ):
            self.assertEqual(WEBSITE.main(), 1)
        self.assertIn("address in use", error.getvalue())
        sync.assert_not_called()
        build.assert_not_called()

    def test_preview_stops_quietly_after_startup(self):
        with (
            patch.object(sys, "argv", ["website.py", "serve"]),
            patch.object(WEBSITE, "sync_pages"),
            patch.object(WEBSITE, "run_script"),
            patch.object(WEBSITE, "ThreadingHTTPServer") as serve,
            contextlib.redirect_stdout(io.StringIO()) as output,
            contextlib.redirect_stderr(io.StringIO()) as error,
        ):
            server = serve.return_value.__enter__.return_value
            server.server_port = 4173
            server.serve_forever.side_effect = KeyboardInterrupt
            self.assertEqual(WEBSITE.main(), 0)
        self.assertEqual(error.getvalue(), "")
        self.assertIn("Preview: http://127.0.0.1:4173/", output.getvalue())

    def test_sync_multiline_metadata(self):
        with website_project("templates") as root:
            page = root / "website/public/index.html"
            page.parent.mkdir(parents=True)
            regions = {
                name: f"    <!-- website:{name}:start -->\nOld\n    <!-- website:{name}:end -->\n"
                for name in ("sharing", "theme", "header", "footer")
            }
            source = (
                '<html><head><title>First\nSecond</title>\n<meta name="description" content="Third\nFourth">\n'
                f'{regions["sharing"]}{regions["theme"]}</head><body>\n'
                f'{regions["header"]}{regions["footer"]}</body></html>\n'
            )
            page.write_bytes(source.replace("\n", "\r\n").encode())
            self.assertEqual(WEBSITE.sync_pages(root), [page])
            result = page.read_bytes()
            self.assertNotIn(b"\r\r\n", result)
            self.assertIn(b'property="og:title" content="First\r\n    Second"', result)
            self.assertIn(b'property="og:description" content="Third\r\n    Fourth"', result)
            self.assertEqual(WEBSITE.sync_pages(root, check=True), [])

    def test_sync_leaves_marker_examples_untouched(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/index.html"
            page.parent.mkdir(parents=True)
            region = "    <!-- website:footer:start -->\nOld\n    <!-- website:footer:end -->\n"
            with patch.object(WEBSITE, "shared_blocks", return_value={"footer": "New\n"}):
                for example in (f"<script>const sample = `{region}`;</script>", f"<template>{region}</template>"):
                    with self.subTest(example=example):
                        page.write_text(example)
                        with self.assertRaisesRegex(ValueError, "needs one footer"):
                            WEBSITE.sync_pages(root)
                        self.assertEqual(page.read_text(), example)
                        page.write_text(example + region)
                        self.assertEqual(WEBSITE.sync_pages(root), [page])
                        self.assertEqual(page.read_text(), example + region.replace("Old", "New"))

    def test_sync_rejects_nested_shared_regions_before_writing(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            page = site / "guide.html"
            source = ("    <!-- website:footer:start -->\n    <!-- website:header:start -->\n"
                      "    <!-- website:header:end -->\nAuthored paragraph\n    <!-- website:footer:end -->")
            page.write_text(source)
            with patch.object(WEBSITE, "shared_blocks", return_value={"header": "H\n", "footer": "F\n"}):
                with self.assertRaisesRegex(ValueError, "overlap"):
                    WEBSITE.sync_pages(root)
            self.assertEqual(page.read_text(), source)

    def test_sync_reads_language_inventory_once_and_refreshes_next_time(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            templates = root / "website/templates"
            site.mkdir(parents=True)
            templates.mkdir()
            source = '<head><title>Guide</title><meta name="description" content="Example"></head>\n'
            for name in ("sharing", "theme", "header", "footer"):
                (templates / f"{name}.html.tmpl").write_text("$language_picker\n" if name == "header" else "\n")
                source += f"    <!-- website:{name}:start -->\n    <!-- website:{name}:end -->\n"
            for route in ("first.html", "second.html"):
                (site / route).write_text(source)
            inventory = [{"code": "en", "name": "English", "dir": "ltr"}]
            with patch.object(website_i18n, "languages", return_value=inventory) as read:
                WEBSITE.sync_pages(root)
                self.assertEqual(read.call_count, 1)
                inventory.append({"code": "de", "name": "Deutsch", "dir": "ltr"})
                WEBSITE.sync_pages(root)
                self.assertEqual(read.call_count, 2)
            self.assertIn("de/second.html", (site / "second.html").read_text())

    def test_sync_reuses_templates_and_reloads_edits_on_the_next_pass(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            templates = root / "website/templates"
            site.mkdir(parents=True)
            templates.mkdir()
            regions = ("sharing", "theme", "header", "footer")
            for name in regions:
                (templates / f"{name}.html.tmpl").write_text("$title\n")
            for name in ("First", "Second"):
                source = f'<head><title>{name}</title><meta name="description" content="Example"></head>\n'
                for region in regions:
                    source += f"    <!-- website:{region}:start -->\n    <!-- website:{region}:end -->\n"
                (site / f"{name}.html").write_text(source)
            with patch.object(Path, "read_text", autospec=True, side_effect=Path.read_text) as read:
                WEBSITE.sync_pages(root)
                self.assertEqual(sum(call.args[0].parent == templates for call in read.call_args_list), 4)
            (templates / "header.html.tmpl").write_text("Updated $title\n")
            WEBSITE.sync_pages(root)
            for name in ("First", "Second"):
                self.assertIn(f"Updated {name}", (site / f"{name}.html").read_text())

    def test_new_page_rejects_generated_translation_routes_before_writing(self):
        with website_project("public", "templates") as root:
            site = root / "website/public"
            with patch.object(website_i18n, "languages", return_value=[
                {"code": "en", "name": "English", "dir": "ltr", "readme": "README.md"},
                {"code": "fr", "name": "French", "dir": "ltr", "readme": "README.fr.md"},
            ]):
                with self.assertRaisesRegex(ValueError, "translation"):
                    WEBSITE.new_page(root, "fr/guides", "Guide", "Example")
                self.assertFalse((site / "fr").exists())
                page = WEBSITE.new_page(root, "blog/fr", "Guide", "Example")
                self.assertTrue(page.is_file())

    def test_new_english_source_cannot_displace_an_authored_edition(self):
        for filename in ("index.html", "index.md"):
            with self.subTest(filename=filename), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                site = root / "website/public"
                existing = site / "fr/guides/demo" / filename
                existing.parent.mkdir(parents=True)
                existing.write_text("Authored edition")
                templates = root / "website/templates"
                templates.mkdir(parents=True)
                (templates / "page.html").write_text("<main>$title</main>")
                with (
                    patch.object(website_i18n, "languages", return_value=[{"code": "en"}, {"code": "fr"}]),
                    patch.object(WEBSITE, "shared_blocks", return_value={}),
                    self.assertRaisesRegex(ValueError, f"fr/guides/demo/{filename}"),
                ):
                    WEBSITE.new_page(root, "guides/demo", "Demo", "Guide")
                self.assertFalse((site / "guides").exists())
                self.assertEqual(existing.read_text(), "Authored edition")

    def test_new_page_rejects_files_blocking_an_edition_directory(self):
        for route in ("fr/guides", "fr/guides/demo"):
            with self.subTest(route=route), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                site = root / "website/public"
                blocker = site / route
                blocker.parent.mkdir(parents=True)
                blocker.write_text("Authored file")
                template = root / "website/templates/page.html"
                template.parent.mkdir(parents=True)
                template.write_text("<main>$title</main>")
                with (
                    patch.object(website_i18n, "languages", return_value=[{"code": "en"}, {"code": "fr"}]),
                    patch.object(WEBSITE, "shared_blocks", return_value={}),
                    self.assertRaisesRegex(ValueError, route),
                ):
                    WEBSITE.new_page(root, "guides/demo", "Demo", "Guide")
                self.assertFalse((site / "guides").exists())
                self.assertEqual(blocker.read_text(), "Authored file")

    def test_new_page_preserves_a_draft_created_after_preflight(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            templates = root / "website/templates"
            templates.mkdir(parents=True)
            (templates / "page.html").write_text("<main>$title</main>")
            page = root / "website/public/demo/index.html"

            def finish_other_draft(*args, **kwargs):
                page.parent.mkdir(parents=True)
                page.write_text("Another author's draft")
                return {}

            with patch.object(website_i18n, "languages", return_value=[{"code": "en"}]), patch.object(
                WEBSITE, "shared_blocks", side_effect=finish_other_draft
            ), self.assertRaisesRegex(ValueError, "Page already exists: demo/index.html"):
                WEBSITE.new_page(root, "demo", "Demo", "Guide")
            self.assertEqual(page.read_text(), "Another author's draft")

    def test_new_page_rejects_linked_route_directories(self):
        for route in ("demo", "fr/demo"):
            with self.subTest(route=route), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                site = root / "website/public"
                target = site / "other"
                target.mkdir(parents=True)
                link = site / route
                link.parent.mkdir(exist_ok=True)
                link.symlink_to(target, target_is_directory=True)
                templates = root / "website/templates"
                templates.mkdir()
                (templates / "page.html").write_text("<main>$title</main>")
                inventory = [{"code": "en"}, {"code": "fr"}]
                with patch.object(website_i18n, "languages", return_value=inventory), patch.object(
                    WEBSITE, "shared_blocks", return_value={}
                ), self.assertRaisesRegex(ValueError, "link"):
                    WEBSITE.new_page(root, "demo", "Demo", "Guide")
                self.assertFalse((target / "index.html").exists())
                self.assertFalse((site / "demo/index.html").exists())

    def test_new_page_preserves_dangling_html_links(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            templates = root / "website/templates"
            templates.mkdir(parents=True)
            (templates / "page.html").write_text("<main>$title</main>")
            inventory = [{"code": "en"}, {"code": "fr"}]
            for route in ("demo", "fr/demo"):
                page = site / route / "index.html"
                page.parent.mkdir(parents=True, exist_ok=True)
                page.symlink_to("reserved.html")
                with patch.object(website_i18n, "languages", return_value=inventory), patch.object(
                    WEBSITE, "shared_blocks", return_value={}
                ), self.assertRaisesRegex(ValueError, "demo/index.html"):
                    WEBSITE.new_page(root, "demo", "Demo", "Guide")
                self.assertTrue(page.is_symlink())
                self.assertFalse(page.with_name("reserved.html").exists())
                page.unlink()
                self.assertFalse((site / "demo/index.html").exists())

    def test_new_page_preserves_future_translated_download_for_mixed_case_html(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            original = site / "guides/index.HtMl"
            original.parent.mkdir(parents=True)
            original.write_text("<html><head><title>Guide</title></head><body><main>Guide</main></body></html>")
            templates = root / "website/templates"
            templates.mkdir()
            (templates / "page.html").write_text("<main>$title</main>")
            with (
                patch.object(website_i18n, "languages", return_value=[{"code": "en"}, {"code": "fr"}]),
                patch.object(WEBSITE, "shared_blocks", return_value={}),
                self.assertRaisesRegex(ValueError, "translation"),
            ):
                WEBSITE.new_page(root, "fr/guides", "Guide", "Example")
            self.assertFalse((site / "fr").exists())

    def test_new_page_rejects_a_shared_download_with_mixed_case_html(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            templates = root / "website/templates"
            templates.mkdir(parents=True)
            (templates / "page.html").write_text("<main>$title</main>")
            with (
                patch.object(website_i18n, "languages", return_value=[{"code": "en"}, {"code": "fr"}]),
                patch.object(WEBSITE, "shared_blocks", return_value={}),
            ):
                for route, prefix in (("one", ""), ("two", "fr")):
                    existing = site / prefix / route / "index.HtMl"
                    existing.parent.mkdir(parents=True)
                    existing.write_text("<main>Existing</main>")
                    if existing.with_suffix(".html").exists():
                        self.skipTest("Requires case-sensitive filenames")
                    with self.assertRaisesRegex(ValueError, "index.md"):
                        WEBSITE.new_page(root, route, "Demo", "Guide")
                    self.assertFalse((site / route / "index.html").exists())
                    self.assertEqual(existing.read_text(), "<main>Existing</main>")
                self.assertTrue(WEBSITE.new_page(root, "other", "Other", "Guide").is_file())

    def test_new_page_rejects_an_existing_markdown_download_before_writing(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            download = root / "website/public/guides/demo/index.md"
            download.parent.mkdir(parents=True)
            download.write_text("Handwritten reference")
            templates = root / "website/templates"
            templates.mkdir(parents=True)
            (templates / "page.html").write_text("<main>$title</main>")
            with patch.object(WEBSITE, "shared_blocks", return_value={}):
                with self.assertRaisesRegex(ValueError, "guides/demo/index.md"):
                    WEBSITE.new_page(root, "guides/demo", "Demo", "Guide")
                self.assertFalse(download.with_suffix(".html").exists())
                self.assertEqual(download.read_text(), "Handwritten reference")
                sibling = WEBSITE.new_page(root, "guides/other", "Other", "Guide")
                self.assertTrue(sibling.is_file())

    def test_new_page_cannot_turn_a_published_markdown_download_into_a_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            (site / "guides").mkdir(parents=True)
            (site / "guides/index.html").write_text("<main>Guide</main>")
            templates = root / "website/templates"
            templates.mkdir()
            (templates / "page.html").write_text("<main>$title</main>")
            with (
                patch.object(website_i18n, "languages", return_value=[{"code": "en"}, {"code": "fr"}]),
                patch.object(WEBSITE, "shared_blocks", return_value={}),
            ):
                for route in ("guides/index.md/demo", "fr/guides/index.md/demo"):
                    with self.subTest(route=route), self.assertRaisesRegex(ValueError, "guides/index.md"):
                        WEBSITE.new_page(root, route, "Demo", "Guide")
                    self.assertFalse((site / route).parent.exists())
                self.assertTrue(WEBSITE.new_page(root, "guides/other.md/demo", "Demo", "Guide").is_file())

    def test_new_page_preserves_guide_index_routes_across_editions(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            templates = root / "website/templates"
            templates.mkdir(parents=True)
            (templates / "page.html").write_text("<main>$title</main>", encoding="utf-8")
            inventory = [{"code": "en"}, {"code": "fr"}]
            with (
                patch.object(website_i18n, "languages", return_value=inventory),
                patch.object(WEBSITE, "shared_blocks", return_value={}),
            ):
                for route in ("guide-search.json/demo", "FR/Guide-Search.JSON/notes"):
                    with self.subTest(route=route), self.assertRaisesRegex(ValueError, "guide-search.json"):
                        WEBSITE.new_page(root, route, "Guide", "Example")
                self.assertFalse((root / "website/public").exists())
                page = WEBSITE.new_page(root, "blog/guide-search.json/demo", "Guide", "Example")
                self.assertTrue(page.is_file())

    def test_new_page_rejects_generated_file_ancestors(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            templates = root / "website/templates"
            templates.mkdir(parents=True)
            (templates / "page.html").write_text("<main>$title</main>")
            with patch.object(WEBSITE, "shared_blocks", return_value={}):
                for route in ("sitemap.xml/demo", "SiteMap.XML/demo", "Examples/Notes-Example.ZIP/info",
                              "examples/notes-example.zip/info", "favicon.ico/help",
                              ".well-known/ard.json/demo", "assets/rea-social-card.png/detail"):
                    with self.subTest(route=route), self.assertRaisesRegex(ValueError, "generated file"):
                        WEBSITE.new_page(root, route, "Guide", "Example")
                self.assertFalse((root / "website/public").exists())
                page = WEBSITE.new_page(root, "blog/sitemap.xml/demo", "Guide", "Example")
                self.assertTrue(page.is_file())

    def test_new_pages_cannot_occupy_generated_redirect_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            templates = root / "website/templates"
            templates.mkdir(parents=True)
            (templates / "page.html").write_text("<main>$title</main>")
            with patch.object(WEBSITE, "shared_blocks", return_value={}):
                for route in (
                    "showcases", "environments/demo", "ShowCases", "Environments/demo",
                    "_redirects", "_Redirects/demo",
                ):
                    with self.subTest(route=route), self.assertRaisesRegex(ValueError, "redirect"):
                        WEBSITE.new_page(root, route, "Guide", "Example")
                self.assertFalse((root / "website/public").exists())
                for route in ("guides/showcases", "guides/_redirects"):
                    page = WEBSITE.new_page(root, route, "Guide", "Example")
                    self.assertTrue(page.is_file())

    def test_new_page_cleanup_preserves_creation_and_write_failure(self):
        with website_project("public", "templates") as root:
            page = root / "website/public/blog/cleanup/index.html"
            with (
                patch.object(WEBSITE.shutil, "rmtree", side_effect=OSError("staging locked")),
                patch.object(Path, "write_text", side_effect=OSError("disk full")),
                self.assertRaisesRegex(OSError, "disk full") as failed,
            ):
                WEBSITE.new_page(root, "blog/cleanup", "Demo", "Example")
            self.assertFalse(page.exists())
            self.assertIn("staging locked", failed.exception.__notes__[0])
            with (
                patch.object(WEBSITE.shutil, "rmtree", side_effect=OSError("staging locked")),
                self.assertRaisesRegex(OSError, "staging locked") as created,
            ):
                WEBSITE.new_page(root, "blog/cleanup", "Demo", "Example")
            self.assertTrue(page.is_file())
            self.assertIn(f"Created {page.relative_to(root)}", created.exception.__notes__[0])
            self.assertIn(".new-page-", created.exception.__notes__[0])

    def test_new_page_failed_write_leaves_the_route_available(self):
        with website_project("public", "templates") as root:
            page = root / "website/public/blog/write-failure/index.html"
            open_file = Path.open

            def fail_after_prefix(path, mode="r", *args, **kwargs):
                if path.name == "index.html" and mode in ("w", "x"):
                    with open_file(path, mode, *args, **kwargs) as output:
                        output.write("partial")
                        raise OSError("disk full")
                return open_file(path, mode, *args, **kwargs)

            with patch.object(Path, "open", fail_after_prefix), self.assertRaisesRegex(OSError, "disk full"):
                WEBSITE.new_page(root, "blog/write-failure", "Demo", "Example")
            self.assertFalse(page.exists())
            self.assertEqual(WEBSITE.new_page(root, "blog/write-failure", "Demo", "Example"), page)
            self.assertIn("</html>", page.read_text(encoding="utf-8"))

    def test_new_page_reports_the_created_page_when_staging_cleanup_is_interrupted(self):
        with website_project("public", "templates") as root:
            page = root / "website/public/blog/cleanup/index.html"
            with (
                patch.object(sys, "argv", ["website.py", "new-page", "blog/cleanup", "--title", "Demo", "--description", "Example"]),
                patch.object(WEBSITE, "__file__", str(root / "scripts/website.py")),
                patch.object(shutil, "rmtree", side_effect=KeyboardInterrupt()),
                contextlib.redirect_stderr(io.StringIO()) as error,
            ):
                self.assertEqual(WEBSITE.main(), 130)
            staging, = (root / "website").glob(".new-page-*")
            self.assertIn(str(staging), error.getvalue())
            self.assertIn(f"Created {page.relative_to(root)}", error.getvalue())
            self.assertIn("</html>", page.read_text(encoding="utf-8"))

    def test_new_page_escapes_metadata_stays_a_draft_and_joins_sitemap_when_ready(self):
        with website_project("public", "templates") as root:
            site = root / "website/public"
            WEBSITE.sync_pages(root)
            shutil.copyfile(ROOT / "website/_site/assets/rea-social-card.png", site / "assets/rea-social-card.png")
            shutil.copytree(ROOT / "website/_site/assets/share", site / "assets/share")
            PREPARE.prepare_notes_example(site)
            page = WEBSITE.new_page(root, "blog/new-example", 'A <test> & "result"', 'Check "quotes" & <markup>.')
            source = page.read_text()
            self.assertIn('href="../../blog/" aria-current="true"', source)
            self.assertNotIn('aria-current="page"', source)
            self.assertIn('href="../blog/" aria-current="page"', (site / "blog/index.html").read_text())
            self.assertIn('href="../../assets/styles.css"', source)
            self.assertIn("A &lt;test&gt; &amp; &quot;result&quot;", source)
            with self.assertRaisesRegex(ValueError, "Page already exists"):
                WEBSITE.new_page(root, "blog/new-example", "Another page", "Description")
            with self.assertRaises(ValueError):
                WEBSITE.new_page(root, "../outside", "Title", "Description")
            WEBSITE.sync_pages(root, check=True)
            PREPARE.prepare_sitemap(site)
            self.assertNotIn("https://rea.tools/blog/new-example/", (site / "sitemap.xml").read_text())
            page.write_text(source.replace('    <meta name="robots" content="noindex" />\n', ''))
            PREPARE.prepare_sitemap(site)
            self.assertIn("https://rea.tools/blog/new-example/", (site / "sitemap.xml").read_text())
            self.assertEqual(VERIFY.check_site(site)[3], [])

    def test_breadcrumb_data_follows_the_visible_trail_in_any_html_form(self):
        url = "https://rea.tools/vi/showcase/ctf/"
        expected = [
            {"@type": "ListItem", "position": 1, "name": "Trang chủ", "item": "https://rea.tools/vi/"},
            {"@type": "ListItem", "position": 2, "name": "Nghiên cứu", "item": "https://rea.tools/vi/showcase/"},
            {"@type": "ListItem", "position": 3, "name": "CTF flag checker"},
        ]
        for trail in (
            '<p class="breadcrumb"><a href="../../">Trang chủ</a> / <a href="../">Nghiên cứu</a> / CTF flag checker</p>',
            '<p id="trail" class="page breadcrumb">\n  <a href="../../">Trang\n chủ</a>\n  /\n  <a class="x" href="../">Nghiên cứu</a>\n  / CTF <em>flag</em>\n  checker\n</p>',
        ):
            with self.subTest(trail=trail):
                data = PREPARE.breadcrumb_list(f"<html><body><main>{trail}</main></body></html>", url)
                self.assertEqual(data["itemListElement"], expected)
        for page in ("<p>No trail</p>", '<p class="breadcrumb">Draft</p>', '<p class="breadcrumb"><a href="../">Home</a></p>'):
            with self.subTest(page=page):
                self.assertIsNone(PREPARE.breadcrumb_list(page, url))

    def test_inline_svg_use_checks_the_selected_external_symbol(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            missing_sprite = "https://raw.githubusercontent.com/morluto/rea/main/website/public/deleted.svg#icon"
            (site / "index.html").write_text(
                '<svg><use href="icons.svg#absent"/><use xlink:href="icons.svg#ok"/>'
                '<use href="icons.svg#ok" xlink:href="icons.svg#ignored"/>'
                '<use href="http://rea.tools/icons.svg#invalid"/>'
                f'<use href="{missing_sprite}"/>'
                '<foreignObject><use href="icons.svg#not-svg"/></foreignObject></svg>'
                '<template><svg><use href="icons.svg#inert"/></svg></template>')
            (site / "icons.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"><symbol id="ok"/></svg>')
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "missing SVG fragment" in e],
                             ["index.html: missing SVG fragment: icons.svg#absent"])
            self.assertEqual([e for e in errors if "website URL must use" in e], [
                "index.html: website URL must use https://rea.tools: http://rea.tools/icons.svg#invalid",
            ])
            self.assertEqual(VERIFY.check_repository_links(root), [
                f"website/public/index.html: missing repository file: {missing_sprite}",
            ])

    def test_repository_downloads_in_standalone_styles_and_figures(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            public = root / "website/public"
            public.mkdir(parents=True)
            raw = "https://raw.githubusercontent.com/morluto/rea/main/missing.png"
            (public / "art.CSS").write_text(f'.hero {{background:url("{raw}")}}')
            (public / "art.SVG").write_text(
                f'<svg xmlns="http://www.w3.org/2000/svg"><image href="{raw}"/>'
                '<image href="sibling.png"/></svg>')
            self.assertCountEqual(VERIFY.check_repository_links(root), [
                f"website/public/art.{suffix}: missing repository file: {raw}" for suffix in ("CSS", "SVG")
            ])
            (root / "missing.png").touch()
            self.assertEqual(VERIFY.check_repository_links(root), [])

    def test_repository_checks_include_inline_svg_presentation_targets(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            raw = "https://raw.githubusercontent.com/morluto/rea/main/website/public/"
            paint = raw + "palette.svg#paint"
            cursor = raw + "cursor.png"
            (site / "index.html").write_text(
                f'<svg><path fill="url({paint})" cursor="url({cursor}), auto"/></svg>'
                f'<template><svg><path stroke="url({raw}inert.svg#stroke)"/></svg></template>',
                encoding="utf-8")
            self.assertCountEqual(VERIFY.check_repository_links(root), [
                f"website/public/index.html: missing repository file: {url}" for url in (paint, cursor)
            ])
            (site / "palette.svg").write_text('<svg><pattern id="paint"/></svg>', encoding="utf-8")
            (site / "cursor.png").touch()
            self.assertEqual(VERIFY.check_repository_links(root), [])

    def test_stylesheet_paints_resolve_svg_fragments_without_treating_images_as_paints(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text('<style>.icon { fill:url(colors.svg#missing) }</style>')
            (site / "colors.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{stroke:url(#stale)}</style></svg>')
            (site / "theme.css").write_text(
                '@media screen { .icon { filter:url(colors.svg#gone);background:url(colors.svg#view) } }')
            errors = VERIFY.check_site(site)[3]
            self.assertCountEqual([e for e in errors if "missing SVG fragment" in e], [
                "index.html: missing SVG fragment: colors.svg#missing",
                "colors.svg: missing SVG fragment: #stale",
                "theme.css: missing SVG fragment: colors.svg#gone",
            ])

    def test_linked_stylesheet_fragments_use_each_document_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "css").mkdir()
            linked = '<link rel="stylesheet" href="css/theme.css?build=1">'
            imported = '<style>@import "css/theme.css";</style>'
            (site / "index.html").write_text(linked + '<svg><g id="paint"/><g id="imported"/></svg>')
            (site / "second.html").write_text(linked + '<svg><g id="imported"/></svg>')
            (site / "third.html").write_text(imported + '<svg><g id="paint"/></svg>')
            (site / "art.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg">'
                '<style>@import "css/theme.css";</style><g id="paint"/></svg>')
            (site / "defs.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"><g id="valid"/></svg>')
            (site / "css/theme.css").write_text(
                '@import url("nested.css"); .icon { fill:url(#paint);'
                ' filter:url(../defs.svg#valid); background:url(#media-fragment) }')
            (site / "css/nested.css").write_text('.icon { filter:url(#imported) }')
            (site / "css/unlinked.css").write_text('.icon { filter:url(#unlinked) }')
            errors = VERIFY.check_site(site)[3]
            self.assertCountEqual([e for e in errors
                                   if "missing local target" in e or "missing HTML fragment" in e
                                   or "missing SVG fragment" in e], [
                "second.html (stylesheet css/theme.css): missing HTML fragment: #paint",
                "third.html (stylesheet css/nested.css): missing HTML fragment: #imported",
                "art.svg (stylesheet css/nested.css): missing SVG fragment: #imported",
            ])

    def test_svg_style_paint_in_inline_svg_checks_element_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<svg><g id="ok"/><path style="fill:url(#missing);stroke:url(#ok)"/></svg>')
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "missing HTML fragment" in e],
                             ["index.html: missing HTML fragment: #missing"])

    def test_svg_style_paint_checks_local_and_external_fragment_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "colors.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"><g id="ok"/></svg>')
            (site / "icon.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg"><path style="fill:url(#missing);'
                'stroke:url(colors.svg#lost);filter:url(colors.svg#ok);cursor:url(colors.svg#point),auto"/></svg>')
            errors = VERIFY.check_site(site)[3]
            self.assertCountEqual([e for e in errors if e.startswith("icon.svg:")], [
                "icon.svg: missing SVG fragment: #missing",
                "icon.svg: missing SVG fragment: colors.svg#lost",
            ])

    def test_svg_presentation_urls_check_paint_and_filter_fragments(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<svg><rect fill="url(defs.svg#paint)" stroke="url(defs.svg#%6Fk)"/>'
                '<path filter="url(#blur)" marker-end="url(#arrow)"/><filter id="blur"/></svg>'
                '<template><svg><path fill="url(defs.svg#ignored)"/></svg></template>', encoding="utf-8")
            (site / "chart.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg"><path clip-path="url(#gone)" '
                'filter="url(defs.svg#shadow)" cursor="url(cursor.png), auto"/></svg>', encoding="utf-8")
            (site / "defs.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg"><linearGradient id="ok"/></svg>', encoding="utf-8")
            errors = VERIFY.check_site(site)[3]
            self.assertCountEqual([e for e in errors if "missing SVG fragment" in e], [
                "index.html: missing SVG fragment: defs.svg#paint",
                "chart.svg: missing SVG fragment: #gone",
                "chart.svg: missing SVG fragment: defs.svg#shadow",
            ])
            self.assertEqual(errors.count("chart.svg: missing local target: cursor.png"), 1)
            self.assertEqual([e for e in errors if "missing HTML fragment" in e],
                             ["index.html: missing HTML fragment: #arrow"])

    def test_inline_svg_presentation_fragments_require_element_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<a name="paint"></a><svg>'
                '<path fill="url(#paint)" filter="url(#top)" marker-end="url(#%6Fk)"/>'
                '<marker id="ok"/></svg>', encoding="utf-8")
            errors = [error for error in VERIFY.check_site(site)[3] if "missing HTML fragment" in error]
            self.assertCountEqual(errors, [
                "index.html: missing HTML fragment: #paint",
                "index.html: missing HTML fragment: #top",
            ])

    def test_svg_file_targets_exclude_directory_indexes(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "docs").mkdir()
            (site / "docs/index.html").write_text("<h1>Docs</h1>")
            (site / "asset.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"/>')
            references = (
                '<a href="docs/">Docs</a><image href="asset.svg"/>'
                '<image href="docs/?image"/><feImage xlink:href="docs/?filter"/>'
                '<script href="docs/?script"></script>'
            )
            (site / "index.html").write_text(f'<img src="chart.svg"><svg>{references}</svg>')
            (site / "chart.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'
                f'{references}</svg>')
            self.assertCountEqual([e for e in VERIFY.check_site(site)[3] if "missing local target" in e],
                                  [f"{page}: missing local target: docs/?{kind}"
                                   for page in ("chart.svg", "index.html")
                                   for kind in ("image", "filter", "script")])

    def test_svg_presentation_targets_do_not_resolve_directory_indexes(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "palette").mkdir()
            (site / "palette/index.html").write_text('<p id="blur">Example</p>', encoding="utf-8")
            (site / "index.html").write_text('<svg><path filter="url(palette/#blur)"/></svg>', encoding="utf-8")
            (site / "chart.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg"><path filter="url(palette/#blur)"/></svg>',
                encoding="utf-8")
            errors = [error for error in VERIFY.check_site(site)[3] if "missing local target" in error]
            self.assertCountEqual(errors, [
                "index.html: missing local target: palette/#blur",
                "chart.svg: missing local target: palette/#blur",
            ])

    def test_svg_animation_targets_check_the_selected_href(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<h1>Home</h1><img src="motion.svg"><svg><animate href="motion.svg#inline"/></svg>')
            (site / "motion.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'
                '<rect id="box"/><animate href="#lost"/><set xlink:href="#state"/>'
                '<animateTransform href="#box" xlink:href="#ignored"/><animateMotion href="#path"/>'
                '<animateTransform href="#shape"/><a href="#box">Go</a></svg>')
            errors = VERIFY.check_site(site)[3]
            self.assertCountEqual([e for e in errors if "missing SVG fragment" in e], [
                "index.html: missing SVG fragment: motion.svg#inline",
                *(f"motion.svg: missing SVG fragment: #{target}" for target in ("lost", "state", "path", "shape")),
            ])

    def test_svg_geometry_and_inline_paint_check_selected_fragments(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "defs.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"><path id="ok"/></svg>')
            (site / "index.html").write_text(
                '<svg><linearGradient href="defs.svg#paint"/><text><textPath href="defs.svg#ok" '
                'xlink:href="defs.svg#ignored"/></text><mpath xlink:href="defs.svg#motion"/></svg>')
            (site / "figure.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg"><text><textPath href="defs.svg#curve"/></text>'
                '<mpath href="#missing"/><a href="defs.svg#view">Link</a></svg>')
            errors = VERIFY.check_site(site)[3]
            self.assertCountEqual([e for e in errors if "missing SVG fragment" in e], [
                "index.html: missing SVG fragment: defs.svg#paint",
                "index.html: missing SVG fragment: defs.svg#motion",
                "figure.svg: missing SVG fragment: defs.svg#curve",
                "figure.svg: missing SVG fragment: #missing",
            ])

    def test_svg_paint_templates_must_resolve_the_selected_fragment(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "a.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'
                '<linearGradient href="z.svg#absent"/><pattern xlink:href="#lost"/>'
                '<radialGradient href="z.svg#ok" xlink:href="z.svg#ignored"/></svg>'
            )
            (site / "z.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"><linearGradient id="ok"/></svg>')
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "missing SVG fragment" in e], [
                "a.svg: missing SVG fragment: z.svg#absent",
                "a.svg: missing SVG fragment: #lost",
            ])

    def test_svg_use_checks_symbols_in_other_local_files_after_parsing(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text("<main>Demo</main>")
            (site / "a.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg">'
                '<use href="z.svg#missing"/><use href="z.svg?v=2#ok%2Did"/>'
                '<use href="https://rea.tools/z.svg#absent"/>'
                '<use href="https://example.org/z.svg#other"/><use href="#local"/>'
                '<g id="local"/></svg>')
            (site / "z.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"><symbol id="ok-id"/></svg>')
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "SVG fragment" in e],
                             ["a.svg: missing SVG fragment: z.svg#missing",
                              "a.svg: missing SVG fragment: https://rea.tools/z.svg#absent"])

    def test_unknown_xml_encodings_do_not_hide_other_artifact_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text('<a href="missing.png">Missing</a>')
            for encoding in ("unknown-rea-encoding", "shift_jis"):
                with self.subTest(encoding=encoding):
                    declaration = f'<?xml version="1.0" encoding="{encoding}"?>'
                    (site / "figure.svg").write_text(declaration + "<svg/>", encoding="ascii")
                    (site / "sitemap.xml").write_text(declaration + "<urlset/>", encoding="ascii")
                    errors = VERIFY.check_site(site)[3]
                    for expected in ("figure.svg: invalid SVG XML", "sitemap.xml: cannot read sitemap",
                                     "missing local target: missing.png", "robots.txt: authored crawl rules are missing"):
                        self.assertTrue(any(expected in error for error in errors), errors)

    def test_duplicate_svg_symbols_are_scoped_to_each_asset(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text("<main>Guide</main>")
            (site / "icons.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="play"/><g id="play"/>'
                '<use href="#play"/><use href="#missing"/></svg>')
            (site / "other.svg").write_text('<svg><g id="play"/></svg>')
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "duplicate SVG" in e],
                             ["icons.svg: duplicate SVG ID 'play'"])
            self.assertIn("icons.svg: missing SVG fragment: #missing", errors)

    def test_unreadable_svg_does_not_hide_other_artifact_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory).resolve()
            (site / "index.html").write_text('<a href="missing.png">Missing</a>', encoding="ascii")
            figure = site / "figure.svg"
            figure.write_text("<svg/>", encoding="ascii")
            (site / "sitemap.xml").write_text("<urlset/>", encoding="ascii")
            parse_xml = VERIFY.ET.parse

            def parse(path, *args, **kwargs):
                if path == figure:
                    raise PermissionError("fixture SVG is unreadable")
                return parse_xml(path, *args, **kwargs)

            with patch.object(VERIFY.ET, "parse", side_effect=parse):
                errors = VERIFY.check_site(site)[3]
            for expected in ("figure.svg: invalid SVG XML: fixture SVG is unreadable",
                             "missing local target: missing.png", "robots.txt: authored crawl rules are missing"):
                self.assertTrue(any(expected in error for error in errors), errors)

    def test_html_ids_must_be_nonempty_and_free_of_ascii_whitespace(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<div id></div><p id=""></p><p id="two words"></p><i id="a&#9;b"></i>'
                '<template><p id="not active"></p></template><span id="a&nbsp;b"></span>'
            )
            errors = VERIFY.check_site(site)[3]
            self.assertEqual(len([e for e in errors if "invalid HTML ID" in e]), 4)

    def test_preload_assets_require_files(self):
        asset_types = ("audio", "font", "image", "script", "style", "track", "video")
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "docs").mkdir()
            (site / "docs/index.html").write_text("<h1>Docs</h1>")
            (site / "asset.dat").write_bytes(b"asset")
            for asset_type in asset_types:
                with self.subTest(asset_type=asset_type):
                    (site / "index.html").write_text(
                        f'<link rel="PRELOAD" as="{asset_type.title()}" href="docs/?{asset_type}">'
                        f'<link rel="preload" as="{asset_type}" href="asset.dat">'
                        '<link rel="preload" as="fetch" href="docs/?fetch">')
                    errors = [e for e in VERIFY.check_site(site)[3] if "missing local target" in e]
                    self.assertEqual(errors, [f"index.html: missing local target: docs/?{asset_type}"])

    def test_assets_cannot_resolve_to_a_directory_index(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "docs").mkdir()
            (site / "docs/index.html").write_text("<h1>Docs</h1>")
            (site / "index.html").write_text(
                '<a href="docs/">Docs</a><iframe src="docs/"></iframe>'
                '<script src="docs/?js"></script><img src="docs" srcset="docs/?large 2x">'
                '<input type="IMAGE" src="docs/?input"><link rel="shortcut ICON" href="docs/?icon">'
                '<link rel="MANIFEST" href="docs/?manifest"><link rel="alternate" href="docs/">'
                '<link rel="apple-touch-icon-precomposed" href="docs/?touch">'
                '<link rel="apple-touch-startup-image" href="docs/?startup">'
                '<svg><image href="docs/?svg"/><image xlink:href="docs/?legacy"/>'
                '<feImage href="docs/?filter"/></svg>'
                '<video poster="docs/?poster"></video><link rel="stylesheet" href="docs/?css">')
            errors = VERIFY.check_site(site)[3]
            self.assertCountEqual([e for e in errors if "missing local target" in e], [
                f"index.html: missing local target: {target}"
                for target in ("docs/?js", "docs", "docs/?large", "docs/?poster", "docs/?css",
                               "docs/?input", "docs/?icon", "docs/?manifest", "docs/?touch",
                               "docs/?startup", "docs/?svg", "docs/?legacy", "docs/?filter")
            ])

    def test_filter_images_validate_the_selected_fragment(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<svg><g id="tile"/><filter id="preview">'
                '<feImage href="#tile" xlink:href="#unused"/>'
                '<feImage href="#missing"/><feImage xlink:href="filters.svg#tile"/>'
                '<feImage href="filters.svg#absent"/>'
                '</filter></svg>')
            (site / "filters.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg"><g id="tile"/>'
                '<filter id="preview"><feImage href="#tile"/><feImage href="#missing"/>'
                '</filter></svg>')
            errors = VERIFY.check_site(site)[3]
            self.assertCountEqual([error for error in errors
                                   if "missing HTML fragment" in error or "missing SVG fragment" in error], [
                "index.html: missing HTML fragment: #missing",
                "index.html: missing SVG fragment: filters.svg#absent",
                "filters.svg: missing SVG fragment: #missing",
            ])

    def test_blank_frame_sources_do_not_resolve_to_the_containing_page(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<iframe src=""></iframe><iframe src="  "></iframe><frame src>'
                '<iframe srcdoc="Inline"></iframe><iframe src="missing.html"></iframe>'
            )
            _, references, _, errors = VERIFY.check_site(site)
            self.assertEqual(references, 1)
            self.assertEqual(errors.count("index.html: empty src on <iframe>"), 2)
            self.assertIn("index.html: empty src on <frame>", errors)
            self.assertIn("index.html: missing local target: missing.html", errors)

    def test_blank_asset_sources_are_not_current_page_links(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<img src=""><script src="  "></script><video><source src></video>'
                '<input type="Image" src=""><input type="text">'
                '<input type="image" src="button.png"><img src="&nbsp;">'
                '<script>let value = 1</script><a href="">Reload</a><img src="missing.png">'
            )
            (site / "button.png").touch()
            (site / "\u00a0").touch()
            _, references, _, errors = VERIFY.check_site(site)
            self.assertEqual(references, 4)
            self.assertCountEqual([error for error in errors if "empty src" in error], [
                "index.html: empty src on <img>", "index.html: empty src on <script>",
                "index.html: empty src on <source>", "index.html: empty src on <input>",
            ])
            self.assertIn("index.html: missing local target: missing.png", errors)

    def test_css_feature_tests_do_not_request_placeholder_assets(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            (site / "site.css").write_text(
                '@import url("theme.css") supports(background: url("https://example.test/import-probe.png"));'
                '@import "https://example.test/palette.css";'
                '@supports (background: url("probe.png")) { .hero { background: url(real.png) } }'
                '@media screen { @supports not (mask: url("https://example.test/probe.svg")) {'
                '.icon { mask: url("https://example.test/actual.svg"); background: url(nested.png) } } }'
                '@font-face { font-family: Example; src: url(font.woff2) }',
                encoding="utf-8",
            )
            _, _, _, errors = VERIFY.check_site(site)
            discovery = AUDIT.external_links(root)
            with patch.object(AUDIT, "probe_url", return_value={"status": "ok"}) as probe:
                AUDIT.audit_links(discovery.links)
        self.assertEqual([error for error in errors if error.startswith("site.css:")], [
            "site.css: missing local target: theme.css",
            "site.css: missing local target: real.png",
            "site.css: missing local target: nested.png",
            "site.css: missing local target: font.woff2",
        ])
        self.assertEqual(discovery.skipped_sources, [])
        self.assertCountEqual([call.args[0] for call in probe.call_args_list], [
            "https://example.test/palette.css", "https://example.test/actual.svg",
        ])

    def test_guide_index_rejects_duplicate_section_destinations(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            guide = site / "guides/index.html"
            guide.parent.mkdir()
            source = ('<html><head><title>Guide</title></head><body><main><h1>Guide</h1>'
                      '<section id="same"><h2>Setup</h2></section>'
                      '<section id="same"><h2>Usage</h2></section></main></body></html>')
            guide.write_text(source)
            with self.assertRaisesRegex(ValueError, "Duplicate guide section ID"):
                PREPARE.prepare_markdown(site)
            self.assertEqual(guide.read_text(), source)
            self.assertFalse(guide.with_suffix(".md").exists())
            guide.write_text(source.replace('</section><section id="same">', ''))
            PREPARE.prepare_markdown(site)
            results = json.loads((site / "guide-search.json").read_text())
            self.assertEqual(results[0]["sections"], [["Setup", "same"]])

    def test_guide_search_rejects_drafts_even_with_valid_headings(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text('<head><meta name="guide-search" content="guide-search.json"></head>')
            (site / "draft.html").write_text('<head><meta name="robots" content="noindex"></head>'
                                             '<h2 id="install">Install</h2>')
            (site / "guide-search.json").write_text(json.dumps([
                {"title": "Draft", "path": "draft.html", "sections": [["Install", "install"]]},
            ]))
            self.assertIn("guide-search.json: search result points to a noindex page: draft.html",
                          VERIFY.check_site(site)[3])

    def test_guide_search_depth_failure_keeps_other_edition_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            for lang, edition in (("en", site), ("fr", site / "fr")):
                edition.mkdir(exist_ok=True)
                (edition / "index.html").write_text(
                    f'<html lang="{lang}"><head><meta name="guide-search" content="guide-search.json"></head></html>'
                )
            (site / "guide-search.json").write_text("{}")
            (site / "fr/guide-search.json").write_text("[]")
            decode = json.loads

            def limited_decode(source, **kwargs):
                if source == "[]":
                    raise RecursionError
                return decode(source, **kwargs)

            with patch.object(VERIFY.json, "loads", side_effect=limited_decode):
                errors = VERIFY.check_site(site)[3]
            self.assertTrue(any(e.startswith("fr/guide-search.json:") and "nesting" in e for e in errors))
            self.assertIn("guide-search.json: expected a list of guides", errors)

    def test_guide_search_checks_each_language_index(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            for lang, edition in (("en", site), ("fr", site / "fr")):
                edition.mkdir(exist_ok=True)
                (edition / "guide-search.json").write_text("[")
                for name in ("index.html", "other.html"):
                    (edition / name).write_text(
                        f'<html lang="{lang}"><head><meta name="guide-search" content="guide-search.json"></head></html>'
                    )
            errors = VERIFY.check_site(site)[3]
            self.assertCountEqual([e.split(":")[0] for e in errors if "guide-search.json: invalid JSON" in e],
                                  ["guide-search.json", "fr/guide-search.json"])

    def test_guide_search_rejects_ambiguous_fields_and_empty_section_links(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text('<head><meta name="guide-search" content="guide-search.json"></head>')
            (site / "demo.html").write_text('<h2 id="step">Step</h2>')
            for fields in ('"path":"gone.html","path":"demo.html","sections":[]',
                           '"path":"demo.html","sections":[[" ","step"]]',
                           '"path":"demo.html","sections":[["Step",""]]'):
                with self.subTest(fields=fields):
                    (site / "guide-search.json").write_text('[{"title":"Demo",' + fields + '}]')
                    errors = VERIFY.check_site(site)[3]
                    self.assertEqual(sum(e.startswith("guide-search.json: invalid") for e in errors), 1)

    def test_guide_search_reports_invalid_data_once_per_edition(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            for name in ("index.html", "other.html"):
                (site / name).write_text('<head><meta name="guide-search" content="guide-search.json"></head>')
            index = site / "guide-search.json"
            invalid_numbers = [
                '[{"title":"Demo","path":"demo/","sections":[],"extra":' + value + '}]'
                for value in ("NaN", "Infinity", "-Infinity")
            ]
            for data in ("[", "{}", '[{"title":"Demo","path":"demo/","sections":[["Step"]]}]', *invalid_numbers):
                with self.subTest(data=data):
                    index.write_text(data)
                    errors = VERIFY.check_site(site)[3]
                    self.assertEqual(len([e for e in errors if "guide-search.json:" in e]), 1)
            (site / "demo").mkdir()
            (site / "demo/index.html").write_text('<h2 id="step">Step</h2>')
            index.write_text('[{"title":"Demo","path":"demo/","sections":[["Step","step"]]}]')
            self.assertFalse(any("guide-search.json:" in e for e in VERIFY.check_site(site)[3]))

    def test_root_search_cannot_send_readers_to_a_translated_guide(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<html lang="en"><head><meta name="guide-search" content="guide-search.json"></head></html>')
            for route, lang in (("fr", "fr"), ("ai", "en")):
                (site / route).mkdir()
                (site / route / "index.html").write_text(f'<html lang="{lang}"><h1>Guide</h1></html>')
            (site / "guide-search.json").write_text(json.dumps([
                {"title": "Guide", "path": route, "sections": []} for route in ("fr/", "ai/")
            ]))
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if e.startswith("guide-search.json:")], [
                "guide-search.json: expected an edition-relative HTML guide: fr/",
            ])

    def test_guide_results_reject_external_cross_edition_and_asset_routes(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            edition = site / "fr"
            edition.mkdir()
            (site / "index.html").write_text("<main>English</main>")
            (edition / "index.html").write_text(
                '<html lang="fr"><head><meta name="guide-search" content="guide-search.json"></head></html>')
            (edition / "notes.html").write_text("<main>Notes</main>")
            (edition / "chart.png").touch()
            invalid = ["../index.html", "https://example.org/", "chart.png"]
            (edition / "guide-search.json").write_text(json.dumps([
                {"title": "Notes", "path": route, "sections": []} for route in [*invalid, "notes.html"]
            ]))
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if e.startswith("fr/guide-search.json:")], [
                f"fr/guide-search.json: expected an edition-relative HTML guide: {route}" for route in invalid
            ])

    def test_guide_results_resolve_to_real_pages_and_headings(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            edition = site / "fr"
            edition.mkdir()
            (edition / "index.html").write_text(
                '<html lang="fr"><head><meta name="guide-search" content="guide-search.json"></head></html>')
            (edition / "notes.html").write_text('<h2 id="début">Début</h2>', encoding="utf-8")
            (edition / "guide-search.json").write_text(json.dumps([
                {"title": "Notes", "path": "notes.html", "sections": [["Start", "d%C3%A9but"], ["Old", "old"]]},
                {"title": "Gone", "path": "gone/", "sections": [["Step", "step"]]},
            ]))
            errors = VERIFY.check_site(site)[3]
            self.assertCountEqual([e for e in errors if e.startswith("fr/guide-search.json:")], [
                "fr/guide-search.json: missing HTML fragment: notes.html#old",
                "fr/guide-search.json: missing local target: gone/",
            ])

    def test_guide_sections_use_the_fragment_of_the_combined_link(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text('<head><meta name="guide-search" content="guide-search.json"></head>')
            (site / "demo.html").write_text(
                '<h2 id="intro">Intro</h2><h2 id="install">Install</h2><h2 id="intro#more">More</h2>'
            )
            (site / "guide-search.json").write_text(json.dumps([
                {"title": "Demo", "path": "demo.html#intro", "sections": [["Install", "install"], ["More", "more"]]},
                {"title": "Empty", "path": "demo.html#", "sections": [["Install", "install"]]},
                {"title": "Query", "path": "demo.html?q=%23", "sections": [["Install", "install"]]},
                {"title": "Normalized", "path": "demo.html?q=tab", "sections": [["Install", "ins\ttall"]]},
            ]))
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([e for e in errors if e.startswith("guide-search.json:")], [
            "guide-search.json: missing HTML fragment: demo.html#intro#install",
            "guide-search.json: missing HTML fragment: demo.html##install",
        ])

    def test_guide_search_must_resolve_to_the_current_edition(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "zh-CN/guides/demo/index.html"
            page.parent.mkdir(parents=True)
            (site / "guide-search.json").write_text("[]")
            (site / "zh-CN/guide-search.json").write_text("[]")
            for href, valid in (("../../guide-search.json?v=1", True), ("../../../guide-search.json", False),
                                ("missing.json", False), ("", False)):
                with self.subTest(href=href):
                    page.write_text(f'<html lang="zh-cn"><head><meta name="guide-search" content="{href}">'
                                    '</head><body><main>Guide</main></body></html>')
                    errors = VERIFY.check_site(site)[3]
                    issues = [error for error in errors if "guide-search" in error]
                    self.assertEqual(bool(issues), not valid, issues)
            (site / "zh-CN/guide-search.json").unlink()
            page.write_text('<html lang="zh-CN"><head><meta name="guide-search" content="../../guide-search.json"></head></html>')
            self.assertTrue(any("guide-search" in e for e in VERIFY.check_site(site)[3]))

    def test_guide_results_keep_text_directives_separate_from_element_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text('<head><meta name="guide-search" content="guide-search.json"></head>')
            (site / "demo.html").write_text(
                '<h2 id="intro">Intro</h2><h2 id="intro:~:text=hello">Literal</h2>'
            )
            routes = [
                "demo.html#intro:~:text=hello",
                "demo.html#intro%3A~%3Atext=hello",
                "./demo.html#%69ntro:~:text=hello",
            ]
            (site / "guide-search.json").write_text(json.dumps([
                {"title": route, "path": route, "sections": []} for route in routes
            ]))
            errors = VERIFY.check_site(site)[3]
            self.assertEqual(
                [error for error in errors if "guide-search.json:" in error],
                [f"guide-search.json: duplicate guide path: {routes[2]}"],
            )

    def test_guide_sections_reject_duplicate_destinations_and_keep_distinct_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text('<head><meta name="guide-search" content="guide-search.json"></head>')
            (site / "demo.html").write_text('<h2 id="step">Step</h2><h2 id="%73tep">Literal</h2>')
            (site / "guide-search.json").write_text(json.dumps([
                {"title": "Demo", "path": "demo.html", "sections": [
                    ["Step", "step"], ["Alias", "s%74ep"], ["Literal", "%73tep"], ["Missing", "old"],
                ]},
            ]))
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "duplicate guide section" in e],
                             ["guide-search.json: duplicate guide section: demo.html#s%74ep"])
            self.assertIn("guide-search.json: missing HTML fragment: demo.html#old", errors)

    def test_guide_search_distinguishes_authored_top_from_page_start(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text('<head><meta name="guide-search" content="guide-search.json"></head>')
            (site / "demo.html").write_text('<h2 id="top">Actual section</h2>')
            routes = ("demo.html", "demo.html#top", "demo.html#TOP", "demo.html#%54op")
            (site / "guide-search.json").write_text(json.dumps([
                {"title": route, "path": route, "sections": []} for route in routes
            ]))
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "duplicate guide path" in e], [
                "guide-search.json: duplicate guide path: demo.html#TOP",
                "guide-search.json: duplicate guide path: demo.html#%54op",
            ])

    def test_guide_results_report_duplicate_routes_and_keep_checking_sections(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text('<head><meta name="guide-search" content="guide-search.json"></head>')
            (site / "demo.html").write_text('<h2 id="step">Step</h2>')
            (site / "guide-search.json").write_text(json.dumps([
                {"title": "Demo", "path": "demo.html", "sections": []},
                {"title": "Other", "path": "demo.html", "sections": [["Old", "old"]]},
                {"title": "Alias", "path": "./d%65mo.html", "sections": []},
                {"title": "Step", "path": "demo.html#step", "sections": []},
                {"title": "Encoded", "path": "./demo.html#%73tep", "sections": []},
            ]))
            errors = VERIFY.check_site(site)[3]
            self.assertIn("guide-search.json: duplicate guide path: demo.html", errors)
            self.assertIn("guide-search.json: duplicate guide path: ./d%65mo.html", errors)
            self.assertIn("guide-search.json: duplicate guide path: ./demo.html#%73tep", errors)
            self.assertIn("guide-search.json: missing HTML fragment: demo.html#old", errors)

    def test_inline_svg_style_urls_are_checked_outside_templates(self):
        from website_references import html_references

        source = ('<svg><style>.icon { fill: url(missing.svg#paint) }</style>'
                  '<style><![CDATA[.icon { fill: url(cdata.svg) }]]></style>'
                  '<style>.icon { fill: <![CDATA[url(split.svg)]]> }</style></svg>'
                  '<template><svg><style><![CDATA[.icon { fill: url(inert.svg) }]]></style></svg></template>')
        references = ["missing.svg#paint", "cdata.svg", "split.svg"]
        self.assertEqual(html_references(source, include_css=True), references)
        self.assertEqual(html_references(source), [])
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(source)
            errors = VERIFY.check_site(site)[3]
            self.assertEqual(
                [error for error in errors if "missing local target" in error],
                [f"index.html: missing local target: {reference}" for reference in references],
            )

    def test_html_breakout_ends_an_unclosed_svg_stylesheet(self):
        source = ('<svg><style>.icon { fill: url(css-missing.svg) }'
                  '<p>https://rea.tools/page-missing.html</p>')
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(source)
            errors = VERIFY.check_site(site)[3]
        self.assertEqual(
            [error for error in errors if "missing local target" in error],
            [
                "index.html: missing local target: https://rea.tools/page-missing.html",
                "index.html: missing local target: css-missing.svg",
            ],
        )

    def test_space_separated_refresh_targets_reach_both_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            (site / "index.html").write_text(
                '<meta http-equiv="refresh" content="5 URL=missing.html">'
                '<meta http-equiv="refresh" content="0 https://example.org/">'
                '<meta http-equiv="refresh" content="10">'
            )
            from website_references import html_references

            self.assertIn("https://example.org/", AUDIT.external_links(root).links)
            self.assertEqual(html_references('<meta http-equiv="refresh" content="5invalid">'), [])
            errors = VERIFY.check_site(site)[3]
            self.assertIn("index.html: missing local target: missing.html", errors)

    def test_blank_video_posters_are_not_current_page_references(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<video poster=""></video><video poster="  "></video><video poster></video>'
                '<video poster="missing.png"></video><video src="movie.mp4"></video>'
            )
            (site / "movie.mp4").touch()
            _, references, _, errors = VERIFY.check_site(site)
            self.assertEqual(references, 2)
            self.assertEqual(errors.count("index.html: empty poster on <video>"), 3)
            self.assertIn("index.html: missing local target: missing.png", errors)

    def test_widget_relationships_resolve_forward_ids_and_report_missing_panels(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<button aria-controls="panel stale">Open</button>'
                '<div role="listbox" aria-activedescendant="removed" aria-owns="option stale-option"></div>'
                '<div role="listbox" aria-activedescendant="option"></div>'
                '<div role="listbox" aria-activedescendant="option other"></div>'
                '<div id="panel"></div><div role="option" id="option"></div>'
                '<div role="option" id="other"></div>'
                '<template><button aria-controls="inactive"></button></template>')
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "missing aria-" in e], [
                "index.html: missing aria-controls target: stale",
                "index.html: missing aria-activedescendant target: removed",
                "index.html: missing aria-owns target: stale-option",
                "index.html: missing aria-activedescendant target: option other",
            ])

    def test_table_headers_reject_self_links_and_duplicate_tokens(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<table><tr><th id="a" headers="a">Name</th><th id="b">Date</th></tr>'
                '<tr><td headers="a b a">Value</td><td headers="b">Today</td></tr></table>'
            )
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "[headers]" in e], [
                "index.html: th[headers] references itself: a",
                "index.html: repeated td[headers] target: a",
            ])

    def test_table_headers_cannot_target_themselves_indirectly(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "index.html"
            page.write_text(
                '<table><tr><th id="a" headers="group b">A</th><th id="b" headers="c">B</th>'
                '<th id="c" headers="a">C</th><th id="group">Group</th></tr></table>'
            )
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "th[headers] cycle" in e],
                             ["index.html: th[headers] cycle involving a, b, c"])
            page.write_text(
                '<table><tr><th id="a" headers="group b">A</th><th id="b" headers="group">B</th>'
                '<th id="group">Group</th><td id="c" headers="a">C</td></tr></table>'
            )
            self.assertEqual([e for e in VERIFY.check_site(site)[3] if "[headers]" in e], [])

    def test_table_headers_must_belong_to_the_same_table(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<table><tr><th id="outer">Name</th><td headers="outer">'
                '<table><tr><td headers="outer inner">Item</td><th id="inner">Value</th></tr></table>'
                '</td><td headers="outer">Next</td></tr></table>'
                '<table><tr><td headers="outer">Other</td></tr></table>'
            )
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "[headers]" in e],
                             ["index.html: td[headers] requires a header in the same table: outer"] * 2)

    def test_disjoint_ownership_cycles_and_deep_chain(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            chain = "".join(f'<div id="n{i}" aria-owns="n{i+1}"></div>' for i in reversed(range(1500)))
            (site / "index.html").write_text(
                chain + '<div id="n1500"></div>'
                '<div id="a" aria-owns="b"></div><div id="b" aria-owns="a"></div>'
                '<div id="c" aria-owns="d"></div><div id="d" aria-owns="c"></div>'
            )
            errors = VERIFY.check_site(site)[3]
            cycles = [e.split()[-1] for e in errors if "aria-owns cycle" in e]
            self.assertEqual(len(cycles), 2)
            self.assertTrue(set(cycles) & {"a", "b"})
            self.assertTrue(set(cycles) & {"c", "d"})

    def test_aria_ownership_cycles_include_dom_parents_and_anonymous_owners(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<div id="list"><div><span aria-owns="list"></span></div></div>'
                '<div id="outer"><span id="inner" aria-owns="peer"></span></div>'
                '<div id="peer" aria-owns="outer"></div>'
                '<div id="control" aria-owns="child"><span id="child"></span></div>'
                '<div id="safe"><template><span aria-owns="safe"></span></template></div>'
                '<p id="paragraph">Text<div aria-owns="paragraph"></div>'
            )
            errors = VERIFY.check_site(site)[3]
            cycles = [e.split()[-1] for e in errors if "aria-owns cycle" in e]
            self.assertEqual(len(cycles), 2)
            self.assertIn("list", cycles)
            self.assertTrue(set(cycles) & {"peer", "outer", "inner"})

    def test_aria_ownership_in_noscript_fallback(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<noscript><div id="self" aria-owns="self"></div>'
                '<div id="list"><span aria-owns="list"></span></div>'
                '<template><div id="ignored" aria-owns="ignored"></div></template></noscript>'
                '<div id="live" aria-owns="live"></div>'
            )
            errors = VERIFY.check_site(site)[3]
            self.assertCountEqual([e for e in errors if "aria-owns" in e], [
                "index.html: aria-owns references its own element: self",
                "index.html: aria-owns references its own element: live",
                "index.html: aria-owns cycle involving list",
            ])

    def test_indirect_aria_ownership_cycles_are_reported_once(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<div id="a" aria-owns="b"></div><div id="b" aria-owns="c"></div>'
                '<div id="c" aria-owns="a"></div><div id="x" aria-owns="y"></div>'
                '<div id="y"></div><template><div aria-owns="x"></div></template>'
            )
            errors = VERIFY.check_site(site)[3]
            cycles = [e for e in errors if "aria-owns cycle" in e]
            self.assertEqual(len(cycles), 1)
            self.assertNotIn("x", cycles[0].split("cycle")[-1])

    def test_aria_owns_rejects_multiple_owners_and_self_references(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<div id="a" aria-owns="item a"></div><div id="b" aria-owns="item"></div>'
                '<template><div aria-owns="other"></div></template>'
                '<div aria-owns="other"></div><span id="item"></span><span id="other"></span>'
            )
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "aria-owns" in e], [
                "index.html: aria-owns references its own element: a",
                "index.html: multiple aria-owns owners for: item",
            ])

    def test_form_associations_resolve_after_later_controls_are_parsed(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<label for="query">Search</label><input id="query" list="cities">'
                '<label for="gone">Missing</label><input list="missing">'
                '<template><label for="inactive">Hidden</label></template>'
                '<output for="query other"></output><datalist id="cities"></datalist><input id="other">')
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "form association" in e], [
                "index.html: missing form association label[for]: gone",
                "index.html: missing form association input[list]: missing",
            ])

    def test_empty_explicit_control_targets_are_distinct_from_omission(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<form><label>Implicit<input></label><input form=""><label for>Broken</label>'
                '<input list=" "><template><input form=""></template></form>'
            )
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "form association" in e], [
                "index.html: empty form association input[form]",
                "index.html: empty form association label[for]",
                "index.html: empty form association input[list]",
            ])

    def test_invalid_paths_do_not_hide_other_missing_links(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website").mkdir()
            (root / "website/guide.md").write_text("[bad](a%00b) [missing](other.md)")
            errors = VERIFY.check_repository_links(root)
            self.assertEqual(len(errors), 2)
            self.assertIn("invalid URL 'a%00b'", errors[0])
            self.assertIn("missing repository target: other.md", errors[1])

    def test_repository_fragments_use_rendered_headings_and_html_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website").mkdir()
            (root / "docs").mkdir()
            (root / "docs/guide.md").write_text(dedent("""\
                ---
                title: Guide
                ---

                ````markdown
                ```
                # Example heading
                <span id="example-id"></span>
                <a name="fenced-name"></a>
                ```
                ````

                Guide heading
                -------------

                ## Read [the guide](another-guide.md) with `rea`

                ## ![Caf&eacute; *crème*](badge.svg)

                ## Build
                ## Build
                ## Build 1
                ## Build

                ## Test-1
                ## Test
                ## Test

                <p id="block-id">A block anchor.</p>

                An <span id="inline-id">inline anchor</span>.

                <a name="block name"></a>

                An <a name="inline-name"></a>inline named anchor.
            """), encoding="utf-8")
            (root / "docs/rule.md").write_text("---\nOrdinary heading\n---\n", encoding="utf-8")
            page = root / "website/README.md"
            page.write_text(dedent("""\
                ---
                description: "[Metadata](../docs/not-a-link.md)"
                ---

                [Setext](../docs/guide.md#guide-heading)
                [Leading rule](../docs/rule.md#ordinary-heading)
                [Formatted](../docs/guide.md#read-the-guide-with-rea)
                [Image alt text](../docs/guide.md#caf%C3%A9-cr%C3%A8me)
                [Numbered build](../docs/guide.md#build-1-1)
                [Third build](../docs/guide.md#build-2)
                [Second test](../docs/guide.md#test-2)
                [Block ID](../docs/guide.md#block-id)
                [Inline ID](../docs/guide.md#inline-id)
                [Block name](../docs/guide.md#block%20name)
                [Inline name](../docs/guide.md#inline-name)
                [Fenced name](../docs/guide.md#fenced-name)
                [Metadata title](../docs/guide.md#title-guide)
                [Fenced heading](../docs/guide.md#example-heading)
                [Fenced ID](../docs/guide.md#example-id)
            """), encoding="utf-8")

            source = "website/README.md"
            self.assertEqual(VERIFY.check_repository_links(root), [
                f"{source}: missing Markdown fragment: ../docs/guide.md#fenced-name",
                f"{source}: missing Markdown fragment: ../docs/guide.md#title-guide",
                f"{source}: missing Markdown fragment: ../docs/guide.md#example-heading",
                f"{source}: missing Markdown fragment: ../docs/guide.md#example-id",
            ])

    def test_fragment_check_parses_each_target_once_per_run(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website").mkdir()
            (root / "website/guide.md").write_text("[A](../doc.md#a) [B](../doc.md#b)")
            target = root / "doc.md"
            target.write_text("# A\n# B\n")
            with patch.object(VERIFY, "markdown_ids", wraps=VERIFY.markdown_ids) as parse:
                self.assertEqual(VERIFY.check_repository_links(root), [])
                parse.assert_called_once_with(target.read_text())
            target.write_text("# A\n")
            error, = VERIFY.check_repository_links(root)
            self.assertIn("missing Markdown fragment: ../doc.md#b", error)

    def test_unreadable_markdown_keeps_independent_link_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website"
            site.mkdir()
            (site / "broken.md").write_bytes(b"\xff")
            (root / "manual.md").write_bytes(b"\xff")
            (site / "index.md").write_text("[A](broken.md#a) [B](/manual.md#b) [C](/manual.md#c) [D](gone)")
            errors = VERIFY.check_repository_links(root)
            self.assertCountEqual([error.split(":")[0] for error in errors if "cannot read file" in error],
                                  ["website/broken.md", "manual.md"])
            self.assertIn("website/index.md: missing repository target: gone", errors)
            self.assertEqual(len(errors), 3)

    def test_markdown_discovery_and_fragments_accept_mixed_case_file_extensions(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website"
            site.mkdir()
            (site / "guide.MD").write_text("# Start\n\n[Missing](lost.png)")
            (site / "index.md").write_text("[Bad](guide.MD#gone) [Good](guide.MD#start)")
            self.assertCountEqual(VERIFY.check_repository_links(root), [
                "website/guide.MD: missing repository target: lost.png",
                "website/index.md: missing Markdown fragment: guide.MD#gone",
            ])
            (site / "folder.md").mkdir()
            (site / "folder.md/more.Md").write_text("[Next](next.md)")
            self.assertEqual(len(VERIFY.check_repository_links(root)), 3)

    def test_raw_main_downloads_require_repository_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "repo"
            (root / "website").mkdir(parents=True)
            (root / "docs").mkdir()
            (root / "docs/read me.md").write_text("# Read")
            (root.parent / "outside.txt").touch()
            accepted = ["main/docs/read%20me.md?raw=true#example", "release/docs/other.txt"]
            rejected = [
                "refs/heads/main/docs/gone.txt", "main/docs", "main/../outside.txt",
                "main/docs/read%20me.md/", "main/docs/read%20me.md%2F", "refs/heads/main/", "main",
            ]
            for base in ("https://raw.githubusercontent.com/morluto/rea/", "https://github.com/morluto/rea/raw/"):
                with self.subTest(base=base):
                    (root / "website/guide.md").write_text(
                        "\n".join(f"[file]({base}{link})" for link in accepted + rejected)
                    )
                    self.assertEqual(VERIFY.check_repository_links(root), [
                        f"website/guide.md: missing repository file: {base}{link}" for link in rejected
                    ])

    def test_repository_blob_and_tree_routes_match_the_target_kind(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website/public").mkdir(parents=True)
            (root / "docs").mkdir()
            (root / "docs/read me.md").write_text("# Read\n", encoding="utf-8")
            repo = "https://github.com/morluto/rea"
            (root / "website/guide.md").write_text(
                f"[File]({repo}/blob/main/docs/read%20me.md)\n"
                f"[Directory]({repo}/tree/main/docs)\n"
                f"[Root]({repo}/tree/main)\n"
                f"[Qualified root]({repo}/tree/refs/heads/main/)\n"
                f"[Other ref]({repo}/blob/main-next)\n"
                f"[Redirected root]({repo}/blob/main)\n"
                f"[Redirected root with slash]({repo}/blob/main/)\n"
                f"[Missing qualified file]({repo}/blob/refs/heads/main/)\n"
                f"[Directory as blob]({repo}/blob/main/docs)\n"
                f"[Literal slash after file]({repo}/blob/main/docs/read%20me.md/)\n"
                f"[Encoded slash after file]({repo}/blob/main/docs/read%20me.md%2F)\n"
                f"[File as tree]({repo}/tree/main/docs/read%20me.md)\n",
                encoding="utf-8",
            )
            self.assertEqual(VERIFY.check_repository_links(root), [
                f"website/guide.md: missing repository file: {repo}/blob/refs/heads/main/",
                f"website/guide.md: missing repository file: {repo}/blob/main/docs",
                f"website/guide.md: missing repository file: {repo}/blob/main/docs/read%20me.md/",
                f"website/guide.md: missing repository file: {repo}/blob/main/docs/read%20me.md%2F",
                f"website/guide.md: missing repository directory: {repo}/tree/main/docs/read%20me.md",
            ])

    def test_repository_root_links_preserve_fragments_and_containment(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "repo"
            (root / "website").mkdir(parents=True)
            (root / "docs").mkdir()
            (root / "docs/start here.md").write_text("# Install")
            (root.parent / "outside.md").write_text("Outside")
            (root / "website/guide.md").write_text(
                "[Good](/docs/start%20here.md#install) [Missing](/docs/start%20here.md#gone) "
                "[Outside](/../outside.md) [CDN](//example.org/image)"
            )
            self.assertCountEqual(VERIFY.check_repository_links(root), [
                "website/guide.md: missing Markdown fragment: /docs/start%20here.md#gone",
                "website/guide.md: missing repository target: /../outside.md",
            ])

    def test_network_path_references_validate_host_and_port(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website"
            site.mkdir()
            (site / "links.md").write_text("[A](//cdn.example:bad/a) [B](//:443/b) [C](//cdn.example:443/c)")
            errors = VERIFY.check_repository_links(root)
            self.assertEqual(len(errors), 2)
            self.assertIn("invalid URL '//cdn.example:bad/a'", errors[0])
            self.assertIn("invalid URL '//:443/b'", errors[1])

    def test_repository_resolution_is_per_path_and_per_check(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "website").mkdir()
            guide = root / "guide.md"
            guide.write_text("# Start")
            (root / "website/read.md").write_text(
                "[Read](/guide.md#start) [Other](https://github.com/morluto/rea/blob/main/guide.md#end)"
            )
            with patch.object(Path, "resolve", autospec=True, side_effect=Path.resolve) as resolve:
                errors = VERIFY.check_repository_links(root)
                self.assertEqual(sum(call.args == (guide,) for call in resolve.call_args_list), 1)
                self.assertEqual(len(errors), 1)
                self.assertIn("missing Markdown fragment", errors[0])
                guide.unlink()
                self.assertEqual(len(VERIFY.check_repository_links(root)), 2)
                self.assertEqual(sum(call.args == (guide,) for call in resolve.call_args_list), 2)

    def test_repository_links_keep_combining_marks_in_markdown_fragments(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website/public").mkdir(parents=True)
            (root / "docs").mkdir()
            (root / "docs/guide.md").write_text(
                "# शुरू करें!\n\n## शुरू करें\n", encoding="utf-8"
            )
            (root / "website/README.md").write_text(
                "[Start](../docs/guide.md#शुरू-करें)\n"
                "[Repeated heading](https://github.com/morluto/rea/blob/main/docs/guide.md"
                f"#{quote('शुरू-करें-1')})\n"
                "[Missing vowel marks](../docs/guide.md#शर-कर)\n",
                encoding="utf-8",
            )
            self.assertEqual(VERIFY.check_repository_links(root), [
                "website/README.md: missing Markdown fragment: ../docs/guide.md#शर-कर",
            ])

    def test_repository_links_check_qualified_main_branch_but_not_tags(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website/public").mkdir(parents=True)
            (root / "docs").mkdir()
            (root / "docs/guide.md").write_text("# Guide\n")
            repo = "https://github.com/morluto/rea"
            (root / "website/public/index.html").write_text(
                f'<a href="{repo}/blob/refs/heads/main/docs/guide.md#guide">Guide</a>'
                f'<a href="{repo}/blob/refs/heads/main/docs/guide.md#old">Old heading</a>'
                f'<a href="{repo}/tree/refs/heads/main/removed">Old directory</a>'
                f'<a href="{repo}/blob/refs/tags/main/archived.md">Tagged copy</a>'
            )
            self.assertEqual(VERIFY.check_repository_links(root), [
                f"website/public/index.html: missing Markdown fragment: {repo}/blob/refs/heads/main/docs/guide.md#old",
                f"website/public/index.html: missing repository target: {repo}/tree/refs/heads/main/removed",
            ])

    def test_repository_links_preserve_targets_and_containment_through_aliased_roots(self):
        with tempfile.TemporaryDirectory() as directory:
            container = Path(directory)
            root = container / "repository"
            (root / "website/public").mkdir(parents=True)
            (root / "docs").mkdir()
            (root / "docs/guide.md").write_text("# Guide\n## Set up REA\n")
            (container / "outside.md").write_text("# Outside\n")
            page = root / "website/README.md"
            page.write_text("[Guide](../docs/guide.md#set-up-rea)\n")
            (root / "website/.venv").mkdir()
            (root / "website/.venv/vendor.md").write_text("[File](missing.md)")
            self.assertEqual(VERIFY.check_repository_links(root), [])
            alias = container / "repository-alias"
            alias.symlink_to(root.resolve(), target_is_directory=True)
            self.assertEqual(VERIFY.check_repository_links(alias), [])
            page.write_text(
                "[Guide](../docs/guide.md#removed)\n"
                "[File](../docs/removed.md)\n"
                "[Escape](../../outside.md)\n"
            )
            for boundary in (root, alias):
                with self.subTest(boundary=boundary):
                    self.assertCountEqual(VERIFY.check_repository_links(boundary), [
                        "website/README.md: missing Markdown fragment: ../docs/guide.md#removed",
                        "website/README.md: missing repository target: ../docs/removed.md",
                        "website/README.md: missing repository target: ../../outside.md",
                    ])

    def test_file_links_cannot_request_directory_routes(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "guide").mkdir()
            (site / "guide/index.html").write_text("<h1>Guide</h1>")
            (site / "app.js").write_text("")
            (site / "index.html").write_text(
                '<script src="app.js/"></script><a href="https://rea.tools/app.js/?v=2">Bad</a>'
                '<a href="guide/">Guide</a><script src="app.js?v=2"></script>'
            )
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([error for error in errors if "missing local target" in error], [
                "index.html: missing local target: app.js/",
                "index.html: missing local target: https://rea.tools/app.js/?v=2",
            ])

    def test_text_fragments_keep_element_and_file_validation(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<a href="guide.html#:~:text=hello">Text</a>'
                '<a href="guide.html#intro:~:text=hello">Intro</a>'
                '<a href="guide.html#gone:~:text=hello">Gone</a>'
                '<a href="guide.html#literal%3A~%3Atext=hello">Literal</a>'
                '<a href="missing.html#:~:text=hello">Missing</a>'
            )
            (site / "guide.html").write_text('<p id="intro">hello</p><p id="literal:~:text=hello">Literal</p>')
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "missing HTML fragment" in e or "missing local target" in e], [
                "index.html: missing HTML fragment: guide.html#gone:~:text=hello",
                "index.html: missing local target: missing.html#:~:text=hello",
            ])

    def test_mathml_names_only_target_links_in_html_content(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<math><a name="math" id="equation"></a><mtext><a name="text"></a>'
                '<math><a name="nested"></a></math></mtext>'
                '<annotation-xml encoding="TEXT/HTML"><a name="note"></a></annotation-xml>'
                '<annotation-xml encoding="application/xml"><a name="xml"></a></annotation-xml>'
                '</math><a name="after"></a>'
                '<math><mtext><mglyph><a name="glyph"></a></mglyph></mtext></math>'
                '<math><p><a name="breakout"></a></p></math>'
                '<a href="#math">Bad</a><a href="#nested">Bad</a><a href="#xml">Bad</a><a href="#glyph">Bad</a>'
                '<a href="#equation">OK</a><a href="#text">OK</a><a href="#note">OK</a>'
                '<a href="#after">OK</a><a href="#breakout">OK</a>'
            )
            errors = VERIFY.check_site(site)[3]
            self.assertCountEqual([error for error in errors if "missing HTML fragment" in error], [
                f"index.html: missing HTML fragment: #{name}" for name in ("math", "nested", "xml", "glyph")
            ])

    def test_named_anchors_are_link_targets_but_not_element_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<a href="#old%20link">Jump</a><a name="old link"></a>'
                '<button data-copy="old link">Copy</button><input name="other"><a href="#other">Bad</a>'
                '<svg><a name="svg-name" id="svg-id"></a><foreignObject>'
                '<a name="html-name"></a><svg><a name="nested-svg"></a></svg>'
                '</foreignObject></svg><a name="after-svg"></a>'
                '<a href="#svg-name">Bad</a><a href="#nested-svg">Bad</a><a href="#svg-id">Good</a>'
                '<a href="#html-name">Good</a><a href="#after-svg">Good</a>'
            )
            errors = VERIFY.check_site(site)[3]
            self.assertNotIn("index.html: missing HTML fragment: #old%20link", errors)
            self.assertIn("index.html: missing HTML fragment: #other", errors)
            self.assertIn("index.html: missing HTML fragment: #svg-name", errors)
            self.assertIn("index.html: missing HTML fragment: #nested-svg", errors)
            for target in ("svg-id", "html-name", "after-svg"):
                self.assertNotIn(f"index.html: missing HTML fragment: #{target}", errors)
            self.assertIn("index.html: missing copy target: old link", errors)

    def test_inline_svg_references_require_ids_even_for_navigation_targets(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<a name="legacy"></a><a href="#legacy">Jump</a><a href="#top">Top</a>'
                '<svg><use href="#top"/><use xlink:href="#legacy"/>'
                '<linearGradient id="paint" href="#%74op"/>'
                '<g id="icon-1"/><use href="#icon%2D1"/>'
                '<use href="?v=1#missing"/><use href="?v=1#icon-1"/></svg>'
            )
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "missing HTML fragment" in e], [
                "index.html: missing HTML fragment: #top",
                "index.html: missing HTML fragment: #legacy",
                "index.html: missing HTML fragment: #%74op",
                "index.html: missing HTML fragment: ?v=1#missing",
            ])

    def test_top_navigation_does_not_require_an_explicit_id(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<a href="#top">Top</a><a href="guide.html#TOP">Guide</a>'
                '<a href="guide.html#%74op">Encoded</a><a href="guide.html#topic">Topic</a>'
                '<a href="missing.html#top">Missing</a>'
            )
            (site / "guide.html").write_text("<h1>Guide</h1>")
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "missing HTML fragment" in e or "missing local target" in e], [
                "index.html: missing HTML fragment: guide.html#topic",
                "index.html: missing local target: missing.html#top",
            ])

    def test_site_resolution_is_shared_per_run_without_dropping_fragments(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory).resolve()
            (site / "index.html").write_text('<a href="guide.html#one">One</a><a href="guide.html#two">Two</a>')
            guide = site / "guide.html"
            guide.write_text('<h1 id="one">Guide</h1>')
            with patch.object(Path, "resolve", autospec=True, side_effect=Path.resolve) as resolve:
                errors = VERIFY.check_site(site)[3]
                self.assertEqual(sum(call.args == (guide,) for call in resolve.call_args_list), 1)
            self.assertIn("index.html: missing HTML fragment: guide.html#two", errors)
            guide.unlink()
            errors = VERIFY.check_site(site)[3]
            for fragment in ("one", "two"):
                self.assertIn(f"index.html: missing local target: guide.html#{fragment}", errors)

    def test_site_links_preserve_containment_through_aliased_roots(self):
        with tempfile.TemporaryDirectory() as directory:
            site = (Path(directory) / "site").resolve()
            site.mkdir()
            page = site / "index.html"
            page.write_text('<html lang="en"><head><title>Fixture</title><meta name="robots" content="noindex"></head><body><h1>Fixture</h1><a href="guide.html#answer">Guide</a></body></html>')
            (site / "guide.html").write_text('<html lang="en"><head><title>Guide</title><meta name="robots" content="noindex"></head><body><h1 id="answer">Answer</h1></body></html>')
            (site / "sitemap.xml").write_text('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"/>')
            (site / "robots.txt").write_text("User-agent: *\nAllow: /\nSitemap: https://rea.tools/sitemap.xml\n")
            alias = Path(directory) / "site-alias"
            alias.symlink_to(site, target_is_directory=True)
            expected = ["Social preview PNG is missing: assets/rea-social-card.png; run scripts/prepare-website.py"]
            self.assertEqual(VERIFY.check_site(site)[3], expected)
            self.assertEqual(VERIFY.check_site(alias)[3], expected)
            (site.parent / "outside.html").write_text("<p>Outside</p>")
            content = page.read_text()
            for reference in ("../outside.html", "https://rea.tools/../outside.html"):
                page.write_text(content.replace("guide.html#answer", reference))
                for boundary in (site, alias):
                    with self.subTest(boundary=boundary, reference=reference):
                        self.assertIn(f"index.html: reference leaves the website: {reference}", VERIFY.check_site(boundary)[3])

    def test_preview_only_reuses_output_when_requested_and_available(self):
        for reuse, has_build in ((False, True), (True, True), (True, False)):
            with self.subTest(reuse=reuse, has_build=has_build), tempfile.TemporaryDirectory() as directory:
                root = Path(directory).resolve()
                site = root / "website/_site"
                if has_build:
                    site.mkdir(parents=True)
                    (site / "index.html").write_text("<h1>Existing build</h1>", encoding="utf-8")
                args = ["website.py", "serve", "--base-path", "/rea/", "--port", "0"]
                if reuse:
                    args.append("--reuse-build")
                stdout = io.StringIO()
                stderr = io.StringIO()
                with (
                    patch.object(WEBSITE, "__file__", str(root / "scripts/website.py")),
                    patch.object(sys, "argv", args),
                    patch.object(WEBSITE, "sync_pages") as sync,
                    patch.object(WEBSITE, "run_script") as build,
                    patch.object(WEBSITE, "ThreadingHTTPServer") as server,
                    contextlib.redirect_stdout(stdout),
                    contextlib.redirect_stderr(stderr),
                ):
                    result = WEBSITE.main()
                if not reuse:
                    sync.assert_called_once_with(root)
                    build.assert_called_once_with(root, "prepare-website.py")
                else:
                    sync.assert_not_called()
                    build.assert_not_called()
                if reuse and not has_build:
                    self.assertEqual(result, 1)
                    self.assertIn("Run python3 scripts/website.py serve first.", stderr.getvalue())
                    server.assert_not_called()
                else:
                    self.assertEqual(result, 0)
                    address, handler = server.call_args.args
                    self.assertEqual(address, ("127.0.0.1", 0))
                    self.assertEqual(handler.keywords["directory"], str(site))
                    server.return_value.__enter__.return_value.serve_forever.assert_called_once()
                    self.assertEqual("source changes are not rebuilt" in stdout.getvalue(), reuse)

    def test_preview_preserves_pages_prefix_for_assets_and_directory_redirects(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "guide").mkdir()
            (site / "guide/index.html").write_text("<h1>Guide</h1>")
            (site / "index.html").write_text("<h1>Home</h1>")
            (site / "asset.css").write_text("body { color: black; }")
            comment = b"\xff\x80\r\n"
            archive = bytes.fromhex("504b0506" + "00" * 16) + len(comment).to_bytes(2, "little") + comment
            (site / "download.zip").write_bytes(archive)
            for prefix in ("/", "/rea/"):
                with self.subTest(prefix=prefix), ThreadingHTTPServer(("127.0.0.1", 0), WEBSITE.preview_handler(site, prefix)) as server:
                    worker = Thread(target=server.serve_forever, daemon=True)
                    worker.start()
                    try:
                        base = f"http://127.0.0.1:{server.server_port}"
                        with urlopen(base + prefix + "guide?test=1") as response:
                            self.assertEqual(response.url, base + prefix + "guide/?test=1")
                            self.assertEqual(response.read(), b"<h1>Guide</h1>")
                        with urlopen(base + prefix + "asset.css") as response:
                            self.assertIn(b"color: black", response.read())
                        with urlopen(base + prefix + "download.zip") as response:
                            self.assertEqual(response.read(), archive)
                        with self.assertRaises(HTTPError) as error:
                            urlopen(base + prefix + "missing")
                        with contextlib.closing(error.exception) as response:
                            self.assertEqual(response.code, 404)
                        if prefix != "/":
                            with urlopen(base + prefix.rstrip("/") + "?test=1") as response:
                                self.assertEqual(response.url, base + prefix + "?test=1")
                                self.assertEqual(response.read(), b"<h1>Home</h1>")
                            with self.assertRaises(HTTPError) as error:
                                urlopen(base + "/guide/")
                            with contextlib.closing(error.exception) as response:
                                self.assertEqual(response.code, 404)
                    finally:
                        server.shutdown()
                        worker.join()


class WebsiteTranslationChecks(unittest.TestCase):
    """Exercise source edits, translated evidence and language editions at their consumers."""

    def test_adjacent_attributes_preserve_quoted_examples_during_localization(self):
        from website_i18n import rewrite_edition_tags

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/index.html"
            page.parent.mkdir(parents=True)
            for separator in ("", " "):
                prefix = f"""<a id="x"{separator}data-note='Example class="old' """
                source = prefix + 'href="path/?a=1&amp;b=2">Go</a>'
                with self.subTest(separator=separator):
                    result = rewrite_edition_tags(root, page, source, {"code": "fr"})
                    self.assertEqual(result, prefix + 'href="../path/?a=1&amp;b=2">Go</a>')

    def test_citation_urls_follow_their_sources_across_editions(self):
        with tempfile.TemporaryDirectory() as directory:
            from website_references import html_references

            root = Path(directory)
            page = root / "website/public/guide/index.html"
            page.parent.mkdir(parents=True)
            for tag in ("blockquote", "q", "ins", "del"):
                source = f'<{tag} cite="../evidence.pdf#page=3">Text</{tag}>'
                self.assertEqual(html_references(source), ["../evidence.pdf#page=3"])
                output = website_i18n.rewrite_edition_tags(root, page, source, {"code": "fr"})
                self.assertIn('cite="../../evidence.pdf#page=3"', output)
            self.assertEqual(html_references('<span cite="example">Text</span>'), [])

    def test_language_tagged_assets_are_rebased_but_picker_links_stay_intact(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/guide/index.html"
            page.parent.mkdir(parents=True)
            source = ('<details class="language-picker"><nav><a data-language="en" href="../">English</a>'
                      '</nav></details><a data-language="python" href="../files/demo.py">Example</a>'
                      '<img data-language="fr" src="../assets/fr.png" srcset="../assets/fr2.png 2x">')
            result = website_i18n.rewrite_edition_tags(root, page, source, {"code": "fr"})
            self.assertIn('data-language="en" href="../"', result)
            self.assertIn('href="../../files/demo.py"', result)
            self.assertIn('src="../../assets/fr.png"', result)
            self.assertIn('srcset="../../assets/fr2.png 2x"', result)

    def test_localized_link_skips_attribute_examples_in_quoted_text(self):
        from website_i18n import apply_edits, attribute_edit

        def replace_attribute(raw, name, value):
            node = Document(raw + "</a>", track_attribute_spans=True).nodes[0]
            return apply_edits(raw, [attribute_edit(node, name, value)])

        raw = """<a title='Example href="old"' href="path/" data-href="other">"""
        self.assertEqual(replace_attribute(raw, "href", "fr/?x=1&y=2"),
                         """<a title='Example href="old"' href="fr/?x=1&amp;y=2" data-href="other">""")
        with self.assertRaises(ValueError):
            replace_attribute("""<a title='Example href="old"'>""", "href", "new")
        with self.assertRaises(ValueError):
            replace_attribute('<a href="first" HREF="second">', "href", "new")

        with self.assertRaises(ValueError):
            replace_attribute('<a href=first HREF="second">', "href", "new")

    def test_translated_attributes_share_the_parsed_start_tag(self):
        sources = [
            '<img alt="Open chart" src="a.svg" title="More details"><input placeholder="Search">',
            '<img alt=Open&#32;chart src="a.svg" title=More&#32;details><input placeholder=Search>',
        ]
        messages = {
            ("page:guide.html", "Open chart"): "Ouvrir",
            ("page:guide.html", "More details"): "A & B",
            ("page:guide.html", "Search"): "Rechercher",
        }
        for source in sources:
            with self.subTest(source=source), patch("website_i18n.Document", wraps=Document) as parse:
                translated = website_i18n.render_attributes(source, "guide.html", messages)
                parse.assert_called_once_with(source, track_attribute_spans=True)
                self.assertEqual(translated, '<img alt="Ouvrir" src="a.svg" title="A &amp; B"><input placeholder="Rechercher">')

    def test_standalone_text_uses_document_line_offsets(self):
        class Source(str):
            scans = 0

            def count(self, value, *args):
                if value == "\n" and args:
                    self.scans += 1
                return super().count(value, *args)

        source = Source("<div>First</div>\n<div>\nSecond</div>\n<aside>Third</aside>")
        units = prose_units(source, "guide")
        self.assertEqual([(text, line) for _, text, _, _, _, line in units],
                         [("First", 1), ("Second", 2), ("Third", 4)])
        self.assertEqual(source.scans, 0)

    def test_standalone_prose_keeps_character_references_in_the_sentence(self):
        source = "<div> R&#233;sum&#233; &amp; notes <code>EX</code> Next&nbsp;step </div>"
        messages = {("page:guide", "Résumé & notes"): "Notes et résumé",
                    ("page:guide", "Next step"): "Étape suivante"}
        self.assertEqual([unit[:2] for unit in prose_units(source, "guide")], list(messages))
        self.assertEqual(website_i18n.render_prose(source, "guide", messages),
                         "<div> Notes et résumé <code>EX</code> Étape suivante </div>")

    def test_entity_spans_stop_before_the_next_source_character(self):
        source = "<p>Go &#65! &copy, &#x42<b>now</b> &amp; wait</p>"
        context, text, slots, *_ = prose_units(source, "guide")[0]
        self.assertEqual(text, "Go A! ©, B{ph0}now{ph1} & wait")
        self.assertEqual(slots, {"ph0": "<b>", "ph1": "</b>"})
        rendered = website_i18n.render_prose(source, "guide", {(context, text): text})
        self.assertEqual(rendered, "<p>Go A! ©, B<b>now</b> &amp; wait</p>")

    def test_translation_keeps_malformed_references_for_the_verifier(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            shutil.copytree(ROOT / "website/templates", root / "website/templates")
            locales = root / "website/locales"
            locales.mkdir()
            inventory = [item for item in languages(ROOT) if item["code"] in {"en", "zh-CN", "ar"}]
            (locales / "languages.json").write_text(json.dumps(inventory))
            page = WEBSITE.new_page(root, "guide", "Fixture", "Fixture guide.")
            bad_links = ("https://[::1/guide", "https://[::1/figure", "https://[::1/script")
            source = page.read_text().replace('    <meta name="robots" content="noindex" />\n', "")
            source = source.replace("</main>", f'<a href="{bad_links[0]}">Broken</a><img src="{bad_links[1]}" alt=""></main>')
            page.write_text(source.replace("</body>", f'<script src="{bad_links[2]}"></script></body>'))
            WEBSITE.sync_pages(root)
            extract_catalogs(root)
            catalog_path = locales / "zh-CN/messages.po"
            catalog = polib.pofile(catalog_path)
            for entry in catalog:
                entry.msgstr = entry.msgid
            catalog.save(catalog_path)

            output = root / "website/_site"
            build_translations(root, output)
            diagnostics = VERIFY.check_site(output)[3]
            for published in ("guide/index.html", "zh-CN/guide/index.html", "ar/guide/index.html"):
                for link in bad_links:
                    with self.subTest(published=published, link=link):
                        self.assertTrue(any(f"{published}: invalid URL '{link}'" in error for error in diagnostics))

    def test_rtl_edition_has_one_effective_root_direction(self):
        root = Path("project")
        page = root / "website/public/index.html"
        for attr in (' dir="ltr"', " DIR='auto'", " dir=ltr", ""):
            with self.subTest(attr=attr):
                source = f'<html lang="en"{attr}><head></head><body dir="ltr"></body></html>'
                output = website_i18n.rewrite_edition_tags(
                    root, page, source, {"code": "ar", "dir": "rtl"}, translated=True,
                )
                self.assertEqual(output.split(">")[0].lower(), '<html lang="ar" dir="rtl"')
                self.assertIn('<body dir="ltr">', output)

    def test_twitter_url_tracks_the_published_edition(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/guide/index.html"
            source = ('<meta name="Twitter:URL" content="https://rea.tools/guide/">'
                      '<meta name="twitter:image" content="https://rea.tools/card.png">')
            for translated in (False, True):
                result = website_i18n.rewrite_edition_tags(root, page, source, {"code": "fr"}, translated=translated)
                self.assertEqual(result, source.replace("/guide/", "/fr/guide/"))

    def test_edition_metadata_matches_head_tokens_case_insensitively(self):
        root = Path("project")
        page = root / "website/public/guide/index.html"
        source = ('<html lang="en"><head><link rel="external CANONICAL" href="https://rea.tools/guide/">'
                  '<meta property="OG:URL" content="https://rea.tools/guide/">'
                  '<meta name="Twitter:Title" content="Original"><title>Guide</title>'
                  '<meta name="Description" content="Original description">'
                  '<meta property="OG:Description" content="Original description">'
                  '<meta name="Twitter:Description" content="Original description">'
                  '<meta property="OG:Image:Alt" content="Cover image">'
                  '<meta name="Twitter:Image:Alt" content="Cover image"></head></html>')
        messages = {
            ("page:guide/index.html", "Original description"): "Beschreibung",
            ("page:guide/index.html", "Cover image"): "Titelbild",
        }
        translated = website_i18n.render_attributes(source, "guide/index.html", messages)
        for edition, complete in ((translated, True), (source, False)):
            with self.subTest(fallback=not complete):
                rendered = website_i18n.rewrite_edition_tags(
                    root, page, edition, {"code": "de", "dir": "ltr"}, translated=complete,
                )
                parsed = VERIFY.HtmlReferences()
                parsed.feed(rendered)
                self.assertEqual(parsed.canonicals, ["https://rea.tools/de/guide/"])
                self.assertEqual(parsed.properties["og:url"], parsed.canonicals)
                self.assertEqual(parsed.meta["twitter:title"], ["Guide" if complete else "Original"])
                description = "Beschreibung" if complete else "Original description"
                image_alt = "Titelbild" if complete else "Cover image"
                self.assertEqual(parsed.meta["description"], [description])
                self.assertEqual(parsed.meta["twitter:description"], [description])
                self.assertEqual(parsed.properties["og:description"], [description])
                self.assertEqual(parsed.meta["twitter:image:alt"], [image_alt])
                self.assertEqual(parsed.properties["og:image:alt"], [image_alt])

    def test_span_edits_keep_original_offsets_and_reject_invalid_ranges(self):
        from website_i18n import apply_edits

        self.assertEqual(apply_edits("α beta γ", [(7, 8, "end"), (2, 6, "B")]), "α B end")
        for edits in ([(-1, 1, "")], [(2, 1, "")], [(0, 2, ""), (1, 3, "")]):
            with self.subTest(edits=edits), self.assertRaises(ValueError):
                apply_edits("abc", edits)

    def test_rebased_urls_keep_directory_semantics_after_dot_segments(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            (site / "guide").mkdir(parents=True)
            source = ('<a href="guide/.?q#top">Guide</a><a href="guide/sub/%2E.">Up</a>'
                      '<a href="guide">No slash</a><a href="guide.html">File</a>')
            page = site / "index.html"
            for available, prefix in (({"guide/index.html"}, ""), (set(), "../")):
                with self.subTest(available=available):
                    result = website_i18n.rewrite_edition_tags(root, page, source, {"code": "fr"}, available=available)
                    self.assertEqual(result, (
                        f'<a href="{prefix}guide/?q#top">Guide</a><a href="{prefix}guide/">Up</a>'
                        f'<a href="{prefix}guide">No slash</a><a href="../guide.html">File</a>'
                    ))

    def test_rebased_urls_keep_empty_delimiters(self):
        from website_references import html_references

        root = Path("project")
        page = root / "website/public/guide/index.html"
        source = ('<a href="../file?#">Top</a><a href="../file?#part">Section</a>'
                  '<img src="../file?"><a href="../file#part?">Question</a>')
        rendered = website_i18n.rewrite_edition_tags(root, page, source, {"code": "fr"})
        self.assertEqual(html_references(rendered), [
            "../../file?#", "../../file?#part", "../../file?", "../../file#part?",
        ])

    def test_editions_share_path_lookups_without_sharing_link_destinations(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            (site / "guide").mkdir(parents=True)
            page = site / "index.html"
            source = '<a href="guide/?v=1#top">Read</a><img src="assets/cover.png">'
            with patch.object(Path, "resolve", autospec=True, side_effect=Path.resolve) as resolve:
                resolve_target = website_i18n.reference_target(site)
                output = website_i18n.rewrite_edition_tags(
                    root, page, source, {"code": "fr"}, available={"guide/index.html"},
                    resolve_target=resolve_target,
                )
                fallback = website_i18n.rewrite_edition_tags(
                    root, page, source.replace("?v=1#top", "?v=2#bottom"), {"code": "de"},
                    resolve_target=resolve_target,
                )
                for path in (site, site / "guide", site / "assets/cover.png"):
                    self.assertEqual(sum(call.args == (path,) for call in resolve.call_args_list), 1)
            self.assertEqual(output, '<a href="guide/?v=1#top">Read</a><img src="../assets/cover.png">')
            self.assertEqual(fallback, '<a href="../guide/?v=2#bottom">Read</a><img src="../assets/cover.png">')
            with self.assertRaisesRegex(ValueError, "leaves the website"):
                website_i18n.rewrite_edition_tags(root, page, '<a href="../outside">Bad</a>', {"code": "fr"})

    def test_localized_meta_refresh_targets_shared_assets(self):
        from website_i18n import rewrite_edition_tags

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            page = site / "guide/index.html"
            page.parent.mkdir(parents=True)
            (site / "downloads").mkdir()
            (site / "downloads/guide.pdf").touch()
            source = (
                '<meta http-equiv="refresh" content="5; URL=../downloads/guide.pdf">'
                '<meta http-equiv="refresh" content=".5; URL=../downloads/guide.pdf">'
                '<meta http-equiv="refresh" content="0; url=\'../downloads/guide.pdf\'">'
                '<meta http-equiv="refresh" content="0; url=https://example.com/guide.pdf">'
                '<meta http-equiv="refresh" content="5">'
                '<meta http-equiv="refresh " content="5; URL=../downloads/guide.pdf">'
                '<meta name="description" content="Localized description">'
                '<meta name="description" content="5; URL=../downloads/guide.pdf">'
                '<meta property="og:description" content="5; URL=../downloads/guide.pdf">'
            )
            output = rewrite_edition_tags(root, page, source, {"code": "zh-CN"}, translated=True)
        self.assertEqual(
            output,
            '<meta http-equiv="refresh" content="5; URL=../../downloads/guide.pdf">'
            '<meta http-equiv="refresh" content=".5; URL=../../downloads/guide.pdf">'
            '<meta http-equiv="refresh" content="0; url=&#x27;../../downloads/guide.pdf&#x27;">'
            '<meta http-equiv="refresh" content="0; url=https://example.com/guide.pdf">'
            '<meta http-equiv="refresh" content="5">'
            '<meta http-equiv="refresh " content="5; URL=../downloads/guide.pdf">'
            '<meta name="description" content="Localized description">'
            '<meta name="description" content="5; URL=../downloads/guide.pdf">'
            '<meta property="og:description" content="Localized description">',
        )

    def test_localized_meta_refresh_targets_without_url_prefix(self):
        from website_i18n import rewrite_edition_tags

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            page = site / "guide/index.html"
            page.parent.mkdir(parents=True)
            (site / "downloads").mkdir()
            (site / "downloads/guide.pdf").touch()
            source = (
                '<meta http-equiv="refresh" content="5; ../downloads/guide.pdf">'
                '<meta http-equiv="refresh" content="0; \'../downloads/guide.pdf\'">'
                '<meta http-equiv="refresh" content="5">'
                '<meta name="description" content="5; ../downloads/guide.pdf">'
            )
            output = rewrite_edition_tags(root, page, source, {"code": "zh-CN"})
        self.assertEqual(
            output,
            '<meta http-equiv="refresh" content="5; ../../downloads/guide.pdf">'
            '<meta http-equiv="refresh" content="0; &#x27;../../downloads/guide.pdf&#x27;">'
            '<meta http-equiv="refresh" content="5">'
            '<meta name="description" content="5; ../downloads/guide.pdf">',
        )

    def test_attribute_catalog_is_reproducible_across_hash_seeds(self):
        import os

        with tempfile.TemporaryDirectory() as directory:
            page = Path(directory) / "website/public/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<img title="Details" alt="Preview" aria-label="Label" aria-description="Summary">')
            program = (
                "import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); "
                "from website_i18n import source_catalog; print(source_catalog(Path.cwd()))"
            )
            outputs = [
                subprocess.check_output([sys.executable, "-c", program, str(ROOT / "scripts")],
                                        cwd=directory, env={**os.environ, "PYTHONHASHSEED": seed}, timeout=15)
                for seed in ("1", "2", "3")
            ]
            self.assertEqual(len(set(outputs)), 1)

    def test_table_header_abbr_is_localized_without_changing_other_attributes(self):
        source = ('<table><tr><th abbr="Amount">Total</th></tr></table>'
                  '<div abbr="Amount"></div><th translate="no" abbr="Amount">Fixed</th>')
        messages = {("page:guide", "Amount"): "Montant"}
        units = website_i18n.attribute_units(source, "guide")
        self.assertEqual([unit[1] for unit in units], ["Amount"])
        self.assertEqual(website_i18n.render_attributes(source, "guide", messages),
                         source.replace("Amount", "Montant", 1))

    def test_prose_context_uses_only_active_shared_comments(self):
        messages = {("page:guide", "Home"): "Accueil", ("shared", "Home"): "Sommaire"}
        for name in ("header", "footer", "sharing"):
            with self.subTest(region=name):
                start = f"<!-- website:{name}:start -->"
                end = f"<!-- website:{name}:end -->"
                example = f'<script>const example = "{start}";</script><template>{start}</template>'
                region = f'{start}<a>Home</a><template>{end}</template>Home{end}'
                source = f'<body>{example}<p>Home</p>{region}<p>Home</p></body>'
                self.assertEqual(
                    website_i18n.render_prose(source, "guide", messages),
                    f'<body>{example}<p>Accueil</p>{region.replace("Home", "Sommaire")}<p>Accueil</p></body>',
                )

    def test_attribute_context_ignores_header_examples_in_script_and_template(self):
        source = ('<script>const example = "<!-- website:header:start -->";</script>'
                  '<img alt="Local"><template><!-- website:header:start --></template><img alt="Local">'
                  '<!-- website:header:start --><img alt="Shared">'
                  '<!-- website:header:end --><img alt="Local">')
        messages = {("page:guide", "Local"): "Page", ("shared", "Shared"): "Commun"}
        self.assertEqual(website_i18n.render_attributes(source, "guide", messages),
                         source.replace('alt="Local"', 'alt="Page"').replace('alt="Shared"', 'alt="Commun"'))

    def test_attribute_context_tracks_shared_header_boundaries(self):
        source = ('<img alt="Before"><!-- website:header:start -->'
                  '<img alt="Inside" title="Label"><!-- website:header:end --><img alt="After">')
        def contexts(html):
            return {text: context for context, text, *_ in website_i18n.attribute_units(html, "guide")}

        self.assertEqual(contexts(source), {
            "Before": "page:guide", "Inside": "shared", "Label": "shared", "After": "page:guide",
        })
        self.assertEqual(contexts('<img alt="Outside">'), {"Outside": "page:guide"})

    def test_language_switcher_preserves_encoded_paths_under_both_site_prefixes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            shutil.copytree(ROOT / "website/templates", root / "website/templates")
            locales = root / "website/locales"
            locales.mkdir()
            shutil.copyfile(ROOT / "website/locales/languages.json", locales / "languages.json")
            route = "guides/Notes #1?%23 café"
            path = WEBSITE.new_page(root, route, "Fixture", "Fixture guide.")
            path.write_text(path.read_text().replace('    <meta name="robots" content="noindex" />\n', ""))
            WEBSITE.sync_pages(root)

            nodes = Document(path.read_text()).nodes
            canonical, = [node.attrs["href"] for node in nodes if node.attrs.get("rel") == "canonical"]
            picker = next(node for node in nodes if node.attrs.get("data-language") == "zh-CN")
            alternate = next(node for node in nodes if node.attrs.get("hreflang") == "zh-CN")
            stored, = path.parent.parent.iterdir()
            suffix = stored.name.removeprefix("Notes #1?%23 ")
            self.assertIn(suffix, ("café", "cafe\u0301"))
            encoded = "guides/Notes%20%231%3F%2523%20" + quote(suffix, safe="") + "/"
            self.assertEqual(canonical, "https://rea.tools/" + encoded)
            self.assertEqual(alternate.attrs["href"], "https://rea.tools/zh-CN/" + encoded)
            for prefix in ("/", "/rea/"):
                with self.subTest(prefix=prefix):
                    base = "https://example.com" + prefix
                    self.assertEqual(urljoin(base + encoded, picker.attrs["href"]), base + "zh-CN/" + encoded)

    def test_picker_lookup_handles_extra_classes_and_reports_ambiguous_pages(self):
        picker = '<details class="compact language-picker wide"></details>'
        other = ('<details class="language-picker-example"></details>'
                 '<details class="compact&nbsp;language-picker"></details>')
        with patch.object(website_i18n, "language_markup", return_value=("SELECTOR", "")):
            def render(source):
                return website_i18n.replace_language_markup(source, Path("."), "faq/index.html", "en", {"en"})

            self.assertEqual(render(other + picker), other + "SELECTOR")
            for invalid in (other, picker + picker):
                with self.assertRaisesRegex(ValueError, "faq/index.html"):
                    render(invalid)

    def test_inert_template_content_stays_out_of_language_editions(self):
        picker = '<details class="language-picker"></details>'
        inert_picker = '<template><details class="language-picker"></details></template>'
        with patch.object(website_i18n, "language_markup", return_value=("SELECTOR", "")):
            self.assertEqual(
                website_i18n.replace_language_markup(
                    picker + inert_picker, Path("."), "faq/index.html", "en", {"en"}
                ),
                "SELECTOR" + inert_picker,
            )
            with self.assertRaisesRegex(ValueError, "faq/index.html"):
                website_i18n.replace_language_markup(
                    inert_picker, Path("."), "faq/index.html", "en", {"en"}
                )
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            (site / "guide").mkdir(parents=True)
            (site / "assets/figures").mkdir(parents=True)
            (site / "assets/figures/start.svg").write_text("<svg/>")
            page = site / "guide/index.html"
            source = (
                '<html lang="en"><head></head><body>'
                '<template><video poster="../assets/figures/start.svg"></video></template>'
                '<video poster="../assets/figures/start.svg"></video>'
                "</body></html>"
            )
            output = website_i18n.rewrite_edition_tags(
                root, page, source, {"code": "fr"}, figures={"assets/figures/start.svg"}
            )
            self.assertEqual(
                output,
                '<html lang="en" data-translation-fallback="true"><head></head><body>'
                '<template><video poster="../assets/figures/start.svg"></video></template>'
                '<video poster="../../assets/localized/fr/figures/start.svg"></video>'
                "</body></html>",
            )
            page.write_text(
                '<template><img src="../assets/figures/start.svg" alt=""></template>'
            )
            figure = polib.POEntry(msgctxt="figure:start.svg", msgid="Start")
            self.assertNotIn(
                ("figure:start.svg", "Start"),
                required_messages(root, page, [figure], runtime_labels=[]),
            )
            page.write_text(
                '<html lang="en"><head></head><body>'
                '<template><main></main></template>'
                '<details class="language-picker"></details><main>Live</main>'
                "</body></html>"
            )
            with patch.object(website_i18n, "language_markup", return_value=("SELECTOR", "")):
                fallback = website_i18n.render_fallback(
                    root, page, {"code": "fr", "dir": "ltr"}, {"en"}, {},
                )
            self.assertIn("<template><main></main></template>", fallback)
            self.assertIn('<main><aside class="container translation-notice"', fallback)

    def test_language_blocks_only_replace_real_head_comments(self):
        start, end = "<!-- website:languages:start -->", "<!-- website:languages:end -->"
        example = f'<script>const sample = "{start}keep{end}";</script>'
        picker = '<details class="language-picker"></details>'
        old = '<link rel="alternate" href="/old/">'
        alternate = '<link rel="alternate" href="/new/">'
        source = f"<head>{example}{start}{old}{end}</head><body>{picker}</body>"
        with patch.object(website_i18n, "language_markup", return_value=(picker, alternate)):
            result = website_i18n.replace_language_markup(source, Path("."), "index.html", "en", {"en"})
            self.assertIn(example, result)
            self.assertIn(start + "\n" + alternate + "\n" + end, result)
            self.assertEqual(result.count(alternate), 1)
            recovered = start.replace("-->", "--!>")
            declaration = "<!website:languages:start>"
            for opener, prefix in ((recovered, ""), (start, declaration)):
                with self.subTest(opener=opener, prefix=prefix):
                    input_html = source.replace(start + old, prefix + opener + old)
                    result = website_i18n.replace_language_markup(input_html, Path("."), "index.html", "en", {"en"})
                    self.assertIn(prefix + opener + "\n" + alternate + "\n" + end, result)
                    self.assertIn(example, result)
            with self.assertRaisesRegex(ValueError, "index.html"):
                website_i18n.replace_language_markup(source.replace(old + end, ""), Path("."), "index.html", "en", {"en"})

    def test_language_offer_labels_decorate_only_complete_editions(self):
        site = ROOT / "website/public"
        template = extract_catalogs(ROOT, check=True)
        offer_keys = {("runtime", SUGGESTION_OFFER), ("runtime", SUGGESTION_DISMISS)}
        for path in reading_pages(site):
            with self.subTest(page=path.relative_to(site).as_posix()):
                self.assertFalse(offer_keys & required_messages(ROOT, path, template))
        suggestions = {"en": (SUGGESTION_OFFER, SUGGESTION_DISMISS), "pt-BR": ('Ver "esta" página', "Fechar"), "bg": ("Вижте", "Затвори")}
        selector, _ = language_markup(ROOT, "index.html", "en", {"en", "pt-BR"}, suggestions)
        links = {node.attrs["data-language"]: node.attrs for node in Document(selector).nodes if "data-language" in node.attrs}
        self.assertEqual(links["pt-BR"]["data-offer"], 'Ver "esta" página')
        self.assertEqual(links["pt-BR"]["data-dismiss"], "Fechar")
        self.assertNotIn("data-offer", links["bg"])
        self.assertNotIn("data-offer", links["de"])

    @staticmethod
    def inspect_empty_catalogs(root, *, check, inspect_catalog, inventory):
        """Drive the build callback without extracting prose in rendering-only tests."""
        for language in inventory[1:]:
            inspect_catalog(language, [], polib.POFile())
        return []

    def test_build_reads_each_catalog_once_and_rejects_invalid_translations(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website/public").mkdir(parents=True)
            inventory = [{"code": code} for code in ("en", "de", "fr")]
            template = polib.POFile()
            template.append(polib.POEntry(msgctxt="runtime", msgid="Items: {count}"))
            output = root / "website/_site"
            with (
                patch.object(website_i18n, "languages", return_value=inventory),
                patch.object(website_i18n, "source_catalog", return_value=template),
            ):
                extract_catalogs(root)
                with patch.object(polib, "pofile", wraps=polib.pofile) as read:
                    build_translations(root, output)
                self.assertEqual([call.args[0].parent.name for call in read.call_args_list], ["de", "fr"])
                marker = output / "previous.txt"
                marker.write_text("Previous")
                path = root / "website/locales/fr/messages.po"
                catalog = polib.pofile(path)
                catalog[0].msgstr = "Articles"
                catalog.save(path)
                with self.assertRaisesRegex(ValueError, "changed placeholders"):
                    build_translations(root, output)
                self.assertEqual(marker.read_text(), "Previous")

    def test_edition_rendering_reuses_the_build_inventory_and_authored_prose(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            (site / "index.html").write_text(
                '<html lang="en"><head></head><body><details class="language-picker"></details>'
                '<main><p>Guide</p></main></body></html>'
            )
            inventory = [{"code": code, "name": code, "dir": "ltr"} for code in ("en", "de", "es", "fr")]
            output = root / "website/_site"
            with (
                patch.object(website_i18n, "extract_catalogs", side_effect=self.inspect_empty_catalogs),
                patch.object(website_i18n, "languages", return_value=inventory) as read,
                patch.object(website_i18n, "checked_catalog", side_effect=[
                    ({("page:index.html", "Guide"): "Anleitung"}, []),
                    ({("page:index.html", "Guide"): "Guía"}, []),
                    ({}, []),
                ]),
                patch.object(website_i18n, "document_prose_units", wraps=website_i18n.document_prose_units) as prose,
            ):
                build_translations(root, output)
            self.assertEqual(read.call_count, 1)
            self.assertEqual(prose.call_count, 1)
            self.assertIn("Anleitung", (output / "de/index.html").read_text())
            self.assertIn("Guía", (output / "es/index.html").read_text())
            self.assertIn("translation-notice", (output / "fr/index.html").read_text())
            self.assertIn('data-language="fr"', (output / "index.html").read_text())

    def test_language_inventory_does_not_silently_replace_fields(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "website/locales/languages.json"
            path.parent.mkdir(parents=True)
            path.write_text('[{"code":"en","name":"English","readme":"README.md","dir":"rtl","dir":"ltr"}]')
            with self.assertRaisesRegex(ValueError, "languages.json.*duplicate.*dir"):
                languages(root)

    def test_language_picker_rejects_blank_names_and_preserves_multiword_labels(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "website/locales/languages.json"
            path.parent.mkdir(parents=True)
            item = {"code": "en", "readme": "README.md", "dir": "ltr"}
            for name in ("   ", "\t\n", "\u00a0"):
                path.write_text(json.dumps([{**item, "name": name}]))
                with self.subTest(name=name), self.assertRaisesRegex(ValueError, "nonempty"):
                    language_markup(root, "index.html")
            path.write_text(json.dumps([{**item, "name": "English (US)"}]))
            selector, _ = language_markup(root, "index.html")
            self.assertIn('<span>English (US)</span>', selector)
            self.assertIn('aria-label="English (US)"', selector)

    def test_language_inventory_keeps_root_readme_with_english(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            inventory = root / "website/locales/languages.json"
            inventory.parent.mkdir(parents=True)
            (root / "README.md").touch()
            translated = "docs/readme/README_fr.md"
            (root / translated).parent.mkdir(parents=True)
            (root / translated).touch()
            items = [
                {"code": "en", "name": "English", "dir": "ltr", "readme": translated},
                {"code": "fr", "name": "French", "dir": "ltr", "readme": "README.md"},
            ]
            inventory.write_text(json.dumps(items))
            with self.assertRaisesRegex(ValueError, "English.*README.md"):
                languages(root)
            items[0]["readme"], items[1]["readme"] = "README.md", translated
            inventory.write_text(json.dumps(items))
            self.assertEqual(languages(root), items)

    def test_language_inventory_preserves_script_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website/locales").mkdir(parents=True)
            for code in ("ur", "ur-PK", "ur-Latn", "ur-Latn-PK", "hi-Latn"):
                inventory = [
                    {"code": "en", "name": "English", "readme": "README.md", "dir": "ltr"},
                    {"code": code, "name": "Fixture", "readme": f"docs/readme/README_{code}.md", "dir": "ltr"},
                ]
                path = root / "website/locales/languages.json"
                path.write_text(json.dumps(inventory))
                with self.subTest(code=code):
                    self.assertEqual(languages(root), inventory)
            for code in ("ur-latn", "ur-LATN", "ur-PK-Latn", "ur/Latn"):
                inventory[1]["code"] = code
                path.write_text(json.dumps(inventory))
                with self.subTest(code=code), self.assertRaisesRegex(ValueError, "Invalid or duplicate language"):
                    languages(root)

    def test_completed_script_tag_pages_pass_search_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory).resolve()
            (site / "assets").mkdir()
            shutil.copyfile(ROOT / "website/_site/assets/rea-social-card.png", site / "assets/rea-social-card.png")
            shutil.copyfile(ROOT / "website/public/robots.txt", site / "robots.txt")
            pages = {}
            editions = {"en": "", "ur-Latn": "ur-Latn/", "ur-Latn-PK": "ur-Latn-PK/"}
            alternates = "".join(
                f'<link rel="alternate" hreflang="{code}" href="https://rea.tools/{route}" />'
                for code, route in editions.items()
            )
            for code, route in editions.items():
                path = site / route / "index.html"
                path.parent.mkdir(exist_ok=True)
                url = f"https://rea.tools/{route}"
                source = dedent(f'''\
                    <!doctype html>
                    <html lang="{code}" dir="ltr">
                    <head>
                      <title>REA ka ta'aruf</title>
                      <meta name="description" content="REA ko samjhein." />
                      <link rel="canonical" href="{url}" />
                      {alternates}
                      <meta property="og:type" content="website" />
                      <meta property="og:site_name" content="REA" />
                      <meta property="og:title" content="REA ka ta'aruf" />
                      <meta property="og:description" content="REA ko samjhein." />
                      <meta property="og:url" content="{url}" />
                      <meta property="og:image" content="https://rea.tools/assets/rea-social-card.png" />
                      <meta property="og:image:type" content="image/png" />
                      <meta property="og:image:width" content="1200" />
                      <meta property="og:image:height" content="630" />
                      <meta property="og:image:alt" content="REA" />
                      <meta name="twitter:card" content="summary_large_image" />
                      <meta name="twitter:title" content="REA ka ta'aruf" />
                      <meta name="twitter:description" content="REA ko samjhein." />
                      <meta name="twitter:image" content="https://rea.tools/assets/rea-social-card.png" />
                      <meta name="twitter:image:alt" content="REA" />
                    </head>
                    <body><h1>REA ka ta'aruf</h1></body>
                    </html>
                ''')
                path.write_text(source, encoding="utf-8")
                page = VERIFY.HtmlReferences()
                page.feed(source)
                self.assertFalse(page.translation_fallback)
                self.assertFalse(page.noindex)
                pages[path] = page
            PREPARE.prepare_sitemap(site)
            self.assertEqual(VERIFY.check_search_metadata(site, pages), (len(editions), []))

    @contextlib.contextmanager
    def translated_project(self):
        with website_project("templates") as root:
            site = root / "website/public"
            original = ROOT / "website/public"
            shutil.copytree(original / "assets", site / "assets")
            for route in ("index.html", "faq/index.html", "examples/dino-lab/index.html"):
                destination = site / route
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(original / route, destination)
            inventory = [item for item in languages(ROOT) if item["code"] in {"en", "zh-CN", "ar"}]
            locales = root / "website/locales"
            locales.mkdir()
            (locales / "languages.json").write_text(json.dumps(inventory))
            for item in inventory[1:]:
                code = item["code"]
                (locales / code).mkdir()
                shutil.copyfile(ROOT / "website/locales" / code / "messages.po", locales / code / "messages.po")
            for item in inventory:
                destination = root / item["readme"]
                destination.parent.mkdir(parents=True, exist_ok=True)
                destination.write_text("# REA\n")
            WEBSITE.sync_pages(root)
            extract_catalogs(root)
            yield root

    def test_catalog_deduplicates_locations_per_message_in_first_seen_order(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<p>Next</p><p>Back</p><p>Next</p>\n' + '<p>Next</p>\n' * 12)
            other = page.with_name("other.html")
            other.write_text('<p>Next</p>')
            catalog = website_i18n.source_catalog(root)
            entry = catalog.find("Next", msgctxt="page:index.html")
            self.assertEqual(entry.occurrences, [
                ("website/public/index.html", str(line)) for line in range(1, 14)
            ])
            back = catalog.find("Back", msgctxt="page:index.html")
            self.assertEqual(back.occurrences, [("website/public/index.html", "1")])
            second = catalog.find("Next", msgctxt="page:other.html")
            self.assertEqual(second.occurrences, [("website/public/other.html", "1")])

    def test_source_catalog_extracts_text_and_attributes_from_one_document(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<p>Read this</p>\n<img alt="Overview">')
            with patch.object(website_i18n, "Document", wraps=Document) as parse:
                catalog = website_i18n.source_catalog(root)
            self.assertEqual(parse.call_count, 1)
            for label, line in (("Read this", "1"), ("Overview", "2")):
                entry = catalog.find(label, msgctxt="page:index.html")
                self.assertEqual(entry.occurrences, [("website/public/index.html", line)])

    def test_malformed_placeholder_identifies_catalog_and_message(self):
        entry = polib.POEntry(msgctxt="page:guide", msgid="Items {count}", msgstr="Articles {count")
        catalog = polib.POFile()
        catalog.metadata = {"Language": "fr"}
        catalog.append(entry)
        with self.assertRaisesRegex(ValueError, "messages.po.*page:guide.*Items") as raised:
            checked_catalog(Path("."), {"code": "fr"}, [entry], catalog=catalog)
        parser_message = "expected '}' before end of string"
        self.assertIn(parser_message, str(raised.exception))
        self.assertIsInstance(raised.exception.__cause__, ValueError)
        self.assertEqual(str(raised.exception.__cause__), parser_message)

    def test_catalog_rejects_empty_format_specs_that_leave_raw_placeholders(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "website/locales/fr/messages.po"
            path.parent.mkdir(parents=True)
            entry = polib.POEntry(msgctxt="runtime", msgid="Results ({count})", msgstr="Total ({count:})")
            catalog = polib.POFile()
            catalog.metadata = {"Language": "fr"}
            catalog.append(entry)
            for invalid in (entry.msgstr, "Total ({count:}) / {{count}}", "{{count}} {count:}", "Total {{count}}"):
                with self.subTest(invalid=invalid):
                    entry.msgstr = invalid
                    catalog.save(path)
                    with self.assertRaisesRegex(ValueError, "placeholder"):
                        checked_catalog(root, {"code": "fr"}, [entry])
            entry.msgstr = "Total ({count})"
            catalog.save(path)
            messages, missing = checked_catalog(root, {"code": "fr"}, [entry])
            self.assertEqual(missing, [])
            self.assertEqual(messages[("runtime", entry.msgid)], entry.msgstr)

    def test_translation_fields_preserve_escaped_braces_and_repeated_names(self):
        self.assertEqual(website_i18n.fields("{{}} {{{count}}} {count}"), {"count": 2})
        self.assertEqual(website_i18n.fields("{{count:}}"), {})

    def test_catalog_missing_order_and_duplicate_message_keys(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "website/locales/fr/messages.po"
            path.parent.mkdir(parents=True)
            catalog = polib.POFile()
            catalog.metadata = {"Language": "fr"}
            template = [polib.POEntry(msgctxt=context, msgid="Read") for context in ("a", "b", "c")]
            catalog.extend([template[1], template[0], polib.POEntry(msgctxt="c", msgid="Read", obsolete=True)])
            catalog.save(path)
            _, missing = checked_catalog(root, {"code": "fr"}, template)
            self.assertEqual(missing, [("b", "Read"), ("a", "Read"), ("c", "Read")])
            for obsolete in (False, True):
                with self.subTest(obsolete=obsolete):
                    catalog.append(polib.POEntry(msgctxt="a", msgid="Read", obsolete=obsolete))
                    catalog.save(path)
                    with self.assertRaises(ValueError):
                        checked_catalog(root, {"code": "fr"}, template)
                    catalog.pop()

    def test_duplicate_translations_block_extraction_before_any_write(self):
        for obsolete in ((False, False), (False, True), (True, True)):
            with self.subTest(obsolete=obsolete), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                path = root / "website/locales/fr/messages.po"
                path.parent.mkdir(parents=True)
                catalog = polib.POFile()
                catalog.metadata = {"Language": "fr"}
                for value, archived in zip(("Lire", "Consulter"), obsolete, strict=True):
                    catalog.append(polib.POEntry(
                        msgctxt="page", msgid="Read", msgstr=value, obsolete=archived,
                    ))
                catalog.save(path)
                original = path.read_bytes()
                template = polib.POFile()
                template.append(polib.POEntry(msgctxt="page", msgid="Read"))
                with (
                    patch.object(website_i18n, "languages", return_value=[{"code": "en"}, {"code": "fr"}]),
                    patch.object(website_i18n, "source_catalog", return_value=template),
                    self.assertRaisesRegex(ValueError, "Duplicate message"),
                ):
                    extract_catalogs(root)
                self.assertEqual(path.read_bytes(), original)
                self.assertFalse((root / "website/locales/messages.pot").exists())

    def test_extract_preserves_plural_translations_before_merge(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "website/locales/fr/messages.po"
            path.parent.mkdir(parents=True)
            catalog = polib.POFile()
            catalog.metadata = {"Language": "fr"}
            catalog.append(polib.POEntry(msgctxt="page", msgid="File", msgid_plural="Files",
                                         msgstr_plural={0: "Fichier", 1: "Fichiers"}))
            catalog.save(path)
            original = path.read_bytes()
            template = polib.POFile()
            template.append(polib.POEntry(msgctxt="page", msgid="File"))
            with patch.object(website_i18n, "source_catalog", return_value=template):
                with self.assertRaisesRegex(ValueError, "plural"):
                    extract_catalogs(root, inventory=[{"code": "en"}, {"code": "fr"}])
            self.assertEqual(path.read_bytes(), original)
            self.assertFalse(path.parent.parent.joinpath("messages.pot").exists())

    def test_extract_does_not_relabel_another_languages_translations(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "website/locales/fr/messages.po"
            path.parent.mkdir(parents=True)
            catalog = polib.POFile()
            catalog.metadata = {"Language": "de"}
            catalog.append(polib.POEntry(msgctxt="page", msgid="Read", msgstr="Lesen"))
            catalog.save(path)
            original = path.read_bytes()
            with (
                patch.object(website_i18n, "languages", return_value=[{"code": "en"}, {"code": "fr"}]),
                patch.object(website_i18n, "source_catalog", return_value=catalog),
                self.assertRaisesRegex(ValueError, "fr/messages.po.*de"),
            ):
                extract_catalogs(root)
            self.assertEqual(path.read_bytes(), original)
            self.assertFalse((root / "website/locales/messages.pot").exists())

    def test_catalog_publication_rejects_linked_parent_before_creating_directories(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            locales = root / "locales"
            locales.mkdir()
            sibling = root / "other"
            sibling.mkdir()
            (locales / "fr").symlink_to(sibling, target_is_directory=True)
            catalog = sibling / "messages.po"
            catalog.write_bytes(b"existing")
            template = locales / "messages.pot"
            with self.assertRaisesRegex(ValueError, "linked directory"):
                website_i18n.publish_catalogs(locales / "fr", {locales / "fr/messages.po": b"new"})
            self.assertEqual(catalog.read_bytes(), b"existing")
            for target in ("messages.po", "nested/messages.po"):
                pending = {template: b"new", locales / "fr" / target: b"replacement"}
                with self.subTest(target=target), self.assertRaisesRegex(ValueError, "linked directory"):
                    website_i18n.publish_catalogs(locales, pending)
                self.assertEqual(catalog.read_bytes(), b"existing")
                self.assertFalse(template.exists())
                self.assertFalse((sibling / "nested").exists())
                self.assertEqual(list(locales.glob(".extract-*")), [])

    def test_catalog_write_failure_restores_previous_files_and_removes_new_ones(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            locales = root / "website/locales"
            target = locales / "messages.pot"
            first, new, last = [locales / code / "messages.po" for code in ("fr", "it", "de")]
            for path in (first, last):
                path.parent.mkdir(parents=True)
                path.write_text('msgid "Read"\nmsgstr "Existing"\n', encoding="utf-8")
            target.write_bytes(b"Previous template")
            before = {p: p.read_bytes() for p in (target, first, last)}
            inventory = [{"code": code} for code in ("en", "fr", "it", "de")]
            template = polib.POFile()
            template.append(polib.POEntry(msgid="Read"))
            replace = Path.replace

            def fail_last(path, destination):
                if destination == last:
                    raise PermissionError("locked catalog")
                return replace(path, destination)

            with patch.object(website_i18n, "source_catalog", return_value=template):
                with patch.object(Path, "replace", fail_last), self.assertRaisesRegex(PermissionError, "locked"):
                    extract_catalogs(root, inventory=inventory)
                self.assertEqual({p: p.read_bytes() for p in before}, before)
                self.assertFalse(new.exists())
                extract_catalogs(root, inventory=inventory)
                extract_catalogs(root, check=True, inventory=inventory)
            self.assertEqual(polib.pofile(first).find("Read").msgstr, "Existing")

    def test_blocked_locale_directory_does_not_replace_template(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            locales = root / "website/locales"
            locales.mkdir(parents=True)
            target = locales / "messages.pot"
            target.write_bytes(b"Previous template")
            (locales / "de").write_bytes(b"not a directory")
            inventory = [{"code": code} for code in ("en", "fr", "de")]
            with patch.object(website_i18n, "source_catalog", return_value=polib.POFile()):
                with self.assertRaises(OSError):
                    extract_catalogs(root, inventory=inventory)
            self.assertEqual(target.read_bytes(), b"Previous template")
            self.assertFalse((locales / "fr/messages.po").exists())

    def test_failed_catalog_restore_preserves_backup_and_continues_rollback(self):
        with tempfile.TemporaryDirectory() as directory:
            locales = Path(directory)
            first, blocked, last = [locales / name for name in ("messages.pot", "fr.po", "de.po")]
            for path in (first, blocked, last):
                path.write_bytes(b"original")
            replace = Path.replace

            def fail_publish_and_restore(path, destination):
                if destination == last or (destination == blocked and path.read_bytes() == b"original"):
                    raise PermissionError("locked")
                return replace(path, destination)

            pending = {path: b"updated" for path in (first, blocked, last)}
            with patch.object(Path, "replace", fail_publish_and_restore):
                with self.assertRaisesRegex(OSError, "fr.po") as failure:
                    website_i18n.publish_catalogs(locales, pending)
            self.assertEqual(first.read_bytes(), b"original")
            self.assertEqual(last.read_bytes(), b"original")
            self.assertEqual(blocked.read_bytes(), b"updated")
            backup, = locales.glob(".extract-*/previous/fr.po")
            self.assertIn(str(backup.parent), str(failure.exception))
            self.assertEqual(backup.read_bytes(), b"original")

    def test_catalog_interrupt_after_replace_rolls_back_the_current_write(self):
        with tempfile.TemporaryDirectory() as directory:
            locales = Path(directory)
            first, last = [locales / name for name in ("messages.pot", "fr.po")]
            for path in (first, last):
                path.write_bytes(b"original")
            replace = Path.replace

            def interrupt_after_replace(path, destination):
                result = replace(path, destination)
                if path.name == "1" and destination == last:
                    raise KeyboardInterrupt
                return result

            with patch.object(Path, "replace", interrupt_after_replace), self.assertRaises(KeyboardInterrupt):
                website_i18n.publish_catalogs(locales, {first: b"updated", last: b"updated"})
            self.assertEqual([first.read_bytes(), last.read_bytes()], [b"original", b"original"])
            self.assertEqual(list(locales.glob(".extract-*")), [])

    def test_interrupted_website_commands_do_not_report_success(self):
        for command, operation in (("check", "sync_pages"), ("contributors", "refresh_contributors"),
                                   ("serve", "run_script"), ("links", "run_script")):
            interrupted = KeyboardInterrupt()
            interrupted.add_note("cleanup pending")
            with (
                self.subTest(command=command),
                patch.object(sys, "argv", ["website.py", command]),
                patch.object(WEBSITE, "sync_pages"),
                patch.object(WEBSITE, "ThreadingHTTPServer") as server,
                patch.object(WEBSITE, operation, side_effect=interrupted),
                contextlib.redirect_stderr(io.StringIO()) as error,
            ):
                self.assertEqual(WEBSITE.main(), 130)
                if command == "serve":
                    server.return_value.__exit__.assert_called_once()
                    server.return_value.__enter__.return_value.serve_forever.assert_not_called()
                self.assertIn("interrupted", error.getvalue())
                self.assertIn("cleanup pending", error.getvalue())

    def test_interrupted_extraction_reports_cleanup_and_returns_failure(self):
        interrupted = KeyboardInterrupt()
        interrupted.add_note("Catalog cleanup failed at retained-directory")
        with (
            patch.object(sys, "argv", ["website.py", "translations", "extract"]),
            patch.object(website_i18n, "extract_catalogs", side_effect=interrupted),
            contextlib.redirect_stderr(io.StringIO()) as error,
        ):
            self.assertEqual(WEBSITE.main(), 130)
        self.assertIn("interrupted", error.getvalue())
        self.assertIn("retained-directory", error.getvalue())

    def test_catalog_cleanup_preserves_the_primary_write_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            locales = Path(directory)
            path = locales / "messages.pot"
            path.write_bytes(b"original")
            with (
                patch.object(Path, "replace", side_effect=PermissionError("catalog locked")),
                patch.object(website_i18n.shutil, "rmtree", side_effect=OSError("staging locked")),
                self.assertRaisesRegex(PermissionError, "catalog locked") as caught,
            ):
                website_i18n.publish_catalogs(locales, {path: b"updated"})
            self.assertIn("staging locked", caught.exception.__notes__[0])
            with (
                patch.object(sys, "argv", ["website.py", "translations", "extract"]),
                patch.object(website_i18n, "extract_catalogs", side_effect=caught.exception),
                contextlib.redirect_stderr(io.StringIO()) as error,
            ):
                self.assertEqual(WEBSITE.main(), 1)
            self.assertIn("catalog locked", error.getvalue())
            self.assertIn("staging locked", error.getvalue())
            self.assertEqual(path.read_bytes(), b"original")

    def test_catalog_cleanup_reports_a_completed_publication(self):
        with tempfile.TemporaryDirectory() as directory:
            locales = Path(directory)
            path = locales / "messages.pot"
            path.write_bytes(b"original")
            with (
                patch.object(website_i18n.shutil, "rmtree", side_effect=OSError("staging locked")),
                self.assertRaisesRegex(OSError, "Catalogs were published.*staging locked"),
            ):
                website_i18n.publish_catalogs(locales, {path: b"updated"})
            self.assertEqual(path.read_bytes(), b"updated")

    def test_extraction_prepares_every_catalog_before_writing(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            locales = root / "website/locales"
            locales.mkdir(parents=True)
            inventory = [{"code": code} for code in ("en", "fr", "de")]
            template = polib.POFile()
            template.append(polib.POEntry(msgctxt="page", msgid="Read"))
            target = locales / "messages.pot"
            target.write_text("Previous template")
            first, last = [locales / code / "messages.po" for code in ("fr", "de")]
            for path in (first, last):
                path.parent.mkdir()
            first.write_text('msgctxt "page"\nmsgid "Read"\nmsgstr "Lire"\n')
            last.write_text("invalid gettext syntax")
            before = {path: path.read_bytes() for path in (target, first, last)}
            with (
                patch.object(website_i18n, "languages", return_value=inventory),
                patch.object(website_i18n, "source_catalog", return_value=template),
            ):
                with self.assertRaises(OSError):
                    extract_catalogs(root)
                for path, content in before.items():
                    self.assertEqual(path.read_bytes(), content)
                last.unlink()
                extract_catalogs(root)
                extract_catalogs(root, check=True)
            self.assertEqual(polib.pofile(first).find("Read").msgstr, "Lire")
            self.assertEqual(polib.pofile(last).metadata["Language"], "de")

    def test_svg_tspan_labels_preserve_positioning_and_protected_text(self):
        source = ('<svg><text>Read <tspan x="10" dy="2">the guide</tspan>'
                  '<tspan translate="no">ID</tspan></text></svg>')
        units = list(website_i18n.figure_units(source, "guide.svg"))
        self.assertEqual([key for key, _, _ in units], [
            ("figure:guide.svg", "Read {ph0}the guide{ph1}{ph2}"),
        ])
        _, node, slots = units[0]
        translated = website_i18n.restore_inline("Lire {ph0}le guide{ph1}{ph2}", slots)
        self.assertEqual(source[:node.open_end] + translated + source[node.end_start:],
                         source.replace("Read", "Lire").replace("the guide", "le guide"))

    def test_catalog_accepts_self_closing_tspan_in_svg_labels(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            figure = root / "website/public/assets/figures/guide.svg"
            figure.parent.mkdir(parents=True)
            figure.write_text('<svg><text>Read<tspan dx="2"/> more</text></svg>')
            template = website_i18n.source_catalog(root)
            key = ("figure:guide.svg", "Read{ph0} more")
            catalog = polib.POFile()
            catalog.metadata = {"Language": "fr"}
            catalog.append(polib.POEntry(msgctxt=key[0], msgid=key[1], msgstr="Lire{ph0} plus"))
            messages, _ = checked_catalog(root, {"code": "fr"}, template, catalog=catalog)
            self.assertEqual(messages[key], "Lire{ph0} plus")

    def test_figure_labels_respect_inherited_translation_exclusions(self):
        source = ('<svg><title>Diagram</title><g translate="NO"><g><text>Protocol</text></g></g>'
                  '<desc data-i18n-skip="">Evidence</desc><text>Results</text></svg>')
        keys = [key for key, _, _ in website_i18n.figure_units(source, "demo.svg")]
        self.assertEqual(keys, [("figure:demo.svg", "Diagram"), ("figure:demo.svg", "Results")])

    def test_localized_figure_paths_reach_shared_geometry(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            path = site / "assets/figures/flow.svg"
            source = ('<svg xmlns:xlink="http://www.w3.org/1999/xlink"><text><textPath href="../curves.svg#label">Start</textPath></text>'
                      '<animateMotion><mpath xlink:href="../curves.svg#motion"/></animateMotion>'
                      '<textPath href="#local"/><g xml:base="https://example.org/"><mpath href="remote.svg"/></g></svg>')
            document = website_i18n.FigureDocument(source)
            edits = website_i18n.figure_resource_edits(document, path, site, "fr", ())
            self.assertEqual(website_i18n.apply_edits(source, list(edits)), source.replace("../", "../../../"))

    def test_localized_use_keeps_sibling_symbols_and_rebases_shared_sprites(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            figures = root / "website/public/assets/figures"
            figures.mkdir(parents=True)
            sprite = '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="ok"><text>Start</text></symbol></svg>'
            (figures.parent / "shared icons.svg").write_text(sprite)
            (figures / "local.svg").write_text(sprite)
            source = ('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'
                      '<use href="../shared%20icons.svg?v=1#ok"/><use xlink:href="../shared%20icons.svg#ok"/>'
                      '<use href="local.svg#ok"/><use href="#inside"/><g id="inside"/>'
                      '<use href="https://example.org/icons.svg#ok"/></svg>')
            (figures / "flow.svg").write_text(source)
            output = root / "website/_site"
            inventory = [{"code": code} for code in ("en", "de", "fr")]
            with (
                patch.object(website_i18n, "languages", return_value=inventory),
                patch.object(website_i18n, "extract_catalogs", side_effect=self.inspect_empty_catalogs),
                patch.object(website_i18n, "checked_catalog", side_effect=[
                    ({("figure:local.svg", "Start"): "Anfang"}, []), ({}, []),
                ]),
            ):
                build_translations(root, output)
            self.assertEqual((output / "assets/figures/flow.svg").read_text(), source)
            for code in ("de", "fr"):
                folder = output / "assets/localized" / code / "figures"
                self.assertEqual((folder / "flow.svg").read_text(), source.replace("../shared", "../../../shared"))
                self.assertEqual((folder / "../../../shared icons.svg").read_text(), sprite)
                self.assertIn("Anfang" if code == "de" else "Start", (folder / "local.svg").read_text())

    def test_localized_paint_templates_resolve_to_shared_assets(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            path = site / "assets/figures/graph.svg"
            source = ('<svg xmlns:xlink="http://www.w3.org/1999/xlink"><defs><linearGradient href="../palette.svg#red"/>'
                      '<radialGradient xlink:href="../palette.svg#blue"/>'
                      '<pattern href="../patterns.svg#grid"/><pattern href="#local"/>'
                      '<pattern href="https://example.org/grid.svg#grid"/></defs></svg>')
            document = website_i18n.FigureDocument(source)
            edits = website_i18n.figure_resource_edits(document, path, site, "fr", ())
            self.assertEqual(website_i18n.apply_edits(source, list(edits)), source.replace("../", "../../../"))

    def test_figure_namespaces_and_non_css_style_types(self):
        source = ('<s:svg xmlns:s="http://www.w3.org/2000/svg" xmlns="http://www.w3.org/2000/svg">'
                  '<path/><s:style type="text/plain">url(../plain.svg)</s:style>'
                  '<style type="text/less">url(../less.svg)</style>'
                  '<style type="text/css">.a{fill:url(../color.svg)}</style></s:svg>')
        document = website_i18n.FigureDocument(source)
        self.assertEqual([css for _, _, css in document.stylesheets], [".a{fill:url(../color.svg)}"])
        self.assertEqual(document.nodes[1].tag, "path")

    def test_localized_figure_xml_style_spans(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            path = site / "assets/figures/chart.svg"
            source = ('<s:svg xmlns:s="http://www.w3.org/2000/svg" xmlns:_s="http://www.w3.org/2000/svg">'
                      '<s:title>色</s:title><_s:style data-label="a>b"><![CDATA[.a{fill:url(../first.svg)}]]></_s:style>'
                      '<s:style>.b{fill:url(../next.svg)}</s:style><s:style/></s:svg>')
            document = website_i18n.FigureDocument(source)
            edits = website_i18n.figure_resource_edits(document, path, site, "fr", ())
            svg = ET.fromstring(website_i18n.apply_edits(source, list(edits)))
            self.assertEqual(svg[0].text, "色")
            self.assertIn("../../../first.svg", svg[1].text)
            self.assertIn("../../../next.svg", svg[2].text)

    def test_localized_figure_mixed_style_prefixes(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            path = site / "assets/figures/chart.svg"
            source = ('<svg xmlns:s="http://www.w3.org/2000/svg">'
                      '<s:style>.x{fill:url(../first.svg)}</s:style>'
                      '<style>.y{fill:url(../second.svg)}</style></svg>')
            document = website_i18n.FigureDocument(source)
            edits = website_i18n.figure_resource_edits(document, path, site, "fr", ())
            svg = ET.fromstring(website_i18n.apply_edits(source, list(edits)))
            self.assertIn("../../../first.svg", svg[0].text)
            self.assertIn("../../../second.svg", svg[1].text)

    def test_localized_figure_stylesheet_uses_document_entities(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            path = site / "assets/figures/chart.svg"
            source = ('<!DOCTYPE svg [<!ENTITY paint "red">]><svg xmlns="http://www.w3.org/2000/svg">'
                      '<style>.x{fill:&paint;;stroke:url(../colors.svg#blue)}</style></svg>')
            document = website_i18n.FigureDocument(source)
            edits = website_i18n.figure_resource_edits(document, path, site, "fr", ())
            svg = ET.fromstring(website_i18n.apply_edits(source, list(edits)))
            self.assertIn("fill:red;stroke:", svg[0].text)
            self.assertIn("../../../colors.svg#blue", svg[0].text)

    def test_localized_figure_stylesheet_keeps_shared_resources(self):
        from xml.etree import ElementTree

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            path = site / "assets/figures/chart.svg"
            source = ('<svg><style>.bar{fill:url(../colors.svg#red);stroke:url(#local)}.x{fill:url(../colors&amp;tones.svg#red)}</style>'
                      '<g xml:base="https://example.org/"><style>.x{fill:url(other.svg)}</style></g></svg>')
            document = website_i18n.FigureDocument(source)
            edits = website_i18n.figure_resource_edits(document, path, site, "fr", ())
            svg = ElementTree.fromstring(website_i18n.apply_edits(source, list(edits)))
            self.assertIn("../../../colors.svg#red", svg[0].text)
            self.assertIn("../../../colors%26tones.svg#red", svg[0].text)
            self.assertIn("#local", svg[0].text)
            self.assertEqual(svg[1][0].text, ".x{fill:url(other.svg)}")

    def test_localized_figure_styles_resolve_shared_resources(self):
        with tempfile.TemporaryDirectory() as directory:
            from xml.etree import ElementTree

            site = Path(directory)
            path = site / "assets/figures/chart.svg"
            source = ('<svg><g style="filter:url(../filters.svg#shadow)">'
                      '<rect style="fill:url(#local);stroke:url(../colors.svg#red)"/></g>'
                      '<g xml:base="https://example.org/"><path style="fill:url(colors.svg#red)"/></g></svg>')
            document = website_i18n.FigureDocument(source)
            edits = website_i18n.figure_resource_edits(document, path, site, "fr", ())
            svg = ElementTree.fromstring(website_i18n.apply_edits(source, list(edits)))
            self.assertIn("../../../filters.svg#shadow", svg[0].get("style"))
            self.assertIn("../../../colors.svg#red", svg[0][0].get("style"))
            self.assertIn("#local", svg[0][0].get("style"))
            self.assertEqual(svg[1][0].get("style"), "fill:url(colors.svg#red)")

    def test_localized_figure_scripts_keep_shared_sources(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            path = site / "assets/figures/demo.svg"
            path.parent.mkdir(parents=True)
            source = ('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'
                      '<script href="../player.js?v=1"/><script xlink:href="init.js"/>'
                      '<script href="https://example.org/app.js"/><g xml:base="https://example.org/">'
                      '<script href="remote.js"/></g></svg>')
            edits = website_i18n.figure_resource_edits(website_i18n.FigureDocument(source), path, site, "fr", set())
            rendered = ET.fromstring(website_i18n.apply_edits(source, edits))
            self.assertEqual(rendered[0].get("href"), "../../../player.js?v=1")
            self.assertEqual(rendered[1].get("{http://www.w3.org/1999/xlink}href"), "../../../figures/init.js")
            self.assertEqual(rendered[2].get("href"), "https://example.org/app.js")
            self.assertEqual(rendered[3][0].get("href"), "remote.js")

    def test_localized_figure_links_reach_shared_downloads(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            path = site / "assets/figures/chart.svg"
            source = ('<svg xmlns:xlink="http://www.w3.org/1999/xlink"><a href="../data%20set.csv?v=1#row">Download</a>'
                      '<a xlink:href="../data.csv">Legacy</a><a href="#key">Key</a>'
                      '<g xml:base="https://example.org/"><a href="data.csv">Remote</a></g></svg>')
            document = website_i18n.FigureDocument(source)
            edits = website_i18n.figure_resource_edits(document, path, site, "fr", ())
            self.assertEqual(website_i18n.apply_edits(source, list(edits)), source.replace("../data", "../../../data"))

    def test_translated_figure_label_keeps_rebased_tspan_paint(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            figures = root / "website/public/assets/figures"
            figures.mkdir(parents=True)
            source = ('<svg xmlns="http://www.w3.org/2000/svg"><text>Read '
                      '<tspan fill="url(../palette.svg#blue)" '
                      'style="stroke:url(../palette.svg#red);filter:url(#local)">more</tspan></text></svg>')
            (figures / "flow.svg").write_text(source)
            messages = {("figure:flow.svg", "Read {ph0}more{ph1}"): "Lire {ph0}plus{ph1}"}
            site = root / "website/_site"
            with (
                patch.object(website_i18n, "languages", return_value=[{"code": "en"}, {"code": "fr"}]),
                patch.object(website_i18n, "extract_catalogs", side_effect=self.inspect_empty_catalogs),
                patch.object(website_i18n, "checked_catalog", return_value=(messages, [])),
            ):
                build_translations(root, site)
            label = ET.parse(site / "assets/localized/fr/figures/flow.svg").getroot()[0]
            self.assertEqual("".join(label.itertext()), "Lire plus")
            self.assertEqual(label[0].get("fill"), 'url("../../../palette.svg#blue")')
            self.assertIn('../../../palette.svg#red', label[0].get("style"))
            self.assertIn('url(#local)', label[0].get("style"))

    def test_localized_figure_rebases_external_paint_and_keeps_local_filters(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            path = site / "assets/figures/demo.svg"
            path.parent.mkdir(parents=True)
            source = ('<svg xmlns="http://www.w3.org/2000/svg">'
                      '<rect fill="url(../palette.svg#blue)" filter="url(#local)"/>'
                      '<g xml:base="https://example.org/"><path stroke="url(colors.svg#red)"/></g></svg>')
            edits = website_i18n.figure_resource_edits(website_i18n.FigureDocument(source), path, site, "fr", set())
            rendered = ET.fromstring(website_i18n.apply_edits(source, edits))
            self.assertEqual(rendered[0].get("fill"), 'url("../../../palette.svg#blue")')
            self.assertEqual(rendered[0].get("filter"), "url(#local)")
            self.assertEqual(rendered[1][0].get("stroke"), "url(colors.svg#red)")

    def test_localized_svg_images_still_resolve_to_shared_assets(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            figures = root / "website/public/assets/figures"
            figures.mkdir(parents=True)
            (figures.parent / "chart one.png").write_bytes(b"shared")
            source = ('<!DOCTYPE svg [<!ATTLIST g xml:base CDATA "https://example.org/assets/">]>'
                      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'
                      '<image href="../chart%20one.png?v=2&amp;size=3#crop"/>'
                      '<image xlink:href="../chart%20one.png"/><image href="#local"/>'
                      '<image href="https://example.org/logo.png"/><image href="/logo.png"/>'
                      '<g xml:base="https://example.org/"><image href="icon.png"/></g>'
                      '<g id="remote"><style>.swatch{fill:url(colors.svg#red)}</style><image href="icon.png"/></g>'
                      '<feImage href="../chart%20one.png"/><text id="local">Start</text></svg>')
            (figures / "flow.svg").write_text(source)
            inventory = [{"code": code} for code in ("en", "de", "fr")]
            output = root / "website/_site"
            with (
                patch.object(website_i18n, "languages", return_value=inventory),
                patch.object(website_i18n, "extract_catalogs", side_effect=self.inspect_empty_catalogs),
                patch.object(website_i18n, "checked_catalog", return_value=({}, [])),
            ):
                build_translations(root, output)
            self.assertEqual((output / "assets/figures/flow.svg").read_text(), source)
            for code in ("de", "fr"):
                path = output / "assets/localized" / code / "figures/flow.svg"
                self.assertEqual(path.read_text(), source.replace("../chart", "../../../chart"))
                self.assertEqual((path.parent / "../../../chart one.png").read_bytes(), b"shared")

    def test_mixed_case_svg_labels_reach_catalog_and_edition(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "website/public/assets/figures/chart.SvG"
            path.parent.mkdir(parents=True)
            path.write_text("<svg><text>Start</text></svg>")
            key = ("figure:chart.SvG", "Start")
            self.assertIsNotNone(website_i18n.source_catalog(root).find(key[1], msgctxt=key[0]))
            output = root / "website/_site"
            with (
                patch.object(website_i18n, "languages", return_value=[{"code": "en"}, {"code": "fr"}]),
                patch.object(website_i18n, "extract_catalogs", side_effect=self.inspect_empty_catalogs),
                patch.object(website_i18n, "checked_catalog", return_value=({key: "Début"}, [])),
            ):
                build_translations(root, output)
            self.assertEqual((output / "assets/localized/fr/figures/chart.SvG").read_text(),
                             "<svg><text>Début</text></svg>")

    def test_figure_parse_is_shared_but_translations_stay_per_edition(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            figures = root / "website/public/assets/figures"
            figures.mkdir(parents=True)
            source = "<svg><text>Start</text><text>End <!-- keep --> here</text></svg>"
            (figures / "flow.svg").write_text(source)
            inventory = [{"code": code} for code in ("en", "de", "fr")]
            key = ("figure:flow.svg", "Start")
            commented = ("figure:flow.svg", "End {ph0} here")
            entry = website_i18n.source_catalog(root).find(commented[1], msgctxt=commented[0])
            self.assertEqual(entry.comment, "{ph0}: <!-- keep -->")
            translated = {key: "Los & mehr", commented: "Ende {ph0} hier"}
            site = root / "website/_site"
            with (
                patch.object(website_i18n, "languages", return_value=inventory),
                patch.object(website_i18n, "extract_catalogs", side_effect=self.inspect_empty_catalogs),
                patch.object(website_i18n, "checked_catalog", side_effect=[(translated, []), ({}, [])]),
                patch.object(website_i18n, "figure_units", wraps=website_i18n.figure_units) as parse,
            ):
                build_translations(root, site)
            self.assertEqual(parse.call_count, 1)
            localized = site / "assets/localized"
            self.assertEqual(
                (localized / "de/figures/flow.svg").read_text(),
                "<svg><text>Los &amp; mehr</text><text>Ende <!-- keep --> hier</text></svg>",
            )
            self.assertEqual((localized / "fr/figures/flow.svg").read_text(), source)

    def test_source_change_preserves_review_and_excludes_stale_translation_from_search(self):
        with self.translated_project() as root:
            path = root / "website/locales/zh-CN/messages.po"
            catalog = polib.pofile(path)
            old = catalog.find("How do I install REA?", msgctxt="page:faq/index.html")
            old.tcomment = "Reviewed installation wording."
            old_translation = old.msgstr
            catalog.save(path)
            page = root / "website/public/faq/index.html"
            page.write_text(page.read_text().replace("How do I install REA?", "How do I install REA today?"))
            with self.assertRaisesRegex(ValueError, "Translation sources changed"):
                extract_catalogs(root, check=True)
            extract_catalogs(root)
            updated = polib.pofile(path)
            archived = next(entry for entry in updated if entry.obsolete and entry.msgid == old.msgid)
            self.assertEqual((archived.msgstr, archived.tcomment), (old_translation, old.tcomment))
            new = updated.find("How do I install REA today?", msgctxt=old.msgctxt)
            self.assertEqual(new.msgstr, "")
            build_translations(root, root / "website/_site")
            site = root / "website/_site"
            PREPARE.prepare_sitemap(site)
            fallback = VERIFY.HtmlReferences()
            fallback.feed((site / "zh-CN/faq/index.html").read_text())
            self.assertTrue(fallback.translation_fallback)
            self.assertTrue(fallback.noindex)
            self.assertEqual(fallback.lang, "en")
            self.assertNotIn("https://rea.tools/zh-CN/faq/", (site / "sitemap.xml").read_text())
            self.assertNotIn('hreflang="zh-CN"', (site / "faq/index.html").read_text())
            new.msgstr = "现在如何安装 REA？"
            new.flags.append("fuzzy")
            updated.save(path)
            build_translations(root, site)
            self.assertIn('data-translation-fallback="true"', (site / "zh-CN/faq/index.html").read_text())
            new.flags.remove("fuzzy")
            updated.save(path)
            build_translations(root, site)
            PREPARE.prepare_sitemap(site)
            result = (site / "zh-CN/faq/index.html").read_text()
            self.assertIn("现在如何安装 REA？", result)
            self.assertNotIn("data-translation-fallback", result)
            self.assertIn('href="../assets/styles.css"', (site / "zh-CN/index.html").read_text())
            self.assertIn('hreflang="zh-CN"', (site / "faq/index.html").read_text())
            self.assertIn("https://rea.tools/zh-CN/faq/", (site / "sitemap.xml").read_text())

    def test_readiness_reuses_one_document_for_prose_attributes_and_figures(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<p>Start here</p><img alt="Diagram" src="assets/figures/chart.svg">')
            template = [polib.POEntry(msgctxt="figure:chart.svg", msgid="Step")]
            with patch.object(website_i18n, "Document", wraps=Document) as parse:
                keys = required_messages(root, page, template, runtime_labels=["Close"])
            self.assertEqual(keys, {("page:index.html", "Start here"), ("page:index.html", "Diagram"),
                                    ("figure:chart.svg", "Step"), ("runtime", "Close")})
            self.assertEqual(parse.call_count, 1)

    def test_runtime_paths_resolve_once_per_page_including_versioned_scripts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            assets = site / "assets"
            assets.mkdir(parents=True)
            script = assets / "player.js"
            script.write_text('t("Pause");')
            (assets / "toolbar.js").write_text('t("Reset");')
            page = site / "index.html"
            page.write_text(''.join(f'<script src="assets/player.js?v={i}"></script>' for i in range(10))
                            + '<script src="assets/toolbar.js"></script>')
            with patch.object(Path, "resolve", autospec=True, side_effect=Path.resolve) as resolve:
                self.assertEqual(read_runtime(root, page), ["Pause", "Reset"])
            paths = [call.args[0] for call in resolve.call_args_list]
            scripts = [path for path in paths if path in (script, assets / "toolbar.js")]
            self.assertEqual(scripts, [script, assets / "toolbar.js"])
            self.assertEqual(paths.count(site), 1)
            page.write_text('<script src="assets/toolbar.js"></script>')
            self.assertEqual(read_runtime(root, page), ["Reset"])

    def test_same_origin_script_aliases_require_their_runtime_labels(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            (site / "assets").mkdir(parents=True)
            (site / "assets/player.js").write_text('t("Pause");')
            page = site / "index.html"
            for origin in ("//rea.tools", "https://REA.tools", "https://rea.tools:443", "https://rea.tools:444"):
                with self.subTest(origin=origin):
                    page.write_text(f'<script src="{origin}/assets/player.js"></script>')
                    self.assertEqual(read_runtime(root, page), [] if origin.endswith(":444") else ["Pause"])

    def test_absolute_site_scripts_contribute_runtime_translation_requirements(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            assets = site / "assets"
            assets.mkdir(parents=True)
            (assets / "player controls.js").write_text('t("Pause");')
            (assets / "other.js").write_text('t("Other");')
            page = site / "guide/index.html"
            page.parent.mkdir()
            page.write_text(
                '<script src="https://rea.tools/assets/player%20controls.js?v=2#start"></script>'
                '<script src="https://rea.tools.example.org/assets/other.js"></script>'
                '<template><script src="https://rea.tools/assets/other.js"></script></template>'
            )
            self.assertEqual(read_runtime(root, page), ["Pause"])
            self.assertEqual(required_messages(root, page, []), {("runtime", "Pause")})

    def test_inline_svg_scripts_use_href_for_runtime_translations(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            assets = root / "website/public/assets"
            assets.mkdir(parents=True)
            for name in ("Play", "Pause", "Unused", "Reset"):
                (assets / f"{name}.js").write_text(f't("{name}");')
            page = assets.parent / "index.html"
            page.write_text(
                '<svg><script href="assets/Play.js?v=2" xlink:href="assets/Unused.js"></script>'
                '<script xlink:href="assets/Pause.js"></script><script src="assets/Unused.js"></script>'
                '<script type="application/json" href="assets/Unused.js"></script>'
                '<script href="" xlink:href="assets/Unused.js"></script>'
                '<foreignObject><script src="assets/Reset.js"></script></foreignObject></svg>'
                '<math><script src="assets/Unused.js"></script></math>'
                '<template><svg><script href="assets/Unused.js"></script></svg></template>'
            )
            self.assertCountEqual(read_runtime(root, page), ["Play", "Pause", "Reset"])
            self.assertEqual(required_messages(root, page, []), {
                ("runtime", "Play"), ("runtime", "Pause"), ("runtime", "Reset"),
            })

    def test_runtime_language_does_not_gate_translation_on_inactive_scripts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            (site / "assets").mkdir(parents=True)
            for name in ("Inactive", "Legacy", "Explicit", "Empty"):
                (site / "assets" / f"{name}.js").write_text(f't("{name}");')
            page = site / "index.html"
            page.write_text(
                '<script language="vbscript" src="assets/Inactive.js"></script>'
                '<script language="JavaScript" src="assets/Legacy.js"></script>'
                '<script language="vbscript" type="module" src="assets/Explicit.js"></script>'
                '<script language="vbscript" type="" src="assets/Empty.js"></script>'
            )
            self.assertEqual(required_messages(root, page, []),
                             {("runtime", name) for name in ("Legacy", "Explicit", "Empty")})

    def test_script_data_blocks_do_not_require_runtime_translations(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            assets = site / "assets"
            assets.mkdir(parents=True)
            (assets / "unused.js").write_text('t("Unused");')
            (assets / "live.js").write_text('t("Pause");')
            (assets / "module.js").write_text('t("Resume");')
            page = site / "index.html"
            page.write_text(
                '<script type="application/json" src="assets/unused.js"></script>'
                '<script type="text/plain" src="assets/unused.js"></script>'
                '<script type="TEXT/JAVASCRIPT" src="assets/live.js"></script>'
                '<script type="module" src="assets/module.js"></script>'
            )
            self.assertEqual(required_messages(root, page, []), {("runtime", "Pause"), ("runtime", "Resume")})

    def test_runtime_discovery_reuses_the_readiness_document(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            assets = root / "website/public/assets"
            assets.mkdir(parents=True)
            (assets / "used.js").write_text('t("Next"); t("Previous");')
            (assets / "other.js").write_text('t("Other");')
            page = assets.parent / "index.html"
            page.write_text('<p>Guide</p><script src="assets/used.js?v=2"></script>'
                            '<template><template><script src="assets/other.js"></script>'
                            '</template></template>')
            with patch.object(website_i18n, "Document", wraps=Document) as parse:
                keys = required_messages(root, page, [])
            self.assertEqual(keys, {("page:index.html", "Guide"), ("runtime", "Next"), ("runtime", "Previous")})
            self.assertEqual(parse.call_count, 1)

    def test_form_targets_follow_localized_pages_and_link_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/index.html"
            page.parent.mkdir(parents=True)
            (page.parent / "results").mkdir()
            source = ('<form action="results/?q=a#hit"><button formaction="export">Save</button>'
                      '<input type="submit" formaction="https://example.org/send"></form>'
                      '<div action="ignored"></div><form action=""></form>')
            page.write_text(source)
            output = website_i18n.rewrite_edition_tags(root, page, source, {"code": "fr"},
                                                       available={"results/index.html"})
            self.assertIn('action="results/?q=a#hit"', output)
            self.assertIn('formaction="../export"', output)
            self.assertIn('action=""', output)
            self.assertIn("https://example.org/send", AUDIT.external_links(root).links)
            errors = VERIFY.check_site(page.parent)[3]
            self.assertIn("index.html: missing local target: export", errors)
            self.assertIn("index.html: missing local target: results/?q=a#hit", errors)
            self.assertFalse(any("ignored" in error for error in errors))

    def test_video_posters_share_asset_resolution_and_translation_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            page = site / "index.html"
            site.mkdir(parents=True)
            source = ('<video poster="assets/figures/start.svg?v=2#frame" src="clip.mp4"></video>'
                      '<video poster="https://example.org/cover.png"></video>')
            page.write_text(source)
            entry = polib.POEntry(msgctxt="figure:start.svg", msgid="Start")
            self.assertIn(("figure:start.svg", "Start"), required_messages(root, page, [entry], runtime_labels=[]))
            output = website_i18n.rewrite_edition_tags(
                root, page, source, {"code": "fr"}, figures={"assets/figures/start.svg"},
            )
            self.assertIn('poster="../assets/localized/fr/figures/start.svg?v=2#frame"', output)
            self.assertIn('src="../clip.mp4"', output)
            self.assertIn("https://example.org/cover.png", AUDIT.external_links(root).links)
            self.assertIn("index.html: missing local target: assets/figures/start.svg?v=2#frame", VERIFY.check_site(site)[3])

    def test_refresh_figure_labels_are_required_before_publishing_an_edition(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<meta http-equiv="refresh" content="0; url=assets/figures/flow.svg#start">'
                            '<meta http-equiv="refresh" content="0; url=https://example.org/other.svg">')
            template = [polib.POEntry(msgctxt="figure:" + name, msgid="Start")
                        for name in ("flow.svg", "other.svg")]
            keys = required_messages(root, page, template, runtime_labels=[])
            self.assertIn(("figure:flow.svg", "Start"), keys)
            self.assertNotIn(("figure:other.svg", "Start"), keys)

    def test_inline_svg_paints_follow_edition_and_require_figure_labels(self):
        from website_references import html_references

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/guide/index.html"
            page.parent.mkdir(parents=True)
            source = ('<svg><rect fill="url(../assets/figures/map.svg#key)" filter="url(#local)"/>'
                      '<path stroke="url(../assets/colors.svg#red)"/></svg>'
                      '<template><svg><g fill="url(../assets/figures/old.svg)"/></svg></template>')
            page.write_text(source)
            template = [polib.POEntry(msgctxt="figure:" + name, msgid="Key") for name in ("map.svg", "old.svg")]
            keys = required_messages(root, page, template, runtime_labels=[])
            self.assertIn(("figure:map.svg", "Key"), keys)
            self.assertNotIn(("figure:old.svg", "Key"), keys)
            result = website_i18n.rewrite_edition_tags(
                root, page, source, {"code": "fr"}, figures={"assets/figures/map.svg"},
            )
            self.assertCountEqual(html_references(result, include_css=True), [
                "../../assets/localized/fr/figures/map.svg#key", "#local", "../../assets/colors.svg#red",
            ])
            self.assertIn("url(../assets/figures/old.svg)", result)

    def test_inline_svg_stylesheet_uses_translated_figures_and_shared_assets(self):
        from website_references import html_references

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/guide/index.html"
            page.parent.mkdir(parents=True)
            source = ('<svg><style>.a{fill:url(../assets/figures/map.svg#key)}'
                      '.b{filter:url(../assets/a&amp;b.svg#x);stroke:url(#local)}</style>'
                      '<style><![CDATA[.c{fill:url(../assets/c.svg#y)}]]></style></svg>'
                      '<template><svg><style>.d{fill:url(../assets/figures/old.svg)}</style></svg></template>')
            page.write_text(source, encoding="utf-8")
            template = [polib.POEntry(msgctxt="figure:" + name, msgid="Key") for name in ("map.svg", "old.svg")]
            keys = required_messages(root, page, template, runtime_labels=[])
            self.assertIn(("figure:map.svg", "Key"), keys)
            self.assertNotIn(("figure:old.svg", "Key"), keys)
            result = website_i18n.rewrite_edition_tags(
                root, page, source, {"code": "fr"}, figures={"assets/figures/map.svg"},
            )
            self.assertEqual(html_references(result, include_css=True), [
                "../../assets/localized/fr/figures/map.svg#key", "../../assets/a%26b.svg#x",
                "#local", "../../assets/c.svg#y",
            ])
            self.assertIn("url(../assets/figures/old.svg)", result)

    def test_embedded_stylesheet_assets_follow_the_edition(self):
        from website_references import html_references

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/guide/index.html"
            page.parent.mkdir(parents=True)
            source = ('<style type="text/plain">a { background: url(../assets/figures/plain.svg) }</style>'
                      '<svg><style type="text/less">p { background: url(../assets/less.svg) }</style></svg>'
                      '<style type="TEXT/CSS">@import "../assets/base.css";'
                      '@media screen { p { background: url(../assets/figures/map.svg#key) } }'
                      'a { filter: url(#local); cursor: url(https://example.org/c), auto }</style>'
                      '<template><style>b { background: url(../assets/figures/inert.svg) }</style></template>')
            page.write_text(source)
            result = website_i18n.rewrite_edition_tags(
                root, page, source, {"code": "fr"}, figures={"assets/figures/map.svg"},
            )
            self.assertEqual(html_references(result, include_css=True), [
                "../../assets/base.css", "../../assets/localized/fr/figures/map.svg#key",
                "#local", "https://example.org/c",
            ])
            self.assertIn("url(../assets/figures/inert.svg)", result)
            self.assertIn("url(../assets/figures/plain.svg)", result)
            self.assertIn("url(../assets/less.svg)", result)
            template = [polib.POEntry(msgctxt="figure:" + name, msgid="Key")
                        for name in ("map.svg", "inert.svg", "plain.svg")]
            keys = required_messages(root, page, template, runtime_labels=[])
            self.assertIn(("figure:map.svg", "Key"), keys)
            self.assertNotIn(("figure:inert.svg", "Key"), keys)
            self.assertNotIn(("figure:plain.svg", "Key"), keys)

    def test_readiness_follows_translated_svg_use_dependencies_once(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/index.html"
            figures = page.parent / "assets/figures"
            figures.mkdir(parents=True)
            page.write_text('<img src="assets/figures/chart.svg">')
            (figures / "chart.svg").write_text('<svg><use href="labels.svg#text"/><image href="shared.svg"/></svg>')
            (figures / "labels.svg").write_text('<svg><use href="chart.svg#axis"/><text id="text">Start</text></svg>')
            template = [polib.POEntry(msgctxt="figure:" + name, msgid="Start")
                        for name in ("labels.svg", "shared.svg")]
            self.assertEqual(required_messages(root, page, template, runtime_labels=[]), {
                ("figure:labels.svg", "Start"),
            })

    def test_linked_figures_require_translations_even_without_an_image_tag(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<a href="assets/figures/flow%20chart.svg?view=1#start">Open chart</a>'
                            '<a href="https://example.org/assets/figures/other.svg">External</a>')
            template = [polib.POEntry(msgctxt="figure:" + name, msgid="Start")
                        for name in ("flow chart.svg", "other.svg")]
            keys = required_messages(root, page, template, runtime_labels=[])
            self.assertIn(("figure:flow chart.svg", "Start"), keys)
            self.assertNotIn(("figure:other.svg", "Start"), keys)

    def test_publishing_uses_the_real_head_after_inline_script_text(self):
        from website_agents import prepare_markdown

        script = '<script>const sample = "</head>";</script>'
        for ending in ("</head>", "</HEAD>"):
            with self.subTest(ending=ending), tempfile.TemporaryDirectory() as directory:
                site = Path(directory)
                path = site / "guides/demo/index.html"
                path.parent.mkdir(parents=True)
                path.write_text(
                    '<html lang="en"><head>\n<title>Guide</title>' + script +
                    '<meta property="og:image" content="https://rea.tools/preview.png">'
                    '<meta property="og:url" content="https://rea.tools/guides/demo/">'
                    '<meta property="og:title" content="Guide"><meta property="og:type" content="website">' +
                    ending + '<body><main><h1>Guide</h1></main></body></html>',
                    encoding="utf-8",
                )
                PREPARE.prepare_search_images(site)
                prepare_markdown(site)
                published = path.read_text(encoding="utf-8")
                self.assertIn(script, published)
                close = published.rindex(ending)
                self.assertLess(published.index('type="application/ld+json"'), close)
                self.assertLess(published.index('type="text/markdown"'), close)
                self.assertTrue(path.with_suffix(".md").is_file())

    def test_edition_rejects_an_authored_runtime_payload_id(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/index.html"
            page.parent.mkdir(parents=True)
            source = ('<html lang="en"><head>{}</head><body><main></main>'
                      '<details class="language-picker"></details></body></html>')
            marker = '<script id="website-messages" type="application/json"></script>'
            language = {"code": "de", "dir": "ltr"}
            with patch.object(website_i18n, "language_markup", return_value=("", "")):
                page.write_text(source.format(marker))
                with self.assertRaisesRegex(ValueError, "website-messages"):
                    website_i18n.render_page(root, page, language, {}, set(), set(), {"de"}, runtime_labels=[])
                page.write_text(source.format('<template id="website-messages"></template>'))
                with self.assertRaisesRegex(ValueError, "website-messages"):
                    website_i18n.render_page(root, page, language, {}, set(), set(), {"de"}, runtime_labels=[])
                page.write_text(source.format(f"<template>{marker}</template>"))
                result = website_i18n.render_page(root, page, language, {}, set(), set(), {"de"}, runtime_labels=[])
                self.assertIn(f"<template>{marker}</template>", result)

    @contextlib.contextmanager
    def head_scan_tags(self):
        scanned = []
        original = website_i18n.HeadTitleParser.handle_element_start

        def observe(scanner, tag, attrs):
            scanned.append(tag)
            return original(scanner, tag, attrs)

        with patch.object(website_i18n.HeadTitleParser, "handle_element_start", observe):
            yield scanned

    def test_edition_reuses_the_translated_head_without_scanning_body_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/index.html"
            page.parent.mkdir(parents=True)
            page.write_text(
                '<html lang="en"><title>Guide</title><meta name="description" content="Welcome">'
                '<meta property="og:title" content="Guide"><meta name="twitter:description" content="Welcome">'
                '<main></main><details class="language-picker"></details></html>'
            )
            messages = {
                ("page:index.html", "Guide"): "Hilfe & Tipps",
                ("page:index.html", "Welcome"): "Willkommen",
            }
            with self.head_scan_tags() as scanned, patch.object(website_i18n, "language_markup", return_value=("", "")):
                output = website_i18n.render_page(
                    root, page, {"code": "de", "dir": "ltr"}, messages, set(), set(), {"de"}, runtime_labels=[],
                )
            self.assertIn("main", scanned)
            self.assertNotIn("details", scanned)
            parsed = VERIFY.HtmlReferences()
            parsed.feed(output)
            self.assertEqual(parsed.properties["og:title"], ["Hilfe & Tipps"])
            self.assertEqual(parsed.meta["twitter:description"], ["Willkommen"])

    def test_edition_head_insertions_leave_script_text_intact(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/index.html"
            page.parent.mkdir(parents=True)
            literal = '<script>const example = "</head>";</script>'
            page.write_text('<html lang="en"><HEAD>' + literal + '</HEAD><body><main></main>'
                            '<details class="language-picker"></details></body></html>')
            language = {"code": "de", "dir": "ltr"}
            with patch.object(website_i18n, "language_markup", return_value=("", "")):
                complete = website_i18n.render_page(root, page, language, {}, set(), set(), {"de"}, runtime_labels=[])
                fallback = website_i18n.render_fallback(root, page, language, {"en"}, {})
            for output, marker in ((complete, 'id="website-messages"'), (fallback, 'name="robots"')):
                self.assertIn(literal, output)
                self.assertEqual(output.count(marker), 1)
                self.assertLess(output.index(marker), output.index("</HEAD>"))

    def test_fallback_notice_skips_main_inside_hidden_ancestor(self):
        with tempfile.TemporaryDirectory() as directory:
            from bs4 import BeautifulSoup

            root = Path(directory)
            page = root / "website/public/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html lang="en"><head></head><body><details class="language-picker"></details>'
                            '<div hidden><section><main>Old</main></section></div>'
                            '<main aria-hidden="TRUE">Inactive</main>'
                            '<div aria-hidden="True"><main aria-hidden="false">Archived</main></div>'
                            '<main aria-hidden="false" id="current">Current</main></body></html>')
            inventory = [{"code": code, "name": code, "dir": "ltr"} for code in ("en", "fr")]
            result = website_i18n.render_fallback(root, page, inventory[1], {"en"}, {}, inventory=inventory)
            soup = BeautifulSoup(result, "html.parser")
            self.assertIsNone(soup.select_one("[hidden] .translation-notice"))
            self.assertEqual(soup.select_one("#current .translation-notice").text, FALLBACK_NOTICE)

    def test_translation_notice_skips_hidden_main_regions(self):
        from bs4 import BeautifulSoup

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html lang="en"><head></head><body><details class="language-picker"></details>'
                            '<main hidden>Old</main><main>Current</main></body></html>')
            inventory = [{"code": code, "name": code, "dir": "ltr"} for code in ("en", "fr")]
            result = website_i18n.render_fallback(
                root, page, inventory[1], {"en"}, {}, inventory=inventory,
            )
            soup = BeautifulSoup(result, "html.parser")
            self.assertIsNone(soup.select_one("main[hidden] .translation-notice"))
            self.assertEqual(soup.select_one("main:not([hidden]) .translation-notice").text, FALLBACK_NOTICE)

    def test_translation_notice_requires_a_visible_main(self):
        inventory = [{"code": code, "name": code, "dir": "ltr"} for code in ("en", "fr")]
        for markup in ("", "<main hidden>Old</main>", "<template><main>Example</main></template>"):
            with self.subTest(markup=markup), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                page = root / "website/public/guide/index.html"
                page.parent.mkdir(parents=True)
                page.write_text('<html lang="en"><head></head><body><details class="language-picker"></details>'
                                + markup + '</body></html>')
                with self.assertRaisesRegex(ValueError, "guide/index.html: expected a visible main"):
                    website_i18n.render_fallback(root, page, inventory[1], {"en"}, {}, inventory=inventory)

    def test_fallback_notice_direction_follows_its_own_language(self):
        with self.translated_project() as root:
            page = root / "website/public/faq/index.html"
            page.write_text(page.read_text().replace("How do I install REA?", "How do I install REA today?"))
            extract_catalogs(root)
            path = root / "website/locales/ar/messages.po"
            catalog = polib.pofile(path)
            notice = catalog.find(FALLBACK_NOTICE, msgctxt="runtime")
            translated_notice = notice.msgstr
            self.assertNotEqual(translated_notice, "")
            site = root / "website/_site"
            for msgstr, attributes in (
                ("", 'lang="en" dir="ltr"'),
                (translated_notice, 'lang="ar" dir="rtl"'),
            ):
                notice.msgstr = msgstr
                catalog.save(path)
                build_translations(root, site)
                result = (site / "ar/faq/index.html").read_text()
                self.assertIn(f'<aside class="container translation-notice" {attributes}>', result)

    def test_blocked_translation_paths_report_the_authored_entry(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            public = root / "website/public"
            figures = public / "assets/figures"
            figures.mkdir(parents=True)
            (figures / "guide.svg").write_text("<svg><text>Guide</text></svg>")
            destination = root / "website/_site"
            destination.mkdir()
            (destination / "index.html").write_text("Previous")
            blocked = public / "assets/localized/fr"
            blocked.parent.mkdir()
            blocked.write_text("Reserved")
            with (
                patch.object(website_i18n, "extract_catalogs", side_effect=self.inspect_empty_catalogs),
                patch.object(website_i18n, "languages", return_value=[{"code": "en"}, {"code": "fr"}]),
                patch.object(website_i18n, "checked_catalog", return_value=({}, [])),
                patch.object(website_i18n.shutil, "copytree") as stage,
            ):
                with self.assertRaisesRegex(ValueError, "website/public/assets/localized/fr"):
                    build_translations(root, destination)
                stage.assert_not_called()
                blocked.unlink()
                output = blocked / "figures/guide.svg"
                output.parent.mkdir(parents=True)
                output.symlink_to("reserved.svg")
                with self.assertRaisesRegex(ValueError, "website/public/assets/localized/fr/figures/guide.svg"):
                    build_translations(root, destination)
                stage.assert_not_called()
                self.assertTrue(output.is_symlink())
            self.assertEqual((destination / "index.html").read_text(), "Previous")

    def test_localized_route_collision_preserves_previous_site(self):
        for route in ("fr/index.html", "assets/localized/fr/figures/guide.svg"):
            with self.subTest(route=route), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                public = root / "website/public"
                figures = public / "assets/figures"
                figures.mkdir(parents=True)
                (public / "index.html").write_text("<main>Home</main>")
                (figures / "guide.svg").write_text("<svg><text>Guide</text></svg>")
                authored = public / route
                authored.parent.mkdir(parents=True, exist_ok=True)
                original = (
                    '<head><meta name="robots" content="noindex"></head><main>Reserved</main>'
                    if authored.suffix == ".html"
                    else "<svg><text>Reserved</text></svg>"
                )
                authored.write_text(original)
                reading = website_i18n.reading_pages(public)
                self.assertIn(public / "index.html", reading)
                self.assertNotIn(authored, reading)
                destination = root / "website/_site"
                destination.mkdir()
                (destination / "index.html").write_text("Previous")
                with (
                    patch.object(website_i18n, "extract_catalogs", side_effect=self.inspect_empty_catalogs),
                    patch.object(website_i18n, "languages", return_value=[{"code": "en"}, {"code": "fr"}]),
                    patch.object(website_i18n, "checked_catalog", return_value=({}, [])),
                    patch.object(website_i18n, "replace_language_markup", return_value="Home"),
                    patch.object(website_i18n, "render_fallback", return_value="Fallback"),
                    self.assertRaises(ValueError) as failure,
                ):
                    build_translations(root, destination)
                self.assertIn(f"website/public/{route}", str(failure.exception))
                self.assertEqual((destination / "index.html").read_text(), "Previous")
                self.assertEqual(authored.read_text(), original)

    def test_publish_interrupt_keeps_cleanup_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/_site"
            site.mkdir(parents=True)
            (root / "website/public").mkdir()
            rename = Path.rename
            remove = shutil.rmtree

            def interrupt(path, target):
                result = rename(path, target)
                if target == site:
                    raise KeyboardInterrupt
                return result

            def locked(path, *args, **kwargs):
                if str(path).endswith("-previous"):
                    raise PermissionError("locked")
                return remove(path, *args, **kwargs)

            with (
                patch("website_i18n.extract_catalogs", return_value=[]),
                patch("website_i18n.languages", return_value=[{"code": "en"}]),
                patch.object(Path, "rename", interrupt),
                patch.object(shutil, "rmtree", locked),
                self.assertRaises(KeyboardInterrupt) as caught,
            ):
                build_translations(root, site)
            backup, = site.parent.glob(".i18n-*-previous")
            self.assertIn(str(backup), caught.exception.__notes__[0])
            self.assertIn("Preview published", caught.exception.__notes__[0])
            self.assertTrue(site.is_dir())

    def test_publish_interrupt_preserves_a_complete_preview(self):
        for committed in (False, True):
            with self.subTest(committed=committed), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                site = root / "website/_site"
                site.mkdir(parents=True)
                (site / "version").write_text("old")
                public = root / "website/public"
                public.mkdir()
                (public / "version").write_text("new")
                rename = Path.rename

                def interrupt(path, target):
                    result = rename(path, target)
                    if (not committed and path == site) or (committed and target == site):
                        raise KeyboardInterrupt
                    return result

                with (
                    patch("website_i18n.extract_catalogs", return_value=[]),
                    patch("website_i18n.languages", return_value=[{"code": "en"}]),
                    patch.object(Path, "rename", interrupt),
                    self.assertRaises(KeyboardInterrupt),
                ):
                    build_translations(root, site)
                self.assertEqual((site / "version").read_text(), "new" if committed else "old")
                self.assertEqual(list(site.parent.glob(".i18n-*")), [])

    def test_publish_interrupt_during_final_cleanup_reports_backup(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/_site"
            site.mkdir(parents=True)
            (site / "version").write_text("old")
            (site / "discarded").touch()
            public = root / "website/public"
            public.mkdir()
            (public / "version").write_text("new")
            remove = shutil.rmtree

            def interrupt_cleanup(path, *args, **kwargs):
                if Path(path).name.endswith("-previous"):
                    (Path(path) / "discarded").unlink()
                    raise KeyboardInterrupt
                return remove(path, *args, **kwargs)

            with (
                patch("website_i18n.extract_catalogs", return_value=[]),
                patch("website_i18n.languages", return_value=[{"code": "en"}]),
                patch.object(shutil, "rmtree", interrupt_cleanup),
                self.assertRaises(KeyboardInterrupt) as caught,
            ):
                build_translations(root, site)

            backup, = site.parent.glob(".i18n-*-previous")
            self.assertEqual((site / "version").read_text(), "new")
            self.assertEqual((backup / "version").read_text(), "old")
            self.assertFalse((backup / "discarded").exists())
            notes = "\n".join(getattr(caught.exception, "__notes__", ()))
            self.assertIn("Preview published", notes)
            self.assertIn(str(backup), notes)

    def test_preview_cleanup_keeps_the_build_error_and_recovery_path(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/_site"
            site.mkdir(parents=True)
            (site / "version").write_text("previous")
            (root / "website/public").mkdir()
            with (
                patch.object(website_i18n, "extract_catalogs", return_value=[]),
                patch.object(website_i18n, "languages", return_value=[{"code": "en"}]),
                patch.object(shutil, "rmtree", side_effect=PermissionError("cleanup denied")),
                self.assertRaisesRegex(ValueError, "invalid page") as caught,
            ):
                build_translations(root, site, finalize=unittest.mock.Mock(side_effect=ValueError("invalid page")))
            retained, = site.parent.glob(".i18n-*")
            self.assertIn(str(retained), caught.exception.__notes__[0])
            self.assertIn("cleanup denied", caught.exception.__notes__[0])
            self.assertEqual((site / "version").read_text(), "previous")

    def test_failed_publish_rename_restores_previous_preview(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/_site"
            site.mkdir(parents=True)
            (site / "index.html").write_text("previous")
            (root / "website/public").mkdir()
            rename = Path.rename

            def fail_publish(path, target):
                if path.name == "site" and target == site:
                    raise PermissionError("publish denied")
                return rename(path, target)

            with patch("website_i18n.extract_catalogs", return_value=[]), \
                    patch("website_i18n.languages", return_value=[{"code": "en"}]), \
                    patch.object(Path, "rename", fail_publish):
                with self.assertRaisesRegex(PermissionError, "publish denied"):
                    build_translations(root, site)
            self.assertEqual((site / "index.html").read_text(), "previous")

    def test_invalid_preview_destination_is_preserved(self):
        for use_symlink in (False, True):
            with self.subTest(use_symlink=use_symlink), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                site = root / "website/_site"
                (root / "website/public").mkdir(parents=True)
                if use_symlink:
                    previous = root / "previous"
                    previous.mkdir()
                    (previous / "index.html").write_text("previous")
                    site.symlink_to(previous, target_is_directory=True)
                else:
                    site.write_text("previous")
                with (
                    patch("website_i18n.extract_catalogs", return_value=[]),
                    patch("website_i18n.languages", return_value=[{"code": "en"}]),
                    self.assertRaises(OSError),
                ):
                    build_translations(root, site)
                content = site / "index.html" if use_symlink else site
                self.assertEqual(site.is_symlink(), use_symlink)
                self.assertEqual(content.read_text(), "previous")

    def test_mixed_case_exclusions_protect_entire_inline_subtrees(self):
        protected = '<span translate="No" title="Keep title">Keep <b>this</b></span>'
        source = '<div translate="NO"><p>Original</p></div><p>Read ' + protected + '</p>'
        units = prose_units(source, "guide")
        self.assertEqual([(context, text) for context, text, *_ in units], [("page:guide", "Read {ph0}")])
        self.assertEqual(website_i18n.attribute_units(source, "guide"), [])
        output = website_i18n.render_prose(source, "guide", {("page:guide", "Read {ph0}"): "Lire {ph0}"})
        self.assertEqual(output, source.replace("Read ", "Lire "))

    def test_html_comments_inside_prose_are_protected_translation_slots(self):
        source = '<p>Read <!-- keep this note --> the <a href="guide/">guide</a>.</p>'
        units = prose_units(source, "guide.html")
        self.assertEqual([(context, text, slots) for context, text, slots, *_ in units], [
            ("page:guide.html", "Read {ph0} the {ph1}guide{ph2}.", {
                "ph0": "<!-- keep this note -->", "ph1": '<a href="guide/">', "ph2": "</a>",
            }),
        ])
        messages = {("page:guide.html", "Read {ph0} the {ph1}guide{ph2}."): "Lisez {ph0} le {ph1}guide{ph2}."}
        self.assertEqual(
            website_i18n.render_prose(source, "guide.html", messages),
            '<p>Lisez <!-- keep this note --> le <a href="guide/">guide</a>.</p>',
        )
        self.assertIn("<!-- keep this note -->", website_i18n.render_prose(
            source, "guide.html", {("page:guide.html", "Read {ph0} the {ph1}guide{ph2}."): "Read {ph0} the {ph1}guide{ph2}."},
        ))

    def test_comment_slots_preserve_the_text_and_comments_after_declaration(self):
        for first_comment in ("<!review note>", "<!-- previous > note -->"):
            with self.subTest(first_comment=first_comment):
                second_comment = "<!-- next > note -->"
                source = f"<p>Read {first_comment} this {second_comment} text.</p>"
                message = "Read {ph0} this {ph1} text."
                units = prose_units(source, "guide.html")
                self.assertEqual(
                    [(context, text, slots) for context, text, slots, *_ in units],
                    [("page:guide.html", message, {"ph0": first_comment, "ph1": second_comment})],
                )
                self.assertEqual(
                    website_i18n.render_prose(
                        source, "guide.html",
                        {("page:guide.html", message): "Lisez {ph0} ce {ph1} texte."},
                    ),
                    f"<p>Lisez {first_comment} ce {second_comment} texte.</p>",
                )

    def test_comments_follow_the_browser_parent_after_leaving_foreign_content(self):
        source = (
            '<div><template><svg><g><b>Inert text</b>'
            '<!-- keep --></g></svg></template></div>'
        )
        document = Document(source)
        text_node = next(node for node in document.nodes if node.tag == "b")
        comment = next(node for node in document.nodes if node.tag == "!--")
        self.assertIs(comment.parent, text_node.parent)
        self.assertTrue(comment.in_template)

    def test_inert_template_content_stays_out_of_translation_units(self):
        source = ('<p>Live text</p><template><p>Draft template</p>'
                  '<img alt="Template label" title="Template title">'
                  '<template><p>Nested draft</p></template></template>')
        self.assertEqual([text for _, text, *_ in prose_units(source, "guide")], ["Live text"])
        self.assertEqual(website_i18n.attribute_units(source, "guide"), [])
        messages = {("page:guide", "Live text"): "Texte visible"}
        self.assertEqual(website_i18n.render_prose(source, "guide", messages),
                         source.replace("Live text", "Texte visible"))
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory) / "website/public"
            site.mkdir(parents=True)
            (site / "index.html").write_text(
                '<html><head><title>Guide</title></head><body>' + source + '</body></html>')
            entries = {entry.msgid for entry in website_i18n.source_catalog(Path(directory))}
            self.assertIn("Live text", entries)
            self.assertNotIn("Draft template", entries)
            self.assertNotIn("Template label", entries)

    def test_html_self_closing_start_tags_keep_their_following_content(self):
        for tag, text in (("p", "Hello"), ("section", "Guide")):
            source = f"<main><{tag}/>{text}</{tag}></main>"
            messages = {("page:guide", text): "Bonjour"}
            with self.subTest(tag=tag):
                Document(source)
                self.assertEqual(
                    [(context, value) for context, value, *_ in prose_units(source, "guide")],
                    [("page:guide", text)],
                )
                self.assertEqual(
                    website_i18n.render_prose(source, "guide", messages),
                    f"<main><{tag}/>Bonjour</{tag}></main>",
                )

    def test_omitted_paragraph_end_tags_keep_each_paragraph_translatable(self):
        translations = {
            "Read {ph0}this{ph1}": "Lire {ph0}ceci{ph1}",
            "Next": "Suivant",
            "First": "Premier",
            "Second": "Deuxième",
            "Last": "Dernier",
            "Only": "Seul",
        }
        for source, units, expected in (
            (
                "<main><p>Read <em>this</em><p>Next</main>",
                ["Read {ph0}this{ph1}", "Next"],
                "<main><p>Lire <em>ceci</em><p>Suivant</main>",
            ),
            (
                "<main><p>First<div>Second</div></main>",
                ["First", "Second"],
                "<main><p>Premier<div>Deuxième</div></main>",
            ),
            ("<main><p>Last</main>", ["Last"], "<main><p>Dernier</main>"),
            ("<p>Only", ["Only"], "<p>Seul"),
        ):
            messages = {("page:guide", text): translations[text] for text in units}
            with self.subTest(source=source):
                self.assertEqual([text for _, text, *_ in prose_units(source, "guide")], units)
                self.assertEqual(website_i18n.render_prose(source, "guide", messages), expected)

    def test_paragraph_omission_preserves_required_inline_end_tags(self):
        self.assertEqual(
            [text for _, text, *_ in prose_units("<main><p><em>One</em><div>Two</div></main>", "guide")],
            ["{ph0}One{ph1}", "Two"],
        )
        with self.assertRaisesRegex(ValueError, "Unclosed HTML element: em"):
            Document("<main><p><em>One<div>Two</div></main>")

    def test_sharing_head_scan_preserves_insertion_points_and_stops_at_the_body(self):
        prefix = (
            '<html lang="fr"><title>Guide</title>'
            '<template><body><meta property="og:title" content="Template"></body></template>'
        )
        sharing = '<meta property="og:title" content="Article">'
        for end, body in (("</head>", "<body>"), ("", "<main>"), ("", "Text")):
            source = prefix + end + sharing + body + '<p><meta name="robots" content="noindex"></p>'
            with self.subTest(body=body), self.head_scan_tags() as scanned:
                head = PREPARE.SharingHeadParser(source)
                self.assertEqual(head.head_end_offset(source), source.index(end or body))
                self.assertEqual(head.lang, "fr")
                self.assertEqual(head.titles, ["Guide"])
                self.assertEqual(head.properties, {"og:title": ["Article"]})
                self.assertEqual(head.meta_tags, [
                    ("og:title", {"property": "og:title", "content": "Article"}),
                ])
                self.assertFalse(head.noindex)
                self.assertNotIn("p", scanned)

    def test_translation_head_scan_leaves_body_to_the_full_parser(self):
        source = "<html><title>Guide</title><body><main><p>Read this</p></main></body></html>"
        with self.head_scan_tags() as scanned:
            document = Document(source)
        self.assertEqual(scanned, ["html", "title", "body"])
        self.assertEqual([node.tag for node in document.nodes], [
            "html", "head", "title", "body", "main", "p",
        ])
        self.assertEqual([text for _, text, *_ in prose_units(source, "guide")], [
            "Read this", "Guide",
        ])

    def test_omitted_head_and_body_end_tags_keep_pages_translatable(self):
        body = '<main><p>Read <em>this</em></p></main>'
        messages = {
            ("page:guide", "Read {ph0}this{ph1}"): "Lire {ph0}ceci{ph1}",
            ("page:guide", "Guide"): "Guide",
        }
        translated = '<main><p>Lire <em>ceci</em></p></main>'
        for source, expected in (
            (
                '<html lang="en"><head><title>Guide</title><body>' + body + '</body></html>',
                '<html lang="en"><head><title>Guide</title><body>' + translated + '</body></html>',
            ),
            (
                '<html lang="en"><head><title>Guide</title></head><body>' + body + '</html>',
                '<html lang="en"><head><title>Guide</title></head><body>' + translated + '</html>',
            ),
            (
                '<html lang="en"><head><title>Guide</title></head><body>' + body,
                '<html lang="en"><head><title>Guide</title></head><body>' + translated,
            ),
            (
                '<html lang="en"><head><title>Guide</title></html>',
                '<html lang="en"><head><title>Guide</title></html>',
            ),
        ):
            with self.subTest(source=source):
                self.assertEqual(
                    [text for _, text, *_ in prose_units(source, "guide")],
                    ["Read {ph0}this{ph1}", "Guide"] if body in source else ["Guide"],
                )
                self.assertEqual(
                    website_i18n.render_prose(source, "guide", messages), expected,
                )
        with self.assertRaisesRegex(ValueError, "Unclosed HTML element: em"):
            Document("<html><head><title>Guide</title><body><em>One")

    def test_omitted_head_closes_when_body_content_starts(self):
        prefix = "<html><head><title>Guide</title> \n"
        messages = {
            ("page:guide", "Guide"): "Guide",
            ("page:guide", "Read this"): "Lire ceci",
            ("page:guide", "Next"): "Ensuite",
        }
        for first, translated, boundary, units in (
            ("Read this", "Lire ceci", "Read this", ["Read this", "Next", "Guide"]),
            ("&nbsp;Read this", "&nbsp;Lire ceci", "&nbsp;", ["Read this", "Next", "Guide"]),
            ("<svg><title>Art</title></svg>", "<svg><title>Art</title></svg>", "<svg>", ["Next", "Guide"]),
            ("<math><mi>x</mi></math>", "<math><mi>x</mi></math>", "<math>", ["Next", "Guide"]),
        ):
            with self.subTest(first=first):
                source = prefix + first + "<p>Next</p></html>"
                document = Document(source)
                head = next(node for node in document.nodes if node.tag == "head")
                self.assertEqual(head.end_start, len(prefix) + first.index(boundary))
                self.assertEqual([text for _, text, *_ in prose_units(source, "guide")], units)
                self.assertEqual(
                    website_i18n.render_prose(source, "guide", messages),
                    prefix + translated + "<p>Ensuite</p></html>",
                )

    def test_omitted_list_item_end_tags_keep_each_item_translatable(self):
        source = (
            "<main><ul><li>First<li>Second</ul>"
            "<ul><li>Parent<ul><li>Child</ul><li>Next</ul>"
            "<ol><li>Read <em>this</em><li>Next</ol></main>"
        )
        units = [
            "First", "Second", "Parent", "Child", "Next",
            "Read {ph0}this{ph1}", "Next",
        ]
        translations = {
            "First": "Premier", "Second": "Deuxième", "Parent": "Parent",
            "Child": "Enfant", "Next": "Suivant",
            "Read {ph0}this{ph1}": "Lire {ph0}ceci{ph1}",
        }
        self.assertEqual(
            [text for _, text, *_ in prose_units(source, "guide")], units,
        )
        messages = {("page:guide", text): translations[text] for text in dict.fromkeys(units)}
        self.assertEqual(
            website_i18n.render_prose(source, "guide", messages),
            "<main><ul><li>Premier<li>Deuxième</ul>"
            "<ul><li>Parent<ul><li>Enfant</ul><li>Suivant</ul>"
            "<ol><li>Lire <em>ceci</em><li>Suivant</ol></main>",
        )
        with self.assertRaisesRegex(ValueError, "Unclosed HTML element: em"):
            Document("<ul><li><em>One<li>Two</ul>")

    def test_omitted_definition_item_end_tags_keep_terms_and_descriptions_translatable(self):
        source = (
            "<main><dl><dt>Term<dd>Definition<dt>Read <em>this</em><dd>Next</dl>"
            "<dl><dt>Outer<dl><dt>Inner<dd>Value</dl><dd>After</dl></main>"
        )
        units = [
            "Term", "Definition", "Read {ph0}this{ph1}", "Next",
            "Outer", "Inner", "Value", "After",
        ]
        translations = {
            "Term": "Terme", "Definition": "Définition",
            "Read {ph0}this{ph1}": "Lire {ph0}ceci{ph1}", "Next": "Suivant",
            "Outer": "Extérieur", "Inner": "Intérieur",
            "Value": "Valeur", "After": "Après",
        }
        self.assertEqual(
            [text for _, text, *_ in prose_units(source, "guide")], units,
        )
        messages = {("page:guide", text): translations[text] for text in units}
        self.assertEqual(
            website_i18n.render_prose(source, "guide", messages),
            "<main><dl><dt>Terme<dd>Définition<dt>Lire <em>ceci</em><dd>Suivant</dl>"
            "<dl><dt>Extérieur<dl><dt>Intérieur<dd>Valeur</dl><dd>Après</dl></main>",
        )
        with self.assertRaisesRegex(ValueError, "Unclosed HTML element: em"):
            Document("<dl><dt><em>One<dd>Two</dl>")

    def test_grouped_definition_items_close_at_the_group_boundary(self):
        source = "<main><dl><div><dt>Term<dd><div><p>Definition</div><p>Tail</div></dl></main>"
        messages = {("page:guide", "Term"): "Terme", ("page:guide", "Definition"): "Définition", ("page:guide", "Tail"): "Suite"}
        self.assertEqual(
            [text for _, text, *_ in prose_units(source, "guide")],
            ["Term", "Definition", "Tail"],
        )
        self.assertEqual(
            website_i18n.render_prose(source, "guide", messages),
            "<main><dl><div><dt>Terme<dd><div><p>Définition</div><p>Suite</div></dl></main>",
        )

    def test_omitted_table_cell_and_row_end_tags_keep_cells_translatable(self):
        source = (
            "<main><table><tr><th>Name<th>Value<tr><td>One<td>Read <em>this</em>"
            "<tbody><tr><td>Next<td>Last</table>"
            "<table><tr><td><table><tr><td>Inner</table>Outer</table></main>"
        )
        units = ["Name", "Value", "One", "Read {ph0}this{ph1}", "Next", "Last", "Inner", "Outer"]
        translations = {
            "Name": "Nom", "Value": "Valeur", "One": "Un",
            "Read {ph0}this{ph1}": "Lire {ph0}ceci{ph1}", "Next": "Suivant",
            "Last": "Dernier", "Inner": "Intérieur", "Outer": "Extérieur",
        }
        self.assertEqual(
            [text for _, text, *_ in prose_units(source, "guide")], units,
        )
        messages = {("page:guide", text): translations[text] for text in units}
        self.assertEqual(
            website_i18n.render_prose(source, "guide", messages),
            "<main><table><tr><th>Nom<th>Valeur<tr><td>Un<td>Lire <em>ceci</em>"
            "<tbody><tr><td>Suivant<td>Dernier</table>"
            "<table><tr><td><table><tr><td>Intérieur</table>Extérieur</table></main>",
        )
        with self.assertRaisesRegex(ValueError, "Unclosed HTML element: em"):
            Document("<table><tr><td><em>One<td>Two</table>")

    def test_table_captions_keep_inline_markup_in_one_translation_unit(self):
        source = (
            "<main><table><caption>Read <em>this</em> and <code>keep</code> it</caption>"
            "<tr><td>Cell</td></tr></table>"
            "<table><caption>Plain caption</caption><tr><td>Next</td></tr></table></main>"
        )
        units = ["Read {ph0}this{ph1} and {ph2} it", "Cell", "Plain caption", "Next"]
        translations = {
            "Read {ph0}this{ph1} and {ph2} it": "Lire {ph2} puis {ph0}this{ph1}",
            "Cell": "Cellule", "Plain caption": "Légende", "Next": "Suivant",
        }
        self.assertEqual(
            [text for _, text, *_ in prose_units(source, "guide")], units,
        )
        messages = {("page:guide", text): translations[text] for text in units}
        self.assertEqual(
            website_i18n.render_prose(source, "guide", messages),
            "<main><table><caption>Lire <code>keep</code> puis <em>this</em></caption>"
            "<tr><td>Cellule</td></tr></table>"
            "<table><caption>Légende</caption><tr><td>Suivant</td></tr></table></main>",
        )

    def test_braille_labels_and_aria_placeholders_are_translated(self):
        source = (
            '<div role="textbox" aria-placeholder="Search guides" aria-describedby="help"></div>'
            '<button aria-braillelabel="Play" aria-brailleroledescription="Media control"></button>'
            '<div translate="no" aria-placeholder="Original"></div>'
            '<template><span aria-braillelabel="Example"></span></template>'
        )
        messages = {
            ("page:guide", "Search guides"): "Rechercher des guides",
            ("page:guide", "Play"): "Lire",
            ("page:guide", "Media control"): "Commande multimédia",
        }
        units = website_i18n.attribute_units(source, "guide")
        self.assertEqual({unit[:2] for unit in units}, set(messages))
        self.assertEqual(
            website_i18n.render_attributes(source, "guide", messages),
            source.replace("Search guides", "Rechercher des guides")
            .replace("Play", "Lire").replace("Media control", "Commande multimédia"),
        )

    def test_spoken_control_text_translates_without_changing_machine_values(self):
        source = ('<div role="slider" aria-valuenow="2" aria-valuetext="Two minutes" '
                  'aria-roledescription="Playback position" aria-labelledby="player"></div>'
                  '<span translate="no" aria-valuetext="Original"></span>')
        messages = {("page:guide", "Two minutes"): "Deux minutes",
                    ("page:guide", "Playback position"): "Position de lecture"}
        units = website_i18n.attribute_units(source, "guide")
        self.assertEqual({unit[:2] for unit in units}, set(messages))
        self.assertEqual(website_i18n.render_attributes(source, "guide", messages),
                         source.replace("Two minutes", "Deux minutes")
                         .replace("Playback position", "Position de lecture"))

    def test_named_textarea_markup_is_literal_beside_a_real_title(self):
        source = ('<html><head><title>Read this</title></head><body>'
                  '<textarea name="query"><title>Read this</title><img alt="Read this"></textarea></body></html>')
        messages = {("page:guide", "Read this"): "Lire ceci"}
        with patch.object(Document, "RCDATA_CONTENT_ELEMENTS", (), create=True):
            rendered = website_i18n.render_prose(source, "guide", messages)
            self.assertEqual(website_i18n.render_attributes(rendered, "guide", messages),
                             source.replace("Read this", "Lire ceci", 1))

    def test_named_textarea_keeps_submitted_text_while_translating_its_prompt(self):
        source = ('<label>Query<textarea name="query" placeholder="Enter text">'
                  'Read &amp; write</textarea></label><p>Read &amp; write</p>')
        messages = {("page:guide", "Query"): "Requête", ("page:guide", "Enter text"): "Saisir",
                    ("page:guide", "Read & write"): "Lire et écrire"}
        units = prose_units(source, "guide")
        self.assertEqual([unit[1] for unit in units].count("Read & write"), 1)
        rendered = website_i18n.render_prose(source, "guide", messages, units=units)
        result = website_i18n.render_attributes(rendered, "guide", messages)
        self.assertIn('<textarea name="query" placeholder="Saisir">Read &amp; write</textarea>', result)
        self.assertIn("<p>Lire et écrire</p>", result)

    def test_named_input_keeps_implicit_datalist_values_during_translation(self):
        messages = {("page:guide", "Review"): "Réviser", ("page:guide", "Edit"): "Modifier"}
        for opening, closing in (("", ""), ("<select>", "</select>")):
            with self.subTest(fallback=bool(opening)):
                source = (f'<datalist id="modes">{opening}<option>Review</option>'
                          f'<option value="edit">Edit</option>{closing}</datalist>'
                          '<input list="modes" name="mode"><p>Review</p>')
                self.assertEqual(
                    website_i18n.render_prose(source, "guide", messages),
                    f'<datalist id="modes">{opening}<option>Review</option>'
                    f'<option value="edit">Modifier</option>{closing}</datalist>'
                    '<input list="modes" name="mode"><p>Réviser</p>',
                )

    def test_named_select_preserves_implicit_option_values_during_translation(self):
        source = ('<select name="mode"><option label="Preview">Read &amp; write'
                  '<optgroup label="Modes"><option>Review<option value="">Choose'
                  '<option value="edit">Edit</optgroup></select><p>Review</p>')
        messages = {("page:guide", text): translated for text, translated in (
            ("Preview", "Aperçu"), ("Modes", "Modes"), ("Review", "Réviser"),
            ("Choose", "Choisir"), ("Edit", "Modifier"),
        )}
        units = prose_units(source, "guide")
        self.assertEqual([unit[1] for unit in units], ["Choose", "Edit", "Review"])
        rendered = website_i18n.render_prose(source, "guide", messages, units=units)
        self.assertEqual(
            website_i18n.render_attributes(rendered, "guide", messages),
            '<select name="mode"><option label="Aperçu">Read &amp; write'
            '<optgroup label="Modes"><option>Review<option value="">Choisir'
            '<option value="edit">Modifier</optgroup></select><p>Réviser</p>',
        )

    def test_input_captions_translate_without_rewriting_submitted_values(self):
        source = ('<input type="BUTTON" value="Preview"><input type="reset" value="Clear">'
                  '<input type="submit" value="Send"><input type="submit" name="mode" value="Send">'
                  '<input type="hidden" value="Send"><input value="Clear">'
                  '<input translate="no" type="button" value="Preview">')
        messages = {("page:guide", "Preview"): "Aperçu", ("page:guide", "Clear"): "Effacer",
                    ("page:guide", "Send"): "Envoyer"}
        self.assertEqual([unit[1] for unit in website_i18n.attribute_units(source, "guide")],
                         ["Preview", "Clear", "Send"])
        result = website_i18n.render_attributes(source, "guide", messages)
        self.assertEqual(result, source.replace("Preview", "Aperçu", 1)
                         .replace("Clear", "Effacer", 1).replace("Send", "Envoyer", 1))

    def test_visible_choice_and_track_labels_translate_without_changing_values(self):
        source = (
            '<select><optgroup label="Languages"><option label="French" value="fr">FR</option>'
            '<option translate="no" label="Original" value="original"></option></optgroup></select>'
            '<video><track label="Captions" srclang="en" src="captions.vtt"></video>'
            '<div label="Metadata"></div>'
        )
        messages = {
            ("page:guide", "Languages"): "Langues",
            ("page:guide", "French"): "Français",
            ("page:guide", "Captions"): "Sous-titres",
        }
        self.assertEqual(
            {(context, text) for context, text, *_ in website_i18n.attribute_units(source, "guide")},
            set(messages),
        )
        self.assertEqual(
            website_i18n.render_attributes(source, "guide", messages),
            '<select><optgroup label="Langues"><option label="Français" value="fr">FR</option>'
            '<option translate="no" label="Original" value="original"></option></optgroup></select>'
            '<video><track label="Sous-titres" srclang="en" src="captions.vtt"></video>'
            '<div label="Metadata"></div>',
        )

    def test_omitted_option_end_tags_keep_choices_translatable(self):
        source = (
            "<main><select><option>English<option>French</select>"
            '<select><optgroup label="A"><option>One<option>Two'
            '<optgroup label="B"><option>Three<hr><option>Four</select>'
            "<datalist><option>Alpha<option>Beta</datalist></main>"
        )
        separator = next(node for node in Document(source).nodes if node.tag == "hr")
        self.assertEqual(separator.parent.tag, "select")
        units = ["English", "French", "One", "Two", "Three", "Four", "Alpha", "Beta"]
        translations = {
            "English": "Anglais", "French": "Français", "One": "Un",
            "Two": "Deux", "Three": "Trois", "Four": "Quatre", "Alpha": "Alfa", "Beta": "Bêta",
        }
        self.assertEqual(
            [text for _, text, *_ in prose_units(source, "guide")], units,
        )
        messages = {("page:guide", text): translations[text] for text in units}
        self.assertEqual(
            website_i18n.render_prose(source, "guide", messages),
            "<main><select><option>Anglais<option>Français</select>"
            '<select><optgroup label="A"><option>Un<option>Deux'
            '<optgroup label="B"><option>Trois<hr><option>Quatre</select>'
            "<datalist><option>Alfa<option>Bêta</datalist></main>",
        )
        with self.assertRaisesRegex(ValueError, "Unclosed HTML element: em"):
            Document("<select><option><em>One<option>Two</select>")

    def test_omitted_paragraphs_close_with_implicit_list_items(self):
        source = "<ul><li><p>First paragraph<li><p>Second paragraph</ul>"
        self.assertEqual(
            [text for _, text, *_ in prose_units(source, "guide")],
            ["First paragraph", "Second paragraph"],
        )
        messages = {
            ("page:guide", "First paragraph"): "Premier paragraphe",
            ("page:guide", "Second paragraph"): "Deuxième paragraphe",
        }
        self.assertEqual(
            website_i18n.render_prose(source, "guide", messages),
            "<ul><li><p>Premier paragraphe<li><p>Deuxième paragraphe</ul>",
        )

    def test_foreign_self_closing_tags_keep_their_own_scope(self):
        source = "<main><p>Hello</p><svg><path/><title/></svg></main>"
        self.assertEqual(
            [value for _, value, *_ in prose_units(source, "guide")],
            ["Hello"],
        )
        self.assertEqual(
            website_i18n.render_prose(source, "guide", {("page:guide", "Hello"): "Bonjour"}),
            "<main><p>Bonjour</p><svg><path/><title/></svg></main>",
        )

    def test_legacy_html_void_elements_keep_following_prose_outside(self):
        messages = {("page:guide", "Hello"): "Bonjour"}
        for tag in ("br", "basefont", "bgsound", "frame", "keygen"):
            with self.subTest(tag=tag):
                source = f"<main><{tag}/><p>Hello</p></main>"
                self.assertEqual(
                    website_i18n.render_prose(source, "guide", messages),
                    f"<main><{tag}/><p>Bonjour</p></main>",
                )


    def test_self_closing_template_keeps_following_content_inert_for_translation(self):
        source = ('<p>Live text</p><template/><p>Draft template</p>'
                  '<img alt="Template label" title="Template title"></template>')
        self.assertEqual([text for _, text, *_ in prose_units(source, "guide")], ["Live text"])
        self.assertEqual(website_i18n.attribute_units(source, "guide"), [])
        messages = {("page:guide", "Live text"): "Texte visible"}
        self.assertEqual(website_i18n.render_prose(source, "guide", messages),
                         source.replace("Live text", "Texte visible"))
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory) / "website/public"
            site.mkdir(parents=True)
            (site / "index.html").write_text(
                '<html><head><title>Guide</title></head><body>' + source + '</body></html>')
            entries = {entry.msgid for entry in website_i18n.source_catalog(Path(directory))}
            self.assertIn("Live text", entries)
            self.assertNotIn("Draft template", entries)
            self.assertNotIn("Template label", entries)

    def test_self_closing_title_and_script_keep_their_browser_content_for_translation(self):
        source = (
            '<html lang="en"><head><title/>Guide</title></head><body><main>'
            '<p>Hello</p><script/>const label = "Draft";</script>'
            '<style/>.draft { color: red; }</style><svg><title/></svg></main></body></html>'
        )
        units = prose_units(source, "guide")
        self.assertEqual([(context, text) for context, text, *_ in units], [
            ("page:guide", "Hello"), ("page:guide", "Guide"),
        ])
        messages = {("page:guide", "Hello"): "Bonjour", ("page:guide", "Guide"): "Guide traduit"}
        result = website_i18n.render_prose(source, "guide", messages)
        self.assertIn("<title/>Guide traduit</title>", result)
        self.assertIn('<script/>const label = "Draft";</script>', result)
        self.assertIn("<style/>.draft { color: red; }</style>", result)
        Document(result)

    def test_self_closing_text_uses_the_integration_point_namespace(self):
        protected = (
            '<math><mtext><title/>Formula</title><svg><title/></svg></mtext></math>',
            '<math><annotation-xml encoding="TEXT/HTML"><textarea/>Example</textarea>'
            '</annotation-xml></math>',
            '<svg><foreignObject><title/>Diagram</title></foreignObject><title/></svg>',
        )
        for fragment in protected:
            with self.subTest(fragment=fragment):
                source = "<main><p>Hello</p>" + fragment + "</main>"
                self.assertEqual(
                    website_i18n.render_prose(source, "guide", {("page:guide", "Hello"): "Bonjour"}),
                    "<main><p>Bonjour</p>" + fragment + "</main>",
                )

    def test_self_closing_raw_text_is_preserved_through_translation(self):
        raw = "<xmp/>Use <name> &amp;</xmp><iframe/>Fallback <name></iframe>"
        source = "<main><p>Hello</p>" + raw + "</main>"
        self.assertEqual([text for _, text, *_ in prose_units(source, "guide")], ["Hello"])
        self.assertEqual(
            website_i18n.render_prose(source, "guide", {("page:guide", "Hello"): "Bonjour"}),
            "<main><p>Bonjour</p>" + raw + "</main>",
        )

    def test_plain_translations_avoid_fragment_parses_but_inline_slots_are_checked(self):
        source = "<p>Hello</p><p>Read <em>this</em></p>"
        messages = {("page:demo", "Hello"): "A < B & C",
                    ("page:demo", "Read {ph0}this{ph1}"): "Lire {ph0}ceci{ph1}"}
        with patch.object(website_i18n, "Document", wraps=Document) as parse:
            result = website_i18n.render_prose(source, "demo", messages)
        self.assertEqual(result, "<p>A &lt; B &amp; C</p><p>Lire <em>ceci</em></p>")
        self.assertEqual(parse.call_count, 2)
        messages[("page:demo", "Read {ph0}this{ph1}")] = "Lire {ph1}ceci{ph0}"
        with self.assertRaisesRegex(ValueError, "invalid translated markup"):
            website_i18n.render_prose(source, "demo", messages)

    def test_inline_code_is_not_interpreted_as_another_translation_slot(self):
        from website_i18n import render_prose

        source = "<p>Keep <code>{ph1}</code> and <code>value</code>.</p>"
        messages = {("page:guide.html", "Keep {ph0} and {ph1}."): "Gardez {ph0} et {ph1}."}
        self.assertEqual(render_prose(source, "guide.html", messages),
                         "<p>Gardez <code>{ph1}</code> et <code>value</code>.</p>")

    def test_broken_placeholders_and_inline_markup_fail_before_replacing_preview(self):
        with self.translated_project() as root:
            page = root / "website/public/index.html"
            page.write_text(page.read_text().replace(
                "</main>",
                '<p>Translation test <a href="get-started/">read more</a>.</p></main>',
            ))
            extract_catalogs(root)
            path = root / "website/locales/zh-CN/messages.po"
            catalog = polib.pofile(path)
            entry = catalog.find("Translation test {ph0}read more{ph1}.", msgctxt="page:index.html")
            self.assertIsNotNone(entry)
            entry.msgstr = "翻译测试：{ph0}继续阅读{ph1}。"
            catalog.save(path)
            site = root / "website/_site"
            build_translations(root, site)
            before = (site / "zh-CN/index.html").read_bytes()
            original = entry.msgstr
            for bad, reason in (("丢失链接", "changed placeholders"), ("{ph1}错误的链接{ph0}", "invalid inline markup")):
                with self.subTest(reason=reason):
                    entry.msgstr = bad
                    catalog.save(path)
                    with self.assertRaisesRegex(ValueError, reason):
                        build_translations(root, site)
                    self.assertEqual((site / "zh-CN/index.html").read_bytes(), before)
            entry.msgstr = original
            catalog.save(path)
            (root / "website/locales/languages.json").unlink()
            with self.assertRaisesRegex(ValueError, "Missing languages.json"):
                build_translations(root, site)
            self.assertEqual((site / "zh-CN/index.html").read_bytes(), before)

    def test_module_script_labels_follow_page_imports_and_catalog_locations(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            module = site / "assets/player/controls.mjs"
            module.parent.mkdir(parents=True)
            module.write_text('export function label() { return t("Resume playback"); }')
            module.with_suffix(".js").write_text('t("Legacy controls")')
            page = site / "index.html"
            page.write_text('<script type="module" src="assets/player/controls.mjs?v=1"></script>')
            self.assertEqual(read_runtime(root, page), ["Resume playback"])
            keys = required_messages(root, page, [])
            self.assertIn(("runtime", "Resume playback"), keys)
            self.assertNotIn(("runtime", "Legacy controls"), keys)
            entry = website_i18n.source_catalog(root).find("Resume playback", msgctxt="runtime")
            self.assertEqual(entry.occurrences, [("website/public/assets/player/controls.mjs", "1")])

    def test_runtime_requirements_include_mixed_case_script_extensions(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            assets = root / "website/public/assets"
            assets.mkdir(parents=True)
            (assets / "player.JS").write_text('t("Pause");')
            (assets / "controls.mJs").write_text('t("Volume");')
            (assets / "other.JS").write_text('t("Other");')
            page = assets.parent / "index.html"
            page.write_text('<script src="assets/player.JS"></script>'
                            '<script type="module" src="assets/controls.mJs?v=2"></script>')
            self.assertEqual(required_messages(root, page, []), {
                ("runtime", "Pause"), ("runtime", "Volume"),
            })

    def test_nested_runtime_scripts_keep_distinct_page_requirements(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            for folder, label in (("player", "Pause"), ("editor", "Save")):
                script = site / "assets" / folder / "controls.js"
                script.parent.mkdir(parents=True)
                script.write_text(f't("{label}")')
            page = site / "index.html"
            page.write_text('<script src="assets/player/controls.js?v=2"></script>')
            self.assertEqual(read_runtime(root, page), ["Pause"])
            keys = required_messages(root, page, [])
            self.assertIn(("runtime", "Pause"), keys)
            self.assertNotIn(("runtime", "Save"), keys)
            self.assertIn("Save", read_runtime(root))

    def test_runtime_rejects_unpublishable_labels_at_the_call_site(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / "website/public/assets/player.js"
            script.parent.mkdir(parents=True)
            for literal in ('""', r'" \t "', r'"\ud800"', r'"bad\u0000label"'):
                script.write_text(f't("Start");\nt({literal});')
                with self.subTest(literal=literal), self.assertRaisesRegex(ValueError, "assets/player.js:2:"):
                    read_runtime(root)
            script.write_text(r't("Start \ud83d\ude80");')
            self.assertIn("Start 🚀", read_runtime(root))

    def test_runtime_errors_identify_script_and_call_line(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / "website/public/assets/player/help.mjs"
            script.parent.mkdir(parents=True)
            prefix = 't("First");\n\nt("Second");\n'
            script.write_text(prefix + 't(dynamic)')
            with self.assertRaisesRegex(ValueError, r"assets/player/help\.mjs:4: use t\("):
                read_runtime(root)
            script.write_text(prefix + r't("Bad \x20 escape")')
            with self.assertRaisesRegex(ValueError, r"assets/player/help\.mjs:4: invalid translation literal:") as error:
                read_runtime(root)
            self.assertIsInstance(error.exception.__cause__, json.JSONDecodeError)

    def test_runtime_literal_can_describe_a_translation_call(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / "website/public/assets/help.js"
            script.parent.mkdir(parents=True)
            label = 'Use t("Read") or t(label) in the example'
            source = f't({json.dumps(label)});\nt("Next");'
            script.write_text(source)
            entries = [(text, line) for path, text, _, line in website_i18n.runtime_units(root)
                       if path == "assets/help.js"]
            self.assertEqual(entries, [(label, 1), ("Next", 2)])
            script.write_text(source + "\nt(dynamicLabel);")
            with self.assertRaisesRegex(ValueError, "one literal message"):
                read_runtime(root)

    def test_spaced_runtime_calls_are_extracted_and_validated(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / "website/public/assets/buttons.js"
            script.parent.mkdir(parents=True)
            script.write_text('t ("Pause");\nt\n  ("Resume");\nreset ("Other");')
            labels = read_runtime(root)
            self.assertIn("Pause", labels)
            self.assertIn("Resume", labels)
            self.assertNotIn("Other", labels)
            script.write_text('t  ("Pause " + label)')
            with self.assertRaisesRegex(ValueError, "one literal message"):
                read_runtime(root)

    def test_runtime_source_lines_do_not_rescan_previous_calls(self):
        class Source(str):
            scanned = 0

            def count(self, sub, start=0, end=None):
                if sub == "\n":
                    self.scanned += (len(self) if end is None else end) - start
                return super().count(sub, start, end)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "website/public/assets/player.js"
            path.parent.mkdir(parents=True)
            path.touch()
            source = Source('t("One"); t("Two");\n\nt(\n  "Three");\nt("Four");')
            with patch.object(Path, "read_text", return_value=source):
                entries = [(text, line) for script, text, _, line in website_i18n.runtime_units(root)
                           if script == "assets/player.js"]
            self.assertEqual(entries, [("One", 1), ("Two", 1), ("Three", 3), ("Four", 5)])
            self.assertLessEqual(source.scanned, len(source))

    def test_runtime_labels_require_a_complete_literal_argument(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / "website/public/assets/controls.js"
            script.parent.mkdir(parents=True)
            for expression in ('"Pause " + action', '"Play".toUpperCase()', '"Wait" || fallback'):
                with self.subTest(expression=expression):
                    script.write_text(f"t({expression})")
                    with self.assertRaisesRegex(ValueError, "one literal message"):
                        read_runtime(root)
            script.write_text('t("Show \\"details\\"" )\nt("Page {number}"\n, { number })')
            labels = read_runtime(root)
            self.assertIn('Show "details"', labels)
            self.assertIn("Page {number}", labels)

    def test_runtime_message_drift_and_page_specific_completeness(self):
        with self.translated_project() as root:
            script = root / "website/public/assets/dino-demo.js"
            original = script.read_text()
            script.write_text(original.replace('t("Pause")', 't("Pause game")'))
            self.assertIn("Pause game", read_runtime(root))
            with self.assertRaisesRegex(ValueError, "Translation sources changed"):
                extract_catalogs(root, check=True)
            script.write_text(original.replace('t("Pause")', 't(dynamicMessage)'))
            with self.assertRaisesRegex(ValueError, "one literal message"):
                read_runtime(root)
            script.write_text(original)
            path = root / "website/locales/zh-CN/messages.po"
            catalog = polib.pofile(path)
            catalog.find("Pause", msgctxt="runtime").msgstr = ""
            catalog.save(path)
            site = root / "website/_site"
            with patch.object(website_i18n, "runtime_units", wraps=website_i18n.runtime_units) as scans:
                build_translations(root, site)
            self.assertEqual(scans.call_count, 2)
            self.assertIn('data-translation-fallback="true"', (site / "zh-CN/examples/dino-lab/index.html").read_text())
            self.assertNotIn('data-translation-fallback="true"', (site / "zh-CN/faq/index.html").read_text())

    def test_reading_pages_preserve_evidence_routes_theme_and_script_loading(self):
        site = ROOT / "website/_site"
        english_pages = reading_pages(ROOT / "website/public")
        self.assertTrue(english_pages)

        def check_theme_and_scripts(path, doc):
            with self.subTest(page=str(path.relative_to(ROOT)), check="theme and scripts"):
                colors = [node for node in doc.nodes if node.tag == "meta" and node.attrs.get("name") == "theme-color"]
                self.assertEqual(len(colors), 1)
                self.assertEqual(colors[0].attrs.get("content"), "#0b0e11")
                self.assertNotIn("media", colors[0].attrs)
                scripts = [node for node in doc.nodes if node.tag == "script"]
                for node in scripts:
                    if node.attrs.get("src"):
                        self.assertTrue("defer" in node.attrs or "async" in node.attrs or node.attrs.get("type") == "module")
                stylesheet = next(node for node in doc.nodes if node.tag == "link" and node.attrs.get("rel") == "stylesheet")
                self.assertTrue(any(node.start < stylesheet.start and "src" not in node.attrs and "type" not in node.attrs for node in scripts))
                toggle = [node for node in doc.nodes if "data-theme-toggle" in node.attrs]
                self.assertEqual(len(toggle), 1)
                self.assertEqual(toggle[0].tag, "button")
                self.assertNotIn("hidden", toggle[0].attrs)

        def evidence(document):
            return sorted(document.source[node.start:node.end] for node in document.nodes if node.tag in {"pre", "code", "kbd"} or node.attrs.get("translate") == "no")

        inventory = languages(ROOT)
        for original in english_pages:
            relative = original.relative_to(ROOT / "website/public")
            authored = Document(original.read_text())
            check_theme_and_scripts(original, authored)
            original_evidence = evidence(authored)
            english = VERIFY.HtmlReferences()
            english.feed((site / relative).read_text())
            for language in inventory:
                code = language["code"]
                path = site / relative if code == "en" else site / code / relative
                with self.subTest(language=code, page=str(relative)):
                    translated = Document(path.read_text())
                    check_theme_and_scripts(path, translated)
                    self.assertEqual(original_evidence, evidence(translated))
                    parser = VERIFY.HtmlReferences()
                    parser.feed(translated.source)
                    self.assertEqual(parser.lang, "en" if parser.translation_fallback else code)
                    font_stylesheets = [
                        node.attrs["href"] for node in translated.nodes
                        if node.tag == "link" and node.attrs.get("rel") == "stylesheet"
                        and urlsplit(node.attrs.get("href", "")).netloc == "fonts.googleapis.com"
                    ]
                    self.assertEqual(len(font_stylesheets), int(parser.lang == "ko"))
                    if font_stylesheets:
                        self.assertIn("family=Noto+Sans+KR:wght@100..900", font_stylesheets[0])
                        self.assertIn("&display=swap", font_stylesheets[0])
                    if code != "en" and not parser.translation_fallback:
                        self.assertEqual(parser.direction, language["dir"])
                    if parser.translation_fallback:
                        self.assertTrue(parser.noindex)
                        self.assertNotIn(code.lower(), parser.alternates)
                    else:
                        self.assertEqual(parser.alternates[code.lower()], WEBSITE.page_url(site, path))
                    self.assertEqual(parser.alternates, english.alternates)
                    self.assertTrue(set(parser.copy_targets) <= parser.ids)
        for fixture in WEBSITE.NOTES_FIXTURES:
            self.assertEqual((site / fixture).read_bytes(), (ROOT / "website/public" / fixture).read_bytes())
        runtime = "assets/i18n.js"
        self.assertEqual((site / runtime).read_bytes(), (ROOT / "website/public" / runtime).read_bytes())
        arabic = VERIFY.HtmlReferences()
        arabic.feed((site / "ar/faq/index.html").read_text())
        self.assertEqual(arabic.lang, "ar")


if __name__ == "__main__":
    unittest.main()
