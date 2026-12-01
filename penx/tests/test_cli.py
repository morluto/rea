"""The `penx` command line: exit codes and output shapes for validate and inspect."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from .helpers import CORRUPT, VALID, run_cli

ROOT = Path(__file__).resolve().parents[1]


class ValidateCommand(unittest.TestCase):
    def test_clean_file_exits_0(self):
        code, out, _ = run_cli("validate", VALID)
        self.assertEqual(code, 0)
        self.assertIn("0 error(s), 0 warning(s)", out)

    def test_each_corruption_is_reported(self):
        for f in sorted(CORRUPT.glob("*.pen")):
            with self.subTest(f.name):
                # range.coordinate is a warning (Pen has no numeric range), so only --strict fails on it.
                expected = 0 if f.stem == "coordinate-range" else 1
                self.assertEqual(run_cli("validate", f)[0], expected)
                self.assertEqual(run_cli("validate", "--strict", f)[0], 1)

    def test_json_report(self):
        code, out, _ = run_cli("validate", "--json", CORRUPT / "duplicate-id.pen")
        report = json.loads(out)
        self.assertEqual(code, 1)
        self.assertEqual(report["summary"]["counts"], {"error": 1, "warning": 0, "info": 0})
        self.assertEqual(report["issues"][0]["code"], "id.duplicate")
        self.assertEqual(report["issues"][0]["nodeId"], "divider")

    def test_several_files_give_a_list(self):
        code, out, _ = run_cli("validate", "--json", VALID, CORRUPT / "ref-cycle.pen")
        self.assertEqual(code, 1)
        self.assertEqual([r["file"] for r in json.loads(out)], [str(VALID), str(CORRUPT / "ref-cycle.pen")])

    def test_strict_fails_on_warnings(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "w.pen"
            doc = json.loads(VALID.read_text(encoding="utf-8"))
            doc["children"][0]["children"][2]["sparkle"] = 1
            p.write_text(json.dumps(doc), encoding="utf-8")
            self.assertEqual(run_cli("validate", p)[0], 0)
            self.assertEqual(run_cli("validate", "--strict", p)[0], 1)

    def test_unreadable_exits_2(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "bad.pen"
            p.write_text("{", encoding="utf-8")
            code, out, err = run_cli("validate", "--json", p)
            self.assertEqual(code, 2)
            self.assertEqual(json.loads(out)["issues"][0]["code"], "json.parse")

    def test_max_coord_option_warns(self):
        code, out, _ = run_cli("validate", "--max-coord", "100", VALID)
        self.assertEqual(code, 0)
        self.assertIn("range.coordinate", out)
        self.assertEqual(run_cli("validate", "--strict", "--max-coord", "100", VALID)[0], 1)


class InspectCommand(unittest.TestCase):
    def test_summary(self):
        code, out, _ = run_cli("inspect", "--json", VALID)
        s = json.loads(out)
        self.assertEqual(code, 0)
        self.assertEqual(s["version"], "2.26")
        self.assertEqual(s["nodes"], 9)
        self.assertEqual(s["nodeTypes"], {"frame": 2, "ref": 2, "text": 1, "icon": 1, "rectangle": 1,
                                          "ellipse": 1, "note": 1})
        self.assertEqual(s["variables"], {"count": 4, "byType": {"color": 2, "number": 1, "string": 1}})
        self.assertEqual([r["id"] for r in s["reusable"]], ["button"])
        self.assertEqual(s["refs"], {"count": 2, "targets": 1})
        self.assertEqual(s["issues"]["counts"]["error"], 0)
        self.assertFalse(s["fileToken"])

    def test_json_summary_of_unnamed_pages(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "u.pen"
            p.write_text(json.dumps({"version": "2.26", "children": [{"type": "page", "id": "p", "children": [
                {"type": "frame", "id": "c", "reusable": True, "children": []}]}]}), encoding="utf-8")
            code, out, err = run_cli("inspect", "--json", p)
            self.assertEqual(code, 0, err)
            s = json.loads(out)
            self.assertEqual([r["id"] for r in s["reusable"]], ["c"])
            self.assertIn('"name": null', out)

    def test_text_summary(self):
        code, out, _ = run_cli("inspect", VALID)
        self.assertEqual(code, 0)
        self.assertIn("nodes: 9 (max depth 2)", out)
        self.assertIn("themes: Mode=['Light', 'Dark']", out)

    def test_tree(self):
        code, out, _ = run_cli("inspect", "--tree", "--json", VALID)
        rows = json.loads(out)
        self.assertEqual(rows[0], {"path": "/children/0", "depth": 0, "via": "page", "type": "page",
                                   "id": "page1", "name": "Page 1"})
        self.assertEqual(len(rows), 10)

    def test_tree_depth(self):
        _, out, _ = run_cli("inspect", "--tree", "--depth", "1", VALID)
        self.assertEqual(len(out.splitlines()), 4)

    def test_node(self):
        code, out, _ = run_cli("inspect", "--json", "--node", "cancel", VALID)
        hit = json.loads(out)
        self.assertEqual(code, 0)
        self.assertEqual(hit["path"], "/children/0/children/1/children/1")
        self.assertEqual(hit["node"]["theme"], {"Mode": "Dark"})

    def test_unknown_node_exits_1(self):
        self.assertEqual(run_cli("inspect", "--node", "nope", VALID)[0], 1)


class Planned(unittest.TestCase):
    def test_later_milestones_exit_3(self):
        for cmd in ("fixture",):
            with self.subTest(cmd):
                code, _, err = run_cli(cmd, VALID)
                self.assertEqual(code, 3)
                self.assertIn("not implemented", err)


class Module(unittest.TestCase):
    def test_python_m_penx(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON")}
        r = subprocess.run([sys.executable, "-E", "-s", "-m", "penx", "validate", str(VALID)], cwd=ROOT, env=env,
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)


if __name__ == "__main__":
    unittest.main()
