"""Check that self-closing HTML structure tags stay open for head parsing."""

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import polib


ROOT = Path(__file__).resolve().parent.parent


def load_script(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


WEBSITE = load_script("website")
PREPARE = load_script("prepare-website")
I18N = load_script("website_i18n")


class SelfClosingStructureChecks(unittest.TestCase):
    def test_indexable_pages_include_mixed_case_html_and_respect_noindex(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "Guide.HTML").write_text("<title>Guide</title>")
            (site / "Hidden.HtMl").write_text('<meta name="robots" content="noindex">')
            (site / "Draft.HTML").write_text("<title>Draft</title>")
            pages = WEBSITE.indexable_pages(site, {"Draft.HTML"})
            self.assertEqual([path.name for path, _, _ in pages], ["Guide.HTML"])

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

    def test_breadcrumb_urls_trim_edge_spaces_and_encode_filename_spaces(self):
        url = "https://rea.tools/guides/setup/"
        trail = ('<p class="breadcrumb"><a href=" ../ ">Guides</a> / '
                 '<a href="../release notes%20v2/ ">Release notes</a> / Setup</p>')
        items = PREPARE.breadcrumb_list(trail, url)["itemListElement"]
        self.assertEqual(items[0]["item"], "https://rea.tools/guides/")
        self.assertEqual(items[1]["item"], "https://rea.tools/guides/release%20notes%20v2/")

    def test_linked_current_breadcrumb_keeps_the_visible_trail(self):
        url = "https://rea.tools/guides/setup/"
        trail = ('<p class="breadcrumb"><a href="../">Guides</a> / '
                 '<span><a href="./" aria-current="PAGE">Quick <em>setup</em></a></span></p>')
        data = PREPARE.breadcrumb_list(trail, url)
        self.assertIsNotNone(data)
        self.assertEqual(data["itemListElement"], [
            {"@type": "ListItem", "position": 1, "name": "Guides", "item": "https://rea.tools/guides/"},
            {"@type": "ListItem", "position": 2, "name": "Quick setup"},
        ])
        self.assertIsNone(PREPARE.breadcrumb_list(trail.replace("PAGE", "false"), url))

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

    def test_breadcrumbs_in_dialogs_follow_the_open_attribute(self):
        url = "https://rea.tools/guides/setup/"
        trail = '<p class="breadcrumb"><a href="/old/">Old</a> / Draft</p>'
        visible = '<p class="breadcrumb"><a href="/">Home</a> / Setup</p>'
        closed = f"<dialog>{trail}</dialog>"
        self.assertIsNone(PREPARE.breadcrumb_list(closed, url))
        self.assertEqual(PREPARE.breadcrumb_list(closed + visible, url), PREPARE.breadcrumb_list(visible, url))
        opened = PREPARE.breadcrumb_list(f"<dialog open>{trail}</dialog>", url)
        self.assertEqual([item["name"] for item in opened["itemListElement"]], ["Old", "Draft"])

    def test_closed_disclosure_breadcrumbs_do_not_replace_the_visible_trail(self):
        url = "https://rea.tools/guides/setup/"
        visible = '<p class="breadcrumb"><a href="/">Home</a> / Setup</p>'
        hidden = (
            '<details><summary>More</summary>'
            '<p class="breadcrumb"><a href="/old/">Old</a> / Draft</p></details>'
        )
        self.assertIsNone(PREPARE.breadcrumb_list(hidden, url))
        data = PREPARE.breadcrumb_list(hidden + visible, url)
        self.assertEqual(data["itemListElement"], [
            {"@type": "ListItem", "position": 1, "name": "Home", "item": "https://rea.tools/"},
            {"@type": "ListItem", "position": 2, "name": "Setup"},
        ])

    def test_nested_closed_disclosure_breadcrumbs_are_not_visible(self):
        url = "https://rea.tools/guide/"
        source = (
            '<details open><summary>Outer</summary><details><summary>Inner</summary>'
            '<p class="breadcrumb"><a href="/old/">Old</a> / Draft</p></details></details>'
        )
        self.assertIsNone(PREPARE.breadcrumb_list(source, url))

    def test_open_disclosure_breadcrumbs_remain_visible(self):
        url = "https://rea.tools/guide/"
        source = (
            '<details open><summary>More</summary>'
            '<p class="breadcrumb"><a href="/">Home</a> / Guide</p></details>'
        )
        data = PREPARE.breadcrumb_list(source, url)
        self.assertEqual([item["name"] for item in data["itemListElement"]], ["Home", "Guide"])


class OmittedHeadStartChecks(unittest.TestCase):
    def test_omitted_head_start_still_holds_language_markers(self):
        start = "<!-- website:languages:start -->"
        end = "<!-- website:languages:end -->"
        alternate = '<link rel="alternate" href="/new/">'
        source = (
            '<html lang="en"><title>Guide</title>'
            '<meta name="description" content="Demo">'
            f'{start}<link rel="alternate" href="/old/">{end}'
            '<body><details class="language-picker"></details>'
            '<main><p>Read this</p></main></body></html>'
        )
        document = I18N.LanguageDocument(source)
        head = next(node for node in document.nodes if node.tag == "head")
        self.assertEqual(document.source[head.start:head.open_end], "")
        self.assertEqual(head.end_start, source.index("<body>"))
        self.assertEqual(
            [kind for kind, _ in document.markers],
            ["website:languages:start", "website:languages:end"],
        )
        picker = '<details class="language-picker"></details>'
        with patch.object(I18N, "language_markup", return_value=(picker, alternate)):
            result = I18N.replace_language_markup(
                source, ROOT, "guide/index.html", "en", {"en"},
                head_content='<script id="website-messages"></script>',
            )
        self.assertIn(f"{start}\n{alternate}\n{end}", result)
        self.assertLess(result.index("<title>"), result.index("<body>"))
        self.assertLess(result.index('id="website-messages"'), result.index("<body>"))
        self.assertNotIn("/old/", result)

    def test_body_starts_keep_language_comments_outside_the_head(self):
        start = "<!-- website:languages:start -->"
        end = "<!-- website:languages:end -->"
        picker = '<details class="language-picker"></details>'
        for first in ("Visible text", "&#65;uthored text", "<svg></svg>", "<svg/>",
                      "<math><mi>x</mi></math>"):
            with self.subTest(first=first):
                body = f'{start}<link rel="alternate" href="/authored/">{end}'
                source = (
                    f"<html>{first}<script></script>{body}"
                    f"<noscript><p>Enable JavaScript</p></noscript>{picker}</html>"
                )
                document = I18N.LanguageDocument(source)
                self.assertEqual(document.markers, [])
                self.assertEqual([node for node in document.nodes if node.tag == "head"], [])
                self.assertIn("Enable JavaScript", [
                    text for _, text, *_ in I18N.prose_units(source, "guide/index.html")
                ])
                with patch.object(I18N, "language_markup", return_value=(picker, "new")):
                    result = I18N.replace_language_markup(
                        source, ROOT, "guide/index.html", "en", {"en"}
                    )
                self.assertEqual(result, source)

    def test_omitted_head_start_can_have_an_explicit_end_tag(self):
        source = "<html><title>Guide</title></head><main>Read this</main></html>"
        document = I18N.Document(source)
        head, = [node for node in document.nodes if node.tag == "head"]
        self.assertEqual(head.start, source.index("<title>"))
        self.assertEqual(head.open_end, head.start)
        self.assertEqual(head.end_start, source.index("</head>"))


class DuplicateSharingAttributeChecks(unittest.TestCase):
    def test_link_relations_split_only_on_html_ascii_whitespace(self):
        verify = load_script("verify-website")
        page = verify.HtmlReferences()
        page.feed(
            '<head><link rel="canonical&nbsp;alternate" hreflang="fr" href="ignored.html">'
            '<link rel="preload&#x2003;icon" as="image" imagesrcset="ignored.png 2x">'
            '<link rel="icon&#10;PRELOAD" as="image" imagesrcset="recognized.png 2x">'
            '<link rel="help&#9;CANONICAL&#12;next" href="guide.html">'
            '<link rel="next&#13;Alternate" hreflang="de" href="de.html"></head>'
        )
        self.assertNotIn(("ignored.png", False, False), page.references)
        self.assertIn(("recognized.png", False, False), page.references)
        self.assertEqual(page.canonicals, ["guide.html"])
        self.assertEqual(page.alternates, {"de": "de.html"})

    def test_indexing_metadata_uses_the_first_duplicate_attribute(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "index.html"
            for ending in (">", " />"):
                with self.subTest(ending=ending):
                    page.write_text(
                        '<html><head><title>Guide</title>'
                        '<meta name="description" name="robots" content="noindex"'
                        + ending + '</head><body><main>Guide</main></body></html>',
                        encoding="utf-8",
                    )
                    indexed, = WEBSITE.indexable_pages(site)
                    self.assertEqual(indexed[0], page)
                    self.assertEqual(indexed[2].descriptions, ["noindex"])
                    self.assertFalse(indexed[2].noindex)

    def test_sharing_metadata_uses_the_first_duplicate_attribute(self):
        source = (
            '<!doctype html><html lang="en" lang="fr"><head><title>Guide</title>'
            '<meta property="og:image" property="og:url" '
            'content="https://rea.tools/assets/first.png" '
            'content="https://rea.tools/guides/dup/">'
            '<meta property="og:url" content="https://rea.tools/guides/dup/">'
            '<meta property="og:title" content="Guide">'
            '<meta property="og:type" content="website">'
            '</head><body><main><h1>Guide</h1></main></body></html>'
        )
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/dup/index.html"
            page.parent.mkdir(parents=True)
            page.write_text(source, encoding="utf-8")
            PREPARE.prepare_search_images(site)
            result = page.read_text(encoding="utf-8")
        marker = '<script type="application/ld+json">'
        self.assertEqual(result.count(marker), 1)
        payload = json.loads(result.split(marker, 1)[1].split("</script>", 1)[0])
        self.assertEqual(payload["inLanguage"], "en")
        self.assertEqual(payload["primaryImageOfPage"], "https://rea.tools/assets/first.png")


class LanguagePickerReferenceChecks(unittest.TestCase):
    def test_only_html_class_separators_mark_edition_specific_links(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/guides/index.html"
            page.parent.mkdir(parents=True)
            source = (
                '<details class="nav&#9;language-picker"><a data-language="en" href="../">English</a></details>'
                '<details class="nav&nbsp;language-picker"><a data-language="python" '
                'href="../files/demo.py">Example</a></details>'
            )
            result = I18N.rewrite_edition_tags(root, page, source, {"code": "fr", "dir": "ltr"})
            self.assertIn('data-language="en" href="../"', result)
            self.assertIn('data-language="python" href="../../files/demo.py"', result)


class DuplicateTranslationAttributeChecks(unittest.TestCase):
    def test_translation_units_use_the_first_duplicate_attribute(self):
        source = (
            '<meta name="description" name="robots" content="Guide description">'
            '<p translate="no" translate="yes">Keep English</p>'
            '<script src="first.js" src="second.js"></script>'
        )
        document = I18N.Document(source)
        self.assertEqual(
            next(node.attrs for node in document.nodes if node.tag == "meta"),
            {"name": "description", "content": "Guide description"},
        )
        self.assertEqual(
            next(node.attrs["src"] for node in document.nodes if node.tag == "script"),
            "first.js",
        )
        self.assertEqual(
            [text for _, text, *_ in I18N.attribute_units(source, "guide/index.html")],
            ["Guide description"],
        )
        self.assertEqual(
            [text for _, text, *_ in I18N.prose_units(source, "guide/index.html")],
            [],
        )

    def test_translation_rejects_writing_a_duplicate_attribute(self):
        source = '<meta name="description" content="Guide description" content="Other description">'
        messages = {
            ("page:guide/index.html", "Guide description"): "Description du guide",
            ("page:guide/index.html", "Other description"): "Autre description",
        }
        with self.assertRaisesRegex(ValueError, "Expected one explicit content attribute"):
            I18N.render_attributes(source, "guide/index.html", messages)


class TranslatedStyleReferenceChecks(unittest.TestCase):
    def test_localized_style_attributes_rebase_local_urls(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            page = site / "guide/index.html"
            (site / "assets").mkdir(parents=True)
            (site / "assets/hero.png").touch()
            source = (
                '<p style="background: url(../assets/hero.png)">Hero</p>'
                '<p style="background: url(https://example.com/hero.png)">Remote</p>'
                '<p style="background-image: image(\'../assets/hero.png\')">Image</p>'
                '<div style="--cover: url(../assets/hero.png); color: red">Cover</div>'
            )
            output = I18N.rewrite_edition_tags(root, page, source, {"code": "zh-CN"})
        self.assertEqual(
            output,
            '<p style="background: url(&quot;../../assets/hero.png&quot;)">Hero</p>'
            '<p style="background: url(https://example.com/hero.png)">Remote</p>'
            '<p style="background-image: image(&quot;../../assets/hero.png&quot;)">Image</p>'
            '<div style="--cover: url(&quot;../../assets/hero.png&quot;); color: red">Cover</div>',
        )


    def test_root_relative_style_urls_remain_unchanged(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            page = site / "guide/index.html"
            source = '<p style="background: url(/assets/hero.png)">Hero</p>'
            self.assertEqual(
                I18N.rewrite_edition_tags(root, page, source, {"code": "fr"}),
                source,
            )

    def test_style_figure_references_require_its_translation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            page = site / "guide/index.html"
            page.parent.mkdir(parents=True)
            page.write_text(
                '<p style="background: image-set(\'../assets/figures/flow.svg\' 1x)">Flow</p>'
                '<template><p style="background: url(../assets/figures/inert.svg)">Inert</p></template>',
                encoding="utf-8",
            )
            template = [
                polib.POEntry(msgctxt="figure:flow.svg", msgid="A label"),
                polib.POEntry(msgctxt="figure:inert.svg", msgid="An inert label"),
            ]
            required = I18N.required_messages(root, page, template, runtime_labels=[])
            self.assertIn(("figure:flow.svg", "A label"), required)
            self.assertNotIn(("figure:inert.svg", "An inert label"), required)
            output = I18N.rewrite_edition_tags(
                root, page, page.read_text(encoding="utf-8"), {"code": "fr"},
                figures={"assets/figures/flow.svg", "assets/figures/inert.svg"},
            )
            self.assertIn("image-set(&quot;../../assets/localized/fr/figures/flow.svg&quot; 1x)", output)
            self.assertIn("url(../assets/figures/inert.svg)", output)

    def test_style_rewrite_keeps_ignored_declaration_text(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/guide/index.html"
            source = '<p style="background: url(../assets/hero.png); invalid">Hero</p>'
            output = I18N.rewrite_edition_tags(root, page, source, {"code": "fr"})
            self.assertEqual(
                output,
                '<p style="background: url(&quot;../../assets/hero.png&quot;); invalid">Hero</p>',
            )


    def test_localized_svg_presentation_attributes_rebase_local_urls(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            page = site / "guide/index.html"
            (site / "assets").mkdir(parents=True)
            (site / "assets/paint.svg").touch()
            source = (
                '<svg xmlns="http://www.w3.org/2000/svg">'
                '<rect fill="url(../assets/paint.svg#tile)" marker-end="url(../assets/paint.svg#arrow)"/>'
                '<rect fill="url(https://example.com/paint.svg#remote)"/>'
                '<rect style="fill: url(../assets/paint.svg#tile)"/>'
                '<svg fill="url(../assets/paint.svg#nested)"/></svg>'
            )
            output = I18N.rewrite_edition_tags(root, page, source, {"code": "fr"})
        self.assertEqual(
            output,
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<rect fill="url(&quot;../../assets/paint.svg#tile&quot;)" marker-end="url(&quot;../../assets/paint.svg#arrow&quot;)"/>'
            '<rect fill="url(https://example.com/paint.svg#remote)"/>'
            '<rect style="fill: url(&quot;../../assets/paint.svg#tile&quot;)"/>'
            '<svg fill="url(&quot;../../assets/paint.svg#nested&quot;)"/></svg>',
        )


class OmittedTableGroupChecks(unittest.TestCase):
    def test_omitted_colgroup_end_tags_keep_following_cells_translatable(self):
        source = (
            '<table><colgroup><col><colgroup><col>'
            '<tbody><tr><th>Name</th><td>Ada</td></tr></tbody></table>'
            '<table><colgroup><col></table>'
        )
        document = I18N.Document(source)
        groups = [node for node in document.nodes if node.tag == "colgroup"]
        self.assertEqual(len(groups), 3)
        self.assertEqual([node.parent.tag for node in groups], ["table"] * 3)
        self.assertEqual(
            [text for _, text, *_ in I18N.prose_units(source, "guide/index.html")],
            ["Name", "Ada"],
        )


class OmittedRubyAnnotationChecks(unittest.TestCase):
    def test_omitted_rt_end_tags_keep_following_prose_translatable(self):
        source = '<p>Read <ruby>base<rp>(<rt>first<rt>second</rt></ruby> now.</p>'
        document = I18N.Document(source)
        self.assertEqual(
            [node.tag for node in document.nodes if node.tag in ("ruby", "rp", "rt")],
            ["ruby", "rp", "rt", "rt"],
        )
        self.assertEqual(
            [text for _, text, *_ in I18N.prose_units(source, "guide/index.html")],
            ["Read", "base", "first", "second", "now."],
        )

    def test_omitted_rb_end_tags_keep_following_prose_translatable(self):
        source = '<p>Read <ruby><rb>base<rt>first<rb>second<rt>third</rt></ruby> now.</p>'
        document = I18N.Document(source)
        self.assertEqual(
            [node.tag for node in document.nodes if node.tag in ("ruby", "rb", "rt")],
            ["ruby", "rb", "rt", "rb", "rt"],
        )
        self.assertEqual(
            [text for _, text, *_ in I18N.prose_units(source, "guide/index.html")],
            ["Read", "base", "first", "second", "third", "now."],
        )

    def test_omitted_rtc_end_tags_keep_following_prose_translatable(self):
        source = '<p>Read <ruby>base<rtc><rt>first<rt>second<rtc><rt>third</rt></ruby> now.</p>'
        document = I18N.Document(source)
        self.assertEqual(
            [node.tag for node in document.nodes if node.tag in ("ruby", "rtc", "rt")],
            ["ruby", "rtc", "rt", "rt", "rtc", "rt"],
        )
        path = "guide/index.html"
        units = I18N.prose_units(source, path)
        self.assertEqual(
            [text for _, text, *_ in units],
            ["Read", "base", "first", "second", "third", "now."],
        )
        translations = ["Lire", "texte", "premier", "deuxième", "troisième", "maintenant."]
        messages = {
            (context, text): translation
            for (context, text, *_), translation in zip(units, translations, strict=True)
        }
        rendered = I18N.render_prose(source, path, messages, units=units)
        self.assertEqual(
            rendered,
            '<p>Lire <ruby>texte<rtc><rt>premier<rt>deuxième<rtc><rt>troisième</rt></ruby> maintenant.</p>',
        )
        self.assertEqual([text for _, text, *_ in I18N.prose_units(rendered, path)], translations)


if __name__ == "__main__":
    unittest.main()
