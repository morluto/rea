"""render/shot: instance expansion, theme variables, Pen's CSS mapping, the bundled demo, and offline shots."""
from __future__ import annotations

import html as htmllib
import importlib.util
import json
import re
import tempfile
import unittest
from html.parser import HTMLParser
from pathlib import Path

from penx.penio import parse_bytes
from penx.render import render
from penx.render import html as H
from penx.render import svgpath
from penx.render.tree import expand

from .helpers import VALID, doc_bytes, run_cli

HAS_PLAYWRIGHT = importlib.util.find_spec("playwright") is not None


def page(*nodes, **extra) -> dict:
    return {"version": "2.26", **extra, "children": [{"type": "page", "id": "p", "children": list(nodes)}]}


def rendered(doc: dict, **kw):
    ld = parse_bytes(doc_bytes(doc))
    return render(ld.doc, **kw)


def style_of(html: str, node_id: str) -> dict:
    m = re.search(rf'<\w+ data-pencil-id="{re.escape(node_id)}"[^>]*?style="([^"]*)"', html)
    if not m:
        raise AssertionError(f"no element for {node_id}")
    return dict(part.split(": ", 1) for part in htmllib.unescape(m.group(1)).split("; "))


def ids(n, out=None):
    out = [] if out is None else out
    out.append(n.id)
    for c in n.children:
        ids(c, out)
    return out


class Expansion(unittest.TestCase):
    COMPONENT = {"type": "frame", "id": "card", "reusable": True, "x": 0, "y": 0, "children": [
        {"type": "text", "id": "title", "content": "Title"},
        {"type": "ref", "id": "btn", "ref": "button"},
    ]}
    BUTTON = {"type": "frame", "id": "button", "reusable": True, "x": 0, "y": 100, "children": [
        {"type": "text", "id": "label", "content": "OK"}]}

    def instance(self, **ref):
        doc = page(self.BUTTON, self.COMPONENT, {"type": "ref", "id": "i1", "ref": "card", "x": 500, "y": 0, **ref})
        return expand(doc).pages[0].children[2], expand(doc).warnings

    def test_instance_copies_target_and_takes_ref_id_and_overrides(self):
        inst, warnings = self.instance(fill="#ff0000")
        self.assertEqual(ids(inst), ["i1", "title", "btn", "label"])
        self.assertEqual((inst.data["x"], inst.data["fill"], inst.data["type"]), (500, "#ff0000", "frame"))
        self.assertNotIn("reusable", inst.data)
        self.assertEqual(warnings, [])

    def test_override_paths_prefix_nested_instance_ids(self):
        inst, warnings = self.instance(descendants={"title": {"content": "New"}, "btn/label": {"content": "Go"},
                                                    "label": {"content": "wrong path"}})
        title, btn = inst.children
        self.assertEqual(title.data["content"], "New")
        self.assertEqual(btn.children[0].data["content"], "Go")
        self.assertEqual([w["code"] for w in warnings], ["ref.missing-descendant"])

    def test_replacement_and_children_override(self):
        inst, _ = self.instance(descendants={"title": {"type": "rectangle", "id": "box", "width": 4, "height": 4},
                                             "btn": {"children": [{"type": "text", "id": "t2", "content": "x"}]}})
        self.assertEqual(ids(inst), ["i1", "box", "btn", "t2"])

    def test_missing_target_and_cycle_are_broken_refs(self):
        doc = page({"type": "ref", "id": "r", "ref": "nope"},
                   {"type": "frame", "id": "a", "children": [{"type": "ref", "id": "ra", "ref": "a"}]})
        res = rendered(doc)
        reasons = [u["reason"].split(":")[0] for u in res.report["unresolved"]]
        self.assertEqual(sorted(reasons), ["ref.cycle", "ref.missing-target"])
        self.assertEqual(res.report["unresolvedNodes"], 2)


class Variables(unittest.TestCase):
    def test_theme_selects_last_matching_value_and_nodes_override_it(self):
        doc = page({"type": "frame", "id": "light", "width": 10, "height": 10, "fill": "$bg"},
                   {"type": "frame", "id": "dark", "theme": {"Mode": "Dark"}, "width": 10, "height": 10,
                    "children": [{"type": "frame", "id": "inner", "width": 5, "height": 5, "fill": "$bg"}]},
                   themes={"Mode": ["Light", "Dark"]},
                   variables={"bg": {"type": "color", "value": [{"value": "#ffffff"},
                                                                {"value": "#000000", "theme": {"Mode": "Dark"}}]}})
        html = rendered(doc).html
        self.assertEqual(style_of(html, "light")["background-color"], "#ffffff")
        self.assertEqual(style_of(html, "inner")["background-color"], "#000000")

    def test_unbound_variable_is_unresolved(self):
        res = rendered(page({"type": "frame", "id": "f", "fill": "$missing"}))
        self.assertEqual(res.report["unresolved"][0]["reason"], "variable.unbound: $missing")


class CssMapping(unittest.TestCase):
    def test_frame_defaults_to_horizontal_flex_and_fill_container(self):
        doc = page({"type": "frame", "id": "row", "width": 300, "gap": 8, "padding": [4, 12], "children": [
            {"type": "frame", "id": "grow", "width": "fill_container", "height": "fill_container"},
            {"type": "frame", "id": "fixed", "width": 40, "height": 20}]})
        html = rendered(doc).html
        row = style_of(html, "row")
        self.assertEqual((row["display"], row["flex-direction"], row["gap"], row["padding"]),
                         ("flex", "row", "8px", "4px 12px"))
        grow = style_of(html, "grow")
        self.assertEqual((grow["flex"], grow["height"]), ("1 1 0", "100%"))
        self.assertEqual(style_of(html, "fixed")["flex-shrink"], "0")
        # height omitted on a frame = fit_content; not fixed because a child is fixed-height
        self.assertEqual(row["height"], "fit-content")

    def test_fit_content_with_only_fill_children_uses_its_stored_size(self):
        doc = page({"type": "frame", "id": "f", "width": "fit_content(120)", "height": 50, "children": [
            {"type": "frame", "id": "c", "width": "fill_container", "height": 10}]})
        self.assertEqual(style_of(rendered(doc).html, "f")["width"], "120px")

    def test_text(self):
        doc = page({"type": "text", "id": "t", "content": "a  b\nc\n", "fontSize": 15, "lineHeight": 1.5,
                    "fontFamily": "Space Grotesk", "fontWeight": "600", "fill": "#123456"},
                   {"type": "text", "id": "w", "content": "wrap", "textGrowth": "fixed-width", "width": 80})
        html = rendered(doc).html
        t = style_of(html, "t")
        self.assertEqual((t["line-height"], t["font-weight"], t["white-space"], t["color"]),
                         ("23px", "600", "nowrap", "#123456"))
        self.assertEqual(t["font-family"], '"Space Grotesk", system-ui, sans-serif')
        self.assertIn("a&nbsp;&nbsp;b", html)
        self.assertIn("<br />", html)
        w = style_of(html, "w")
        self.assertEqual(w["width"], "80px")
        self.assertNotIn("white-space", w)

    def test_font_family_matches_pen_exporter(self):
        # Pen 2.0.0 editor bundle: P8n -> ast / zxn. CSS keywords and generic families
        # used as a document font name must be quoted so they remain literal names.
        samples = {"inherit": '"inherit"', "revert-layer": '"revert-layer"', "FangSong": '"FangSong"',
                   "emoji": '"emoji"', "math": '"math"', "ui-rounded": '"ui-rounded"',
                   "-apple-system": "-apple-system", "BlinkMacSystemFont": "BlinkMacSystemFont",
                   "Inter": "Inter", "Noto Serif KR": '"Noto Serif KR"'}
        for family, expected in samples.items():
            with self.subTest(family=family):
                doc = page({"type": "text", "id": "t", "content": "판단", "fontFamily": family})
                self.assertEqual(style_of(rendered(doc).html, "t")["font-family"],
                                 expected + ", system-ui, sans-serif")

    def test_stroke_alignment(self):
        doc = page({"type": "rectangle", "id": "in", "width": 10, "height": 10, "stroke": "#000000",
                    "strokeWidth": 2, "strokeAlignment": "inner"},
                   {"type": "rectangle", "id": "mid", "width": 10, "height": 10, "stroke": "#000000",
                    "strokeWidth": 2, "strokeAlignment": "center"},
                   {"type": "rectangle", "id": "side", "width": 10, "height": 10, "stroke": "#000000",
                    "strokeWidth": {"right": 1}, "strokeAlignment": "inner"})
        html = rendered(doc).html
        self.assertEqual(style_of(html, "in")["border"], "2px solid #000000")
        mid = style_of(html, "mid")
        self.assertEqual((mid["outline"], mid["outline-offset"]), ("2px solid #000000", "-1px"))
        self.assertEqual(style_of(html, "side")["border-width"], "0px 1px 0px 0px")

    def test_shadow_and_absolute_children(self):
        doc = page({"type": "frame", "id": "f", "layout": "none", "width": 100, "height": 100, "fill": "#ffffff",
                    "effect": {"type": "shadow", "offset": {"x": 0, "y": 4}, "blur": 24, "color": "#00000040"},
                    "children": [{"type": "rectangle", "id": "r", "x": 10, "y": 20, "width": 5, "height": 5}]})
        html = rendered(doc).html
        self.assertEqual(style_of(html, "f")["box-shadow"], "0px 4px 24px #00000040")
        r = style_of(html, "r")
        self.assertEqual((r["position"], r["left"], r["top"], r["z-index"]), ("absolute", "10px", "20px", "0"))

    def test_shadow_outlines_cost_linear_work_in_depth(self):
        def reads(depth, effect):
            node = {"type": "rectangle", "id": "leaf", "width": 4, "height": 4, "fill": "#000000"}
            for i in range(depth):
                node = {"type": "frame", "id": f"f{i}", "width": 100, "height": 100, "fill": "#ffffff",
                        "children": [node], **({"effect": effect} if effect else {})}
            calls = [0]
            size_of = H.Writer.size_of

            def counting(w, n):
                calls[0] += 1
                return size_of(w, n)
            H.Writer.size_of = counting
            try:
                rendered(page(node))
            finally:
                H.Writer.size_of = size_of
            return calls[0]
        shadow = {"type": "shadow", "shadowType": "outer", "offset": {"x": 0, "y": 2}, "blur": 4, "color": "#00000040"}
        self.assertLess(reads(80, shadow), 2.5 * reads(40, shadow))  # was about 4x: every frame walked its subtree
        self.assertLess(reads(40, None), reads(40, shadow))

    def test_shadow_outline_tests_children_against_rounded_corners(self):
        """Pen's `silhouetteIncludesBox`: a child corner outside the frame's rounded corner puts the children
        in the outline, so the drop shadow becomes a filter."""
        def frame(child, **kw):
            return page({"type": "frame", "id": "f", "layout": "none", "width": 100, "height": 100,
                         "fill": "#ffffff", "effect": {"type": "shadow", "offset": {"x": 0, "y": 4}, "blur": 24,
                                                       "color": "#00000040"},
                         "children": [{"type": "rectangle", "id": "r", "width": 100, "height": 20, **child}], **kw})

        corner = style_of(rendered(frame({"x": 0, "y": 0}, cornerRadius=8)).html, "f")
        self.assertEqual(corner["filter"], "drop-shadow(0px 4px 12px #00000040)")
        self.assertNotIn("box-shadow", corner)
        square = style_of(rendered(frame({"x": 0, "y": 0})).html, "f")
        self.assertEqual(square["box-shadow"], "0px 4px 24px #00000040")
        inset = style_of(rendered(frame({"x": 0, "y": 40}, cornerRadius=8)).html, "f")
        self.assertEqual(inset["box-shadow"], "0px 4px 24px #00000040")
        # a child laid out away from the corner by the layout pass is inside, whatever its stored position
        laid = rendered(frame({"x": 0, "y": 0}, cornerRadius=8),
                        boxes={"r": {"x": 0, "y": 40, "width": 100, "height": 20}}).html
        self.assertEqual(style_of(laid, "f")["box-shadow"], "0px 4px 24px #00000040")

    def test_transparent_fill_is_not_painted(self):
        doc = page({"type": "frame", "id": "f", "layout": "none", "width": 100, "height": 100, "fill": "#ffffff00",
                    "effect": {"type": "shadow", "offset": {"x": 0, "y": 4}, "blur": 24, "color": "#00000040"},
                    "children": [{"type": "rectangle", "id": "r", "x": 10, "y": 20, "width": 5, "height": 5}]})
        self.assertEqual(style_of(rendered(doc).html, "f")["filter"], "drop-shadow(0px 4px 12px #00000040)")

    def test_image_fill_without_url_is_written_like_pen(self):
        doc = page({"type": "frame", "id": "f", "width": 10, "height": 10,
                    "fill": {"type": "image", "url": "", "mode": "fill"}})
        res = rendered(doc)
        s = style_of(res.html, "f")
        self.assertEqual((s["background-image"], s["background-size"], s["background-position"]),
                         ("url('')", "cover", "center"))
        self.assertEqual(res.report["unresolvedNodes"], 0)

    def test_sizes_come_from_the_layout_pass(self):
        """A slightly rotated fill_container child leaves the flow (transform wrapper) and takes its laid-out
        width, as Pen's `po` reads the resolved size."""
        doc = page({"type": "frame", "id": "row", "layout": "horizontal", "width": 200, "height": 40, "children": [
            {"type": "frame", "id": "c", "width": "fill_container", "height": 20, "rotation": 0.015}]})
        html = rendered(doc, boxes={"c": {"x": 0, "y": 0, "width": 152, "height": 20}}).html
        self.assertEqual(style_of(html, "c")["width"], "152px")

    def test_linear_gradient_matches_pen_formula(self):
        f = {"type": "linear", "stops": [{"color": "#000000", "position": 0}, {"color": "#ffffff", "position": 1}],
             "opacityPercent": 100.0, "center": [0.5, 0.5], "rotation": 0.0, "size": [1.0, 1.0]}
        self.assertEqual(H.linear_css(f, 100, 50), "linear-gradient(0deg, #000000 0%, #ffffff 100%)")
        f["rotation"] = 90.0
        self.assertEqual(H.linear_css(f, 100, 100), "linear-gradient(-90deg, #000000 0%, #ffffff 100%)")
        f["opacityPercent"] = 50.0
        self.assertTrue(H.linear_css(f, 100, 100).endswith("#ffffff80 100%)"))

    def test_icons_use_pens_codepoint_table(self):
        doc = page({"type": "icon", "id": "i", "icon": "heart", "library": "lucide", "width": 24, "height": 24},
                   {"type": "icon", "id": "x", "icon": "not-an-icon", "library": "lucide", "width": 24, "height": 24})
        res = rendered(doc)
        cp = H.ICONS["sets"]["Lucide"]["heart"]
        self.assertIn(chr(cp), res.html)
        self.assertEqual([u["id"] for u in res.report["unresolved"]], ["x"])

    def test_path_geometry_is_fitted_to_the_node_box(self):
        self.assertEqual(svgpath.bounds("M10 10 C 10 0 30 0 30 10 Z"), (10, 2.5, 30, 10))
        self.assertEqual(svgpath.bounds("M0 0h4v2h-4z"), (0, 0, 4, 2))
        html = rendered(page({"type": "path", "id": "p", "geometry": "M10 10L30 30", "width": 10, "height": 10,
                              "fill": "#000000"})).html
        self.assertIn('transform="matrix(0.5 0 0 0.5 -5 -5)"', html)

    def test_svg_paint_values_are_escaped(self):
        html = rendered(page({"type": "path", "id": "p", "geometry": "M0 0L4 4", "width": 4, "height": 4,
                              "fill": '#000000" onload="x', "stroke": "#111111", "strokeWidth": 1})).html
        self.assertNotIn('onload="x"', html)
        self.assertIn("&quot; onload=&quot;x", html)

    def test_numbers_after_close_path_are_rejected(self):
        with self.assertRaises(svgpath.PathError):
            svgpath.bounds("M0 0Z1 1")

    def test_styled_runs_are_drawn_as_their_text(self):
        res = rendered(page({"type": "text", "id": "t", "content": [{"content": "Hello "},
                                                                     {"content": "world", "fontWeight": "700"}]}))
        self.assertIn("<span>Hello </span>", res.html)
        self.assertIn('<span style="font-weight: 700">world</span>', res.html)
        self.assertEqual(res.report["approximations"], [])

    def test_notes_and_disabled_nodes_are_not_drawn(self):
        res = rendered(page({"type": "note", "id": "n", "content": "hi"},
                            {"type": "frame", "id": "off", "enabled": False, "fill": "$missing"}))
        self.assertNotIn('data-pencil-id="n"', res.html)
        self.assertNotIn('data-pencil-id="off"', res.html)
        self.assertEqual((res.report["unresolvedNodes"], len(res.report["dropped"])), (0, 1))

    def test_blend_modes_match_pen_map(self):
        self.assertEqual((H.blend("linearDodge"), H.blend("light")), ("plus-lighter", "lighten"))

    def test_rotated_radial_gradient_embeds_svg_without_approximation(self):
        res = rendered(page({"type": "rectangle", "id": "r", "width": 100, "height": 50,
                             "fill": {"type": "gradient", "gradientType": "radial", "rotation": 30,
                                      "colors": [{"color": "#ff000000", "position": 0},
                                                 {"color": "#0000ff", "position": 1}]}}))
        st = style_of(res.html, "r")
        self.assertTrue(st["background-image"].startswith('url("data:image/svg+xml,'), st["background-image"])
        self.assertEqual(res.report["approximations"], [])

    def test_text_backdrop_filter_masks_text_and_wraps_shadow(self):
        res = rendered(page({"type": "text", "id": "t", "content": "Hi", "fill": "#111111",
                             "effect": [{"type": "background_blur", "radius": 8},
                                        {"type": "shadow", "offset": {"x": 0, "y": 2}, "blur": 4, "color": "#00000040"}]}))
        st = style_of(res.html, "t")
        self.assertEqual(st["mask-clip"], "text")
        self.assertIn("backdrop-filter: blur(4px)", res.html)
        self.assertIn("filter: drop-shadow(0px 2px 2px #00000040)", res.html)
        self.assertNotIn("filter", st)

    def test_rotated_group_offsets_through_transform_point(self):
        doc = page({"type": "frame", "id": "p", "layout": "none", "width": 200, "height": 200, "children": [
            {"type": "group", "id": "g", "x": 100, "y": 100, "rotation": 90, "children": [
                {"type": "rectangle", "id": "r", "x": 10, "y": 20, "width": 30, "height": 40}]}]})
        g = style_of(rendered(doc).html, "g")
        # 90 deg CCW rotation in Pen = -90 deg in math: transform_point(10, 20) = (20, -10)
        self.assertEqual((g["left"], g["top"]), ("120px", "90px"))

    def test_rounded_polygon_and_cubic_ellipse_paths(self):
        poly = H.polygon_path({"polygonCount": 4, "cornerRadius": [8, 8, 8, 8]}, 100, 100)
        self.assertIn("C", poly)
        ring = H.ellipse_path({"innerRadius": 50}, 100, 100)
        self.assertIn("C", ring)
        self.assertEqual(ring.count("Z"), 2)

    def test_frame_overflowing_child_uses_box_with_children_shadow(self):
        doc = page({"type": "frame", "id": "f", "layout": "none", "width": 100, "height": 100, "fill": "#ffffff",
                    "clip": False,
                    "effect": {"type": "shadow", "offset": {"x": 0, "y": 4}, "blur": 8, "color": "#00000040"},
                    "children": [{"type": "rectangle", "id": "c", "x": 80, "y": 0, "width": 40, "height": 20}]})
        f = style_of(rendered(doc).html, "f")
        self.assertIn("drop-shadow(0px 4px 4px #00000040)", f["filter"])

    def test_boxes_sizes_fill_container_svg_and_document_fonts_emit_font_face(self):
        doc = page({"type": "frame", "id": "wrap", "width": 120, "height": 40, "children": [
            {"type": "line", "id": "ln", "width": "fill_container", "height": 2, "stroke": "#111111", "strokeWidth": 1},
            {"type": "text", "id": "tx", "content": "Hi", "fontFamily": "CustomSans"}]},
            fonts=[{"name": "CustomSans", "url": "fonts/custom.woff2", "weight": 500}])
        res = rendered(doc, base=Path("."), boxes={"ln": {"width": 120.0, "height": 2.0}})
        self.assertIn('viewBox="0 0 120 2"', res.html)
        self.assertIn('fill="#111111"', res.html)
        self.assertIn("@font-face", res.html)
        self.assertIn("font-family: CustomSans;", res.html)
        self.assertIn("font-weight: 500;", res.html)

    def test_font_names_and_urls_cannot_end_the_style_element(self):
        evil = "x</style><script>document.title=1</script><style>"
        doc = page({"type": "text", "id": "tx", "content": "Hi", "fontFamily": evil},
                   fonts=[{"name": evil, "url": "a</style>.woff2"}])
        out = rendered(doc, base=Path(".")).html
        scripts = []

        class Tags(HTMLParser):
            def handle_data(self, data):
                if self.lasttag == "script":
                    scripts.append(data)
        Tags().feed(out)
        self.assertFalse([s for s in scripts if "document.title" in s])
        self.assertEqual(out.lower().count("</style"), 1)
        self.assertIn('font-family: "x<\\/style><script>document.title=1<\\/script><style>";', out)

    def test_font_dir_registers_only_the_family_itself(self):
        from penx.render import _font_faces
        with tempfile.TemporaryDirectory() as d:
            for name in ("Inter-Regular.woff2", "Inter-BoldItalic.woff2", "InterTight-Regular.woff2",
                         "Inter-VariableFont_opsz,wght.ttf", "Inter-Italic-VariableFont_GRAD,opsz,wght.ttf",
                         "InterTight-VariableFont_wght.ttf"):
                (Path(d) / name).write_bytes(b"")
            css, found = _font_faces({"Inter"}, Path(d))
        self.assertIn("Inter-Regular.woff2", css)
        self.assertIn("Inter-BoldItalic.woff2", css)
        self.assertIn("Inter-VariableFont_opsz%2Cwght.ttf'); font-weight: 100 950; font-style: normal", css)
        self.assertIn("Inter-Italic-VariableFont_GRAD%2Copsz%2Cwght.ttf'); font-weight: 100 950; font-style: italic",
                      css)
        self.assertNotIn("InterTight", css)
        self.assertTrue(found["Inter"].endswith("Inter-BoldItalic.woff2"))  # first file by name


class Documents(unittest.TestCase):
    def test_fixture_renders_without_unresolved_nodes(self):
        code, out, _ = run_cli("render", "--json", "-o", Path(tempfile.mkdtemp()) / "v.html", VALID)
        report = json.loads(out)
        self.assertEqual((code, report["unresolvedNodes"]), (0, 0))
        self.assertGreater(report["elements"], 3)

    def test_bundled_demo_has_no_unresolved_nodes(self):
        try:
            from .conformance import corpus  # noqa: PLC0415
            docs = corpus.bundled()
        except (FileNotFoundError, OSError) as exc:
            self.skipTest(f"Pen snapshot not available: {exc}")
        name = next(n for n in docs if n.endswith("pencil-demo.pen"))
        res = rendered(docs[name])
        self.assertEqual(res.report["unresolvedNodes"], 0, res.report["unresolved"][:5])
        self.assertGreater(res.report["elements"], 2000)

    def test_missing_page_or_node_exits_2(self):
        self.assertEqual(run_cli("render", "--node", "nope", "-o", Path(tempfile.mkdtemp()) / "x.html", VALID)[0], 2)
        self.assertEqual(run_cli("render", "--page", "nope", "-o", Path(tempfile.mkdtemp()) / "x.html", VALID)[0], 2)


@unittest.skipUnless(HAS_PLAYWRIGHT, "playwright is not installed for this Python")
class Shots(unittest.TestCase):
    def test_fit_width_has_no_horizontal_scroll_and_none_does(self):
        with tempfile.TemporaryDirectory() as d:
            code, out, err = run_cli("shot", "--json", "-o", d, VALID)
            report = json.loads(out)
            self.assertEqual(code, 0, err)
            self.assertEqual([s["width"] for s in report["shots"]], [375, 768, 1280])
            self.assertFalse(any(s["horizontalScroll"] for s in report["shots"]))
            self.assertTrue(all(Path(s["path"]).is_file() for s in report["shots"]))
            code, out, _ = run_cli("shot", "--json", "--fit", "none", "--widths", "200", "-o", d, VALID)
            self.assertEqual((code, json.loads(out)["shots"][0]["horizontalScroll"]), (1, True))

    def test_network_requests_are_blocked(self):
        doc = page({"type": "frame", "id": "f", "width": 10, "height": 10,
                    "fill": {"type": "image", "url": "https://example.invalid/a.png"}})
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "net.pen"
            src.write_bytes(doc_bytes(doc))
            code, out, _ = run_cli("shot", "--json", "--widths", "375", "-o", d, src)
            self.assertEqual(json.loads(out)["blocked"], ["https://example.invalid/a.png"])


if __name__ == "__main__":
    unittest.main()


class NetworkShares(unittest.TestCase):
    """A document's URL never makes penx open a network share: on Windows that is an SMB connection with
    Windows authentication, before any browser rule applies."""
    SHARES = ["file:////attacker.example/share/a.png", "file://attacker.example/share/a.png",
              "//attacker.example/share/a.png", r"\\attacker.example\share\a.png"]

    def test_the_rule(self):
        from penx.paths import network_file_url, network_path
        from penx.render.png import offline_only
        from penx.tools.browser import is_local

        for url in self.SHARES[:2]:
            self.assertTrue(network_file_url(url), url)
            self.assertFalse(offline_only(url), url)
            self.assertFalse(is_local(url), url)
        for url in ("file:///C:/docs/a.png", "file://localhost/C:/docs/a.png", "file:///home/me/a.png"):
            self.assertFalse(network_file_url(url), url)
            self.assertTrue(offline_only(url) and is_local(url), url)
        self.assertTrue(all(network_path(p) for p in self.SHARES[2:]))
        self.assertFalse(network_path("images/a.png"))

    def test_embedded_preview_reads_no_share(self):
        from unittest import mock

        with tempfile.TemporaryDirectory() as d, mock.patch.object(H, "data_uri", wraps=H.data_uri) as read:
            w = H.Writer(Path(d), asset_mode="embed")
            for url in self.SHARES:
                self.assertEqual(w.asset_url(url), url)
            read.assert_not_called()
            Path(d, "a.png").write_bytes(b"png")
            self.assertTrue(w.asset_url("a.png").startswith("data:image/png;base64,"))
