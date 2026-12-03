"""M1 Document Model tests: 1.0 migration, unknown-prop preservation, repair, imports, variants/slots, conflicts & recovery."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path

from penx import check, patch, repair
from penx.penio import load, parse_bytes, serialize
from penx.render import render
from penx.session import ConflictError, DocumentSession, RecoveryStore

from .helpers import run_cli


class Migration10Tests(unittest.TestCase):
    def test_v1_document_migrates_all_node_types_and_round_trips(self):
        v1 = {
            "version": "1.0",
            "children": [
                {
                    "type": "frame", "id": "f1",
                    "properties": {
                        "x": 10, "y": 20, "width": 300, "height": 200,
                        "fillColor": "rgba(255, 128, 0, 0.5)",
                        "strokeColor": "#112233", "strokeWidth": 2, "strokeAlignment": 1, "lineCap": "round",
                        "frameMaskDisabled": False, "blurFilter": 4,
                        "dropShadowFilter": {"enabled": True, "color": "#000000", "alpha": 0.5,
                                             "offset": {"x": 2, "y": 4}, "blur": 8},
                    },
                    "children": [
                        {"type": "text", "id": "t1", "properties": {
                            "x": 8, "y": 8, "textContent": "Hello v1", "fontSize": 18,
                            "fontWeight": 700, "textAlignVertical": "center", "textGrowth": "fixed-width",
                            "width": 200, "fillColor": "#ffffff",
                        }},
                        {"type": "sticky_note", "id": "n1", "properties": {
                            "x": 10, "y": 40, "width": 100, "height": 80, "textContent": "Note", "fillColor": "#FEE484",
                        }},
                        {"type": "icon_font", "id": "ic1", "properties": {
                            "x": 20, "y": 120, "width": 24, "height": 24, "iconFontName": "home",
                            "iconFontFamily": "lucide",
                        }},
                        {"type": "path", "id": "p1", "properties": {
                            "x": 60, "y": 120, "width": 20, "height": 20, "pathData": "M0 0L20 20",
                        }},
                    ],
                },
            ],
            "connections": [{"id": "c1", "sourceNodeId": "f1", "sourceAnchor": "right",
                             "targetNodeId": "t1", "targetAnchor": "left"}],
        }
        ld = parse_bytes(json.dumps(v1).encode("utf-8"))
        self.assertEqual(ld.doc["version"], "2.26")
        self.assertEqual(ld.migrated_through[0], "2.0")
        self.assertEqual(ld.migrated_through[-1], "2.26")
        page = ld.doc["children"][0]
        self.assertEqual(page["type"], "page")
        f1 = page["children"][0]
        self.assertEqual(f1["type"], "frame")
        self.assertEqual(f1["fill"], "#ff800080")
        self.assertEqual(f1["stroke"], "#112233")
        self.assertEqual(f1["strokeWidth"], 2)
        self.assertEqual(f1["strokeAlignment"], "inner")
        self.assertTrue(f1["clip"])
        self.assertEqual(f1["children"][0]["content"], "Hello v1")
        self.assertEqual(f1["children"][0]["textAlignVertical"], "middle")
        self.assertEqual(f1["children"][1]["type"], "note")
        self.assertEqual(f1["children"][2]["type"], "icon")
        self.assertEqual(f1["children"][2]["icon"], "home")
        self.assertEqual(f1["children"][3]["geometry"], "M0 0L20 20")

        # Round-trip save and reopen
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "migrated.pen"
            out.write_bytes(serialize(ld.doc))
            reopened = load(out)
            self.assertEqual(reopened.doc["version"], "2.26")
            self.assertEqual(reopened.doc["children"][0]["children"][0]["fill"], "#ff800080")


class UnknownPropertyPreservationTests(unittest.TestCase):
    def test_unknown_properties_survive_patch_and_session_save(self):
        doc = {
            "version": "2.26",
            "xCustomRoot": {"tag": "preserve-me", "v": 42},
            "children": [{
                "type": "page", "id": "page1", "name": "Main",
                "xPageMeta": [1, 2, 3],
                "children": [{
                    "type": "frame", "id": "box", "width": 100, "height": 50,
                    "xNodeFlag": True, "fill": "#FFFFFF",
                }],
            }],
        }
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "custom.pen"
            p.write_bytes(serialize(doc))
            sess = DocumentSession.open(p, recovery=RecoveryStore(Path(d) / "rec"))
            next_doc = patch.apply(sess.doc, [{"op": "set", "path": "/children/0/children/0/fill", "value": "#000000"}])
            sess.commit(next_doc, label="recolor")
            sess.save()
            reloaded = load(p).doc
            self.assertEqual(reloaded["xCustomRoot"], {"tag": "preserve-me", "v": 42})
            self.assertEqual(reloaded["children"][0]["xPageMeta"], [1, 2, 3])
            self.assertEqual(reloaded["children"][0]["children"][0]["xNodeFlag"], True)
            self.assertEqual(reloaded["children"][0]["children"][0]["fill"], "#000000")


class RepairTests(unittest.TestCase):
    def test_salvages_comments_trailing_commas_truncated_and_structural_issues(self):
        damaged = b"""\xef\xbb\xbf{
            // comment
            "version": "2.25",
            "customKeep": "yes",
            "children": [
                {"type": "frame", "id": "dup", "width": 100, "height": 50, "children": [
                    {"type": "text", "content": "missing id",},
                    {"type": "rectangle", "id": "dup", "width": 10, "height": 10,},
                ],},
            ],
        """  # intentionally missing closing }
        res = repair.repair_bytes(damaged)
        self.assertEqual(res.doc["version"], "2.26")
        self.assertEqual(res.doc["customKeep"], "yes")
        self.assertEqual(res.remaining_issues, [])
        action_codes = {a.code for a in res.actions}
        self.assertIn("repair.utf8-bom", action_codes)
        self.assertIn("repair.json-truncated", action_codes)
        self.assertIn("repair.missing-id", action_codes)
        self.assertIn("repair.duplicate-id", action_codes)

    def test_repair_cli_creates_backup_and_preserves_original_on_dry_run(self):
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "broken.pen"
            raw = b'{"version": "2.26", "children": [{"type": "frame", "width": 50, "height": 50,},]}'
            src.write_bytes(raw)
            code, out, err = run_cli("repair", "--dry-run", "--json", src)
            self.assertEqual(code, 0, err)
            self.assertFalse(json.loads(out)["written"])
            self.assertEqual(src.read_bytes(), raw)

            code, out, err = run_cli("repair", "--json", src)
            self.assertEqual(code, 0, err)
            data = json.loads(out)
            self.assertTrue(data["written"])
            self.assertEqual(Path(data["backup"]).read_bytes(), raw)
            # Validate repaired file passes cleanly
            vcode, _, _ = run_cli("validate", src)
            self.assertEqual(vcode, 0)


class ExternalImportsTests(unittest.TestCase):
    def test_external_component_and_variable_resolution_and_cycle_detection(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            lib = {
                "version": "2.26",
                "themes": {"mode": ["light", "dark"]},
                "variables": {
                    "brand": {"type": "color", "value": [
                        {"value": "#2563EB", "theme": {"mode": "light"}},
                        {"value": "#60A5FA", "theme": {"mode": "dark"}},
                    ]},
                },
                "children": [{"type": "page", "id": "lp", "name": "Lib", "children": [
                    {"type": "frame", "id": "chip", "reusable": True, "width": 100, "height": 32,
                     "fill": "$brand", "children": [
                         {"type": "text", "id": "txt", "content": "Badge", "fontSize": 14, "fill": "#FFFFFF"},
                     ]},
                ]}],
            }
            (root / "tokens-lib.pen").write_bytes(serialize(lib))

            consumer = {
                "version": "2.26",
                "imports": {"ui": "tokens-lib.pen"},
                "children": [{"type": "page", "id": "p", "name": "App", "children": [
                    {"type": "ref", "id": "inst1", "x": 10, "y": 10, "ref": "ui:chip",
                     "descendants": {"txt": {"content": "Updated"}}},
                    {"type": "rectangle", "id": "swatch", "x": 10, "y": 60, "width": 40, "height": 40,
                     "theme": {"mode": "dark"}, "fill": "$ui:brand"},
                ]}],
            }
            app_path = root / "app.pen"
            app_path.write_bytes(serialize(consumer))

            # Validate passes with zero errors
            issues, _ = check.run(load(app_path))
            errors = [i for i in issues if i.severity == "error"]
            self.assertEqual(errors, [])

            # Render resolves external component & dark-themed external variable
            res = render(load(app_path).doc, base=root, fit="none")
            self.assertEqual(res.report["unresolvedNodes"], 0)
            self.assertIn("Updated", res.html)
            self.assertIn("#60A5FA", res.html)

            # Cycle detection: a.pen -> b.pen -> a.pen
            a_path, b_path = root / "a.pen", root / "b.pen"
            a_path.write_bytes(serialize({"version": "2.26", "imports": {"b": "b.pen"}, "children": [{"type": "page", "id": "pa", "children": []}]}))
            b_path.write_bytes(serialize({"version": "2.26", "imports": {"a": "a.pen"}, "children": [{"type": "page", "id": "pb", "children": []}]}))
            cyc_issues, _ = check.run(load(a_path))
            self.assertIn("import.cycle", {i.code for i in cyc_issues})

            # Network share import refused
            net_path = root / "net.pen"
            net_path.write_bytes(serialize({"version": "2.26", "imports": {"s": "\\\\evil\\share\\lib.pen"},
                                            "children": [{"type": "page", "id": "pn", "children": []}]}))
            net_issues, _ = check.run(load(net_path))
            self.assertIn("import.network-refused", {i.code for i in net_issues})


class VariantsAndSlotsTests(unittest.TestCase):
    def test_variants_selection_and_slot_override(self):
        with tempfile.TemporaryDirectory() as d:
            doc_path = Path(d) / "vs.pen"
            self.assertEqual(run_cli("fixture", doc_path, "--case", "variants-slots")[0], 0)
            ld = load(doc_path)
            issues, _ = check.run(ld)
            self.assertEqual([i for i in issues if i.severity == "error"], [])

            # Add a slot child override on the secondary variant instance
            ld.doc["children"][0]["children"][2]["descendants"]["iconSlot2"] = {
                "children": [{"type": "ref", "id": "slotted", "ref": "badgeComp"}]
            }
            res = render(ld.doc, base=Path(d), fit="none")
            self.assertEqual(res.report["unresolvedNodes"], 0)
            self.assertFalse(any(w["code"] == "render.variant-unported" for w in res.report["warnings"]))
            # Secondary variant picked (#E5E7EB), label overridden to Cancel, slot filled with green badge (#10B981)
            self.assertIn("Cancel", res.html)
            self.assertIn("#E5E7EB", res.html)
            self.assertIn("#10B981", res.html)


class SessionConflictAndRecoveryTests(unittest.TestCase):
    def test_undo_redo_conflict_detection_and_recovery_restore(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            doc_path = root / "design.pen"
            rec_store = RecoveryStore(root / "recovery")
            base_doc = {"version": "2.26", "children": [{"type": "page", "id": "p", "children": [
                {"type": "rectangle", "id": "r", "width": 50, "height": 50, "fill": "#111111"}
            ]}]}
            doc_path.write_bytes(serialize(base_doc))

            sess = DocumentSession.open(doc_path, recovery=rec_store)
            edited = patch.apply(sess.doc, [{"op": "set", "path": "/children/0/children/0/fill", "value": "#222222"}])
            sess.commit(edited, label="change fill")
            self.assertTrue(sess.dirty)
            self.assertTrue(sess.can_undo)
            # Recovery snapshot exists before saving
            pending = rec_store.pending(doc_path)
            self.assertIsNotNone(pending)
            self.assertIn("#222222", pending.content.decode("utf-8"))

            # Undo / Redo round-trip
            self.assertEqual(sess.undo(), "change fill")
            self.assertEqual(sess.doc["children"][0]["children"][0]["fill"], "#111111")
            self.assertEqual(sess.redo(), "change fill")
            self.assertEqual(sess.doc["children"][0]["children"][0]["fill"], "#222222")

            # Simulate crash: open new session and restore recovery without touching original
            sess2 = DocumentSession.open(doc_path, recovery=rec_store)
            self.assertEqual(sess2.doc["children"][0]["children"][0]["fill"], "#111111")
            self.assertTrue(sess2.restore_recovery())
            self.assertEqual(sess2.doc["children"][0]["children"][0]["fill"], "#222222")

            # Simulate external modification on disk -> ConflictError on save
            external = patch.apply(base_doc, [{"op": "set", "path": "/children/0/children/0/fill", "value": "#999999"}])
            doc_path.write_bytes(serialize(external))
            with self.assertRaises(ConflictError):
                sess2.save()
            # Original external write stays intact
            self.assertEqual(load(doc_path).doc["children"][0]["children"][0]["fill"], "#999999")

            # Force save succeeds with backup containing the external version
            backup = sess2.save(force=True)
            self.assertIsNotNone(backup)
            self.assertIn(b"#999999", backup.read_bytes())
            self.assertEqual(load(doc_path).doc["children"][0]["children"][0]["fill"], "#222222")
            self.assertIsNone(rec_store.pending(doc_path))


if __name__ == "__main__":
    unittest.main()
