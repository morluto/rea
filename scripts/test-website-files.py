"""Exercise website verification and publication with incomplete authored inputs."""

import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest


ROOT = Path(__file__).resolve().parent.parent


def load_script(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


VERIFY = load_script("verify-website")
I18N = load_script("website_i18n")


class WebsiteTemplateStructureChecks(unittest.TestCase):
    def test_table_headers_require_live_header_cell_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<table><tr><th headers="group missing">Name</th><th id="group">Group</th></tr>'
                '<tr><td headers="group&#9;price inert cell">Value</td><td id="cell">Other</td></tr>'
                '<tr><th id="price">Price</th></tr></table>'
                '<template><table><tr><th id="inert" headers="ignored"></th></tr></table></template>'
                '<div headers="ignored"></div>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "headers]" in error], [
            "index.html: missing th[headers] target: missing",
            "index.html: missing td[headers] target: inert",
            "index.html: td[headers] requires a header cell: cell",
        ])

    def test_image_maps_resolve_to_live_maps_in_the_same_document(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<img usemap="#named"><map name="named"></map>'
                '<img usemap="#by-id"><map id="by-id"></map>'
                '<img usemap="#ordinary"><div id="ordinary"></div>'
                '<img usemap="#inert"><template><map name="inert"></map>'
                '<img usemap="#ignored"></template><img usemap="#Named">'
                '<div usemap="#ignored"></div>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "image map" in error], [
            "index.html: missing image map: #ordinary",
            "index.html: missing image map: #inert",
            "index.html: missing image map: #Named",
        ])

    def test_image_maps_report_ambiguous_names_but_allow_matching_id_and_name(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "index.html"
            allowed = (
                '<img usemap="#chart"><map id="chart" name="chart"></map>'
                '<template><map name="chart"></map></template><map name="Chart"></map>'
            )
            page.write_text(allowed)
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([e for e in errors if "image map" in e], [])

            page.write_text(allowed + '<map name="chart"></map><img usemap="#missing">')
            errors = VERIFY.check_site(site)[3]
            self.assertCountEqual([e for e in errors if "image map" in e], [
                "index.html: duplicate image map: #chart",
                "index.html: missing image map: #missing",
            ])

    def test_image_maps_require_a_nonempty_local_hash_reference(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<map name="diagram"></map><img usemap="#diagram">'
                '<img usemap="diagram"><img usemap="other.html#diagram"><img usemap>'
                '<img usemap="#"><template><img usemap="inert"></template><div usemap="unused"></div>'
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "invalid usemap" in error], [
            "index.html: invalid usemap: 'diagram'",
            "index.html: invalid usemap: 'other.html#diagram'",
            "index.html: invalid usemap: ''",
            "index.html: invalid usemap: '#'",
        ])

    def test_dialog_commands_require_dialog_targets(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<button command="SHOW-MODAL" commandfor="panel">Open</button>'
                '<button command="request-close" commandfor="menu">Close</button>'
                '<button command="show-popover" commandfor="menu">Show</button>'
                '<button command="close" commandfor="settings">Close</button>'
                '<button command="--refresh" commandfor="panel">Refresh</button>'
                '<div id="panel"></div><dialog id="settings"></dialog><div popover id="menu"></div>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "commandfor" in error], [
            "index.html: show-modal commandfor requires a dialog: panel",
            "index.html: request-close commandfor requires a dialog: menu",
        ])

    def test_popover_commands_allow_script_handled_targets(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<button command="show-popover" commandfor="target">Open</button>'
                '<div id="target"></div>'
                '<script>document.getElementById("target").addEventListener("command", '
                '(event) => event.currentTarget.textContent = event.command);</script>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "commandfor" in error], [])

    def test_popover_commands_require_html_targets_before_event_dispatch(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<button command="SHOW-POPOVER" commandfor="diagram">Show</button>'
                '<button command="hide-popover" commandfor="formula">Hide</button>'
                '<button command="toggle-popover" commandfor="icon">Toggle</button>'
                '<button command="--refresh" commandfor="diagram">Refresh</button>'
                '<button command="toggle-popover" commandfor="help">Help</button>'
                '<svg id="diagram"><g id="icon" popover></g>'
                '<foreignObject><div id="help" popover></div></foreignObject></svg>'
                '<math id="formula"></math>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "commandfor" in error], [
            "index.html: show-popover commandfor requires an HTML element: diagram",
            "index.html: hide-popover commandfor requires an HTML element: formula",
            "index.html: toggle-popover commandfor requires an HTML element: icon",
        ])

    def test_command_buttons_require_live_target_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<button command="show-modal" commandfor="settings">Settings</button>'
                '<dialog id="settings"></dialog>'
                '<button command="--refresh" commandfor="panel">Refresh</button><div id="panel"></div>'
                '<button command="show-modal" commandfor="missing">Open</button>'
                '<button command="--update" commandfor="inert">Update</button>'
                '<button command="close" commandfor>Close</button>'
                '<template><dialog id="inert"></dialog><button commandfor="ignored"></button></template>'
                '<div commandfor="ignored"></div>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "commandfor" in error], [
            "index.html: missing commandfor target: missing",
            "index.html: missing commandfor target: inert",
            "index.html: empty commandfor",
        ])

    def test_popover_controls_require_live_target_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<button popovertarget="missing">Open</button>'
                '<input type="BUTTON" popovertarget="inert">'
                '<input type="SUBMIT" popovertarget="missing-submit">'
                '<input type="RESET" popovertarget="missing-reset">'
                '<input type="IMAGE" popovertarget="missing-image">'
                '<button popovertarget="ordinary">Ordinary</button><div id="ordinary"></div>'
                '<button popovertarget>Empty</button>'
                '<button popovertarget="">Empty value</button><div popover id=""></div>'
                '<button popovertarget="menu">Menu</button><div popover id="menu"></div>'
                '<input type="reset" popovertarget="menu">'
                '<template><div popover id="inert"></div><button popovertarget="ignored"></button></template>'
                '<input type="text" popovertarget="unused"><div popovertarget="unused"></div>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "popovertarget" in error], [
            "index.html: missing popovertarget target: missing",
            "index.html: missing popovertarget target: inert",
            "index.html: missing popovertarget target: missing-submit",
            "index.html: missing popovertarget target: missing-reset",
            "index.html: missing popovertarget target: missing-image",
            "index.html: popovertarget requires a popover element: ordinary",
            "index.html: empty popovertarget",
            "index.html: empty popovertarget",
        ])

    def test_explicit_labels_require_labelable_html_targets(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<label for="panel">Panel</label><div id="panel"></div>'
                '<label for="secret">Secret</label><input type="HIDDEN" id="secret">'
                '<label for="drawing">Drawing</label><svg id="drawing"></svg>'
                '<label for="query">Query</label><input id="query">'
                '<label for="total">Total</label><output id="total"></output>'
                '<label for="custom">Custom</label><custom-input id="custom"></custom-input>'
                '<label for="first-invalid">First invalid</label><div id="first-invalid"></div><input id="first-invalid">'
                '<label for="first-valid">First valid</label><input id="first-valid"><div id="first-valid"></div>'
                '<template><label for="panel">Inert</label></template>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "form association" in error], [
            f"index.html: form association label[for] requires a labelable element: {target}"
            for target in ("panel", "secret", "drawing", "first-invalid")
        ])

    def test_input_list_requires_an_input_type_that_accepts_suggestions(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<datalist id="choices"><option value="1"></datalist>'
                '<input type="HIDDEN" list="choices"><input type="password" list="choices">'
                '<input type="checkbox" list="choices"><input type="radio" list="choices">'
                '<input type="file" list="choices"><input type="submit" list="choices">'
                '<input type="image" list="choices"><input type="reset" list="choices">'
                '<input type="button" list="choices"><input type="range" list="choices">'
                '<input type="color" list="choices"><input type="unknown" list="choices">'
                '<input list="choices"><template><input type="radio" list="choices"></template>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "input[list]" in error], [
            f"index.html: input[list] does not apply to type={kind}: choices"
            for kind in ("hidden", "password", "checkbox", "radio", "file", "submit", "image", "reset", "button")
        ])

    def test_output_for_requires_live_element_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<output for="missing&#9;also-missing">Total</output>'
                '<input id="quantity" value="2"><output id="result" for="quantity">2</output>'
                '<output for="missing&#10;quantity">Mixed</output>'
                '<input id="route&nbsp;hint"><output for="route&nbsp;hint">Hint</output>'
                '<template><output for="inert">Inert</output></template>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "form association" in error], [
            "index.html: missing form association output[for]: missing",
            "index.html: missing form association output[for]: also-missing",
            "index.html: missing form association output[for]: missing",
        ])

    def test_accessible_names_and_descriptions_require_live_element_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<nav aria-labelledby="product&#9;missing" aria-describedby="hint inert named"></nav>'
                '<span id="product">Product</span><p hidden id="hint">More information</p>'
                '<a name="named"></a><template><div id="inert" aria-labelledby="ignored"></div></template>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "aria-" in error], [
            "index.html: missing aria-labelledby target: missing",
            "index.html: missing aria-describedby target: inert",
            "index.html: missing aria-describedby target: named",
        ])

    def test_remaining_aria_reference_attributes_require_live_element_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<input aria-invalid="true" aria-errormessage="error&#9;missing-error">'
                '<button aria-details="missing-details&#10;details">Details</button>'
                '<span id="error">Required</span><span id="details">More</span>'
                '<span id="route&nbsp;hint">Route hint</span>'
                '<nav aria-flowto="missing-next details&#13;route&nbsp;hint"></nav>'
                '<template><a aria-details="inert-details">Inert</a></template>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "aria-" in error], [
            "index.html: missing aria-errormessage target: missing-error",
            "index.html: missing aria-details target: missing-details",
            "index.html: missing aria-flowto target: missing-next",
        ])

    def test_copy_targets_cannot_use_attribute_values_or_template_contents(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<button data-copy="command">Copy</button><input id="command" value="rea setup">'
                '<button data-copy="example">Copy</button><template id="example">rea setup</template>'
                '<img id="picture" alt="rea setup"><button data-copy="picture">Copy</button>'
                '<button data-copy="valid">Copy</button><code id="valid"><span>rea setup</span></code>'
                '<template><button data-copy="command">Inert</button></template>'
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "copy target" in error], [
            "index.html: copy target command cannot supply textContent: <input>",
            "index.html: copy target example cannot supply textContent: <template>",
            "index.html: copy target picture cannot supply textContent: <img>",
        ])

    def test_empty_copy_targets_do_not_resolve_even_with_an_empty_id(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<div id=""></div><code id="command">rea setup</code>'
                '<button data-copy>Copy</button><button data-copy="">Copy</button>'
                '<button data-copy="command">Copy</button><button>Other</button>'
                '<template><button data-copy="">Inert</button></template>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual(
            [error for error in errors if "copy target" in error],
            ["index.html: empty copy target"] * 2,
        )

    def test_template_descendants_do_not_supply_live_structure_or_urls(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title><meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1><div id="example"></div>'
                '<template id="template"><h1>Example</h1><div id="example" data-copy="ghost"></div>'
                '<template><span id="inert"></span><img src=""></template>'
                '<a href="missing.html">https://rea.tools/inert-text.html</a></template>'
                '<a href="#example" data-copy="example">Example</a><a href="#template">Template</a>'
                '<a href="#inert">Inert</a><p>https://rea.tools/live-text.html</p></body></html>',
                encoding="utf-8",
            )
            errors = [error for error in VERIFY.check_site(site)[3] if error.startswith("index.html:")]
        self.assertEqual(errors, [
            "index.html: missing HTML fragment: #inert",
            "index.html: missing local target: https://rea.tools/live-text.html",
        ])

    def test_foreign_content_templates_do_not_hide_live_references(self):
        live_link = '<a href="missing.html">Missing</a>'
        for content in (
            '<svg><template>' + live_link + '</template></svg>',
            '<svg><template/>' + live_link + '</svg>',
            '<math><template>' + live_link + '</template></math>',
        ):
            with self.subTest(content=content), tempfile.TemporaryDirectory() as directory:
                site = Path(directory)
                (site / "index.html").write_text(
                    '<html lang="en"><head><title>Guide</title>'
                    '<meta name="robots" content="noindex"></head>'
                    '<body><h1>Guide</h1>' + content +
                    '<template><a href="inert.html">Inert</a></template>'
                    '<svg><foreignObject><template><a href="also-inert.html">Inert</a>'
                    '</template></foreignObject></svg></body></html>',
                    encoding="utf-8",
                )
                errors = [
                    error for error in VERIFY.check_site(site)[3]
                    if error.startswith("index.html:")
                ]
                self.assertEqual(errors, ["index.html: missing local target: missing.html"])


class WebsitePageTextChecks(unittest.TestCase):
    def test_self_closing_script_and_style_in_body_keep_source_out_of_page_text(self):
        raw_text = (
            '<script/>const docs = "https://rea.tools/api/missing/";</script>'
            '<style/>.logo{background:url("https://rea.tools/assets/missing.png")}</style>'
        )
        stylesheet_error = "index.html: missing local target: https://rea.tools/assets/missing.png"
        for content, stylesheet_errors in (
            (raw_text, [stylesheet_error]),
            ('<svg><foreignObject>' + raw_text + '</foreignObject></svg>', [stylesheet_error]),
            ('<svg><script/><style/></svg>', []),
            ('<math><script/><style/></math>', []),
        ):
            with self.subTest(content=content), tempfile.TemporaryDirectory() as directory:
                site = Path(directory)
                (site / "index.html").write_text(
                    '<html lang="en"><head><title>Guide</title>'
                    '<meta name="robots" content="noindex"></head>'
                    '<body><h1>Guide</h1>' + content +
                    '<p>https://rea.tools/visible-missing.html</p></body></html>',
                    encoding="utf-8",
                )
                errors = [
                    error for error in VERIFY.check_site(site)[3]
                    if error.startswith("index.html:")
                ]
                self.assertEqual(errors, [
                    "index.html: missing local target: https://rea.tools/visible-missing.html",
                    *stylesheet_errors,
                ])

    def test_script_and_style_source_are_not_visible_page_links(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<meta name="robots" content="noindex">'
                '<style>.logo{background:url("https://rea.tools/assets/missing.png")}</style>'
                '</head><body><h1>Guide</h1>'
                '<script>const docs = "https://rea.tools/api/missing/";</script>'
                '<script type="application/json">{"url": "https://rea.tools/data/missing/"}</script>'
                '<p>https://rea.tools/visible-missing.html</p></body></html>',
                encoding="utf-8",
            )
            errors = [
                error for error in VERIFY.check_site(site)[3]
                if error.startswith("index.html:")
            ]
        self.assertEqual(errors, [
            "index.html: missing local target: https://rea.tools/visible-missing.html",
            "index.html: missing local target: https://rea.tools/assets/missing.png",
        ])


class WebsiteForeignTextModeChecks(unittest.TestCase):
    def test_foreign_script_and_style_source_are_not_visible_page_links(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1><svg>'
                '<script>const docs = "https://rea.tools/api/missing/";</script>'
                '<style>path{fill:url("https://rea.tools/assets/missing.svg");content:"https://rea.tools/css/text-only/"}</style>'
                '</svg><p>https://rea.tools/visible-missing.html</p></body></html>',
                encoding="utf-8",
            )
            errors = [error for error in VERIFY.check_site(site)[3] if error.startswith("index.html:")]
        self.assertEqual(errors, [
            "index.html: missing local target: https://rea.tools/visible-missing.html",
            "index.html: missing local target: https://rea.tools/assets/missing.svg",
        ])

    def test_foreign_text_elements_do_not_hide_live_references(self):
        for content in (
            '<svg><title><a href="missing.html">Missing</a></title></svg>',
            '<svg><script><a href="missing.html">Missing</a></script></svg>',
            '<svg><style><a href="missing.html">Missing</a></style></svg>',
        ):
            with self.subTest(content=content), tempfile.TemporaryDirectory() as directory:
                site = Path(directory)
                (site / "index.html").write_text(
                    '<html lang="en"><head><title>Guide</title>'
                    '<meta name="robots" content="noindex"></head>'
                    '<body><h1>Guide</h1>' + content + '</body></html>',
                    encoding="utf-8",
                )
                errors = [
                    error for error in VERIFY.check_site(site)[3]
                    if error.startswith("index.html:")
                ]
                self.assertEqual(errors, ["index.html: missing local target: missing.html"])

    def test_foreign_text_elements_keep_live_ids_and_html_templates_inert(self):
        content = (
            '<svg><title><a id="live" href="#live">Live</a>'
            '<template><a href="inert.html">Inert</a><span id="ghost"></span></template>'
            '</title></svg><a href="#live">Live</a><a href="#ghost">Ghost</a>'
        )
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1>' + content + '</body></html>',
                encoding="utf-8",
            )
            errors = [
                error for error in VERIFY.check_site(site)[3]
                if error.startswith("index.html:")
            ]
        self.assertEqual(errors, ["index.html: missing HTML fragment: #ghost"])


class WebsiteSrcsetChecks(unittest.TestCase):
    def test_blank_responsive_image_attributes_are_reported(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<link rel="preload" as="image" imagesrcset="">'
                '<link rel="preload" as="font" imagesrcset="">'
                '<picture><source srcset=" &#9;"><img srcset></picture>'
                '<template><img srcset=""></template><div srcset=""></div>',
                encoding="utf-8",
            )
            errors = [error for error in VERIFY.check_site(site)[3] if ": empty " in error]
        self.assertEqual(errors, [
            "index.html: empty imagesrcset on <link>",
            "index.html: empty srcset on <source>",
            "index.html: empty srcset on <img>",
        ])

    def test_responsive_image_separators_alone_supply_no_candidate(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<link rel="preload" as="image" imagesrcset=", ,">'
                '<link rel="preload" as="font" imagesrcset=",">'
                '<picture><source srcset=",&#9;,"><img srcset=",,"></picture>'
                '<img srcset=",, present,comma.png 1x, ,">'
                '<template><img srcset=","></template>',
                encoding="utf-8",
            )
            (site / "present,comma.png").touch()
            _, references, _, errors = VERIFY.check_site(site)
        self.assertEqual(references, 1)
        self.assertEqual([error for error in errors if ": empty " in error], [
            "index.html: empty imagesrcset on <link>",
            "index.html: empty srcset on <source>",
            "index.html: empty srcset on <img>",
        ])

    def test_missing_image_candidates_in_srcset_are_local_targets(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<link rel="PRELOAD" as="IMAGE" imagesrcset="present.png 1x, missing-preload.png 2x">'
                '<link rel="preload" as="font" imagesrcset="ignored.png">'
                '<link rel="icon" as="image" imagesrcset="ignored.png">'
                '<meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1>'
                '<img src="present.png" srcset="present,comma.png 1x, missing.png 2x">'
                '<picture><source srcset="wide.png 480w, missing-wide.png 960w">'
                '<img srcset="present.png future(1, phantom.png), last.png 3x"></picture>'
                '<img srcset="data:image/png;base64,AAAA 1x">'
                '<template><img srcset="inert.png 1x"></template>'
                '</body></html>',
                encoding="utf-8",
            )
            (site / "present.png").touch()
            (site / "present,comma.png").touch()
            (site / "wide.png").touch()
            _, references, _, errors = VERIFY.check_site(site)
            errors = [error for error in errors if error.startswith("index.html:")]
        self.assertEqual(errors, [
            "index.html: missing local target: missing-preload.png",
            "index.html: missing local target: missing.png",
            "index.html: missing local target: missing-wide.png",
            "index.html: missing local target: last.png",
        ])
        self.assertEqual(references, 9)

    def test_markdown_srcset_candidates_are_repository_targets(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website").mkdir()
            (root / "website/present.png").touch()
            (root / "website/guide.md").write_text(
                '<link rel="preload" as="image" imagesrcset="present.png 1x, preload.png 2x">\n'
                '<img srcset="present.png future(1, phantom.png), missing.png 2x">\n',
                encoding="utf-8",
            )
            errors = VERIFY.check_repository_links(root)
        self.assertEqual(errors, [
            "website/guide.md: missing repository target: preload.png",
            "website/guide.md: missing repository target: missing.png",
        ])

    def test_localized_editions_rewrite_srcset_candidates(self):
        root = Path("project")
        page = root / "website/public/guides/demo/index.html"
        source = (
            '<link rel="preload" as="image" imagesrcset="../../assets/figures/flow.svg 2x">'
            '<img src="../../assets/diagram.svg" '
            'srcset="../../assets/diagram.svg?v=2#start 1x, ../../assets/figures/flow.svg 2x, '
            'https://example.org/remote.png 3x, data:image/png;base64,AAAA 4x">'
            '<picture><source srcset="../../assets/diagram.svg 480w, ../../assets/wide.png 960w"></picture>'
            '<template><img srcset="../../assets/inert.png 1x"></template>'
        )
        output = I18N.rewrite_edition_tags(
            root, page, source, {"code": "fr", "dir": "ltr"},
            figures={"assets/figures/flow.svg"},
        )
        self.assertIn('imagesrcset="../../../assets/localized/fr/figures/flow.svg 2x"', output)
        self.assertIn(
            'srcset="../../../assets/diagram.svg?v=2#start 1x, '
            '../../../assets/localized/fr/figures/flow.svg 2x, '
            'https://example.org/remote.png 3x, data:image/png;base64,AAAA 4x"',
            output,
        )
        self.assertIn(
            'srcset="../../../assets/diagram.svg 480w, ../../../assets/wide.png 960w"',
            output,
        )
        self.assertIn('<template><img srcset="../../assets/inert.png 1x"></template>', output)

    def test_srcset_only_figures_require_translations(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            page = root / "website/public/guides/demo/index.html"
            page.parent.mkdir(parents=True)
            page.write_text(
                '<link rel="preload" as="image" imagesrcset="../../assets/figures/preload.svg 1x">'
                '<picture><source srcset="../../assets/figures/wide.svg 960w">'
                '<img srcset="../../assets/figures/default.svg 1x"></picture>'
                '<template><img srcset="../../assets/figures/inert.svg 1x"></template>',
                encoding="utf-8",
            )
            names = ("preload.svg", "wide.svg", "default.svg", "inert.svg")
            template = [SimpleNamespace(msgctxt=f"figure:{name}", msgid="Caption") for name in names]
            required = I18N.required_messages(root, page, template, runtime_labels=[])
            self.assertEqual(
                {key for key in required if key[0].startswith("figure:")},
                {("figure:preload.svg", "Caption"), ("figure:wide.svg", "Caption"), ("figure:default.svg", "Caption")},
            )


class WebsiteObjectReferenceChecks(unittest.TestCase):
    def test_blank_object_data_is_not_a_current_page_link(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "present.svg").touch()
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<meta name="robots" content="noindex"></head><body><h1>Guide</h1>'
                '<object data></object><object data=""></object><object data=" &#9;"></object>'
                '<object type="image/svg+xml"></object><object data="present.svg"></object>'
                '<template><object data=""></object></template>'
                '<div data=""></div><a href="">Here</a></body></html>',
                encoding="utf-8",
            )
            _, references, _, errors = VERIFY.check_site(site)
        self.assertEqual(
            [error for error in errors if error.startswith("index.html:")],
            ["index.html: empty data on <object>"] * 3,
        )
        self.assertEqual(references, 2)

    def test_blank_link_hrefs_are_not_current_page_references(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "present.css").touch()
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<meta name="robots" content="noindex">'
                '<link rel="stylesheet" href=""><link rel="icon" href="  ">'
                '<link rel="preload" href><link rel="stylesheet" href="present.css">'
                '</head><body><h1>Guide</h1><a href="">Here</a>'
                '<template><link rel="stylesheet" href=""></template>'
                '</body></html>',
                encoding="utf-8",
            )
            _, references, _, errors = VERIFY.check_site(site)
        self.assertEqual(
            [error for error in errors if error.startswith("index.html:")],
            ["index.html: empty href on <link>"] * 3,
        )
        self.assertEqual(references, 2)

    def test_object_data_targets_are_local_references(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "present.svg").touch()
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1>'
                '<object data="present.svg#icon"></object>'
                '<object data="missing.pdf"></object>'
                '<template><object data="inert.pdf"></object></template>'
                '</body></html>',
                encoding="utf-8",
            )
            errors = [
                error for error in VERIFY.check_site(site)[3]
                if error.startswith("index.html:")
            ]
        self.assertEqual(errors, ["index.html: missing local target: missing.pdf"])

    def test_localized_editions_rewrite_object_data(self):
        root = Path("project")
        page = root / "website/public/index.html"
        source = '<html lang="en"><head></head><body><object data="diagram.svg"></object></body></html>'
        output = I18N.rewrite_edition_tags(root, page, source, {"code": "fr", "dir": "ltr"})
        self.assertIn('<object data="../diagram.svg"></object>', output)


class WebsiteDirectoryReferenceChecks(unittest.TestCase):
    def test_stylesheet_urls_cannot_require_an_existing_file_to_be_a_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "logo.svg").touch()
            (site / "site.css").write_text(
                ".a{background:url(logo.svg?v=2)}.b{background:url(logo.svg/?v=2)}"
                ".c{background:url(logo.svg/.)}.d{background:url(logo.svg/%2e)}"
                ".e{background:url(logo.svg/child/..)}",
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual(
            [error for error in errors if error.startswith("site.css:")],
            [
                "site.css: missing local target: logo.svg/?v=2",
                "site.css: missing local target: logo.svg/.",
                "site.css: missing local target: logo.svg/%2e",
                "site.css: missing local target: logo.svg/child/..",
            ],
        )

    def test_markdown_paths_preserve_terminal_directory_segments(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website").mkdir()
            (root / "docs").mkdir()
            (root / "docs/guide.md").write_text("# Guide", encoding="utf-8")
            (root / "website/index.md").write_text(
                "[Directory](../docs/) [File](../docs/guide.md#guide) "
                "[Relative](../docs/guide.md/#guide) [Root](/docs/guide.md/) "
                "[Dot](../docs/guide.md/.#guide) [Encoded](/docs/guide.md/%2e) "
                "[Parent](/docs/guide.md/child/..) "
                "[Blob](https://github.com/morluto/rea/blob/main/docs/guide.md/.) "
                "[Raw](https://raw.githubusercontent.com/morluto/rea/main/docs/guide.md/.) "
                "[Encoded directory](https://raw.githubusercontent.com/morluto/rea/main/docs/guide.md%2F.)",
                encoding="utf-8",
            )
            errors = VERIFY.check_repository_links(root)
        self.assertEqual(errors, [
            "website/index.md: missing repository directory: ../docs/guide.md/#guide",
            "website/index.md: missing repository directory: /docs/guide.md/",
            "website/index.md: missing repository directory: ../docs/guide.md/.#guide",
            "website/index.md: missing repository directory: /docs/guide.md/%2e",
            "website/index.md: missing repository directory: /docs/guide.md/child/..",
            "website/index.md: missing repository file: https://github.com/morluto/rea/blob/main/docs/guide.md/.",
            "website/index.md: missing repository file: https://raw.githubusercontent.com/morluto/rea/main/docs/guide.md/.",
            "website/index.md: missing repository file: https://raw.githubusercontent.com/morluto/rea/main/docs/guide.md%2F.",
        ])


class WebsiteStylesheetReferenceChecks(unittest.TestCase):
    def test_html_style_attributes_check_local_assets(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "present.png").touch()
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title><meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1><div style="background:url(present.png)" style="background:url(duplicate.png)"></div>'
                '<div style="background:image-set(&quot;missing.png&quot; 2x); /* url(comment.png) */"></div>'
                '<template><img style="background:url(inert.png)"></template>'
                '<p style="mask:url(missing.svg#mask)">Guide</p></body></html>',
                encoding="utf-8",
            )
            _, references, _, errors = VERIFY.check_site(site)
        self.assertEqual([error for error in errors if error.startswith("index.html:")], [
            "index.html: missing local target: missing.png",
            "index.html: missing local target: missing.svg#mask",
        ])
        self.assertEqual(references, 3)

    def test_stylesheet_url_and_import_targets_are_local_references(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "assets").mkdir()
            (site / "present.png").touch()
            (site / "assets/site.css").write_text(
                '/* url("../commented.png") */\n'
                '/* @import "commented.css"; */\n'
                '.present{background:url("../present.png")}\n'
                '.missing{background-image:url("../missing.png")}\n'
                '.string::before{content:"url(\\"../string.png\\")"}\n'
                '.escaped{background:url("../pres\\65 nt.png")}\n'
                '.other{background:not-url("../not-a-reference.png")}\n'
                '@import/**/"../missing-quoted.css";\n'
                '@import url("../missing-import.css");\n',
                encoding="utf-8",
            )
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title></head>'
                '<body><h1>Guide</h1></body></html>',
                encoding="utf-8",
            )
            _, references, _, errors = VERIFY.check_site(site)
        self.assertEqual(
            [error for error in errors if error.startswith("assets/site.css:")],
            [
                "assets/site.css: missing local target: ../missing.png",
                "assets/site.css: missing local target: ../missing-quoted.css",
                "assets/site.css: missing local target: ../missing-import.css",
            ],
        )
        self.assertEqual(references, 5)

    def test_stylesheet_image_set_string_candidates_are_local_references(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "present.png").touch()
            (site / "site.css").write_text(
                '.plain{background-image:image-set(url("missing-first.png") 1x, "present.png" 2x, "wide,missing.png" 3x)}\n'
                '.typed{background-image:image-set("present.png" type("image/png") 2x)}\n'
                '.prefixed{background-image:-webkit-image-set("missing-prefixed.png" 1x)}\n'
                '.quoted::before{content:"image-set(\\"in-string.png\\" 1x)"}\n'
                '.comment{background-image:image-set("present.png" 1x /* "commented.png" 2x */)}\n',
                encoding="utf-8",
            )
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title></head>'
                '<body><h1>Guide</h1></body></html>',
                encoding="utf-8",
            )
            _, references, _, errors = VERIFY.check_site(site)
        self.assertEqual(
            [error for error in errors if error.startswith("site.css:")],
            [
                "site.css: missing local target: missing-first.png",
                "site.css: missing local target: wide,missing.png",
                "site.css: missing local target: missing-prefixed.png",
            ],
        )
        self.assertEqual(references, 6)

    def test_stylesheet_errors_survive_a_missing_index(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "site.css").write_text('.guide{background:url("missing.png")}', encoding="utf-8")
            _, references, _, errors = VERIFY.check_site(site)
        self.assertEqual(references, 1)
        self.assertIn("site.css: missing local target: missing.png", errors)
        self.assertTrue(any("index.html is missing" in error for error in errors))


    def test_css_namespace_identifiers_are_not_downloads(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "app.css").write_text(
                '@import url(base.css); @namespace svg url(namespaces/svg);'
                'svg|a { background: url(icon.png) }')
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([error for error in errors if error.startswith("app.css:")], [
                "app.css: missing local target: base.css",
                "app.css: missing local target: icon.png",
            ])

    def test_css_condition_queries_do_not_request_urls(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "site.css").write_text(
                '@media (background: url("media-probe.png")) {'
                ' .hero { background: url(declared.png) } }\n'
                '@container style(--cover: url("container-probe.png")) {'
                ' .card { background: url(missing.png) } }\n',
                encoding="utf-8",
            )
            _, references, _, errors = VERIFY.check_site(site)
        self.assertEqual(
            [error for error in errors if error.startswith("site.css:")],
            [
                "site.css: missing local target: declared.png",
                "site.css: missing local target: missing.png",
            ],
        )
        self.assertEqual(references, 2)

class WebsiteSvgAssetReferenceChecks(unittest.TestCase):
    def test_svg_inline_styles_check_local_urls_in_declarations(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "present.svg").touch()
            (site / "diagram.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" xmlns:meta="urn:example:metadata">'
                '<defs><linearGradient id="local"/></defs>'
                '<path style="fill:url(#local); stroke:url(present.svg#stroke)"/>'
                '<g style="filter:url(&quot;missing.svg#blur&quot;); /* url(comment.svg) */ '
                'mask:url(missing-mask.svg#shape)" meta:style="fill:url(metadata.svg)"/>'
                '<text style="font-family:&quot;url(label.svg)&quot;">Guide</text>'
                '</svg>',
                encoding="utf-8",
            )
            _, references, _, errors = VERIFY.check_site(site)
        self.assertEqual(
            [error for error in errors if error.startswith("diagram.svg:")],
            [
                "diagram.svg: missing local target: missing.svg#blur",
                "diagram.svg: missing local target: missing-mask.svg#shape",
            ],
        )
        self.assertEqual(references, 4)

    def test_svg_presentation_attributes_check_local_urls(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "present.svg").touch()
            (site / "diagram.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'xmlns:meta="urn:example:metadata">'
                '<defs><linearGradient id="local"/></defs>'
                '<path fill="url(#local)" stroke="url(present.svg#stroke)"/>'
                '<path fill="url(missing-paint.svg#paint)" '
                'filter="url(&quot;missing-filter.svg#blur&quot;)"/>'
                '<g clip-path="url(present.svg#clip)" mask="url(missing-mask.svg#shape)"/>'
                '<rect marker-end="url(missing-marker.svg#arrow)" '
                'data-fill="url(metadata.svg)" meta:fill="url(meta.svg)"/>'
                '<text fill="not-a-url(missing-text.svg)">Guide</text>'
                '</svg>',
                encoding="utf-8",
            )
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1></body></html>',
                encoding="utf-8",
            )
            _, references, _, errors = VERIFY.check_site(site)
        self.assertEqual(
            [error for error in errors if error.startswith("diagram.svg:")],
            [
                "diagram.svg: missing local target: missing-paint.svg#paint",
                "diagram.svg: missing local target: missing-filter.svg#blur",
                "diagram.svg: missing local target: missing-mask.svg#shape",
                "diagram.svg: missing local target: missing-marker.svg#arrow",
            ],
        )
        self.assertEqual(references, 7)

    def test_standalone_svg_requires_an_svg_document_element(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "error.svg").write_text("<html><body>Not found</body></html>")
            (site / "plain.svg").write_text("<svg/>")
            (site / "group.svg").write_text('<g xmlns="http://www.w3.org/2000/svg"/>')
            (site / "valid.svg").write_text(
                '<s:svg xmlns:s="http://www.w3.org/2000/svg"><s:image href="missing.png"/></s:svg>')
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if ".svg:" in error], [
            "error.svg: expected an svg root in the SVG namespace",
            "group.svg: expected an svg root in the SVG namespace",
            "plain.svg: expected an svg root in the SVG namespace",
            "valid.svg: missing local target: missing.png",
        ])

    def test_inline_foreign_ids_follow_document_token_rules(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<svg><g id="two words"/><path id/><path id="icon&#160;"/></svg>'
                '<math><mi id="bad&#9;tab">x</mi></math>'
                '<template><svg><g id="not active"/></svg></template>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "invalid HTML ID" in error], [
            "index.html: invalid HTML ID 'two words'",
            "index.html: invalid HTML ID ''",
            "index.html: invalid HTML ID 'bad\\ttab'",
        ])

    def test_standalone_svg_ids_must_be_nonempty_tokens(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "sprite.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg"><path id=""/><g id="two words"/>'
                '<symbol id="bad&#9;tab"/><path id="café"/><path id="icon&#160;"/>'
                '<use href="#missing"/></svg>', encoding="utf-8")
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if error.startswith("sprite.svg:")], [
            "sprite.svg: invalid SVG ID ''",
            "sprite.svg: invalid SVG ID 'two words'",
            "sprite.svg: invalid SVG ID 'bad\\ttab'",
            "sprite.svg: missing SVG fragment: #missing",
        ])

    def test_svg_use_requires_a_local_symbol_target(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "sprite.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'
                '<use href="#cafe%C3%A9"/><use xlink:href="#gone"/><use href="#missing"/>'
                '<use href="#ok" xlink:href="#ignored"/><a href="#gone"/>'
                '<use href="#icon\u00a0"/><use href="#icon%C2%A0"/>'
                '<symbol id="cafeé"/><path id="ok"/><path id="icon\u00a0"/></svg>')
            errors = VERIFY.check_site(site)[3]
            self.assertEqual([error for error in errors if error.startswith("sprite.svg:")], [
                "sprite.svg: missing SVG fragment: #gone",
                "sprite.svg: missing SVG fragment: #missing",
            ])

    def test_svg_filter_inheritance_requires_live_fragment_targets(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "diagram.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'xmlns:xlink="http://www.w3.org/1999/xlink">'
                '<filter id="base"/><filter href="#base"/><filter href="#missing"/>'
                '<filter xlink:href="#missing-xlink"/></svg>', encoding="utf-8")
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1></body></html>', encoding="utf-8")
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if error.startswith("diagram.svg:")], [
            "diagram.svg: missing SVG fragment: #missing",
            "diagram.svg: missing SVG fragment: #missing-xlink",
        ])

    def test_svg_asset_href_and_xlink_targets_are_local_references(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "assets").mkdir()
            (site / "assets/present.png").touch()
            (site / "assets/diagram.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:meta="urn:example:metadata">'
                '<defs><linearGradient id="local"/></defs>'
                '<image href="present.png" meta:href="not-a-reference.svg"/>'
                '<image href="missing.png"/>'
                '<use href="#local"/>'
                '<use xlink:href="missing-symbol.svg#icon"/>'
                '<a href="missing-page.html">Missing page</a>'
                '<a href="../index.html#missing">Missing fragment</a>'
                '<a href="https://example.org/remote.svg">Remote</a>'
                '<image href="data:image/png;base64,AAAA"/>'
                '</svg>',
                encoding="utf-8",
            )
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1><a href="#missing">Missing fragment</a></body></html>',
                encoding="utf-8",
            )
            _, references, _, errors = VERIFY.check_site(site)
        self.assertEqual(
            [error for error in errors if error.startswith("assets/diagram.svg:")],
            [
                "assets/diagram.svg: missing local target: missing.png",
                "assets/diagram.svg: missing local target: missing-symbol.svg#icon",
                "assets/diagram.svg: missing local target: missing-page.html",
                "assets/diagram.svg: missing HTML fragment: ../index.html#missing",
            ],
        )
        self.assertIn("index.html: missing HTML fragment: #missing", errors)
        self.assertEqual(references, 7)

    def test_svg_stylesheet_content_reports_missing_local_targets(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "present.png").touch()
            (site / "diagram.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg">'
                '<style>/* url("commented.png") */'
                '.present{background:url("present.png")}'
                '.missing{background:url("missing.png")}'
                '@import "missing.css";'
                '.paint{fill:url("#paint")}</style>'
                '<style><![CDATA[.cdata{background:url("missing-cdata.png")}]]></style>'
                '<linearGradient id="paint"/></svg>',
                encoding="utf-8",
            )
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1></body></html>',
                encoding="utf-8",
            )
            _, references, _, errors = VERIFY.check_site(site)
        self.assertEqual(
            [error for error in errors if error.startswith("diagram.svg:")],
            [
                "diagram.svg: missing local target: missing.png",
                "diagram.svg: missing local target: missing.css",
                "diagram.svg: missing local target: missing-cdata.png",
            ],
        )
        self.assertEqual(references, 5)

    def test_svg_foreign_html_styles_check_local_urls(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "present.png").touch()
            (site / "diagram.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'xmlns:h="http://www.w3.org/1999/xhtml">'
                '<defs><filter id="blur"/></defs>'
                '<foreignObject width="80" height="40">'
                '<h:div style="background-image:url(present.png); filter:url(#blur)">A</h:div>'
                '<h:div style="background:url(missing-style.png); filter:url(#missing)">B</h:div>'
                '<h:style>.sheet { background: url(missing-sheet.png) }</h:style>'
                '<h:style type="text/plain">.plain { background: url(ignored-plain.png) }</h:style>'
                '<h:div fill="url(ignored-fill.svg)"></h:div>'
                '</foreignObject></svg>',
                encoding="utf-8",
            )
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1></body></html>',
                encoding="utf-8",
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual(
            [error for error in errors if error.startswith("diagram.svg:")],
            [
                "diagram.svg: missing local target: missing-style.png",
                "diagram.svg: missing local target: missing-sheet.png",
                "diagram.svg: missing SVG fragment: #missing",
            ],
        )


class WebsiteNamespaceReferenceChecks(unittest.TestCase):
    def test_html_xlink_href_is_inert_but_svg_xlink_href_is_checked(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website/public"
            site.mkdir(parents=True)
            html_missing = "https://raw.githubusercontent.com/morluto/rea/main/website/public/html-missing.md"
            svg_missing = "https://raw.githubusercontent.com/morluto/rea/main/website/public/svg-missing.md"
            (site / "index.html").write_text(
                f'<a href="https://rea.tools/" xlink:href="{html_missing}">Read</a>'
                f'<svg><use xlink:href="{svg_missing}"/></svg>')
            self.assertEqual(VERIFY.check_repository_links(root), [
                f"website/public/index.html: missing repository file: {svg_missing}",
            ])

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<!doctype html><html lang="en"><head><title>Guide</title></head>'
                '<body><h1>Guide</h1>'
                '<a href="https://rea.tools/" xlink:href="html-missing.html">Read</a>'
                '<svg><use xlink:href="svg-missing.html#icon"/></svg></body></html>',
                encoding="utf-8")
            errors = VERIFY.check_site(site)[3]
        self.assertEqual([error for error in errors if "missing local target" in error], [
            "index.html: missing local target: svg-missing.html#icon",
        ])


class WebsiteSitemapStructureChecks(unittest.TestCase):
    def test_sitemap_locations_are_text_only_and_have_no_stray_content(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory).resolve()
            page = VERIFY.HtmlReferences()
            page.feed('<html lang="en"><head><title>Guide</title></head></html>')
            pages = {site / "index.html": page}
            location = "<loc>https://rea.tools/</loc>"
            for body, valid in (
                (f"<url>\n  {location}\n</url>\n", True),
                ("<url><loc>https://rea.tools/<extra/>wrong</loc></url>", False),
                (f"<url>unexpected{location}</url>", False),
                (f"<url>{location}unexpected</url>", False),
                (f"<url>{location}</url>unexpected", False),
                (f"unexpected<url>{location}</url>", False),
            ):
                with self.subTest(body=body):
                    (site / "sitemap.xml").write_text(
                        f'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">{body}</urlset>'
                    )
                    _, errors = VERIFY.check_search_metadata(site, pages)
                    self.assertEqual(not any(e.startswith("sitemap.xml:") for e in errors), valid)


class WebsiteAlternateRouteChecks(unittest.TestCase):
    def test_reciprocal_alternates_must_describe_the_same_page(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory).resolve()
            for route in ("guide", "other"):
                with self.subTest(route=route):
                    pages = {}
                    for language, folder in (("en", "guide"), ("fr", f"fr/{route}")):
                        (site / folder).mkdir(parents=True, exist_ok=True)
                        page = VERIFY.HtmlReferences()
                        page.feed(f'<html lang="{language}"><head>'
                                  '<link rel="alternate" hreflang="en" href="https://rea.tools/guide/">'
                                  f'<link rel="alternate" hreflang="fr" href="https://rea.tools/fr/{route}/">'
                                  '</head></html>')
                        pages[site / folder / "index.html"] = page
                    _, errors = VERIFY.check_search_metadata(site, pages)
                    self.assertEqual([error for error in errors if "hreflang" in error], [] if route == "guide" else [
                        "fr/other/index.html: hreflang=en must point to https://rea.tools/other/",
                    ])


class WebsiteUnreadableFileChecks(unittest.TestCase):
    def test_unresolvable_asset_keeps_other_page_diagnostics(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory).resolve()
            (site / "index.html").write_text('<img src="bad.png"><img src="missing.png">')
            resolve = Path.resolve

            def resolve_path(path):
                if path.name == "bad.png":
                    raise OSError("path too long")
                return resolve(path)

            with patch.object(Path, "resolve", resolve_path):
                errors = VERIFY.check_site(site)[3]
            self.assertIn("index.html: cannot resolve local target: bad.png (path too long)", errors)
            self.assertIn("index.html: missing local target: missing.png", errors)

    def test_unresolvable_hreflang_is_reported_once_and_keeps_other_diagnostics(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory).resolve()
            target = "https://rea.tools/loop/"
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<link rel="alternate" hreflang="fr" href="' + target + '">'
                '</head><body><h1>Guide</h1><img src="missing.png"></body></html>'
            )
            resolve = Path.resolve
            failures = []

            def resolve_path(path):
                if path == site / "loop":
                    failures.append(path)
                    raise RuntimeError("symlink loop")
                return resolve(path)

            with patch.object(Path, "resolve", resolve_path):
                _, _, count, errors = VERIFY.check_site(site)
            self.assertEqual(failures, [site / "loop"])
            self.assertEqual(count, 1)
            self.assertEqual(
                errors.count(f"index.html: cannot resolve local target: {target} (symlink loop)"),
                1,
            )
            self.assertIn("index.html: missing local target: missing.png", errors)

    def test_unresolvable_repository_link_keeps_other_diagnostics(self):
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "website").mkdir()
            (root / "website/guide.md").write_text("[loop](loop.md) [missing](missing.md)")
            resolve = Path.resolve

            def resolve_path(path):
                if path.name == "loop.md":
                    raise OSError("name too long")
                return resolve(path)

            with patch.object(Path, "resolve", resolve_path):
                errors = VERIFY.check_repository_links(root)
            self.assertEqual(errors, [
                "website/guide.md: cannot resolve local target: loop.md (name too long)",
                "website/guide.md: missing repository target: missing.md",
            ])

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


    def test_incomplete_sharing_metadata_names_the_page_and_fields(self):
        prepare = load_script("prepare-website")
        fields = {
            "og:image": "preview.png",
            "og:url": "https://rea.tools/guides/demo/",
            "og:title": "Guide",
            "og:type": "website",
        }
        cases = (
            ({"og:type": None}, ' lang="en"', "og:type"),
            ({}, "", "<html lang>"),
            ({"og:type": "article"}, ' lang="en"', "og:description"),
            ({"og:url": "https://rea.tools/"}, ' lang="en"', "og:description"),
            (
                {"og:image": " ", "og:url": None, "og:title": "", "og:type": "article"},
                ' lang=" "',
                "og:image, og:url, og:title, <html lang>, og:description",
            ),
            ({"og:image": None, "og:type": None}, "", None),
        )
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            page = site / "guides/demo/index.html"
            page.parent.mkdir(parents=True)
            for overrides, language, missing in cases:
                with self.subTest(overrides=overrides, language=language):
                    metadata = "".join(
                        f'<meta property="{key}" content="{value}">'
                        for key, value in (fields | overrides).items()
                        if value is not None
                    )
                    source = f"<html{language}><head>{metadata}</head></html>"
                    page.write_text(source, encoding="utf-8")
                    if missing is None:
                        prepare.prepare_search_images(site)
                        self.assertEqual(page.read_text(encoding="utf-8"), source)
                    else:
                        with self.assertRaises(ValueError) as failure:
                            prepare.prepare_search_images(site)
                        self.assertEqual(
                            str(failure.exception),
                            f"guides/demo/index.html: incomplete sharing metadata: {missing}",
                        )


class WebsiteRepositoryFragmentChecks(unittest.TestCase):
    def test_repository_owner_and_name_ignore_case_without_folding_refs_or_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website").mkdir()
            repo = "https://github.com/Morluto/REA"
            raw = "https://raw.githubusercontent.com/MORLUTO/Rea"
            (root / "website/guide.md").write_text(
                f"[File]({repo}/blob/main/Absent.md) [Folder]({repo}/tree/main/Absent) "
                f"[Download]({repo}/raw/main/Absent.txt) [Raw]({raw}/refs/heads/main/Absent.txt) "
                f"[Other ref]({repo}/blob/Main/Other.md) [Other project]({repo}der/blob/main/Other.md)"
            )
            self.assertEqual(VERIFY.check_repository_links(root), [
                f"website/guide.md: missing repository target: {repo}/blob/main/Absent.md",
                f"website/guide.md: missing repository target: {repo}/tree/main/Absent",
                f"website/guide.md: missing repository file: {repo}/raw/main/Absent.txt",
                f"website/guide.md: missing repository file: {raw}/refs/heads/main/Absent.txt",
            ])

    def test_repository_links_accept_browser_top_and_text_fragments(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website").mkdir()
            (root / "docs").mkdir()
            (root / "docs/guide.md").write_text("# Guide\n", encoding="utf-8")
            (root / "docs/no-anchor-index.md").write_bytes(b"\xff")
            (root / "website/index.md").write_text(
                "[Top](../docs/guide.md#top) [Encoded](../docs/guide.md#%74op) "
                "[Selected](../docs/guide.md#:~:text=Guide) [Heading](../docs/guide.md#guide) "
                "[Mixed](../docs/guide.md#guide:~:text=Guide) "
                "[Top without an anchor index](../docs/no-anchor-index.md#top) "
                "[Text without an anchor index](../docs/no-anchor-index.md#:~:text=Example) "
                "[Missing](../docs/guide.md#gone) "
                "[Missing document](../docs/missing.md#top) "
                "[GitHub top](https://github.com/morluto/rea/blob/main/docs/guide.md#top) "
                "[GitHub text](https://github.com/morluto/rea/blob/main/docs/guide.md#:~:text=Guide)\n"
            )
            self.assertEqual(VERIFY.check_repository_links(root), [
                "website/index.md: missing Markdown fragment: ../docs/guide.md#gone",
                "website/index.md: missing repository target: ../docs/missing.md#top",
            ])

    def test_markdown_headings_in_html_text_do_not_claim_fragment_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website").mkdir()
            (root / "website/guide.md").write_text(
                "<iframe>\n\n## Example\n\n## Setup\n\n</iframe>\n\n## Setup\n"
            )
            (root / "website/index.md").write_text(
                "[Hidden](guide.md#example) [Live](guide.md#setup) [Extra](guide.md#setup-1)"
            )
            self.assertEqual(VERIFY.check_repository_links(root), [
                "website/index.md: missing Markdown fragment: guide.md#example",
                "website/index.md: missing Markdown fragment: guide.md#setup-1",
            ])

    def test_repository_links_ignore_headings_inside_inert_templates(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website").mkdir()
            (root / "docs").mkdir()
            (root / "docs/guide.md").write_text(
                "<template>\n\n## Draft heading\n\n## Draft child\n\n</template>\n\n"
                "## Live heading\n\n## Live child\n",
                encoding="utf-8",
            )
            (root / "website/index.md").write_text(
                "[Draft](../docs/guide.md#draft-heading) "
                "[Draft child](../docs/guide.md#draft-child) "
                "[Live](../docs/guide.md#live-heading) "
                "[Live child](../docs/guide.md#live-child)\n",
                encoding="utf-8",
            )
            self.assertEqual(VERIFY.check_repository_links(root), [
                "website/index.md: missing Markdown fragment: ../docs/guide.md#draft-heading",
                "website/index.md: missing Markdown fragment: ../docs/guide.md#draft-child",
            ])


class WebsiteNamedAnchorChecks(unittest.TestCase):
    def test_encoded_fragments_match_literal_or_once_decoded_anchors(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / "website"
            site.mkdir()
            anchors = '<h2 id="a%20b">A</h2><a name="n%20p">N</a><div id="d e">D</div>'
            links = '<a href="#a%20b">A</a><a href="#n%20p">N</a><a href="#d%20e">D</a><a href="#d%2520e">Bad</a>'
            for name in ("index.html", "guide.md"):
                (site / name).write_text(anchors + links, encoding="utf-8")
            errors = VERIFY.check_site(site)[3]
            repository_errors = VERIFY.check_repository_links(root)
        self.assertEqual(
            [error for error in errors if "missing HTML fragment" in error],
            ["index.html: missing HTML fragment: #d%2520e"],
        )
        self.assertEqual(repository_errors, ["website/guide.md: missing Markdown fragment: #d%2520e"])

    def test_named_anchors_inside_templates_are_inert(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            deep_anchor = "<div>" * 1200 + '<a name="live"></a>' + "</div>" * 1200
            (site / "index.html").write_text(
                '<template><a name="inert"></a><template><a name="nested"></a></template></template>'
                + deep_anchor
                + '<a href="#inert">Bad</a><a href="#nested">Bad</a><a href="#live">OK</a>'
            )
            errors = VERIFY.check_site(site)[3]
        self.assertEqual(
            [error for error in errors if "missing HTML fragment" in error],
            ["index.html: missing HTML fragment: #inert", "index.html: missing HTML fragment: #nested"],
        )


class WebsiteInertMarkdownReferenceChecks(unittest.TestCase):
    def test_markdown_template_references_are_inert(self):
        source = (
            "# Guide\n\n"
            '<template><a href="missing.md">Inert</a>'
            '<template><a href="nested.md">Nested</a></template>'
            '<img src="missing.png"></template>\n\n'
            "[Real](missing-real.md)\n"
        )
        self.assertEqual(list(VERIFY.markdown_references(source)), ["missing-real.md"])

    def test_missing_inline_markdown_links_inside_templates_are_not_reported(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website/public").mkdir(parents=True)
            (root / "website/guide.md").write_text(
                '# Guide\n\nBefore <template><template>'
                '[Inert](missing-inline.md) ![Image](missing-image.png) '
                '<a href="missing-raw.md">Raw</a></template>'
                '<textarea></template></textarea> [Still inert](missing-textarea.md)'
                '</template> [Real](missing-real.md) <a href="missing-raw-live.md">Live</a>\n',
                encoding="utf-8",
            )
            self.assertEqual(VERIFY.check_repository_links(root), [
                "website/guide.md: missing repository target: missing-real.md",
                "website/guide.md: missing repository target: missing-raw-live.md",
            ])


    def test_image_alt_markup_does_not_change_template_scope(self):
        for source, expected in (
            ("![<template>](image.png) [Live](live.md)", ["image.png", "live.md"]),
            ("Before <template>![</template>](inert.png) [Inert](inert.md)"
             "</template> [Live](live.md)", ["live.md"]),
        ):
            with self.subTest(source=source):
                self.assertEqual(list(VERIFY.markdown_references(source)), expected)


class WebsiteEditionAttributeChecks(unittest.TestCase):
    def test_localized_editions_rewrite_valid_unquoted_attributes(self):
        root = Path("project")
        page = root / "website/public/index.html"
        language = {"code": "fr", "dir": "ltr"}
        metadata = SimpleNamespace(titles=["Guide"], descriptions=["Description"])
        head = '<head><meta property="og:title" content="Guide"><meta property="og:url" content="https://rea.tools/"></head>'

        def render(source):
            return I18N.rewrite_edition_tags(root, page, source, language, metadata=metadata)

        cases = [
            ('<html lang=en>' + head + '<body></body></html>', '<html lang="fr" dir="ltr">'),
            ('<html lang="en"><head><meta property="og:title" content=Guide></head><body></body></html>',
             '<meta property="og:title" content="Guide">'),
            ('<html lang="en">' + head + '<body><a href=guide.html>Guide</a></body></html>',
             '<a href="../guide.html">Guide</a>'),
            ('<html lang="en">' + head + '<body><img src=chart.png alt="Chart"></body></html>',
             '<img src="../chart.png" alt="Chart">'),
            ('<html lang="en">' + head + '<body><video poster=preview.png></video></body></html>',
             '<video poster="../preview.png"></video>'),
        ]
        for source, expected in cases:
            with self.subTest(source=source):
                self.assertIn(expected, render(source))


class WebsiteSelfClosingTemplateChecks(unittest.TestCase):
    def test_self_closing_template_keeps_following_content_inert(self):
        source = (
            '<a href="live.html">Live</a>'
            '<template/><a href="inert.html">Inert</a><img src="inert.png">'
            '<div id="ghost"></div></template>'
            '<a href="after.html">After</a>'
        )
        self.assertEqual(list(VERIFY.markdown_references(source)), ["live.html", "after.html"])
        metadata = VERIFY.PageMetadata()
        metadata.feed(
            '<html lang="en"><head><title>Guide</title>'
            '<template/><meta name="robots" content="noindex">'
            '<meta name="description" content="Draft"></template>'
            '<meta name="description" content="Live"></head></html>'
        )
        self.assertFalse(metadata.noindex)
        self.assertEqual(metadata.descriptions, ["Live"])

    def test_inert_template_markup_does_not_supply_or_require_page_fragments(self):
        source = (
            '[Live](live.md)\n\n<template/>\n\n[Inert](inert.md)\n\n</template>\n\n'
            '[After](after.md)\n'
        )
        self.assertEqual(list(VERIFY.markdown_references(source)), ["live.md", "after.md"])
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title></head><body>'
                '<h1>Guide</h1><div id="live"></div>'
                '<template/><a href="missing.html">Inert</a><div id="ghost"></div></template>'
                '<a href="#ghost">Ghost</a><a href="#live">Live</a></body></html>',
                encoding="utf-8",
            )
            errors = [
                error for error in VERIFY.check_site(site)[3]
                if error.startswith("index.html:") and (
                    "missing local target" in error or "missing HTML fragment" in error
                )
            ]
        self.assertEqual(errors, ["index.html: missing HTML fragment: #ghost"])


class WebsiteLanguageTagChecks(unittest.TestCase):
    def test_root_rtl_direction_matches_the_html_keyword_case_insensitively(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            for code, direction, valid in (("ar", "RTL", True), ("fa", "RtL", True),
                                           ("ar", "ltr", False), ("fa", None, False)):
                with self.subTest(code=code, direction=direction):
                    attribute = f' dir="{direction}"' if direction else ""
                    page = VERIFY.HtmlReferences()
                    page.feed(f'<html lang="{code}"{attribute}><head><title>Guide</title>'
                              '<meta name="robots" content="noindex"></head><body><h1>Guide</h1></body></html>')
                    _, errors = VERIFY.check_search_metadata(site, {site / code / "index.html": page})
                    self.assertEqual([e for e in errors if "needs dir=rtl" in e],
                                     [] if valid else [f"{code}/index.html: needs dir=rtl"])

    def test_language_tags_compare_case_insensitively(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            for path, language in (("index.html", "EN"), ("zh-CN/index.html", "zh-cn")):
                page = site / path
                page.parent.mkdir(parents=True, exist_ok=True)
                page.write_text(
                    f'<html lang="{language}"><head><title>Guide</title>'
                    '<meta name="robots" content="noindex"></head>'
                    '<body><h1>Guide</h1></body></html>',
                    encoding="utf-8",
                )
            errors = [
                error for error in VERIFY.check_site(site)[3]
                if "needs lang=" in error
            ]
        self.assertEqual(errors, [])

    def test_duplicate_search_titles_group_case_variants_of_a_language(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            for path, language in (
                ("index.html", "en"),
                ("sections/index.html", "EN"),
                ("fr/index.html", "fr"),
            ):
                page = site / path
                page.parent.mkdir(parents=True, exist_ok=True)
                page.write_text(
                    f'<html lang="{language}"><head><title>Shared title</title></head>'
                    '<body><h1>Guide</h1></body></html>',
                    encoding="utf-8",
                )
            duplicates = [
                error for error in VERIFY.check_site(site)[3]
                if "duplicate search title" in error
            ]
        self.assertEqual(duplicates, ["sections/index.html: duplicate search title 'Shared title'"])

    def test_mismatched_language_tags_still_report_the_edition(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1></body></html>',
                encoding="utf-8",
            )
            page = site / "fr/index.html"
            page.parent.mkdir(parents=True)
            page.write_text(
                '<html lang="de"><head><title>Guide</title>'
                '<meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1></body></html>',
                encoding="utf-8",
            )
            errors = [
                error for error in VERIFY.check_site(site)[3]
                if "needs lang=" in error
            ]
        self.assertEqual(errors, ["fr/index.html: needs lang=fr and exactly one h1"])


class WebsiteHeadBoundaryChecks(unittest.TestCase):
    def test_published_metadata_uses_the_explicit_or_implicit_head_boundary(self):
        prepare = load_script("prepare-website")
        agents = load_script("website_agents")
        head = (
            '<!doctype html><html lang="en"><head><title>Guide</title>'
            '<meta property="og:image" content="https://rea.tools/assets/preview.png">'
            '<meta property="og:url" content="https://rea.tools/guides/demo/">'
            '<meta property="og:title" content="Guide">'
            '<meta property="og:type" content="website">'
        )
        for head_end, body_tag in (("</head>", "body"), ("", "body"), ("", "frameset")):
            with self.subTest(head_end=head_end, body_tag=body_tag), tempfile.TemporaryDirectory() as directory:
                site = Path(directory)
                page = site / "guides/demo/index.html"
                page.parent.mkdir(parents=True)
                content = '<main><h1>Guide</h1></main>' if body_tag == "body" else ''
                opening = f"<{body_tag}>"
                after_head = '<meta property="og:title" content="Body title">'
                source = f"{head}{head_end}{opening}{after_head}{content}</{body_tag}></html>"
                page.write_text(source, encoding="utf-8")

                prepare.prepare_search_images(site)
                if body_tag == "body":
                    agents.prepare_markdown(site)
                    self.assertTrue(page.with_suffix(".md").is_file())

                result = page.read_text(encoding="utf-8")
                before_body, _, _ = result.partition(opening)
                _, marker, script = before_body.partition('<script type="application/ld+json">')
                self.assertTrue(marker)
                payload = json.loads(script.split("</script>", 1)[0])
                self.assertEqual(payload["@type"], "WebPage")
                self.assertEqual(payload["inLanguage"], "en")
                self.assertEqual(payload["name"], "Guide")
                if body_tag == "body":
                    self.assertIn('<link rel="alternate" type="text/markdown"', before_body)


class WebsiteUrlWhitespaceChecks(unittest.TestCase):
    def test_surrounding_url_whitespace_does_not_change_a_site_target(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "guide.html").write_text('<h1 id="start">Guide</h1>', encoding="utf-8")
            (site / " guide.html").write_text('<h1 id="encoded">Encoded space</h1>', encoding="utf-8")
            (site / "space-only.html\u00a0").write_text('<h1 id="nbsp">Nonbreaking space</h1>', encoding="utf-8")
            (site / "index.html").write_text(
                '<a href=" guide.html ">Guide</a>'
                '<a href="guide.html#start ">Start</a>'
                '<a href=" %20guide.html#encoded ">Encoded space</a>'
                '<a href=" space-only.html\u00a0 ">Nonbreaking space</a>'
                '<a href="missing.html ">Missing</a>',
                encoding="utf-8",
            )
            errors = [
                error for error in VERIFY.check_site(site)[3]
                if "missing local target" in error or "missing HTML fragment" in error
            ]
        self.assertEqual(errors, ["index.html: missing local target: missing.html "])

    def test_surrounding_url_whitespace_does_not_change_a_repository_target(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "website").mkdir()
            (root / "docs").mkdir()
            (root / "docs/guide.md").write_text("# Start\n", encoding="utf-8")
            (root / "website/index.md").write_text(
                '<a href=" ../docs/guide.md#start ">Guide</a>'
                '<a href=" ../docs/missing.md ">Missing</a>\n',
                encoding="utf-8",
            )
            errors = VERIFY.check_repository_links(root)
        self.assertEqual(errors, [
            "website/index.md: missing repository target:  ../docs/missing.md ",
        ])


class WebsiteValuelessReferenceChecks(unittest.TestCase):
    def test_localized_editions_keep_valueless_reference_attributes(self):
        root = Path("project")
        page = root / "website/public/index.html"
        source = (
            '<html lang="en"><head></head><body>'
            '<a class="current" href>Current page</a>'
            '<video poster></video>'
            '<img src="chart.png" alt="Chart">'
            '</body></html>'
        )
        output = I18N.rewrite_edition_tags(
            root, page, source, {"code": "fr", "dir": "ltr"},
        )
        self.assertIn('<a class="current" href>Current page</a>', output)
        self.assertIn('<video poster></video>', output)
        self.assertIn('<img src="../chart.png" alt="Chart">', output)


    def test_localized_editions_fill_valueless_url_metadata(self):
        root = Path("project")
        page = root / "website/public/index.html"
        for suffix in ("", '=""'):
            with self.subTest(suffix=suffix):
                source = (
                    '<html lang="en"><head>'
                    f'<link rel="canonical" href{suffix}>'
                    f'<meta property="og:url" content{suffix}>'
                    '</head><body><a href="">Current page</a></body></html>'
                )
                output = I18N.rewrite_edition_tags(
                    root, page, source, {"code": "fr", "dir": "ltr"},
                )
                self.assertIn('<link rel="canonical" href="https://rea.tools/fr/">', output)
                self.assertIn('<meta property="og:url" content="https://rea.tools/fr/">', output)
                self.assertIn('<a href="">Current page</a>', output)


class WebsiteDuplicateAttributeChecks(unittest.TestCase):
    def test_duplicate_reference_attributes_use_the_first_authored_value(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory)
            (site / "present.png").touch()
            (site / "present.html").write_text(
                '<html lang="en"><head><title>Present</title>'
                '<meta name="robots" content="noindex"></head>'
                '<body><h1>Present</h1></body></html>',
                encoding="utf-8",
            )
            (site / "index.html").write_text(
                '<html lang="en"><head><title>Guide</title>'
                '<meta name="robots" content="noindex"></head>'
                '<body><h1>Guide</h1>'
                '<img src="missing.png" src="present.png">'
                '<a href="missing.html" href="present.html">Missing</a>'
                '<img src="present.png" src="also-missing.png">'
                '<img srcset="missing-first.png 1x" srcset="present.png 1x">'
                '<video poster="missing-poster.png" poster="present.png"></video>'
                '<object data="missing-object.svg" data="present.png"></object>'
                '<img src="" src="present.png">'
                '<object data data="present.png"></object>'
                '</body></html>',
                encoding="utf-8",
            )
            errors = [
                error for error in VERIFY.check_site(site)[3]
                if error.startswith("index.html:")
            ]
        self.assertEqual(errors, [
            "index.html: empty src on <img>",
            "index.html: empty data on <object>",
            "index.html: missing local target: missing.png",
            "index.html: missing local target: missing.html",
            "index.html: missing local target: missing-first.png",
            "index.html: missing local target: missing-poster.png",
            "index.html: missing local target: missing-object.svg",
        ])


class WebsiteTranslationNamespaceChecks(unittest.TestCase):
    def test_html_breakout_from_foreign_content_keeps_live_text_translatable(self):
        for namespace, content in (
            ("svg", '<svg><p>Live text</p><img alt="Live label"></svg>'),
            ("math", '<math><p>Live text</p><img alt="Live label"></math>'),
        ):
            source = f"<main>{content}</main>"
            messages = {("page:guide", "Live text"): "Texte en direct"}
            with self.subTest(namespace=namespace):
                self.assertEqual(
                    [(context, text) for context, text, *_ in I18N.prose_units(source, "guide")],
                    [("page:guide", "Live text")],
                )
                self.assertEqual(
                    [text for _, text, *_ in I18N.attribute_units(source, "guide")],
                    ["Live label"],
                )
                self.assertEqual(
                    I18N.render_prose(source, "guide", messages),
                    f"<main>{content.replace('Live text', 'Texte en direct')}</main>",
                )
                self.assertEqual(
                    I18N.render_attributes(
                        source, "guide", {("page:guide", "Live label"): "Étiquette visible"},
                    ),
                    f"<main>{content.replace('Live label', 'Étiquette visible')}</main>",
                )

    def test_text_and_entities_follow_the_active_parent_after_breakout(self):
        for content, expected in (
            ('<svg><img alt="Diagram">Live &amp; caption</svg>', ["Live & caption"]),
            ('<math><p>First paragraph</p>Live &amp; caption</math>', ["First paragraph", "Live & caption"]),
        ):
            source = f"<main>{content}</main>"
            messages = {("page:guide", text): text for text in expected}
            messages[("page:guide", "Live & caption")] = "Légende & texte"
            with self.subTest(content=content):
                document = I18N.Document(source)
                main = next(node for node in document.nodes if node.tag == "main")
                reference = source.index("&amp;")
                self.assertIn((reference, reference + len("&amp;")), main.children)
                self.assertEqual(
                    [text for _, text, *_ in I18N.prose_units(source, "guide")],
                    expected,
                )
                self.assertEqual(
                    I18N.render_prose(source, "guide", messages),
                    source.replace("Live &amp; caption", "Légende &amp; texte"),
                )

    def test_protected_foreign_content_stays_excluded_after_html_breakout(self):
        source = (
            '<main><svg><p>Live text</p><svg><text>Diagram label</text>'
            '<title>Icon title</title><foreignObject><p>Foreign HTML</p></foreignObject>'
            '</svg><p>After nested SVG</p></svg></main>'
        )
        self.assertEqual(
            [text for _, text, *_ in I18N.prose_units(source, "guide")],
            ["Live text", "After nested SVG"],
        )


if __name__ == "__main__":
    unittest.main()
