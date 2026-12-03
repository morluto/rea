"""M0 compatibility report additions: feature support matrix, MCP baseline comparison, and fixtures."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from penx import fixture, matrix, report

from .helpers import VALID, run_cli
from .test_compare import SNAPSHOT

PEN_LIVE_MCP = SNAPSHOT.parent / "live"


class FeatureMatrixTests(unittest.TestCase):
    def test_matrix_cli_json_and_markdown(self):
        code, out, err = run_cli("matrix", "--json")
        self.assertEqual(code, 0, err)
        data = json.loads(out)
        self.assertGreater(data["summary"]["total"], 20)
        self.assertEqual(sum(data["summary"]["counts"].values()), data["summary"]["total"])
        ids = [f["id"] for f in data["features"]]
        self.assertEqual(len(ids), len(set(ids)), "feature IDs must be unique")
        for f in data["features"]:
            self.assertIn(f["status"], matrix.STATUSES)

        with tempfile.TemporaryDirectory() as d:
            md_path = Path(d) / "matrix.md"
            code, _, err = run_cli("matrix", "-o", md_path)
            self.assertEqual(code, 0, err)
            md = md_path.read_text(encoding="utf-8")
            self.assertIn("# PenX Feature Support Matrix", md)
            self.assertIn("`doc.schema-2.26`", md)

    def test_extended_fixtures_generate_without_overwrite(self):
        with tempfile.TemporaryDirectory() as d:
            for case in fixture.CASES:
                if case == "features":
                    continue
                target = Path(d) / f"{case}.pen"
                code, _, err = run_cli("fixture", target, "--case", case)
                self.assertEqual(code, 0, f"{case}: {err}")
                parsed = json.loads(target.read_text(encoding="utf-8"))
                self.assertIn("version", parsed)
                # refuses overwrite
                self.assertEqual(run_cli("fixture", target, "--case", case)[0], 1)


class McpComparisonTests(unittest.TestCase):
    def test_mcp_check_skips_missing_files_gracefully(self):
        with tempfile.TemporaryDirectory() as d:
            empty_dir = Path(d) / "empty-mcp"
            empty_dir.mkdir()
            res = report.mcp_check(empty_dir, sample_doc=VALID)
            for name in ("initialize", "tools-list", "tools-list-integrated", "get_app_state", "read_skill", "start_task"):
                self.assertEqual(res[name]["status"], "skipped")

    @unittest.skipUnless(PEN_LIVE_MCP.is_dir(), "needs Pen 2.0.0 recorded live MCP responses")
    def test_report_compares_against_pen_live_mcp_responses(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "report"
            pen_app = SNAPSHOT if SNAPSHOT.is_file() else Path(d) / "missing.asar"
            code, _, err = run_cli("report", VALID, "-o", out, "--pen-mcp", PEN_LIVE_MCP, "--pen-app", pen_app)
            self.assertEqual(code, 0, err)
            rep = json.loads((out / "report.json").read_text(encoding="utf-8"))
            self.assertIn("featureMatrix", rep)
            self.assertTrue((out / "feature-matrix.md").is_file())
            mcp = rep["mcp"]
            self.assertEqual(mcp["initialize"]["status"], "pass", mcp["initialize"])
            self.assertEqual(mcp["tools-list"]["status"], "pass", mcp["tools-list"])
            self.assertEqual(mcp["tools-list-integrated"]["status"], "pass", mcp["tools-list-integrated"])
            self.assertEqual(mcp["get_app_state"]["status"], "pass", mcp["get_app_state"])
            if SNAPSHOT.is_file():
                self.assertEqual(mcp["read_skill"]["status"], "pass", mcp["read_skill"])
                self.assertEqual(mcp["start_task"]["status"], "pass", mcp["start_task"])
            md = (out / "report.md").read_text(encoding="utf-8")
            self.assertIn("## MCP comparison", md)
            self.assertIn("feature-matrix.md", md)


if __name__ == "__main__":
    unittest.main()
