"""Check the public build artifacts and Markdown content contract."""

import hashlib
from html import escape
import json
from pathlib import Path
import tempfile
import unittest
from zipfile import ZipFile

from bs4 import BeautifulSoup
from markdown_it import MarkdownIt

from website_agents import prepare_discovery, prepare_markdown


ROOT = Path(__file__).resolve().parent.parent


class AgentPublishingChecks(unittest.TestCase):
    def test_published_skill_digest_covers_every_reference_and_catalogs_resolve(self):
        site = ROOT / "website/_site"
        index = json.loads((site / ".well-known/agent-skills/index.json").read_text())
        self.assertEqual(index["$schema"], "https://schemas.agentskills.io/discovery/0.2.0/schema.json")
        skill, = index["skills"]
        self.assertEqual(skill["name"], "reverse-engineer-anything")
        self.assertEqual(skill["type"], "archive")
        artifact = site / skill["url"].removeprefix("https://rea.tools/")
        self.assertEqual(skill["digest"], "sha256:" + hashlib.sha256(artifact.read_bytes()).hexdigest())
        source = ROOT / ".agents/skills/reverse-engineer-anything"
        with ZipFile(artifact) as archive:
            expected = {f"{source.name}/{p.relative_to(source).as_posix()}": p.read_bytes()
                        for p in source.rglob("*.md")}
            self.assertEqual(set(archive.namelist()), set(expected))
            for name, data in expected.items():
                self.assertEqual(archive.read(name), data)
        self.assertTrue(skill["description"])
        catalog = json.loads((site / ".well-known/ai-catalog.json").read_text())
        self.assertEqual(catalog["specVersion"], "1.0")
        entry, = catalog["entries"]
        self.assertEqual(entry["identifier"], "urn:air:rea.tools:skill:reverse-engineer-anything")
        self.assertEqual(entry["url"], skill["url"])
        self.assertEqual(entry["description"], skill["description"])
        self.assertNotIn("data", entry)
        ard = json.loads((site / ".well-known/ard.json").read_text())
        resource, = ard["entries"]
        self.assertEqual(resource["url"], skill["url"])
        self.assertEqual(resource["description"], skill["description"])
        self.assertTrue(2 <= len(resource["representativeQueries"]) <= 5)

    def test_guide_search_collision_preserves_existing_file(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text("<html><head></head><body><main><h1>Guide</h1></main></body></html>")
            index = site / "guide-search.json"
            index.write_text("handwritten")
            with self.assertRaisesRegex(ValueError, "guide-search.json"):
                prepare_markdown(site)
            self.assertEqual(index.read_text(), "handwritten")
            self.assertFalse(page.with_suffix(".md").exists())

    def test_markdown_collision_between_generated_downloads_keeps_both_pages(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            pages = [site / "guide.HTML", site / "guide.html"]
            pages[0].write_text("<head></head><main>First</main>")
            if pages[1].exists():
                self.skipTest("requires case-sensitive filenames")
            pages[1].write_text("<head></head><main>Second</main>")
            originals = [page.read_bytes() for page in pages]
            with self.assertRaisesRegex(ValueError, "guide.md"):
                prepare_markdown(site)
            self.assertEqual([page.read_bytes() for page in pages], originals)
            self.assertFalse((site / "guide.md").exists())

    def test_markdown_collision_on_later_page_keeps_earlier_pages_unchanged(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            source = "<head><title>Demo</title></head><main>Reading</main>"
            for name in ("a.html", "z.html"):
                (site / name).write_text(source)
            (site / "z.md").write_text("Authored")
            with self.assertRaisesRegex(ValueError, "z.md"):
                prepare_markdown(site)
            self.assertEqual((site / "a.html").read_text(), source)
            self.assertFalse((site / "a.md").exists())
            self.assertEqual((site / "z.md").read_text(), "Authored")

    def test_markdown_collision_rollback_on_index_failure(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            source = "<html><head></head><body><main><h1>Demo</h1></main></body></html>"
            page.write_text(source)
            index = site / "guide-search.json"
            replace = Path.replace
            write = Path.write_bytes

            def fail_index(path, target):
                if target == index:
                    raise OSError("index failure")
                return replace(path, target)

            def fail_write(path, data):
                if path == index:
                    raise OSError("index failure")
                return write(path, data)

            with patch.object(Path, "replace", fail_index), patch.object(Path, "write_bytes", fail_write):
                with self.assertRaisesRegex(OSError, "index failure"):
                    prepare_markdown(site)
            self.assertEqual(page.read_text(), source)
            self.assertFalse(page.with_suffix(".md").exists())
            self.assertFalse(index.exists())

    def test_markdown_collision_preserves_authored_download(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guide.html"
            page.write_text("<html><head></head><body><main>Guide</main></body></html>")
            download = page.with_suffix(".md")
            download.write_text("Handwritten reference")
            with self.assertRaisesRegex(ValueError, "guide.md"):
                prepare_markdown(site)
            self.assertEqual(download.read_text(), "Handwritten reference")
            self.assertNotIn('type="text/markdown"', page.read_text())

    def test_markdown_collision_rejects_a_dangling_download_link(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guide.html"
            page.write_text("<html><head></head><body><main>Guide</main></body></html>")
            download = page.with_suffix(".md")
            target = site / "authored-notes.md"
            download.symlink_to(target.name)
            with self.assertRaisesRegex(ValueError, "guide.md"):
                prepare_markdown(site)
            self.assertTrue(download.is_symlink())
            self.assertFalse(target.exists())

    def test_invalid_copy_anchors_preserve_the_authored_page(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            for identifier in ("", "two words", "a&#9;b"):
                source = ('<html><head></head><body><main><h1>Guide</h1>'
                          f'<section class="article-section" id="{identifier}"><h2>Step</h2></section>'
                          '</main></body></html>')
                page.write_text(source)
                with self.assertRaisesRegex(ValueError, "Invalid copyable section ID"):
                    prepare_markdown(site)
                self.assertEqual(page.read_text(), source)
                self.assertFalse(page.with_suffix(".md").exists())
                self.assertFalse((site / "guide-search.json").exists())

    def test_section_payload_preserves_authored_id(self):
        cases = (
            ('<template id="section-markdown"></template>', ""),
            ('<script id="section-markdown"></script>', ""),
            ("", '<button id="section-markdown">Example</button>'),
        )
        for head, content in cases:
            with self.subTest(head=head, content=content), tempfile.TemporaryDirectory() as directory:
                site = Path(directory)
                page = site / "guides/demo/index.html"
                page.parent.mkdir(parents=True)
                source = (f'<html><head>{head}</head><body><main>'
                          f'<section class="article-section" id="part"><h2>Demo</h2>{content}</section>'
                          '</main></body></html>')
                page.write_text(source)
                with self.assertRaisesRegex(ValueError, "section-markdown"):
                    prepare_markdown(site)
                self.assertEqual(page.read_text(), source)
                self.assertFalse(page.with_suffix(".md").exists())
                self.assertFalse((site / "guide-search.json").exists())

    def test_duplicate_copy_sections_fail_before_writing_the_page(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            source = ('<html><head></head><body><main><h1>Demo</h1>'
                      '<section class="article-section" id="step"><h2>First</h2></section>'
                      '<section class="article-section" id="step"><h2>Second</h2></section>'
                      '</main></body></html>')
            page.write_text(source)
            with self.assertRaisesRegex(ValueError, "Duplicate.*step"):
                prepare_markdown(site)
            self.assertEqual(page.read_text(), source)
            self.assertFalse(page.with_suffix(".md").exists())
            self.assertFalse((site / "guide-search.json").exists())

    def test_section_payload_handles_optional_end_tags(self):
        for ending in ("</html>", ""):
            with self.subTest(ending=ending), tempfile.TemporaryDirectory() as fixture:
                site = Path(fixture)
                page = site / "guides/demo/index.html"
                page.parent.mkdir(parents=True)
                page.write_text('<html><head></head><body><main><section class="article-section" id="a">'
                                '<h2>Example</h2><p>Copy me</p></section></main>' + ending)
                prepare_markdown(site)
                body = BeautifulSoup(page.read_text(), "html.parser").body
                self.assertIn("Copy me", json.loads(body.find(id="section-markdown").string)["a"])

    def test_section_payload_ignores_body_examples_in_scripts(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            script = '<script>const example = "</body>";</script>'
            page.write_text('<html><head>' + script + '</head>\n<body><main><h1>Demo</h1>'
                            '<section class="article-section" id="a"><h2>A</h2><p>Text</p></section>'
                            '</main></BODY></html>')
            prepare_markdown(site)
            output = page.read_text()
            self.assertIn(script, output)
            body = BeautifulSoup(output, "html.parser").body
            payload = body.find(id="section-markdown")
            self.assertIn("Text", json.loads(payload.string)["a"])

    def test_copyable_sections_preserve_code_and_link_to_the_localized_source(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "fr/guides/example/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('''<html lang="fr"><head></head><body><main>
              <section class="article-section" id="a/b"><h2>Début</h2>
              <a href="../other/">More</a><ul><li>One<ul><li>Two</li></ul></li></ul>
              <pre><code>  example
```
&lt;/script&gt;</code></pre>
              <button>Copy</button><div hidden>Variant</div><nav>Menu</nav></section>
              <section class="article-section" id="next"><h2>Fin</h2></section>
              </main></body></html>''')
            prepare_markdown(site)
            soup = BeautifulSoup(page.read_text(), "html.parser")
            sections = json.loads(soup.find(id="section-markdown").string)
            self.assertEqual(set(sections), {"a/b", "next"})
            first = sections["a/b"]
            self.assertTrue(first.startswith("## Début"))
            self.assertIn("[More](https://rea.tools/fr/guides/other/)", first)
            self.assertIn("- One\n", first)
            self.assertIn("- Two", first)
            self.assertIn("````\n  example\n```\n</script>\n````", first)
            self.assertIn("````\n  example\n```\n</script>\n````", page.with_suffix(".md").read_text())
            self.assertTrue(first.endswith("https://rea.tools/fr/guides/example/#a%2Fb"))
            for excluded in ("Copy", "Variant", "Menu", "Fin"):
                self.assertNotIn(excluded, first)
            self.assertIn("Variant", page.with_suffix(".md").read_text())

    def test_preformatted_breaks_do_not_insert_spaces_in_copied_commands(self):
        from website_references import parse_markdown, render_markdown

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Run</h2><pre><code>run \\<br>  --flag<br><br>done</code></pre>'
                            '<p>First<br>Second</p></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(render_markdown(parse_markdown(content)), "html.parser")
                self.assertEqual(rendered.select_one("pre code").text, "run \\\n  --flag\n\ndone\n")
                self.assertIsNotNone(rendered.select_one("p br"))

    def test_word_break_between_code_spans_does_not_insert_backticks(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<head></head><main><section class="article-section" id="demo">'
                            '<h2>Demo</h2><p><code>long</code><wbr><code>_name</code></p>'
                            '<p><kbd>Ctrl</kbd><wbr><kbd>+C</kbd></p></section></main>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(MarkdownIt().render(content), "html.parser")
                self.assertEqual([code.text for code in rendered.select("p code")], ["long_name", "Ctrl+C"])

    def test_adjacent_code_spans_in_download_and_section_copy(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Guide</h2><p><code>git</code><code>-tool</code><code>.exe</code> <code>--help</code></p></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(MarkdownIt().render(content), "html.parser")
                self.assertEqual(rendered.p.get_text(), "git-tool.exe --help")
                self.assertEqual(rendered.p.find_all("code")[-1].text, "--help")

    def test_adjacent_keyboard_and_sample_spans_keep_literal_text(self):
        from website_references import parse_markdown, render_markdown

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Run</h2><p><kbd>Ctrl</kbd><kbd>+C</kbd> <code>rea</code><!-- hint --><samp>.exe</samp></p>'
                            '<p><samp>out</samp><code>.txt </code></p><pre><kbd>x</kbd><samp>y</samp></pre>'
                            '</section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(render_markdown(parse_markdown(content)), "html.parser")
                self.assertEqual([item.text for item in rendered.select("p code")], ["Ctrl+C", "rea.exe", "out.txt "])
                self.assertEqual(rendered.select_one("pre code").text, "xy\n")

    def test_adjacent_code_visibility_in_section_copy(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Guide</h2><p><code>run</code><code hidden>old</code></p>'
                            '<p><code hidden>old</code><code>run</code></p>'
                            '<p><kbd>Alt</kbd><samp hidden>old</samp></p></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            rendered = BeautifulSoup(MarkdownIt().render(json.loads(payload.string)["demo"]), "html.parser")
            self.assertEqual([tag.text for tag in rendered.find_all("code")], ["run", "run", "Alt"])

    def test_markdown_destinations_preserve_literal_backslashes_in_queries(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "index.html"
            page.write_text(r'<head><title>Demo</title></head><main><a href="/find?q=x\(y)">Search</a></main>')
            prepare_markdown(site)
            rendered = MarkdownIt().render((site / "index.md").read_text())
            link = BeautifulSoup(rendered, "html.parser").find("a")
            self.assertEqual(link["href"], "https://rea.tools/find?q=x%5C(y)")

    def test_inline_code_spaces_survive_both_markdown_exports(self):
        from website_references import parse_markdown, render_markdown

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Patterns <code> a  b </code><br>and <kbd>&#9;</kbd> #</h2>'
                            '<p>Match <code> foo </code> or <code> a`b </code>.</p>'
                            '<p>Run <code>echo "a  b"</code> and compare <samp>  a   b  </samp>.</p>'
                            '<p>Split on <code>&#9;</code> or match <samp>&#9;name&#9;</samp>.</p>'
                            '<p>Compare <samp>&nbsp;trace&nbsp;</samp>.</p>'
                            '<p>Use <code> </code> as a delimiter.</p><pre><code>  x</code></pre>'
                            '</section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(render_markdown(parse_markdown(content)), "html5lib")
                self.assertEqual([node.text for node in rendered.select("h2 code")], [" a  b ", "\t"])
                self.assertTrue(rendered.h2.text.endswith(" #"))
                self.assertEqual([node.text for node in rendered.select("p code")], [
                    " foo ", " a`b ", 'echo "a  b"', "  a   b  ", "\t", "\tname\t", "\u00a0trace\u00a0", " ",
                ])
                self.assertEqual(rendered.select_one("pre code").text, "  x\n")

    def test_inline_code_line_breaks_do_not_start_markdown_blocks(self):
        from website_references import parse_markdown, render_markdown

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Run</h2><p>Run <code>echo ok\n# done</code> with <kbd>Ctrl+P\n> Tasks</kbd>.</p>'
                            '<p>Expect <samp>one\r\n\r\ntwo</samp>.</p><pre><code>one\n\ntwo</code></pre>'
                            '</section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(render_markdown(parse_markdown(content)), "html5lib")
                self.assertEqual([node.text for node in rendered.select("p code")],
                                 ["echo ok # done", "Ctrl+P > Tasks", "one  two"])
                self.assertEqual(rendered.select_one("pre code").text, "one\n\ntwo\n")

    def test_table_spans_preserve_columns_without_integer_conversion_failures(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<head></head><main><section class="article-section" id="demo"><h2>Guide</h2>'
                            '<table><tr><th colspan=" +2">Group</th><th>Result</th></tr>'
                            '<tr><td colspan="²">First</td><td>Second</td><td>Done</td></tr></table>'
                            '</section></main>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            parser = MarkdownIt().enable("table")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                table = BeautifulSoup(parser.render(content), "html.parser")
                self.assertEqual([cell.text for cell in table.select("th")], ["Group", "", "Result"])
                self.assertEqual([cell.text for cell in table.select("td")], ["First", "Second", "Done"])

    def test_table_span_limits_preserve_the_last_column_in_both_exports(self):
        parser = MarkdownIt().enable("table")
        for span, width in (("9" * 10000, 1001), ("1001", 1001), ("000", 2)):
            with self.subTest(width=width, digits=len(span)), tempfile.TemporaryDirectory() as directory:
                site = Path(directory)
                page = site / "guides/demo/index.html"
                page.parent.mkdir(parents=True)
                page.write_text('<head></head><main><section class="article-section" id="demo"><h2>Guide</h2>'
                                f'<table><tr><th colspan="{span}">Group</th><th>Last</th></tr>'
                                f'<tr><td colspan="{span}">Value</td><td>Done</td></tr></table></section></main>')
                prepare_markdown(site)
                payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
                for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                    table = BeautifulSoup(parser.render(content), "html.parser")
                    for tag, last in (("th", "Last"), ("td", "Done")):
                        cells = table.select(tag)
                        self.assertEqual(len(cells), width)
                        self.assertEqual(cells[-1].text, last)

    def test_markdown_tables_keep_pipes_inside_evidence_cells(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/example/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main>'
                            '<section class="article-section" id="check"><h2>Check</h2>'
                            '<table><tr><th>Command</th><th>Result</th></tr>'
                            '<tr><td><code>ls | sort</code></td><td>Sorted files</td></tr></table>'
                            '<table><tr><th>Read | write</th></tr><tr><td>Both</td></tr></table>'
                            '</section></main></body></html>')
            prepare_markdown(site)
            soup = BeautifulSoup(page.read_text(), "html.parser")
            section = json.loads(soup.find(id="section-markdown").string)["check"]
            parser = MarkdownIt().enable("table")
            for markdown in (page.with_suffix(".md").read_text(), section):
                rendered = BeautifulSoup(parser.render(markdown), "html.parser")
                self.assertEqual([cell.text for cell in rendered.select("th, td")],
                                 ["Command", "Result", "ls | sort", "Sorted files", "Read | write", "Both"])
                self.assertEqual(rendered.select_one("td code").text, "ls | sort")

    def test_discovery_rollback_keeps_the_archive_and_catalogs_together(self):
        from unittest.mock import patch
        from website_agents import ARD_PATH, DISCOVERY_PATHS, PUBLIC_SKILL_NAME

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            for name in DISCOVERY_PATHS:
                path = site / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"previous")
            replace = Path.replace

            def locked(path, target):
                if target == site / ARD_PATH:
                    raise PermissionError("catalog locked")
                return replace(path, target)

            with patch("website_agents.subprocess.run") as run, patch.object(Path, "replace", locked):
                run.return_value.returncode = 0
                run.return_value.stdout = json.dumps({"name": PUBLIC_SKILL_NAME, "description": "Example"})
                with self.assertRaisesRegex(PermissionError, "catalog locked"):
                    prepare_discovery(ROOT, site)
            for name in DISCOVERY_PATHS:
                self.assertEqual((site / name).read_bytes(), b"previous")
            self.assertEqual(list(site.glob(".discovery-*")), [])

    def test_failed_archive_write_keeps_previous_download(self):
        from unittest.mock import patch
        from website_agents import SKILL_ARCHIVE_PATH

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            archive = site / SKILL_ARCHIVE_PATH
            archive.parent.mkdir(parents=True)
            archive.write_bytes(b"previous")
            write = Path.write_bytes

            def partial_write(path, data):
                write(path, data[:5])
                raise OSError("disk full")

            with patch("website_agents.subprocess.run") as run, patch.object(Path, "write_bytes", partial_write):
                run.return_value.returncode = 0
                run.return_value.stdout = json.dumps({"name": "reverse-engineer-anything", "description": "Example"})
                with self.assertRaisesRegex(OSError, "disk full"):
                    prepare_discovery(ROOT, site)
            self.assertEqual(archive.read_bytes(), b"previous")
            self.assertEqual(list(archive.parent.iterdir()), [archive])

    def test_unreadable_reference_preserves_the_published_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            from unittest.mock import patch
            from website_agents import SKILL_ARCHIVE_PATH

            root = Path(directory)
            source = root / ".agents/skills/reverse-engineer-anything"
            references = source / "references"
            references.mkdir(parents=True)
            (source / "SKILL.md").write_text("Manifest")
            reference = references / "guide.md"
            reference.write_text("Guide")
            site = root / "site"
            archive = site / SKILL_ARCHIVE_PATH
            archive.parent.mkdir(parents=True)
            archive.write_bytes(b"previous")
            read = Path.read_bytes

            def read_source(path):
                if path == reference:
                    raise PermissionError("unreadable reference")
                return read(path)

            with patch("website_agents.subprocess.run") as run, patch.object(Path, "read_bytes", read_source):
                run.return_value.returncode = 0
                run.return_value.stdout = json.dumps({"name": source.name, "description": "Example"})
                with self.assertRaisesRegex(PermissionError, "unreadable reference"):
                    prepare_discovery(root, site)
            self.assertEqual(archive.read_bytes(), b"previous")

    def test_reference_changes_invalidate_digest_and_yaml_scalars_are_parsed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / ".agents/skills/reverse-engineer-anything"
            source.mkdir(parents=True)
            (source / "SKILL.md").write_text(
                '---\nname: reverse-engineer-anything\ndescription: >-\n  Inspect programs:\n  preserve evidence.\nmetadata:\n  version: "1"\n---\n# REA\n'
            )
            (source / "references").mkdir()
            reference = source / "references/evidence.md"
            reference.write_text("First revision")
            site = root / "site"
            def build():
                prepare_discovery(root, site)
                return json.loads((site / ".well-known/agent-skills/index.json").read_text())["skills"][0]
            before = build()
            self.assertEqual(before["description"], "Inspect programs: preserve evidence.")
            self.assertEqual(build(), before)
            reference.write_text("Second revision")
            self.assertNotEqual(build()["digest"], before["digest"])

    def test_heading_and_table_images_survive_download_and_section_copy(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main>'
                            '<section class="article-section" id="demo"><h2>Guide '
                            '<a href="status/"><img src="build status.svg" alt="Build status"></a></h2>'
                            '<table><tr><th><img src="key.png" alt="Key"></th><th>Result</th></tr>'
                            '<tr><td><a href="full.png"><img src="small chart.png" alt="A | B"></a></td>'
                            '<td>Ready</td></tr></table></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            parser = MarkdownIt().enable("table")
            base = "https://rea.tools/guides/demo/"
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(parser.render(content), "html.parser")
                self.assertEqual(rendered.select_one("h2 a")["href"], base + "status/")
                self.assertEqual([img["src"] for img in rendered.select("h2 img")], [base + "build%20status.svg"])
                self.assertEqual(rendered.select_one("h2 img")["alt"], "Build status")
                self.assertEqual([img["src"] for img in rendered.select("table img")],
                                 [base + "key.png", base + "small%20chart.png"])
                self.assertEqual(rendered.select_one("td a")["href"], base + "full.png")
                self.assertEqual(rendered.select_one("td img")["alt"], "A | B")
                self.assertEqual(rendered.select_one("td:last-child").text, "Ready")

    def test_duplicate_manifest_keys_fail_before_writing_discovery_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / ".agents/skills/reverse-engineer-anything"
            source.mkdir(parents=True)
            (source / "SKILL.md").write_text(
                '---\nname: reverse-engineer-anything\ndescription: First.\ndescription: Second.\nmetadata:\n  version: "1"\n---\n# REA\n'
            )
            site = root / "site"
            with self.assertRaisesRegex(ValueError, "Map keys must be unique"):
                prepare_discovery(root, site)
            self.assertFalse((site / ".well-known").exists())

    def test_guide_language_matching_preserves_directory_case(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "zh-CN/guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html lang="zh-cn"><head></head><body><main><h1>Demo</h1>'
                            '<section class="article-section" id="read"><h2>Read</h2></section>'
                            '</main></body></html>')
            prepare_markdown(site)
            soup = BeautifulSoup(page.read_text(), "html.parser")
            self.assertIsNotNone(soup.find(id="section-markdown"))
            self.assertEqual(soup.find("meta", attrs={"name": "guide-search"})["content"],
                             "../../guide-search.json")
            guide, = json.loads((site / "zh-CN/guide-search.json").read_text())
            self.assertEqual(guide["path"], "guides/demo/")
            self.assertIn("https://rea.tools/zh-CN/guides/demo/#read",
                          json.loads(soup.find(id="section-markdown").string)["read"])

    def test_search_distinguishes_sibling_html_files_in_localized_guides(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            guides = site / "fr/guides"
            guides.mkdir(parents=True)
            for name in ("index.html", "step one.html", "step-two.html"):
                (guides / name).write_text(
                    f'<html lang="fr"><head></head><body><main><h1>{name}</h1></main></body></html>'
                )
            prepare_markdown(site)
            entries = json.loads((site / "fr/guide-search.json").read_text())
            self.assertEqual([entry["path"] for entry in entries], [
                "guides/", "guides/step%20one.html", "guides/step-two.html",
            ])
            self.assertIn('content="../guide-search.json"', (guides / "step one.html").read_text())

    def test_search_uses_visible_heading_text_without_editing_the_page(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main>'
                            '<h1>Gu<span hidden>Draft<i hidden>Nested</i></span>ide</h1>'
                            '<section id="intro"><h2>Get<br>started<span hidden>Legacy</span></h2></section>'
                            '</main></body></html>')
            prepare_markdown(site)
            guide = json.loads((site / "guide-search.json").read_text())[0]
            self.assertEqual(guide["title"], "Guide")
            self.assertEqual(guide["sections"], [["Get started", "intro"]])
            self.assertIn("<span hidden>Draft<i hidden>Nested</i></span>", page.read_text())

    def test_contributor_download_keeps_profiles_without_interactive_search_state(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "contributors/index.html"
            page.parent.mkdir()
            page.write_text('<head></head><main><h1>Contributors</h1>'
                            '<div data-contributors-search hidden><label>Find a contributor</label></div>'
                            '<ul><li><a href="https://github.com/morluto">@morluto</a></li></ul>'
                            '<p data-contributors-empty hidden>No matching contributors.</p></main>')
            prepare_markdown(site)
            markdown = page.with_suffix(".md").read_text()
            self.assertIn("[@morluto](https://github.com/morluto)", markdown)
            for label in ("Find a contributor", "No matching contributors."):
                self.assertNotIn(label, markdown)
                self.assertIn(label, page.read_text())

    def test_hidden_main_decorations_stay_out_of_search_and_downloads(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/index.html"
            page.parent.mkdir()
            page.write_text('<head></head><main><h1>Guide<span aria-hidden="TRUE">Icon</span></h1>'
                            '<p aria-hidden="True">Decoration</p><p aria-hidden="false">Keep</p></main>')
            prepare_markdown(site)
            guide, = json.loads((site / "guide-search.json").read_text())
            self.assertEqual(guide["title"], "Guide")
            download = page.with_suffix(".md").read_text()
            self.assertNotIn("Decoration", download)
            self.assertIn("Keep", download)

    def test_hidden_main_does_not_replace_the_active_guide(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main hidden><h1>Inactive</h1></main>'
                            '<div hidden><main><h1>Archived</h1></main></div>'
                            '<main aria-hidden="TRUE"><h1>Obsolete</h1></main>'
                            '<div aria-hidden="True"><main aria-hidden="false"><h1>Stale</h1></main></div>'
                            '<main aria-hidden="false"><h1>Current</h1><section class="article-section" id="live">'
                            '<h2>Details</h2><p>Live guide</p></section></main></body></html>')
            prepare_markdown(site)
            markdown = page.with_suffix(".md").read_text()
            self.assertIn("Live guide", markdown)
            self.assertNotIn("Inactive", markdown)
            self.assertNotIn("Archived", markdown)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            self.assertIn("Live guide", json.loads(payload.string)["live"])
            guide, = json.loads((site / "guide-search.json").read_text())
            self.assertEqual(guide["title"], "Current")
            self.assertIn("Inactive", page.read_text())

    def test_search_indexes_heading_image_alternatives_without_changing_markup(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><h1><img src="title.png" alt="Quick start"></h1>'
                            '<section id="keys"><h2>Press <img src="key.png" alt="Enter">'
                            '<img hidden src="old.png" alt="Old"><img src="dot.png" alt=""></h2></section>'
                            '</main></body></html>')
            prepare_markdown(site)
            guide, = json.loads((site / "guide-search.json").read_text())
            self.assertEqual(guide["title"], "Quick start")
            self.assertEqual(guide["sections"], [["Press Enter", "keys"]])
            self.assertIn('alt="Quick start"', page.read_text())
            self.assertIn("# Quick start", page.with_suffix(".md").read_text())

    def test_guide_index_keeps_one_visible_heading_per_section_target(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/index.html"
            page.parent.mkdir()
            page.write_text('<head></head><main><h1>Demo</h1>'
                            '<section id="one"><h2 hidden>Old</h2><h2> </h2><h2>First</h2><h2>More</h2></section>'
                            '<section id="two"><h2>First</h2></section></main>')
            prepare_markdown(site)
            guide, = json.loads((site / "guide-search.json").read_text())
            self.assertEqual(guide["sections"], [["First", "one"], ["First", "two"]])
            self.assertIn("More", page.with_suffix(".md").read_text())

    def test_guide_index_does_not_offer_invisible_section_names(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><h1>Guide</h1>'
                            '<section id="old"><h2><span hidden>Old</span></h2></section>'
                            '<section id="icon"><h2><img src="dot.png" alt=""></h2></section>'
                            '<section id="live"><h2>Read</h2></section></main></body></html>')
            empty = page.with_name("untitled.html")
            empty_title = "<h1><span hidden>Obsolete title</span></h1>"
            empty.write_text(f"<html><head></head><body><main>{empty_title}</main></body></html>")
            prepare_markdown(site)
            guide, = json.loads((site / "guide-search.json").read_text())
            self.assertEqual(guide["title"], "Guide")
            self.assertEqual(guide["sections"], [["Read", "live"]])
            self.assertIn("<span hidden>Old</span>", page.read_text())
            self.assertIn(empty_title, empty.read_text())

    def test_guide_index_rejects_a_dangling_link(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            source = "<html><head></head><body><main><h1>Demo</h1></main></body></html>"
            page.write_text(source)
            index = site / "guide-search.json"
            target = site / "authored-index.json"
            index.symlink_to(target.name)
            with self.assertRaisesRegex(ValueError, "guide-search.json"):
                prepare_markdown(site)
            self.assertTrue(index.is_symlink())
            self.assertFalse(target.exists())
            self.assertEqual(page.read_text(), source)
            self.assertFalse(page.with_suffix(".md").exists())

    def test_guide_index_terms_survive_inline_markup(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            path = site / "guides/example/index.html"
            path.parent.mkdir(parents=True)
            path.write_text('<html><head></head><body><main><h1>Web<em>Assembly</em><br />guide</h1>'
                            '<section id="file"><h2>Read  <code>foo</code>.js<br />before editing</h2></section>'
                            '</main></body></html>')
            prepare_markdown(site)
            guide, = json.loads((site / "guide-search.json").read_text())
            self.assertEqual(guide["title"], "WebAssembly guide")
            self.assertEqual(guide["sections"], [["Read foo.js before editing", "file"]])

    def test_inert_template_contents_are_excluded_from_published_markdown_and_copy_data(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body>'
                            '<template><main id="section-markdown"><h1>Draft main</h1></main></template>'
                            '<main><h1>Guide</h1>'
                            '<section class="article-section" id="live"><h2>Live</h2><p>Visible copy</p>'
                            '<template><p>Draft template copy</p>'
                            '<section class="article-section" id="draft"><h2>Draft heading</h2></section>'
                            '</template></section>'
                            '<template><h2>Template heading</h2><p>Outside template copy</p></template>'
                            '</main></body></html>')
            prepare_markdown(site)
            markdown = page.with_suffix(".md").read_text()
            self.assertIn("Visible copy", markdown)
            output = BeautifulSoup(page.read_text(), "html.parser")
            sections = json.loads(output.find("script", id="section-markdown").string)
            self.assertEqual(set(sections), {"live"})
            self.assertIn("Visible copy", sections["live"])
            guide = json.loads((site / "guide-search.json").read_text())[0]
            self.assertEqual(guide["title"], "Guide")
            self.assertEqual(guide["sections"], [["Live", "live"]])
            for inert in ("Draft main", "Draft template copy", "Draft heading", "Outside template copy", "Template heading"):
                self.assertNotIn(inert, markdown)
                self.assertNotIn(inert, sections["live"])
            published_html = page.read_text()
            self.assertIn("Draft template copy", published_html)
            self.assertIn('<template><main id="section-markdown"><h1>Draft main</h1></main></template>', published_html)

    def test_copyable_sections_exclude_hidden_variants_and_hidden_ancestors(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main>'
                            '<section hidden class="article-section" id="old"><h2>Old</h2></section>'
                            '<div hidden><section class="article-section" id="nested"><h2>Nested</h2></section></div>'
                            '<section class="article-section" id="live"><h2>Live</h2><p hidden>Variant</p>'
                            '<details><summary>More</summary>Evidence</details></section></main></body></html>')
            prepare_markdown(site)
            output = BeautifulSoup(page.read_text(), "html.parser")
            sections = json.loads(output.find(id="section-markdown").string)
            self.assertEqual(set(sections), {"live"})
            self.assertNotIn("Variant", sections["live"])
            self.assertIn("Evidence", sections["live"])
            self.assertIsNotNone(output.find(id="old"))

    def test_search_skips_hidden_headings_and_sections_but_keeps_disclosures(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/a/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><h1 hidden>Old</h1>'
                            '<h1><span hidden>Draft</span></h1><h1>Guide</h1><h1>Later</h1>'
                            '<section hidden id="old"><h2>Old</h2></section>'
                            '<div hidden><section id="nested"><h2>Nested</h2></section></div>'
                            '<section id="draft"><h2 hidden>Draft</h2></section>'
                            '<details><summary>More</summary><section id="more"><h2>More</h2></section></details>'
                            '</main></body></html>')
            prepare_markdown(site)
            guide = json.loads((site / "guide-search.json").read_text())[0]
            self.assertEqual(guide["title"], "Guide")
            self.assertEqual(guide["sections"], [["More", "more"]])

    def test_guide_index_uses_only_published_headings_in_each_edition(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            for route, lang, title in [
                ("guides/a", "en", "First"), ("get-started", "en", "Second"),
                ("de/guides/a", "de", "Lesen"), ("de/guides/b", "de", "Fallback"),
                ("blog", "en", "Blog"),
            ]:
                page = site / route / "index.html"
                page.parent.mkdir(parents=True)
                policy = '<meta name="robots" content="noindex">' if title == "Fallback" else ""
                page.write_text(f'<html lang="{lang}"><head>{policy}</head><main><h1>{title}</h1>'
                                '<section id="a/b"><h2>&lt;Test&gt;<button>Copy</button></h2></section>'
                                '<section><h2>Unlinked</h2></section></main></html>')
            prepare_markdown(site)
            guides = json.loads((site / "guide-search.json").read_text())
            self.assertEqual([guide["title"] for guide in guides], ["Second", "First"])
            self.assertEqual([guide["path"] for guide in guides], ["get-started/", "guides/a/"])
            self.assertEqual(json.loads((site / "de/guide-search.json").read_text()), [
                {"title": "Lesen", "path": "guides/a/", "sections": [["<Test>", "a%2Fb"]]},
            ])
            self.assertIn('content="../../guide-search.json"', (site / "de/guides/a/index.html").read_text())
            self.assertNotIn("guide-search", (site / "blog/index.html").read_text())

    def test_multiline_resource_labels_in_download_and_section_copy(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Guide</h2><a href="notes.pdf" title="Read&#10;&#10;notes"><img src="chart.png" alt="A&#10;&#10;chart"></a></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(MarkdownIt().render(content), "html.parser")
                self.assertIsNotNone(rendered.select_one("a img"))
                self.assertEqual(rendered.select_one("a")["href"], "https://rea.tools/guides/demo/notes.pdf")
                self.assertEqual(rendered.select_one("a")["title"], "Read notes")
                self.assertEqual(rendered.img["src"], "https://rea.tools/guides/demo/chart.png")
                self.assertEqual(rendered.img["alt"], "A chart")

    def test_image_label_delimiters_keep_the_original_resource(self):
        from markdown_it import MarkdownIt
        from website_references import markdown_references

        parser = MarkdownIt("commonmark")
        url = "https://rea.tools/guides/demo/trace.png"
        labels = ("array[0] and ](other.png) or [", r"existing \](other.png)", "trailing \\")
        labels += ("Use &copy; or &#65; with <file> and *literal*",)
        for label in labels:
            with self.subTest(label=label), tempfile.TemporaryDirectory() as directory:
                site = Path(directory)
                page = site / "guides/demo/index.html"
                page.parent.mkdir(parents=True)
                page.write_text('<html><head></head><body><main><section class="article-section" id="fig">'
                                f'<h2>Figure</h2><img src="trace.png" alt="{escape(label)}">'
                                '</section></main></body></html>')
                prepare_markdown(site)
                payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
                for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["fig"]):
                    self.assertEqual(list(markdown_references(content)), [url])
                    rendered = BeautifulSoup(parser.render(content), "html.parser")
                    self.assertEqual([(image["src"], image["alt"]) for image in rendered.find_all("img")], [(url, label)])

    def test_icon_links_preserve_nonbreaking_spaces_in_label_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Demo</h2><a href="/file" aria-labelledby="read&nbsp;it&#9;now">'
                            '<svg></svg></a></section></main><span id="read">Wrong</span>'
                            '<span id="read&nbsp;it">Download</span><span id="now">now</span></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                link = BeautifulSoup(MarkdownIt().render(content), "html.parser").find("a")
                self.assertEqual(link.text, "Download now")
                self.assertEqual(link["href"], "https://rea.tools/file")

    def test_icon_links_use_the_explicit_name_of_a_referenced_control(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<head></head><main><section class="article-section" id="demo"><h2>Demo</h2>'
                            '<a href="notes.pdf" aria-labelledby="action file"><svg></svg></a>'
                            '</section></main><button id="action" aria-label="Download"><svg></svg></button>'
                            '<img id="file" aria-label="Notes" alt="Icon">')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                link = BeautifulSoup(MarkdownIt().render(content), "html.parser").find("a")
                self.assertEqual(link.text, "Download Notes")
                self.assertEqual(link["href"], "https://rea.tools/guides/demo/notes.pdf")

    def test_icon_links_retain_their_accessible_label_and_destination(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Guide</h2><a href="notes.pdf" aria-label="Read [notes]"><svg></svg></a>'
                            '<a href="more/" aria-label="Read&#10;&#10;notes"><svg></svg></a>'
                            '<a href="labels/" aria-labelledby="action file" aria-label="Fallback"><svg></svg></a>'
                            '<a href="start/" aria-label="Other">Start</a></section></main>'
                            '<span id="file">[Web<em>Assembly</em>]</span>'
                            '<span id="action"><img alt="Download" src="icon.png"></span></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(MarkdownIt().render(content), "html.parser")
                self.assertEqual([(a.text, a["href"]) for a in rendered.select("a")][:4], [
                    ("Read [notes]", "https://rea.tools/guides/demo/notes.pdf"),
                    ("Read notes", "https://rea.tools/guides/demo/more/"),
                    ("Download [WebAssembly]", "https://rea.tools/guides/demo/labels/"),
                    ("Start", "https://rea.tools/guides/demo/start/"),
                ])

    def test_icon_links_keep_svg_accessible_names_in_both_exports(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<head></head><main><section class="article-section" id="demo"><h2>Demo</h2>'
                            '<a href="notes.pdf"><svg aria-label="Read [notes]"><title>Icon</title></svg></a>'
                            '<a href="more"><svg aria-hidden="true" aria-label="Hidden"></svg>'
                            '<svg aria-label="Details"></svg></a></section></main>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(MarkdownIt().render(content), "html.parser")
                self.assertEqual([(a.text, a["href"]) for a in rendered.select("a")], [
                    ("Read [notes]", "https://rea.tools/guides/demo/notes.pdf"),
                    ("Details", "https://rea.tools/guides/demo/more"),
                ])

    def test_icon_titles_survive_removal_of_graphics_from_both_exports(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Guide</h2><a href="a"><svg><title>Get [PDF]</title></svg></a>'
                            '<a href="b" title="Download"><svg aria-hidden="true"><title>Arrow</title></svg></a>'
                            '<a href="c" aria-label="Help"><svg><title>Question</title></svg></a>'
                            '<a href="d" title="Other">Visible</a>'
                            '<a href="e"><span hidden><svg><title>Hidden</title></svg></span>'
                            '<span aria-hidden="true"><svg><title>Decorative</title></svg></span>'
                            '<span><svg><title>Wrapped PDF</title></svg></span></a>'
                            '</section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(MarkdownIt().render(content), "html.parser")
                self.assertEqual([(a.text, a["href"]) for a in rendered.select("a")], [
                    (label, "https://rea.tools/guides/demo/" + suffix)
                    for suffix, label in zip("abcde", ["Get [PDF]", "Download", "Help", "Visible", "Wrapped PDF"], strict=True)
                ])

    def test_link_labels_with_unmatched_brackets_keep_destinations(self):
        from markdown_it import MarkdownIt
        from website_references import markdown_references

        parser = MarkdownIt("commonmark")
        labels = ("Press ]", "Press [", r"Use \] and *", "Trailing \\")
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            links = " ".join(f'<a href="/step-{index}/">{label}</a>' for index, label in enumerate(labels))
            page.write_text('<html><head></head><body><main><section class="article-section" id="keys">'
                            f'<h2>Keys</h2>{links}<code>[literal]</code></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            expected_urls = [f"https://rea.tools/step-{index}/" for index in range(len(labels))]
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["keys"]):
                self.assertEqual(list(markdown_references(content)), expected_urls)
                rendered = BeautifulSoup(parser.render(content), "html.parser")
                self.assertEqual([link.get_text() for link in rendered.find_all("a")], list(labels))
                self.assertIn('`[literal]`', content)

    def test_resource_titles_with_trailing_backslashes_keep_links_and_images(self):
        with tempfile.TemporaryDirectory() as directory:
            from website_references import parse_markdown

            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="paths">'
                            '<h2>Paths</h2><a href="/docs/" title="&amp;copy; C:\\">Docs</a>'
                            '<img src="/chart.png" title="&amp;#65; D:\\" alt="Chart"></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["paths"]):
                resources = [
                    (child.type, child.attrGet("href" if child.type == "link_open" else "src"), child.attrGet("title"))
                    for token in parse_markdown(content)
                    for child in token.children or []
                    if child.type in ("link_open", "image")
                ]
                self.assertEqual(resources, [
                    ("link_open", "https://rea.tools/docs/", "&copy; C:\\"),
                    ("image", "https://rea.tools/chart.png", "&#65; D:\\"),
                ])

    def test_markdown_destinations_follow_first_html_attributes(self):
        from website_references import markdown_references

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<head></head><main><section class="article-section" id="demo">'
                            '<h2>Guide</h2><a href="/current" HREF="/old">Read</a>'
                            '<img src="/new.png" SRC="/old.png" alt="Chart"></section></main>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                self.assertEqual(list(markdown_references(content)), [
                    "https://rea.tools/current", "https://rea.tools/new.png",
                ])

    def test_exported_urls_ignore_edge_spaces_without_losing_filename_spaces(self):
        from website_references import markdown_references

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="files">'
                            '<h2>Files</h2><a href=" /files/quick start.pdf ">Download</a>'
                            '<img src="chart.png?v=2 " alt="Chart">'
                            '<a href="notes%20 ">Notes</a></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["files"]):
                self.assertEqual(list(markdown_references(content)), [
                    "https://rea.tools/files/quick%20start.pdf",
                    "https://rea.tools/guides/demo/chart.png?v=2",
                    "https://rea.tools/guides/demo/notes%20",
                ])

    def test_url_labels_keep_literal_entities_in_both_markdown_exports(self):
        from website_references import parse_markdown, render_markdown

        url = "https://example.org/?q=one&copy;=two"
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="links">'
                            f'<h2>Links</h2><a href="{escape(url)}">{escape(url)}</a>'
                            '</section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["links"]):
                rendered = BeautifulSoup(render_markdown(parse_markdown(content)), "html.parser")
                link = rendered.find("a")
                self.assertEqual((link["href"], link.get_text()), (url, url))

    def test_empty_url_delimiters_survive_both_markdown_exports(self):
        from website_references import markdown_references

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="links">'
                            '<h2>Links</h2><a href="#">Top</a><a href="read?#part">Read</a>'
                            '<img src="chart.png?" alt="Chart"><a href="more?q=1#">More</a>'
                            '</section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["links"]):
                self.assertEqual(list(markdown_references(content)), [
                    "https://rea.tools/guides/demo/#",
                    "https://rea.tools/guides/demo/read?#part",
                    "https://rea.tools/guides/demo/chart.png?",
                    "https://rea.tools/guides/demo/more?q=1#",
                ])

    def test_markdown_destinations_survive_commonmark_parsing(self):
        from website_references import markdown_references

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="links">'
                            '<h2>Links</h2><a href="read me).html?q=a%20b#part">Read</a>'
                            '<a href="api?q=1&amp;copy;=2&amp;#65;">Query</a>'
                            '<a href="logs//run?q=a//b#detail">Run</a>'
                            '<img src="../figures//diagram.svg" alt="Diagram">'
                            '<img src="chart (1.png" alt="Chart"></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["links"]):
                self.assertEqual(list(markdown_references(content)), [
                    "https://rea.tools/guides/demo/read%20me).html?q=a%20b#part",
                    "https://rea.tools/guides/demo/api?q=1&copy;=2&#65;",
                    "https://rea.tools/guides/demo/logs//run?q=a//b#detail",
                    "https://rea.tools/guides/figures//diagram.svg",
                    "https://rea.tools/guides/demo/chart%20(1.png",
                ])

    def test_exclamation_before_a_link_does_not_embed_an_image(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Example</h2><p>Done!<a href="next">Continue</a></p>'
                            '<code>run!</code><img src="real.png" alt="Photo"></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(MarkdownIt().render(content), "html.parser")
                self.assertEqual([a.get("href") for a in rendered.find_all("a")],
                                 ["https://rea.tools/guides/demo/next"])
                self.assertEqual([img.get("alt") for img in rendered.find_all("img")], ["Photo"])
                self.assertIn("Done!Continue", rendered.get_text())
                self.assertIn("run!", rendered.get_text())

    def test_literal_link_syntax_does_not_create_exported_links(self):
        from website_references import markdown_references

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Example</h2><p>Type [label](path) or ![alt](image.png).</p>'
                            '<a href="real">Real</a></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                self.assertEqual(list(markdown_references(content)), ["https://rea.tools/guides/demo/real"])
                rendered = BeautifulSoup(MarkdownIt().render(content), "html.parser")
                self.assertIn("Type [label](path) or ![alt](image.png).", rendered.get_text())

    def test_exported_prose_retains_network_paths_and_dot_directories(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            sample = r"Use \\server\share or C:\.config\#archive"
            page.write_text('<html><head></head><body><main><section class="article-section" id="paths">'
                            f'<h2>Paths</h2><p>{sample}</p><pre>{sample}</pre></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["paths"]):
                rendered = BeautifulSoup(MarkdownIt().render(content), "html.parser")
                self.assertIn(sample, [p.get_text() for p in rendered.find_all("p")])
                self.assertEqual(rendered.select_one("pre code").get_text(), sample + "\n")

    def test_fence_examples_cannot_swallow_following_links(self):
        from website_references import markdown_references

        for marker, inline in (("```python", False), ("~~~text", False), ("```python", True)):
            with self.subTest(marker=marker, inline=inline), tempfile.TemporaryDirectory() as directory:
                site = Path(directory)
                page = site / "guides/demo/index.html"
                page.parent.mkdir(parents=True)
                link = '<a href="/next/">Next</a>'
                prose = f'<p>{marker} {link} ``</p>' if inline else f'<p>{marker}</p><p>{link}</p>'
                page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                                f'<h2>Guide</h2>{prose}</section></main></body></html>')
                prepare_markdown(site)
                payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
                for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                    self.assertEqual(list(markdown_references(content)), ["https://rea.tools/next/"])
                    self.assertIn(marker, BeautifulSoup(MarkdownIt().render(content), "html.parser").get_text())

    def test_ordered_list_start_cannot_abort_markdown_publication(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<head></head><main><section class="article-section" id="demo">'
                            '<h2>Steps</h2><ol start="²"><li>Begin</li></ol>'
                            '<p>Reset</p><ol start="1234567890"><li>Retry</li></ol>'
                            '<p>Continue</p><ol start="  +4"><li>Finish</li></ol></section></main>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                self.assertIn("1. Begin", content)
                self.assertIn("1. Retry", content)
                self.assertIn("4. Finish", content)

    def test_numeric_examples_remain_paragraphs_alongside_real_lists(self):
        from website_references import parse_markdown, render_markdown

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>2. Examples</h2><p>404. Missing</p><p>500. Error</p><p>+ Added</p>'
                            '<p>- Removed</p><ol><li>Actual step</li></ol></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                self.assertIn("## 2. Examples\n", content)
                rendered = BeautifulSoup(render_markdown(parse_markdown(content)), "html.parser")
                self.assertEqual([item.text for item in rendered.select("li")], ["Actual step"])
                self.assertIn("500. Error", [p.text for p in rendered.select("p")])

    def test_literal_underscores_keep_identifier_spelling_in_both_exports(self):
        from website_references import parse_markdown, render_markdown

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Read __init__</h2><p>Compare _start_ with <em>start</em> and '
                            '<a href="api_reference/">__name__</a>.</p><code>__file__</code>'
                            '</section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(render_markdown(parse_markdown(content)), "html.parser")
                self.assertEqual(rendered.h2.text, "Read __init__")
                self.assertEqual(rendered.p.text, "Compare _start_ with start and __name__.")
                self.assertEqual([node.text for node in rendered.select("em, strong")], ["start"])
                self.assertEqual(rendered.a["href"], "https://rea.tools/guides/demo/api_reference/")
                self.assertEqual(rendered.code.text, "__file__")

    def test_markdown_line_breaks_do_not_turn_literal_operators_into_headings(self):
        from website_references import parse_markdown, render_markdown

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Operators</h2><p>Strict equality<br>==<span>=</span><br>Decrement<br>--</p>'
                            '<div>Assignment<br>=</div><pre>===</pre>'
                            '</section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(render_markdown(parse_markdown(content)), "html.parser")
                self.assertEqual([tag.text for tag in rendered.select("h1, h2")], ["Operators"])
                self.assertEqual([tag.get_text(strip=True) for tag in rendered.select("p")][:2],
                                 ["Strict equality===Decrement--", "Assignment="])
                self.assertEqual(len(rendered.select("p br")), 4)
                self.assertEqual(rendered.select_one("pre code").text, "===\n")

    def test_literal_separators_survive_beside_real_thematic_breaks(self):
        from website_references import parse_markdown, render_markdown

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Guide</h2><p>---</p><p>___</p><p>_ _ _</p>'
                            '<p>--<span>-</span></p><p>_<span>_</span> <span>_</span></p><hr>'
                            '<ul><li>___</li></ul><div>---</div>'
                            '<pre>---</pre></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(render_markdown(parse_markdown(content)), "html.parser")
                self.assertEqual(len(rendered.select("hr")), 1)
                self.assertEqual([p.text for p in rendered.select("p")][:6], ["---", "___", "_ _ _", "---", "__ _", "---"])
                self.assertEqual([item.text for item in rendered.select("li")], ["___"])
                self.assertEqual(rendered.select_one("pre code").text, "---\n")

    def test_closing_hashes_survive_both_markdown_exports(self):
        from website_references import parse_markdown, render_markdown

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Comment marker #</h2><h3>Level <span>###</span></h3><h4>C#</h4>'
                            '</section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(render_markdown(parse_markdown(content)), "html.parser")
                self.assertEqual([node.text for node in rendered.select("h2,h3,h4")],
                                 ["Comment marker #", "Level ###", "C#"])

    def test_literal_hash_lines_do_not_create_markdown_headings(self):
        from website_references import parse_markdown, render_markdown

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="demo">'
                            '<h2>Guide</h2><p># Example comment</p><p>## Literal</p>'
                            '<pre># Keep code</pre></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for content in (page.with_suffix(".md").read_text(), json.loads(payload.string)["demo"]):
                rendered = BeautifulSoup(render_markdown(parse_markdown(content)), "html.parser")
                self.assertEqual([h.text for h in rendered.select("h1,h2")], ["Guide"])
                self.assertIn("# Example comment", [p.text for p in rendered.find_all("p")])
                self.assertEqual(rendered.select_one("pre code").text, "# Keep code\n")

    def test_markdown_prose_keeps_literal_tags_and_entity_examples(self):
        from website_references import parse_markdown

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('<html><head></head><body><main><section class="article-section" id="intro">'
                            '<h2>Intro</h2><p>Type &lt;file&gt; and &amp;copy;.</p>'
                            '<p>&gt; 10 ms means slow.</p><blockquote><p>Actual quote</p></blockquote>'
                            '<p><code>&lt;file&gt; &amp;copy;</code></p></section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for source in (page.with_suffix(".md").read_text(), json.loads(payload.string)["intro"]):
                children = [child for token in parse_markdown(source) for child in token.children or []]
                self.assertIn("Type <file> and &copy;.", [c.content for c in children if c.type == "text"])
                self.assertIn("> 10 ms means slow.", [c.content for c in children if c.type == "text"])
                rendered = BeautifulSoup(MarkdownIt().render(source), "html.parser")
                self.assertEqual([node.get_text(strip=True) for node in rendered.select("blockquote")], ["Actual quote"])
                self.assertIn("<file> &copy;", [c.content for c in children if c.type == "code_inline"])

    def test_reading_list_descriptions_stay_separate_in_markdown_and_section_copy(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "first-investigation/index.html"
            page.parent.mkdir()
            page.write_text('<html><head></head><body><main><section class="article-section" id="next">'
                            '<h2>Next</h2><ul class="reading-list"><li><a href="../faq/">Troubleshoot</a>'
                            '<span>Check the connection.</span></li></ul><p>RE<span>A</span></p>'
                            '</section></main></body></html>')
            prepare_markdown(site)
            payload = BeautifulSoup(page.read_text(), "html.parser").find(id="section-markdown")
            for source in (page.with_suffix(".md").read_text(), json.loads(payload.string)["next"]):
                rendered = BeautifulSoup(MarkdownIt().render(source), "html.parser")
                self.assertRegex(rendered.li.get_text(), r"Troubleshoot\s+Check the connection\.")
                self.assertEqual(rendered.li.a["href"], "https://rea.tools/faq/")
                self.assertIn("REA", rendered.get_text())

    def test_guide_index_includes_only_anchored_onboarding_disclosures(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            for route, lang, label in [
                ("get-started", "en", "Working folder"),
                ("de/faq", "de", "Speichert REA meine App?"),
                ("guides/a", "en", "Other guide"),
            ]:
                page = site / route / "index.html"
                page.parent.mkdir(parents=True)
                page.write_text(
                    f'<html lang="{lang}"><main><h1>Guide</h1>'
                    '<section id="setup"><h2>Setup</h2>'
                    f'<details id="a/b"><summary>{label}</summary><p>Body text</p></details>'
                    '<details><summary>No anchor</summary></details>'
                    '<details id=""><summary>Empty anchor</summary></details>'
                    '<details id="empty"><summary> </summary></details>'
                    '</section></main></html>',
                    encoding="utf-8",
                )
            prepare_markdown(site)
            guides = json.loads((site / "guide-search.json").read_text())
            self.assertEqual([guide["sections"] for guide in guides], [
                [["Setup", "setup"], ["Working folder", "a%2Fb"]],
                [["Setup", "setup"]],
            ])
            localized = json.loads((site / "de/guide-search.json").read_text())
            self.assertEqual(localized[0]["sections"], [
                ["Setup", "setup"], ["Speichert REA meine App?", "a%2Fb"],
            ])

    def test_markdown_preserves_content_and_resources_without_publishing_excluded_pages(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "zh-CN/guides/test/index.html"
            page.parent.mkdir(parents=True)
            page.write_text('''<html><head><title>REA: test</title></head><body>
              <nav>Outside navigation</nav><main><aside>Shortened display paths.</aside>
              <h1>Inspect a program</h1><nav>Contents navigation</nav>
              <div class="toolbar home-page-nav"><button>Nested control</button>Home page navigation</div>
              <p aria-hidden="true">Decorative label</p><p aria-hidden="TRUE" class>Uppercase attribute value.</p>
              <ol><li><span class="flow-label extra">Read</span><span class="flow-node"><code>input.exe</code></span><span class="flow-note">Keep evidence.</span></li></ol>
              <p><a href="../other/?q=a%2Fb#code">Another guide</a></p>
              <pre><code>const value = a &lt; b ? "x_y" : "&amp;";\n  keepIndent();</code></pre>
              <details><summary>Evidence</summary><p>Hidden evidence remains available.</p></details>
              <img src="../../../assets/diagram.svg" alt="Investigation diagram">
              <button>Copy code</button><script>doNotPublish()</script></main></body></html>''')
            fixture = site / "examples/notes-web/index.html"
            fixture.parent.mkdir(parents=True)
            fixture.write_text("<main>Target application</main>")
            fallback = site / "zh-CN/fallback/index.html"
            fallback.parent.mkdir(parents=True)
            fallback.write_text('<head><meta name="robots" content="noindex, follow"></head><main>English fallback notice.</main>')
            prepare_markdown(site)
            markdown = page.with_suffix(".md").read_text()
            self.assertIn('# Inspect a program', markdown)
            self.assertIn('const value = a < b ? "x_y" : "&";\n  keepIndent();', markdown)
            self.assertIn("Hidden evidence remains available.", markdown)
            self.assertIn("Shortened display paths.", markdown)
            self.assertNotIn("Uppercase attribute value.", markdown)
            self.assertRegex(markdown, r"Read\s+`input\.exe`\s+Keep evidence\.")
            self.assertIn("https://rea.tools/zh-CN/guides/other/?q=a%2Fb#code", markdown)
            self.assertIn("https://rea.tools/assets/diagram.svg", markdown)
            for text in (
                "Outside navigation", "Contents navigation", "Copy code", "doNotPublish",
                "Nested control", "Home page navigation", "Decorative label",
            ):
                self.assertNotIn(text, markdown)
            self.assertFalse(fixture.with_suffix(".md").exists())
            self.assertFalse(fallback.with_suffix(".md").exists())
            html = BeautifulSoup(page.read_text(), "html.parser")
            self.assertEqual(html.find("link", rel="alternate")["href"], "https://rea.tools/zh-CN/guides/test/index.md")


if __name__ == "__main__":
    unittest.main()
