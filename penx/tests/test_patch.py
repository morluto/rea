"""Patches: the operation format, diff, and their round trip."""
from __future__ import annotations

import unittest

from penx import patch

from .helpers import valid_doc


class PointerTests(unittest.TestCase):
    def test_escapes(self):
        self.assertEqual(patch.parse_pointer("/descendants/a~1b/x~0y"), ["descendants", "a/b", "x~y"])
        self.assertEqual(patch.format_pointer(["descendants", "a/b", "x~y"]), "/descendants/a~1b/x~0y")

    def test_relative_path_is_rejected(self):
        with self.assertRaises(patch.PatchError):
            patch.apply({}, [{"op": "set", "path": "name", "value": 1}])


class ApplyTests(unittest.TestCase):
    def test_set_insert_remove(self):
        d = {"version": "2.26", "children": [{"id": "a"}, {"id": "c"}]}
        out = patch.apply(d, [
            {"op": "set", "path": "/children/0/name", "value": "A"},
            {"op": "insert", "path": "/children/1", "value": {"id": "b"}},
            {"op": "insert", "path": "/children/-", "value": {"id": "d"}},
            {"op": "remove", "path": "/children/2"},
        ])
        self.assertEqual(out["children"], [{"id": "a", "name": "A"}, {"id": "b"}, {"id": "d"}])
        self.assertEqual(d["children"], [{"id": "a"}, {"id": "c"}])  # input untouched

    def test_errors_name_the_operation(self):
        cases = [
            ({"op": "remove", "path": "/missing"}, "does not exist"),
            ({"op": "insert", "path": "/version", "value": 1}, "needs an array"),
            ({"op": "set", "path": "/children/5", "value": 1}, "out of range"),
            ({"op": "set", "path": "/children/01", "value": 1}, "not an array index"),
            ({"op": "move", "path": "/a"}, "op must be"),
            ({"op": "set", "path": "/a"}, "needs a value"),
            ({"op": "remove", "path": "/a", "value": 1}, "takes no value"),
            ({"op": "set", "path": "", "value": {}}, "whole document"),
        ]
        for op, text in cases:
            with self.subTest(op=op):
                with self.assertRaises(patch.PatchError) as cm:
                    patch.apply({"version": "2.26", "children": []}, [{"op": "set", "path": "/x", "value": 0}, op])
                self.assertIn("operation 1", str(cm.exception))
                self.assertIn(text, str(cm.exception))

    def test_patch_must_be_a_list(self):
        with self.assertRaises(patch.PatchError):
            patch.apply({}, {"op": "set"})


class DiffTests(unittest.TestCase):
    def test_same_document_gives_empty_patch(self):
        self.assertEqual(patch.diff(valid_doc(), valid_doc()), [])

    def test_round_trip(self):
        a = valid_doc()
        b = valid_doc()
        page = b["children"][0]["children"]
        page[1]["children"].insert(1, {"type": "ellipse", "id": "new", "width": 1, "height": 1})
        del page[2]
        page[0]["name"] = "Primary"
        b["variables"]["radius"]["value"] = 12
        b["fonts"] = []
        ops = patch.diff(a, b)
        self.assertTrue(patch.same(patch.apply(a, ops), b))
        self.assertEqual({o["op"] for o in ops}, {"set", "insert", "remove"})

    def test_types_are_not_conflated(self):
        self.assertFalse(patch.same(True, 1))
        self.assertFalse(patch.same(0, None))
        self.assertTrue(patch.same(1, 1.0))
        self.assertEqual(patch.diff({"a": True}, {"a": 1}), [{"op": "set", "path": "/a", "value": 1}])

    def test_keys_with_slashes(self):
        a = {"d": {"x/y": {"fill": "#000"}}}
        b = {"d": {"x/y": {"fill": "#fff"}}}
        ops = patch.diff(a, b)
        self.assertEqual(ops, [{"op": "set", "path": "/d/x~1y/fill", "value": "#fff"}])
        self.assertEqual(patch.apply(a, ops), b)


if __name__ == "__main__":
    unittest.main()
