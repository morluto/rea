"""Saving: Pen's byte format, atomic replace with .pen.bak-N backups, and the apply/diff commands."""
from __future__ import annotations

import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from penx.penio import is_pen_format, load, serialize, write_document
from penx.tools import store

from .helpers import FIXTURES, VALID, run_cli

PEN_FORMAT = FIXTURES / "pen-format.pen"


class Workdir(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def copy(self, src: Path, name: str = "doc.pen") -> Path:
        p = self.dir / name
        p.write_bytes(src.read_bytes())
        return p

    def write_patch(self, ops) -> Path:
        p = self.dir / "patch.json"
        p.write_text(json.dumps(ops), encoding="utf-8")
        return p


class FormatTests(unittest.TestCase):
    def test_pen_written_file_reserializes_byte_for_byte(self):
        ld = load(PEN_FORMAT)
        self.assertTrue(is_pen_format(ld))
        self.assertEqual(serialize(ld.doc), ld.raw)

    def test_hand_written_file_is_not_pen_format(self):
        self.assertFalse(is_pen_format(load(VALID)))

    def test_shape(self):
        data = serialize({"version": "2.26", "children": [], "x": 1.0, "s": "한/ "})
        self.assertEqual(data, '{\n  "version": "2.26",\n  "children": [],\n  "x": 1,\n  "s": "한/ "\n}'
                         .encode("utf-8"))


class WriteTests(Workdir):
    def test_backups_are_numbered(self):
        p = self.dir / "a.pen"
        self.assertIsNone(write_document(p, b"one"))
        self.assertEqual(write_document(p, b"two"), self.dir / "a.pen.bak-1")
        (self.dir / "a.pen.bak-7").write_bytes(b"old")
        self.assertEqual(write_document(p, b"three"), self.dir / "a.pen.bak-8")
        self.assertEqual(p.read_bytes(), b"three")
        self.assertEqual((self.dir / "a.pen.bak-1").read_bytes(), b"one")
        self.assertEqual((self.dir / "a.pen.bak-8").read_bytes(), b"two")

    def test_backup_names_are_matched_literally(self):
        p = self.dir / "a[1].pen"
        p.write_bytes(b"one")
        (self.dir / "a1.pen.bak-5").write_bytes(b"other file's backup")
        self.assertEqual(write_document(p, b"two"), self.dir / "a[1].pen.bak-1")
        self.assertEqual(write_document(p, b"three"), self.dir / "a[1].pen.bak-2")

    def test_failed_replace_keeps_the_file_and_leaves_no_temp(self):
        p = self.dir / "a.pen"
        p.write_bytes(b"keep")
        with mock.patch("penx.penio.os.replace", side_effect=OSError("disk")):
            with self.assertRaises(OSError):
                write_document(p, b"new")
        self.assertEqual(p.read_bytes(), b"keep")
        self.assertEqual(sorted(x.name for x in self.dir.iterdir()), ["a.pen", "a.pen.bak-1"])


class ApplyCommand(Workdir):
    def test_empty_patch_leaves_bytes_and_makes_no_backup(self):
        for src in (PEN_FORMAT, VALID):
            with self.subTest(src.name):
                p = self.copy(src)
                before = p.read_bytes()
                code, out, _ = run_cli("apply", p, self.write_patch([]))
                self.assertEqual(code, 0)
                self.assertIn("no changes", out)
                self.assertEqual(p.read_bytes(), before)
                self.assertEqual(list(self.dir.glob("*.bak-*")), [])

    def test_inspect_apply_diff_round_trip(self):
        p = self.copy(PEN_FORMAT)
        code, out, _ = run_cli("inspect", "--json", "--node", "cancel", p)
        node = json.loads(out)
        self.assertEqual(code, 0)
        ops = [{"op": "set", "path": node["pointer"], "value": node["node"]}]  # unchanged node written back
        self.assertEqual(run_cli("apply", p, self.write_patch(ops))[0], 0)
        code, out, _ = run_cli("diff", PEN_FORMAT, p)
        self.assertEqual((code, json.loads(out)), (0, []))
        self.assertEqual(p.read_bytes(), PEN_FORMAT.read_bytes())

    def test_change_is_saved_in_pen_format_with_backup(self):
        p = self.copy(PEN_FORMAT)
        ops = [{"op": "set", "path": "/children/0/children/2/content", "value": "Done"}]
        code, out, _ = run_cli("apply", "--json", p, self.write_patch(ops))
        report = json.loads(out)
        self.assertEqual(code, 0)
        self.assertTrue(report["written"])
        self.assertEqual(Path(report["backup"]).read_bytes(), PEN_FORMAT.read_bytes())
        self.assertTrue(is_pen_format(load(p)))
        code, out, _ = run_cli("diff", PEN_FORMAT, p)
        self.assertEqual((code, json.loads(out)), (1, ops))

    def test_patch_that_adds_errors_is_refused(self):
        p = self.copy(PEN_FORMAT)
        ops = [{"op": "set", "path": "/children/0/children/1/children/0/ref", "value": "gone"}]
        code, out, _ = run_cli("apply", p, self.write_patch(ops))
        self.assertEqual(code, 1)
        self.assertIn("ref.missing-target", out)
        self.assertEqual(p.read_bytes(), PEN_FORMAT.read_bytes())
        self.assertEqual(run_cli("apply", "--force", p, self.write_patch(ops))[0], 0)

    def test_output_and_dry_run(self):
        p = self.copy(PEN_FORMAT)
        ops = self.write_patch([{"op": "remove", "path": "/children/0/children/2"}])
        self.assertEqual(run_cli("apply", "--dry-run", p, ops)[0], 0)
        self.assertEqual(p.read_bytes(), PEN_FORMAT.read_bytes())
        out = self.dir / "out.pen"
        self.assertEqual(run_cli("apply", "-o", out, p, ops)[0], 0)
        self.assertEqual(p.read_bytes(), PEN_FORMAT.read_bytes())
        self.assertEqual(len(json.loads(out.read_text(encoding="utf-8"))["children"][0]["children"]), 2)

    def test_bad_patch_exits_2(self):
        p = self.copy(PEN_FORMAT)
        bad = self.dir / "bad.json"
        bad.write_text("{not json", encoding="utf-8")
        self.assertEqual(run_cli("apply", p, bad)[0], 2)
        self.assertEqual(run_cli("apply", p, self.write_patch([{"op": "remove", "path": "/nope"}]))[0], 2)

    def test_migrated_file_is_not_rewritten_by_an_empty_patch(self):
        p = self.dir / "old.pen"
        p.write_bytes(b'{"version": "2.22", "children": []}')
        self.assertEqual(run_cli("apply", p, self.write_patch([]))[0], 0)
        self.assertEqual(p.read_bytes(), b'{"version": "2.22", "children": []}')


class RecoveryBackupTests(Workdir):
    def setUp(self):
        super().setUp()
        self.config = self.dir / "pencil"
        os.environ["PENX_PEN_CONFIG"] = str(self.config)

    def tearDown(self):
        os.environ.pop("PENX_PEN_CONFIG", None)
        super().tearDown()

    def make_backup(self, p: Path, content: bytes, newer: bool = True) -> Path:
        b = store.backup_path_for(p)
        b.parent.mkdir(parents=True, exist_ok=True)
        b.write_bytes(content)
        t = time.time()
        os.utime(p, (t - 100, t - 100) if newer else (t, t))
        os.utime(b, (t, t) if newer else (t - 100, t - 100))
        return b

    def test_backup_name_is_sha1_of_file_uri(self):
        p = self.dir / "with space.pen"
        self.assertTrue(p.resolve().as_uri().endswith("/with%20space.pen"))
        self.assertEqual(len(store.backup_path_for(p).name), 40)

    def test_newer_backup_is_reported_and_can_be_checked(self):
        p = self.copy(PEN_FORMAT)
        self.make_backup(p, b'{"version": "2.26", "children": [{"type": "page", "id": "p", "name": 5, "children": []}]}')
        code, out, _ = run_cli("validate", p)
        self.assertEqual(code, 0)
        self.assertIn("pen.backup-newer", out)
        code, out, _ = run_cli("validate", "--use-backup", p)
        self.assertEqual(code, 1)
        self.assertIn("schema.", out)

    def test_older_or_identical_backup_is_ignored(self):
        p = self.copy(PEN_FORMAT)
        self.make_backup(p, b"{}", newer=False)
        self.assertIsNone(store.pending_recovery(p))
        self.make_backup(p, p.read_bytes())
        self.assertIsNone(store.pending_recovery(p))

    def test_penx_never_touches_the_backup(self):
        p = self.copy(PEN_FORMAT)
        b = self.make_backup(p, b"{}")
        run_cli("validate", "--use-backup", p)
        run_cli("inspect", p)
        self.assertEqual(b.read_bytes(), b"{}")


if __name__ == "__main__":
    unittest.main()
