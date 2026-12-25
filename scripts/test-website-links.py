"""Exercise how external website links are prepared for transport."""

import importlib.util
import os
from pathlib import Path
from stat import S_IMODE
import tempfile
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


    def test_external_links_trim_url_whitespace_before_shared_probing(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            (site / "guide.html").write_text(
                '<a href=" https://example.com/path ">Example</a>'
                '<a href="\n//cdn.example.com/lib.js\t">CDN</a>'
                '<a href="https://example.com/unicode&nbsp; ">Unicode</a>',
                encoding="utf-8",
            )
            (root / "website/guide.md").write_text(
                '<a href=" https://example.com/doc ">Doc</a>',
                encoding="utf-8",
            )
            links = AUDIT.external_links(root).links
        self.assertEqual(
            list(links),
            [
                "https://example.com/path",
                "https://cdn.example.com/lib.js",
                "https://example.com/unicode\u00a0",
                "https://example.com/doc",
            ],
        )
        self.assertEqual(
            [reference.url for reference in links["https://example.com/path"]],
            [" https://example.com/path "],
        )

        unicode_url = "https://example.com/unicode\u00a0"
        self.assertEqual(
            [reference.url for reference in links[unicode_url]],
            [unicode_url + " "],
        )
        with patch.object(AUDIT, "urlopen") as probe:
            reply = probe.return_value.__enter__.return_value
            reply.status = 200
            reply.url = "https://example.com/unicode%C2%A0"
            self.assertEqual(AUDIT.probe_url(unicode_url)["status"], "ok")
            self.assertEqual(probe.call_args.args[0].full_url, reply.url)

    def test_embedded_url_tabs_and_newlines_share_the_browser_target(self):
        target = "https://example.org/guide?part=1"
        wrapped = "htt\nps://example.org/gu\tide?pa\rrt=1"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            (site / "guide.html").write_text(
                '<a href="htt&#10;ps://example.org/gu&#9;ide?pa&#13;rt=1">Wrapped</a>'
                '<a href="https://example.org/gu&#9;ide?part=1">Tabbed</a>'
                f'<a href="{target}">Plain</a>'
                '<a href="https://example.org/gu%09ide">Encoded</a>'
            )
            links = AUDIT.external_links(root).links
        self.assertEqual(list(links), [target, "https://example.org/gu%09ide"])
        self.assertEqual({reference.url for reference in links[target]}, {
            target, wrapped, "https://example.org/gu\tide?part=1",
        })

    def test_inline_svg_presentation_urls_reach_verification_and_audit(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            (site / "index.html").write_text(
                '<svg><path fill="url(missing.svg#paint)" filter="url(https://cdn.example.org/f.svg#blur)"/>'
                '<foreignObject><div mask="url(ignored.svg)"></div></foreignObject></svg>'
                '<template><svg><path stroke="url(https://cdn.example.org/inert.svg)"/></svg></template>'
                '<div fill="url(https://cdn.example.org/ignored.svg)"></div>'
            )
            errors = VERIFY.check_site(site)[3]
            links = AUDIT.external_links(root).links
        self.assertEqual([error for error in errors if "missing local target" in error], [
            "index.html: missing local target: missing.svg#paint",
        ])
        self.assertEqual(list(links), ["https://cdn.example.org/f.svg#blur"])

    def test_external_svg_links_include_styles_and_preserve_sources(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            public = root / "website/public"
            public.mkdir(parents=True)
            (public / "bad.svg").write_text("<svg>")
            (public / "map.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'
                '<image xlink:href="//cdn.example/map.png"/><a href="https://example.org/help"/>'
                '<style type="text/plain">a { fill: url(https://example.org/plain.svg) }</style>'
                '<style>.map { fill: url(https://example.org/colors.svg#blue) }</style>'
                '<rect fill="url(#local)"/><text>https://example.org/ignored</text></svg>')
            discovered = AUDIT.external_links(root)
            links = discovered.links
            self.assertEqual(
                [source["source"] for source in discovered.skipped_sources],
                ["website/public/bad.svg"],
            )
            self.assertEqual(set(links), {"https://cdn.example/map.png", "https://example.org/help",
                                          "https://example.org/colors.svg#blue"})
            self.assertEqual(links["https://cdn.example/map.png"], {
                AUDIT.AuthoredReference("website/public/map.svg", "//cdn.example/map.png"),
            })

    def test_audit_keeps_markdown_links_after_excessive_yaml_nesting(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            guide = root / "website/guide.md"
            guide.parent.mkdir()
            nested = "[" * 1200 + "1" + "]" * 1200
            guide.write_text(f"---\nextra: {nested}\n---\n\n[Guide](https://example.org/guide)\n")
            self.assertIn("https://example.org/guide", AUDIT.external_links(root).links)
            guide.write_text("---\ntitle: '[Example](https://example.org/hidden)'\n---\n[Guide](https://example.org/guide)")
            self.assertEqual(list(AUDIT.external_links(root).links), ["https://example.org/guide"])

    def test_audit_keeps_valid_links_after_unreadable_text_sources(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            public = root / "website/public"
            public.mkdir(parents=True)
            for name in ("bad.html", "bad.css", "bad.md"):
                (public / name).write_bytes(b"\xff")
            (public / "unreadable.html").mkdir()
            (public / "good.html").write_text('<a href="https://example.org/guide">Guide</a>', encoding="utf-8")
            (public / "good.css").write_text('@import "https://example.org/site.css";', encoding="utf-8")
            (public / "good.md").write_text('[Docs](https://example.org/docs)', encoding="utf-8")
            discovered = AUDIT.external_links(root)
        self.assertEqual(set(discovered.links), {
            "https://example.org/guide", "https://example.org/site.css", "https://example.org/docs",
        })
        self.assertCountEqual(
            [item["source"] for item in discovered.skipped_sources],
            [f"website/public/{name}" for name in ("bad.html", "bad.css", "bad.md", "unreadable.html")],
        )
        for item in discovered.skipped_sources:
            self.assertEqual(item["status"], "unknown")
            self.assertIn("cannot read", item["reason"])
            self.assertNotIn(str(root), item["reason"])

    def test_audit_report_survives_an_interrupted_write(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            report = root / "report.json"
            report.write_text("[]")
            write = Path.write_text

            def partial_write(path, text, **kwargs):
                write(path, text[:1], **kwargs)
                raise OSError("disk full")

            with (
                patch.object(AUDIT.sys, "argv", ["audit-website-links.py", "--report", str(report)]),
                patch.object(AUDIT, "external_links", return_value=AUDIT.ExternalLinkDiscovery({}, [])),
                patch.object(Path, "write_text", partial_write),
                self.assertRaisesRegex(OSError, "disk full"),
            ):
                AUDIT.main()
            self.assertEqual(report.read_text(), "[]")
            self.assertEqual(list(root.iterdir()), [report])

    @unittest.skipIf(os.name == "nt", "requires POSIX file permissions")
    def test_audit_replacement_keeps_existing_report_permissions(self):
        with tempfile.TemporaryDirectory() as directory:
            report = Path(directory) / "report.json"
            report.write_text('[{"status": "old"}]', encoding="utf-8")
            report.chmod(0o600)
            previous_umask = os.umask(0o022)
            try:
                with (
                    patch.object(AUDIT.sys, "argv", ["audit-website-links.py", "--report", str(report)]),
                    patch.object(AUDIT, "external_links", return_value=AUDIT.ExternalLinkDiscovery({}, [])),
                ):
                    self.assertEqual(AUDIT.main(), 0)
            finally:
                os.umask(previous_umask)

            self.assertEqual(report.read_text(encoding="utf-8"), "[]\n")
            self.assertEqual(S_IMODE(report.stat().st_mode), 0o600)

    def test_audit_report_keeps_skipped_sources(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            public = root / "website/public"
            public.mkdir(parents=True)
            (public / "bad.html").write_bytes(b"\xff")
            (public / "bad.svg").write_text("<svg>", encoding="utf-8")
            (public / "good.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://example.org/guide"/></svg>',
                encoding="utf-8",
            )
            report = root / "report.json"
            with (
                patch.object(AUDIT, "__file__", str(root / "scripts/audit-website-links.py")),
                patch.object(AUDIT.sys, "argv", ["audit-website-links.py", "--report", str(report)]),
                patch.object(AUDIT, "probe_url", return_value={"status": "ok"}) as probe,
                patch("builtins.print") as printed,
            ):
                status = AUDIT.main()
            probe.assert_called_once_with("https://example.org/guide")
            results = AUDIT.json.loads(report.read_text(encoding="utf-8"))
            self.assertEqual(status, 1)
            self.assertEqual(results[0], {
                "url": "https://example.org/guide",
                "sources": ["website/public/good.svg"],
                "status": "ok",
            })
            self.assertEqual([item["source"] for item in results[1:]], [
                "website/public/bad.html", "website/public/bad.svg",
            ])
            self.assertEqual([item["status"] for item in results[1:]], ["unknown", "unknown"])
            self.assertTrue(results[1]["reason"].startswith("cannot read source:"))
            self.assertTrue(results[2]["reason"].startswith("cannot audit SVG:"))
            self.assertIn("Skipped source files: 2", str(printed.call_args_list))

    def test_external_stylesheet_links_share_probes_and_keep_sources(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            public = root / "website/public"
            assets = public / "assets"
            assets.mkdir(parents=True)
            image = "https://cdn.example.org/hero.png"
            theme = "https://cdn.example.org/theme.css"
            (public / "index.html").write_text(f'<img src="{image}">', encoding="utf-8")
            (assets / "site.css").write_text(
                f'@import "{theme}";'
                '/* url(https://example.org/comment.png) */'
                '.banner { background: url(//cdn.example.org/hero.png); }'
                '.note { content: "https://example.org/text"; mask: url(icon.svg); }',
                encoding="utf-8",
            )
            links = AUDIT.external_links(root).links
        with patch.object(AUDIT, "probe_url", return_value={"status": "broken"}) as probe:
            reports = {report["url"]: report for report in AUDIT.audit_links(links)}
        self.assertCountEqual([call.args[0] for call in probe.call_args_list], [image, theme])
        stylesheet = "website/public/assets/site.css"
        self.assertEqual(reports[theme]["sources"], [stylesheet])
        self.assertEqual(reports[image]["sources"], [stylesheet, "website/public/index.html"])
        self.assertIn(
            {"source": stylesheet, "url": "//cdn.example.org/hero.png"},
            reports[image]["authored_references"],
        )

    def test_inline_style_links_are_audited_and_skip_templates(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            public = root / "website/public"
            public.mkdir(parents=True)
            (public / "index.html").write_text(
                '<style>@import "https://cdn.example.org/theme.css";'
                '.hero { background: url(//cdn.example.org/hero.png); }</style>'
                '<div style="background: url(\'https://cdn.example.org/inline.png\')"></div>'
                '<textarea><style>x{background:url(https://example.org/text.png)}</style></textarea>'
                '<div style="color:red;} x{background:url(https://example.org/nondeclaration.png)}"></div>'
                '<div style="background:url(https://cdn.example.org/first.png)" '
                'style="background:url(https://example.org/duplicate.png)"></div>'
                '<div style="" style="background:url(https://example.org/after-empty.png)"></div>'
                '<a href="https://cdn.example.org/activity" href="https://example.org/shadowed">Guide</a>'
                '<img src="" src="https://example.org/shadowed-image.png">'
                '<template><style>.hidden { background: url(https://example.org/inert.png); }</style>'
                '<div style="background: url(https://example.org/inert-inline.png)"></div></template>',
                encoding="utf-8",
            )
            links = AUDIT.external_links(root).links
        self.assertEqual(
            sorted(links),
            [
                "https://cdn.example.org/activity",
                "https://cdn.example.org/first.png",
                "https://cdn.example.org/hero.png",
                "https://cdn.example.org/inline.png",
                "https://cdn.example.org/theme.css",
            ],
        )
        self.assertEqual(
            [reference.url for reference in links["https://cdn.example.org/theme.css"]],
            ['https://cdn.example.org/theme.css'],
        )
        self.assertEqual(
            [reference.url for reference in links["https://cdn.example.org/hero.png"]],
            ["//cdn.example.org/hero.png"],
        )
        self.assertEqual(
            [reference.url for reference in links["https://cdn.example.org/inline.png"]],
            ["https://cdn.example.org/inline.png"],
        )
        self.assertEqual(
            {reference.source for reference in links["https://cdn.example.org/inline.png"]},
            {"website/public/index.html"},
        )

    def test_github_discovery_pages_are_ui_routes_not_repositories(self):
        for value in (
            "https://github.com/topics/reverse-engineering",
            "https://github.com/sponsors/octocat?frequency=one-time",
            "https://github.com/marketplace/actions",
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

    def test_github_feature_collection_and_org_routes_skip_repository_lookup(self):
        for value in (
            "https://github.com/features/actions",
            "https://github.com/features/copilot?ref=home",
            "https://github.com/orgs/github",
            "https://github.com/collections/devops-tools",
            "https://github.com/enterprise/advanced-security",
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
        with patch.object(AUDIT, "github_api", return_value={}) as lookup:
            self.assertEqual(AUDIT.probe_url("https://github.com/morluto/rea")["status"], "ok")
        lookup.assert_called_once_with("repos/morluto/rea")

    def test_github_object_routes_require_object_responses(self):
        for route in ("", "/issues/7", "/pull/7", "/commit/abcd", "/releases/latest", "/releases/tag/v1"):
            for payload in (None, [], "unavailable"):
                with self.subTest(route=route, payload=payload), patch.object(AUDIT, "github_api", return_value=payload):
                    report = AUDIT.probe_url("https://github.com/example/project" + route)
                    self.assertEqual(report["status"], "unknown")
        with patch.object(AUDIT, "github_api", return_value=[]):
            sha = "a" * 40
            self.assertEqual(AUDIT.probe_url(f"https://github.com/example/project/tree/{sha}")["status"], "ok")

    def test_authenticated_repository_lookup_does_not_imply_public_access(self):
        for payload, status in (
            ({"private": True}, "broken"),
            ({"visibility": "private"}, "broken"),
            ({"visibility": "internal", "private": False}, "broken"),
            ({"visibility": "public", "private": False}, "ok"),
        ):
            with self.subTest(payload=payload), patch.object(AUDIT, "github_api", return_value=payload) as lookup:
                report = AUDIT.probe_url("https://github.com/example/project")
                self.assertEqual(report["status"], status)
                lookup.assert_called_once_with("repos/example/project")

    def test_repository_urls_keep_the_repository_lookup(self):
        sha = "a" * 40
        for value, endpoint, response in (
            ("https://github.com/morluto/rea", "repos/morluto/rea", {}),
            ("https://github.com/admin/example", "repos/admin/example", {}),
            (
                f"https://raw.githubusercontent.com/example/project/{sha}/README.md",
                f"repos/example/project/contents/README.md?ref={sha}",
                {"type": "file"},
            ),
        ):
            with self.subTest(value=value), patch.object(
                AUDIT, "github_api", return_value=response
            ) as lookup:
                self.assertEqual(AUDIT.probe_url(value)["status"], "ok")
            lookup.assert_called_once_with(endpoint)

    def test_github_source_routes_keep_unrecognized_contents_types_unknown(self):
        sha = "a" * 40
        urls = (
            f"https://github.com/example/project/blob/{sha}/README.md",
            f"https://github.com/example/project/tree/{sha}/docs",
            f"https://github.com/example/project/raw/{sha}/README.md",
            f"https://raw.githubusercontent.com/example/project/{sha}/README.md",
        )
        for url in urls:
            for response in ({}, {"type": None}, {"type": "unexpected"}, {"type": []}):
                with self.subTest(url=url, response=response), patch.object(
                    AUDIT, "github_api", return_value=response
                ):
                    self.assertEqual(AUDIT.probe_url(url)["status"], "unknown")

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

    def test_github_raw_routes_share_contents_checks(self):
        sha = "a" * 40
        for base in ("https://github.com/example/project/raw", "https://raw.githubusercontent.com/example/project"):
            with self.subTest(base=base):
                url = f"{base}/{sha}/sample%20file.txt"
                for response, status in (
                    ({"type": "file"}, "ok"),
                    ({"type": "symlink", "target": "source.txt"}, "ok"),
                    ([], "broken"),
                    ({"type": "dir", "entries": []}, "broken"),
                    ({"type": "submodule"}, "broken"),
                    ({"type": "file", "submodule_git_url": "https://github.com/example/library"}, "broken"),
                ):
                    with patch.object(AUDIT, "github_api", return_value=response) as lookup:
                        self.assertEqual(AUDIT.probe_url(url)["status"], status)
                        lookup.assert_called_once_with(f"repos/example/project/contents/sample%20file.txt?ref={sha}")
                with patch.object(AUDIT, "github_api") as lookup:
                    self.assertEqual(AUDIT.probe_url(f"{base}/{sha}")["status"], "broken")
                    self.assertEqual(AUDIT.probe_url(url + "/")["status"], "broken")
                    lookup.assert_not_called()

    def test_incomplete_release_downloads_are_broken_before_asset_lookup(self):
        base = "https://github.com/example/project/releases/"
        for route in ("latest/download", "download", "download/v1", "download//tool.zip"):
            with self.subTest(route=route), patch.object(AUDIT, "github_api") as lookup:
                report = AUDIT.probe_url(base + route + "?download=1")
                self.assertEqual(report["status"], "broken")
                self.assertIn("GitHub release download", report["reason"])
                lookup.assert_not_called()

    def test_release_downloads_require_file_paths_before_asset_lookup(self):
        release = {"assets": [{"name": "tool.zip", "state": "uploaded"}]}
        for route in ("latest/download", "download/release/v1"):
            asset = f"https://github.com/example/project/releases/{route}/tool.zip"
            for suffix in ("/", "%2F", "/.", "/%2e%2e"):
                with self.subTest(route=route, suffix=suffix), patch.object(
                    AUDIT, "github_api", return_value=release
                ) as lookup:
                    report = AUDIT.probe_url(asset + suffix + "?download=1")
                    self.assertEqual(report["status"], "broken")
                    lookup.assert_not_called()
            with patch.object(AUDIT, "github_api", return_value=release):
                self.assertEqual(AUDIT.probe_url(asset + "?download=1")["status"], "ok")

    def test_empty_github_refs_do_not_fall_back_to_the_default_branch(self):
        for url in (
            "https://github.com/example/project/blob//README.md",
            "https://github.com/example/project/tree//docs",
            "https://github.com/example/project/raw/refs/heads//guide.md",
            "https://raw.githubusercontent.com/example/project/refs/tags//guide.md",
        ):
            with self.subTest(url=url), patch.object(AUDIT, "github_api", return_value=[]) as lookup:
                report = AUDIT.probe_url(url)
                self.assertEqual(report["status"], "broken")
                self.assertIn("empty ref", report["reason"])
                lookup.assert_not_called()

    def test_symlink_evidence_does_not_confirm_a_github_directory(self):
        sha = "a" * 40
        for route, expected in (("tree", "unknown"), ("blob", "ok"), ("raw", "ok")):
            with self.subTest(route=route), patch.object(
                AUDIT, "github_api", return_value={"type": "symlink", "target": "../docs"}
            ):
                report = AUDIT.probe_url(f"https://github.com/example/project/{route}/{sha}/link")
                self.assertEqual(report["status"], expected)
                if route == "tree":
                    self.assertIn("symlink", report["reason"])

    def test_github_tree_routes_require_a_directory(self):
        sha = "a" * 40
        base = f"https://github.com/example/project/tree/{sha}"
        for path, response, status in (
            ("", [], "ok"),
            ("/docs", [{"type": "file"}], "ok"),
            ("/docs", {"type": "dir", "entries": []}, "ok"),
            ("/docs", None, "unknown"),
            ("/docs/guide.md", {"type": "file"}, "broken"),
        ):
            with self.subTest(path=path), patch.object(AUDIT, "github_api", return_value=response):
                report = AUDIT.probe_url(base + path)
                self.assertEqual(report["status"], status)
                if status == "broken":
                    self.assertEqual(report["reason"], "GitHub tree URL points to a file")

    def test_github_file_routes_keep_terminal_directory_separators(self):
        sha = "a" * 40
        for base in (
            "https://github.com/example/project/blob",
            "https://github.com/example/project/raw",
            "https://raw.githubusercontent.com/example/project",
        ):
            for suffix in ("/", "%2F", "%2f", "/.", "/%2E", "%2F."):
                with self.subTest(base=base, suffix=suffix), patch.object(
                    AUDIT, "github_api", return_value={"type": "file"}
                ) as lookup:
                    report = AUDIT.probe_url(f"{base}/{sha}/README.md{suffix}?download=1")
                    self.assertEqual(report["status"], "broken")
                    lookup.assert_not_called()
            with self.subTest(base=base), patch.object(AUDIT, "github_api", return_value={"type": "file"}) as lookup:
                report = AUDIT.probe_url(f"{base}/{sha}/README.md%252F")
                self.assertEqual(report["status"], "ok")
                lookup.assert_called_once_with(f"repos/example/project/contents/README.md%252F?ref={sha}")
        with patch.object(AUDIT, "github_api", return_value=[]):
            report = AUDIT.probe_url(f"https://github.com/example/project/tree/{sha}/docs/")
            self.assertEqual(report["status"], "ok")

    def test_github_blob_routes_require_a_file_target(self):
        sha = "a" * 40
        repo = "https://github.com/morluto/rea"
        cases = (
            (f"{repo}/blob/{sha}/docs", [], "GitHub blob URL points to a directory"),
            (f"{repo}/blob/{sha}/docs", {"type": "dir", "entries": []}, "GitHub blob URL points to a directory"),
            (f"{repo}/blob/{sha}", [], "GitHub blob URL needs a file path"),
            (f"{repo}/blob", [], "GitHub blob URL needs a file path"),
            (f"{repo}/tree/{sha}/docs", [], None),
            (f"{repo}/blob/{sha}/README.md", {"type": "file"}, None),
        )
        for value, payload, reason in cases:
            with self.subTest(value=value), patch.object(AUDIT, "github_api", return_value=payload):
                report = AUDIT.probe_url(value)
            self.assertEqual(report["status"], "broken" if reason else "ok", report)
            if reason:
                self.assertIn(reason, report["reason"])


class WebsiteHtmlDiscoveryChecks(unittest.TestCase):
    def test_repository_targets_in_active_html_styles(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            raw = "https://raw.githubusercontent.com/morluto/rea/main/website/public/"
            (site / "index.html").write_text(
                f'<style>@import "{raw}theme.css";</style>'
                f'<div style="background:url({raw}photo.png)"></div>'
                f'<svg><style>path {{ fill:url({raw}colors.svg#blue) }}</style></svg>'
                f'<style type="text/plain">p {{ background:url({raw}plain.png) }}</style>'
                f'<template><div style="background:url({raw}inert.png)"></div></template>'
            )
            files = ("theme.css", "photo.png", "colors.svg")
            self.assertCountEqual(VERIFY.check_repository_links(root), [
                f"website/public/index.html: missing repository file: {raw}{name}"
                for name in ("theme.css", "photo.png", "colors.svg#blue")
            ])
            for name in files:
                (site / name).touch()
            (site / "colors.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg"><g id="blue"/></svg>')
            self.assertEqual(VERIFY.check_repository_links(root), [])

    def test_mixed_case_html_reaches_site_repository_and_external_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            (site / "index.html").write_text('<a href="Guide.HtMl#absent">Guide</a>')
            repo = "https://github.com/morluto/rea/blob/main/missing.md"
            external = "https://example.org/guide"
            (site / "Guide.HtMl").write_text(
                f'<a href="{repo}">Source</a><a href="{external}">Guide</a><img src="absent.png">'
            )
            errors = VERIFY.check_site(site)[3]
            self.assertTrue(any(error.startswith("Guide.HtMl: needs") for error in errors))
            self.assertIn("Guide.HtMl: missing local target: absent.png", errors)
            self.assertIn("index.html: missing HTML fragment: Guide.HtMl#absent", errors)
            self.assertEqual(VERIFY.check_repository_links(root), [
                f"website/public/Guide.HtMl: missing repository target: {repo}",
            ])
            self.assertCountEqual(AUDIT.external_links(root).links, [repo, external])


class WebsiteXlinkReferenceChecks(unittest.TestCase):
    def test_svg_xlink_href_targets_are_local_references(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "icon.svg").touch()
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1><svg>'
                '<use xlink:href="icon.svg#icon"></use>'
                '<use xlink:href="missing.svg#icon"></use></svg>'
                '<template><svg><use xlink:href="inert.svg#icon"></use></svg></template>'
                '</body></html>',
                encoding="utf-8",
            )
            errors = [
                error for error in VERIFY.check_site(site)[3]
                if error.startswith("index.html:")
            ]
        self.assertEqual(errors, [
            "index.html: missing local target: missing.svg#icon",
        ])

    def test_markdown_svg_xlink_href_targets_are_repository_references(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website").mkdir()
            (root / "website/icon.svg").touch()
            (root / "website/guide.md").write_text(
                '<svg><use xlink:href="icon.svg#icon"></use>'
                '<use xlink:href="missing.svg#icon"></use></svg>\n',
                encoding="utf-8",
            )
            errors = VERIFY.check_repository_links(root)
        self.assertEqual(errors, [
            "website/guide.md: missing repository target: missing.svg#icon",
        ])


class WebsiteLegacyBackgroundReferenceChecks(unittest.TestCase):
    def test_legacy_background_attributes_reach_both_link_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            (site / "index.html").write_text(
                '<body background="missing-body.png">'
                '<table background="missing-table.png">'
                '<thead background="missing-head.png"><tr><th background="missing-header.png">H</th></tr></thead>'
                '<tbody background="missing-body-group.png"><tr background="missing-row.png">'
                '<td background="missing-cell.png">C</td></tr></tbody>'
                '<tfoot background="missing-foot.png"><tr><td>F</td></tr></tfoot></table>'
                '<table background="https://cdn.example.org/table.png"></table>'
                '<div background="missing-div.png"></div>'
                '<template><table background="missing-template.png"></table></template>'
                '<svg><rect background="missing-svg.png"/></svg>'
                '</body>',
                encoding="utf-8",
            )
            errors = [error for error in VERIFY.check_site(site)[3] if "missing local target" in error]
            links = AUDIT.external_links(root).links
        self.assertEqual(errors, [
            "index.html: missing local target: missing-body.png",
            "index.html: missing local target: missing-table.png",
            "index.html: missing local target: missing-head.png",
            "index.html: missing local target: missing-header.png",
            "index.html: missing local target: missing-body-group.png",
            "index.html: missing local target: missing-row.png",
            "index.html: missing local target: missing-cell.png",
            "index.html: missing local target: missing-foot.png",
        ])
        self.assertEqual(list(links), ["https://cdn.example.org/table.png"])


class WebsiteMarkdownReferenceChecks(unittest.TestCase):
    def test_markdown_links_in_html_text_elements_are_not_active(self):
        source = (
            "Before <textarea>[Example](missing.md) ![Preview](missing.png)</textarea> "
            "[Live](live.md) <iframe>[Fallback](fallback.md)</iframe> "
            "![Visible](visible.png)"
        )
        self.assertEqual(list(VERIFY.markdown_references(source)), ["live.md", "visible.png"])

    def test_markdown_raw_html_style_references_are_checked(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website/public").mkdir(parents=True)
            (root / "website/guide.md").write_text(
                '<style>.hero { background: url(./missing-style.png) }</style>\n\n'
                '<div style="background: url(\'./missing-inline.png\')"></div>\n\n'
                '<div style="background: url(https://example.org/from-style-attr.png)"></div>\n\n'
                '<style>.other { background: url(https://example.org/from-style-block.png) }</style>\n\n'
                'Before <style>.inline { background: url(./missing-paragraph.png); '
                'cursor: url(https://example.org/from-style-paragraph.cur), auto }</style> after.\n',
                encoding="utf-8",
            )
            links = AUDIT.external_links(root).links
            errors = VERIFY.check_repository_links(root)
        self.assertEqual(set(links), {
            "https://example.org/from-style-attr.png",
            "https://example.org/from-style-block.png",
            "https://example.org/from-style-paragraph.cur",
        })
        self.assertEqual(errors, [
            "website/guide.md: missing repository target: ./missing-style.png",
            "website/guide.md: missing repository target: ./missing-inline.png",
            "website/guide.md: missing repository target: ./missing-paragraph.png",
        ])


class WebsiteMetaRefreshReferenceChecks(unittest.TestCase):
    def test_refresh_keyword_is_case_insensitive_but_not_trimmed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            (site / "index.html").write_text(
                '<meta http-equiv=" REFRESH" content="0; url=ignored.html">'
                '<meta http-equiv="Refresh&#9;" content="0; url=https://example.org/ignored">'
                '<meta http-equiv="refresh&nbsp;" content="0; url=also-ignored.html">'
                '<meta http-equiv="ReFrEsH" content=" 1; url=missing.html">',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
            links = AUDIT.external_links(root).links
        self.assertEqual([error for error in errors if "missing local target" in error], [
            "index.html: missing local target: missing.html",
        ])
        self.assertEqual(links, {})

    def test_meta_refresh_targets_are_local_references(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "present.html").touch()
            (site / "release notes.html").touch()
            (site / "missing").touch()
            (site / "index.html").write_text(
                '<meta http-equiv="refresh" content="0; url=present.html">'
                '<meta http-equiv="Refresh" content="0; URL=\'missing-quoted.html\'">'
                '<meta http-equiv="refresh" content="0;url=missing.html">'
                '<meta http-equiv="refresh" content="0; url=release notes.html">'
                '<meta http-equiv="refresh" content="0; url=missing notes.html">'
                '<meta http-equiv="refresh" content="5">'
                '<template><meta http-equiv="refresh" content="0; url=inert.html"></template>',
                encoding="utf-8",
            )
            errors = [
                error for error in VERIFY.check_site(site)[3]
                if error.startswith("index.html: missing local target:")
            ]
        self.assertEqual(errors, [
            "index.html: missing local target: missing-quoted.html",
            "index.html: missing local target: missing.html",
            "index.html: missing local target: missing notes.html",
        ])

    def test_refresh_delays_with_leading_and_repeated_decimal_points(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            (site / "index.html").write_text(
                '<meta http-equiv="refresh" content=".5; url=gone.html">'
                '<meta http-equiv="refresh" content="1.2.3; url=https://example.org/next">'
                '<meta http-equiv="refresh" content=".; url=ignored.html">'
                '<meta http-equiv="refresh" content="..5; url=ignored.html">'
            )
            errors = VERIFY.check_site(site)[3]
            links = AUDIT.external_links(root).links
        self.assertEqual([error for error in errors if "missing local target" in error], [
            "index.html: missing local target: gone.html",
        ])
        self.assertEqual(list(links), ["https://example.org/next"])

    def test_refresh_uses_the_rest_of_an_unclosed_quoted_target(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<meta http-equiv="refresh" content="0; url=&apos;missing.html">'
                '<meta http-equiv="refresh" content="2; &quot;release notes.html">'
                '<meta http-equiv="refresh" content="0; url=&apos;">',
                encoding="utf-8",
            )
            errors = [error for error in VERIFY.check_site(site)[3] if "local target" in error]
        self.assertEqual(errors, [
            "index.html: missing local target: missing.html",
            "index.html: missing local target: release notes.html",
        ])

    def test_comma_separated_refresh_preserves_punctuation_in_targets(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<meta http-equiv="refresh" content="0, url=missing;v=1.html">'
                '<meta http-equiv="refresh" content="5 , release,notes.html">'
                '<meta http-equiv="refresh" content="0; url=semi,colon.html">'
                '<meta http-equiv="refresh" content="bad, url=ignored.html">',
                encoding="utf-8",
            )
            errors = [
                error for error in VERIFY.check_site(site)[3]
                if error.startswith("index.html: missing local target:")
            ]
        self.assertEqual(errors, [
            "index.html: missing local target: missing;v=1.html",
            "index.html: missing local target: release,notes.html",
            "index.html: missing local target: semi,colon.html",
        ])

    def test_meta_refresh_targets_without_url_prefix_are_local_references(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "present.html").touch()
            (site / "index.html").write_text(
                '<meta http-equiv="refresh" content="0; present.html">'
                '<meta http-equiv="refresh" content="0; missing.html">'
                '<meta http-equiv="refresh" content="0; url-missing.html">'
                '<meta http-equiv="refresh" content="5; \'missing-quoted.html\'">'
                '<meta http-equiv="refresh" content="5">'
                '<template><meta http-equiv="refresh" content="0; inert.html"></template>',
                encoding="utf-8",
            )
            errors = [
                error for error in VERIFY.check_site(site)[3]
                if error.startswith("index.html: missing local target:")
            ]
        self.assertEqual(errors, [
            "index.html: missing local target: missing.html",
            "index.html: missing local target: url-missing.html",
            "index.html: missing local target: missing-quoted.html",
        ])

    def test_meta_refresh_in_markdown_is_a_repository_reference(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website").mkdir()
            (root / "website/guide.md").write_text(
                '<meta http-equiv="refresh" content="0; url=missing.html">\n',
                encoding="utf-8",
            )
            errors = VERIFY.check_repository_links(root)
        self.assertEqual(errors, [
            "website/guide.md: missing repository target: missing.html",
        ])


class WebsiteInlineStyleReferenceChecks(unittest.TestCase):
    def test_inline_style_blocks_are_local_references(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<style type="text/less">.hero { background: url(./ignored.png) }</style>'
                '<style type="">@import url("./missing.css");'
                '.hero { background: url(./missing.png); }</style>'
                '<p style="background: url(./attribute.png)"></p>'
                '<template><style>.inert { background: url(./inert.png); }</style></template>',
                encoding="utf-8",
            )
            errors = [
                error for error in VERIFY.check_site(site)[3]
                if error.startswith("index.html: missing local target:")
            ]
        self.assertEqual(errors, [
            "index.html: missing local target: ./missing.css",
            "index.html: missing local target: ./missing.png",
            "index.html: missing local target: ./attribute.png",
        ])

    def test_document_conditions_do_not_request_the_matching_page(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            (site / "theme.css").write_text(
                '@document url("https://example.org/match") { .hero { background: url(missing.png) } }'
                '@media screen { @-moz-document url(https://example.org/other) {'
                '.hero { background: url(https://cdn.example.org/hero.png) } } }'
            )
            links = AUDIT.external_links(root).links
            errors = VERIFY.check_site(site)[3]
        self.assertEqual(list(links), ["https://cdn.example.org/hero.png"])
        self.assertEqual([e for e in errors if e.startswith("theme.css:")], [
            "theme.css: missing local target: missing.png",
        ])

    def test_css_image_string_sources_are_local_references(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<style>.hero { background-image: image("./missing.png"); }</style>'
                '<p style="background-image: image(ltr \'./attribute.png\')"></p>'
                '<style>@font-face { src: local("not-a-link"); }</style>'
                '<template><style>.inert { background-image: image("./inert.png"); }</style></template>',
                encoding="utf-8",
            )
            errors = [
                error for error in VERIFY.check_site(site)[3]
                if error.startswith("index.html: missing local target:")
            ]
        self.assertEqual(errors, [
            "index.html: missing local target: ./missing.png",
            "index.html: missing local target: ./attribute.png",
        ])


    def test_css_image_string_sources_are_external_references(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            public = root / "website/public"
            public.mkdir(parents=True)
            (public / "index.html").write_text(
                '<style>.hero { background-image: image("https://example.com/hero.png"); }</style>'
                '<p style="background-image: image(rtl \'https://example.com/inline.png\', blue)"></p>',
                encoding="utf-8",
            )
            links, skipped = AUDIT.external_links(root)

        self.assertEqual(links, {
            url: {AUDIT.AuthoredReference("website/public/index.html", url)}
            for url in ("https://example.com/hero.png", "https://example.com/inline.png")
        })
        self.assertEqual(skipped, [])


if __name__ == "__main__":
    unittest.main()
