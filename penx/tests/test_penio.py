"""Loading: the open path Pen follows, and the layout facts a later save needs."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from penx.penio import PenLoadError, load, parse_bytes

from .helpers import VALID

MINIMAL = {"version": "2.26", "children": [{"type": "page", "id": "p", "children": []}]}


def codes(ld):
    return [i.code for i in ld.issues]


class ParseTests(unittest.TestCase):
    def test_layout_of_fixture(self):
        ld = load(VALID)
        self.assertEqual((ld.bom, ld.newline, ld.indent, ld.final_newline), (False, "\n", "  ", True))
        self.assertEqual(ld.migrated_through, [])
        self.assertEqual(codes(ld), [])

    def test_bom_and_crlf(self):
        raw = b"\xef\xbb\xbf" + json.dumps(MINIMAL, indent="\t").replace("\n", "\r\n").encode()
        ld = parse_bytes(raw)
        self.assertEqual((ld.bom, ld.newline, ld.indent, ld.final_newline), (True, "\r\n", "\t", False))
        self.assertEqual(ld.doc, MINIMAL)

    def test_comments_are_accepted(self):
        raw = b'{\n  // note\n  "version": "2.26", /* block */ "children": []\n}'
        ld = parse_bytes(raw)
        self.assertEqual(codes(ld), ["json.comments"])
        self.assertEqual(ld.doc["children"], [])

    def test_slashes_inside_strings_are_not_comments(self):
        raw = b'{"version": "2.26", "children": [], "imports": {"a": "http://x/*y*/"}}'
        ld = parse_bytes(raw)
        self.assertEqual(codes(ld), [])
        self.assertEqual(ld.doc["imports"]["a"], "http://x/*y*/")

    def test_empty_file_opens_as_empty_document(self):
        ld = parse_bytes(b"  \n")
        self.assertEqual(ld.doc, {"version": "2.26", "children": []})
        self.assertEqual(codes(ld), ["json.empty"])

    def test_duplicate_key_last_wins(self):
        ld = parse_bytes(b'{"version": "2.26", "children": [], "children": [{"type": "page", "id": "p"}]}')
        self.assertEqual(codes(ld), ["json.duplicate-key"])
        self.assertEqual(len(ld.doc["children"]), 1)

    def test_invalid_utf8_is_replaced(self):
        ld = parse_bytes(b'{"version": "2.26", "children": [], "x": "\xff"}')
        self.assertEqual(codes(ld), ["json.invalid-utf8"])
        self.assertEqual(ld.doc["x"], "�")

    def test_nan_is_not_json(self):
        with self.assertRaises(PenLoadError) as cm:
            parse_bytes(b'{"version": "2.26", "children": [], "x": NaN}')
        self.assertEqual(cm.exception.issue.code, "json.parse")

    def test_broken_json_reports_position(self):
        with self.assertRaises(PenLoadError) as cm:
            parse_bytes(b'{"version": "2.26",\n "children": [}')
        self.assertIn("line 2", cm.exception.issue.message)

    def test_top_level_must_be_object(self):
        with self.assertRaises(PenLoadError) as cm:
            parse_bytes(b"[]")
        self.assertEqual(cm.exception.issue.code, "json.not-object")

    def test_missing_file(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(PenLoadError) as cm:
                load(Path(d) / "absent.pen")
        self.assertEqual(cm.exception.issue.code, "file.read")


class VersionTests(unittest.TestCase):
    def test_old_document_is_migrated_in_memory(self):
        raw = b'{"version": "2.22", "children": []}'
        ld = parse_bytes(raw)
        self.assertEqual(ld.source_version, "2.22")
        self.assertEqual(ld.migrated_through, ["2.23", "2.24", "2.25", "2.26"])
        self.assertEqual(ld.doc["version"], "2.26")
        self.assertEqual(ld.original, {"version": "2.22", "children": []})
        self.assertEqual(ld.raw, raw)
        self.assertEqual(codes(ld), ["version.migrated"])

    def test_unknown_version_is_refused(self):
        ld = parse_bytes(b'{"version": "9.9", "children": []}')
        self.assertEqual(codes(ld), ["version.unsupported"])

    def test_1_0_migrates_to_current(self):
        ld = parse_bytes(b'{"version": "1.0", "children": []}')
        self.assertEqual(ld.doc["version"], "2.26")
        self.assertEqual(codes(ld), ["version.migrated"])
        self.assertEqual(ld.migrated_through[0], "2.0")
        self.assertEqual(ld.migrated_through[-1], "2.26")

    def test_below_1_0_says_so(self):
        ld = parse_bytes(b'{"version": "0.9", "children": []}')
        self.assertEqual(codes(ld), ["version.unsupported"])
        self.assertIn("1.0 미만 미지원", ld.issues[0].message)

    def test_page_name_comes_from_pen_message(self):
        from penx.migrate import PAGE_NAME_MESSAGE, page_name
        ld = parse_bytes(b'{"version": "2.25", "children": []}')
        self.assertEqual(PAGE_NAME_MESSAGE["id"], "pages.defaultName")
        self.assertEqual(ld.doc["children"][0]["name"], page_name(1))
        self.assertEqual(page_name(1), "Page 1")

    def test_2_9_imports_are_uri_encoded_per_segment(self):
        ld = parse_bytes('{"version": "2.9", "children": [], "imports": {"a": "my lib/é (1).pen", '
                         '"b": "pencil:x y"}}'.encode())
        self.assertEqual(ld.doc["imports"], {"a": "my%20lib/%C3%A9%20(1).pen", "b": "pencil:x y"})

    def test_migration_that_throws_in_pen(self):
        with self.assertRaises(PenLoadError) as cm:
            parse_bytes(b'{"version": "2.22", "children": [{"type": "frame", "id": "a", "children": 5}]}')
        self.assertEqual(cm.exception.issue.code, "version.migration-failed")


class FontTests(unittest.TestCase):
    """The file's flat `fonts` records and the grouped form Pen's code writer reads (H8n / $8n)."""

    FILE = [{"name": "Brand", "url": "fonts/brand-italic.woff2", "style": "italic", "weight": 700},
            {"name": "Brand", "url": "fonts/brand.woff2"},
            {"name": "Var", "url": "fonts/var.woff2", "weight": [100, 900],
             "axes": [{"tag": "wght", "start": 100, "end": 900}]},
            {"name": "Bad", "url": 5}]

    def test_grouped_by_family(self):
        from penx.fonts import grouped
        self.assertEqual(grouped(self.FILE), [
            {"name": "Brand", "styles": [{"url": "fonts/brand-italic.woff2", "weight": 700, "italic": True},
                                         {"url": "fonts/brand.woff2", "weight": 400, "italic": False}]},
            {"name": "Var", "styles": [{"url": "fonts/var.woff2", "weight": 100, "italic": False,
                                        "axes": [{"tag": "wght", "start": 100, "end": 900}]}]}])

    def test_flat_round_trip(self):
        from penx.fonts import flat, grouped
        self.assertEqual(flat(grouped(self.FILE)), self.FILE[:3])

    def test_code_export_finds_the_documents_fonts(self):
        from penx.export import font_face_css, font_usages
        from penx.fonts import grouped
        usages = font_usages([("Brand", "700", "italic")], grouped(self.FILE), [])
        self.assertEqual([(u["isCustomFont"], u["styleIndex"]) for u in usages], [(True, 0)])
        css = font_face_css(usages, lambda url: url)
        self.assertIn('src: url("fonts/brand-italic.woff2")', css)
        self.assertIn("font-style: italic;", css)


if __name__ == "__main__":
    unittest.main()
