"""Acceptance 1: validate finds the five kinds of corruption, and only them."""
from __future__ import annotations

import json
import unittest

from penx import check
from penx.penio import load, parse_bytes

from .helpers import CORRUPT, VALID, codes, find, issues_of, valid_doc


class FixtureTests(unittest.TestCase):
    def test_valid_fixture_is_clean(self):
        issues, _ = check.run(load(VALID))
        self.assertEqual([i.as_dict() for i in issues], [])

    def assert_only_error(self, name, code, path):
        issues, _ = check.run(load(CORRUPT / f"{name}.pen"))
        errors = [i for i in issues if i.severity == "error"]
        self.assertEqual([(i.code, i.path) for i in errors], [(code, path)], [i.as_dict() for i in issues])
        self.assertEqual(codes(issues, "warning"), [])

    def test_type_mismatch(self):
        self.assert_only_error("type-mismatch", "schema.invalid", "/children/0/children/0/children/0/fontSize")

    def test_ref_cycle(self):
        self.assert_only_error("ref-cycle", "ref.cycle", "/children/0/children/0/children/2/ref")

    def test_unbound_variable(self):
        self.assert_only_error("unbound-variable", "variable.unbound", "/children/0/children/1/children/2/fill")

    def test_duplicate_id(self):
        self.assert_only_error("duplicate-id", "id.duplicate", "/children/0/children/1/children/3")

    def test_coordinate_range(self):
        # Pen's schema has no numeric range, so penx warns instead of failing.
        issues, _ = check.run(load(CORRUPT / "coordinate-range.pen"))
        self.assertEqual([(i.code, i.severity, i.path) for i in issues],
                         [("range.coordinate", "warning", "/children/0/children/2/x")])


class TypeTests(unittest.TestCase):
    def test_unknown_property_is_a_warning(self):
        d = valid_doc()
        find(d, "dot")["sparkle"] = True
        issues = issues_of(d)
        self.assertEqual(codes(issues), ["schema.unexpected-property"])
        self.assertEqual(issues[0].severity, "warning")

    def test_file_token_never_appears_in_messages(self):
        secret = "tok-SECRET-123"
        d = {"fileToken": secret, "children": []}  # no version: the message names the whole document
        d2 = valid_doc()
        d2["fileToken"] = {"value": secret}
        for doc in (d, d2):
            issues = issues_of(doc)
            self.assertTrue(issues)
            self.assertFalse([i.as_dict() for i in issues if secret in json.dumps(i.as_dict())])

    def test_missing_required_property(self):
        d = valid_doc()
        del find(d, "ok")["ref"]
        self.assertIn("schema.invalid", codes(issues_of(d), "error"))


class CycleTests(unittest.TestCase):
    def test_ref_to_own_ancestor(self):
        d = valid_doc()
        find(d, "button")["children"].append({"type": "ref", "id": "self", "ref": "button"})
        self.assertEqual(codes(issues_of(d), "error"), ["ref.cycle"])

    def test_cycle_through_replacement_node(self):
        d = valid_doc()
        find(d, "ok")["descendants"]["icon"] = {"type": "ref", "id": "inner", "ref": "button"}
        find(d, "button")["children"].append({"type": "ref", "id": "loop", "ref": "ok"})
        self.assertIn("ref.cycle", codes(issues_of(d), "error"))

    def test_shared_component_is_not_a_cycle(self):
        d = valid_doc()
        find(d, "screen")["children"].append({"type": "ref", "id": "third", "ref": "button"})
        self.assertEqual(codes(issues_of(d)), [])

    def test_ref_chain_is_not_a_cycle(self):
        d = valid_doc()
        d["children"][0]["children"].append({"type": "ref", "id": "primary", "ref": "ok", "reusable": True,
                                             "x": 0, "y": 300})
        d["children"][0]["children"].append({"type": "ref", "id": "use", "ref": "primary", "x": 0, "y": 400,
                                             "descendants": {"label": {"content": "Go"}}})
        self.assertEqual(codes(issues_of(d)), [])


class BindingTests(unittest.TestCase):
    def test_text_content_is_literal(self):
        d = valid_doc()
        find(d, "label")["content"] = "$notAVariable"
        self.assertEqual(codes(issues_of(d)), [])

    def test_imported_alias_is_not_checked(self):
        d = valid_doc()
        d["imports"] = {"lib": "pencil:lib"}
        find(d, "divider")["fill"] = "$lib:border"
        self.assertEqual(codes(issues_of(d)), [])

    def test_unknown_alias_is_unbound(self):
        d = valid_doc()
        find(d, "divider")["fill"] = "$lib:border"
        self.assertEqual(codes(issues_of(d), "error"), ["variable.unbound"])

    def test_binding_inside_override(self):
        d = valid_doc()
        find(d, "ok")["descendants"]["label"]["fill"] = "$nope"
        self.assertEqual(codes(issues_of(d), "error"), ["variable.unbound"])

    def test_binding_inside_replacement_node(self):
        d = valid_doc()
        find(d, "ok")["descendants"]["icon"] = {"type": "rectangle", "id": "r", "fill": "$nope"}
        issues = issues_of(d)
        self.assertEqual(codes(issues, "error"), ["variable.unbound"])
        self.assertEqual(issues[0].path, "/children/0/children/1/children/0/descendants/icon/fill")

    def test_override_text_content_is_literal(self):
        d = valid_doc()
        find(d, "ok")["descendants"]["label"]["content"] = "$5"
        self.assertEqual(codes(issues_of(d)), [])


class IdentityTests(unittest.TestCase):
    def test_page_id_clash_is_reported_after_nodes(self):
        d = valid_doc()
        d["children"].append({"type": "page", "id": "button", "children": []})
        issues = [i for i in issues_of(d) if i.code == "id.duplicate"]
        self.assertEqual([i.path for i in issues], ["/children/1"])

    def test_missing_id_is_a_warning(self):
        d = valid_doc()
        del find(d, "dot")["id"]
        self.assertIn("id.missing", codes(issues_of(d), "warning"))


class ReferenceTests(unittest.TestCase):
    def test_missing_target(self):
        d = valid_doc()
        find(d, "ok")["ref"] = "gone"
        self.assertEqual(codes(issues_of(d), "error"), ["ref.missing-target"])

    def test_missing_override_path(self):
        d = valid_doc()
        find(d, "ok")["descendants"]["nowhere"] = {"opacity": 0.5}
        self.assertEqual(codes(issues_of(d)), ["ref.missing-descendant"])

    def test_override_path_through_ref_target_chain(self):
        d = valid_doc()
        d["children"][0]["children"].append({"type": "ref", "id": "primary", "ref": "button", "reusable": True,
                                             "x": 0, "y": 300})
        d["children"][0]["children"].append({"type": "ref", "id": "use", "ref": "primary", "x": 0, "y": 400,
                                             "descendants": {"label": {"content": "Go"}}})
        self.assertEqual(codes(issues_of(d)), [])


class CoordinateTests(unittest.TestCase):
    def test_limit_is_adjustable(self):
        d = valid_doc()
        find(d, "memo")["x"] = 5000
        self.assertEqual(codes(issues_of(d, max_coord=1000)), ["range.coordinate"])
        self.assertEqual(codes(issues_of(d)), [])

    def test_overflowing_number_is_reported(self):
        d = valid_doc()
        find(d, "memo")["x"] = "__X__"
        text = json.dumps(d).replace('"__X__"', "1e400")  # JSON.parse gives Infinity
        issues, _ = check.run(parse_bytes(text.encode()))
        self.assertIn("range.coordinate", codes(issues, "warning"))

    def test_page_coordinates_are_not_checked(self):
        d = valid_doc()
        d["children"][0]["x"] = 1e9
        self.assertNotIn("range.coordinate", codes(issues_of(d)))


class StructureTests(unittest.TestCase):
    def test_node_outside_page(self):
        d = valid_doc()
        d["children"].append({"type": "rectangle", "id": "stray", "width": 1, "height": 1})
        # Pen's validator rejects it (pages only at the top) and its loader moves it into the first page.
        self.assertEqual(sorted(set(codes(issues_of(d)))), ["schema.invalid", "schema.unexpected-property",
                                                            "structure.outside-page"])

    def test_empty_document(self):
        self.assertEqual(codes(issues_of({"version": "2.26", "children": []})), ["structure.no-page"])


if __name__ == "__main__":
    unittest.main()
