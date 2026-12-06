"""Project selected verifier facts without importing or running agentenv."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from bridge.agentenv import solve
from bridge.agentenv.solve import _solve_facts, _trajectory_end


def run_with(verifications, outcome="passed"):
    return SimpleNamespace(context={"metadata": {"verifications": verifications}},
                           outcome=SimpleNamespace(value=outcome))


class SolveFactsTest(unittest.TestCase):
    def test_missing_empty_and_unscored_selected_verifier_do_not_borrow_success(self):
        other = {"results": [{"id": "unrelated", "result": True}], "score": 1.0}
        for selected in (None, {}, {"results": [], "score": 1.0},
                         {"results": [{"id": 0, "result": False}]}):
            for reversed_order in (False, True):
                with self.subTest(selected=selected, reversed_order=reversed_order):
                    entries = [("other", other)]
                    if selected is not None:
                        entries.append(("wanted", selected))
                    if reversed_order:
                        entries.reverse()
                    expected = ([{"id": "0", "passed": False, "description": ""}]
                                if selected and selected.get("results") else [])
                    self.assertEqual(_solve_facts(run_with(dict(entries)), "wanted"),
                                     ("unscored", expected))

    def test_selected_score_owns_outcome_and_checks_preserve_false_and_zero(self):
        # A weighted/any-pass verifier's recorded score can pass despite a failed
        # criterion; an unrelated failing score cannot override the selected one.
        rows = [{"id": 0, "result": False}, {"id": "zero", "result": 0},
                {"id": "yes", "result": True}]
        checks = [{"id": "0", "passed": False, "description": ""},
                  {"id": "zero", "passed": False, "description": ""},
                  {"id": "yes", "passed": True, "description": ""}]
        for score, prior, expected in (
            (0, "passed", "scored below 1"),
            (0.5, "passed", "scored below 1"),
            (1, "scored below 1", "passed"),
            (1.5, "scored below 1", "passed"),
        ):
            with self.subTest(score=score):
                verifications = {"other": {"score": 0},
                                 "wanted": {"results": rows, "score": score}}
                self.assertEqual(_solve_facts(run_with(verifications, prior), "wanted"),
                                 (expected, checks))

    def test_failure_and_cancellation_preserve_partial_named_checks(self):
        for outcome in ("failed", "cancelled"):
            with self.subTest(outcome=outcome):
                run = run_with({"wanted": {"results": [{"id": "partial", "result": True}],
                                           "score": 1.0}}, outcome)
                self.assertEqual(_solve_facts(run, "wanted"),
                                 (outcome, [{"id": "partial", "passed": True, "description": ""}]))

    def test_non_numeric_or_nonfinite_scores_remain_unscored(self):
        for score in (None, True, "1", float("nan"), float("inf")):
            with self.subTest(score=score):
                run = run_with({"wanted": {"results": [{"id": "yes", "result": True}],
                                           "score": score}})
                self.assertEqual(_solve_facts(run, "wanted")[0], "unscored")


class TrajectoryAndCliTest(unittest.TestCase):
    def test_file_uri_with_spaces_and_drive_letter_resolves_and_rejects_bool_turns(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "my trajectory.json"
            path.write_text(json.dumps([{"num_turns": True, "total_cost_usd": 1.25}]), encoding="utf-8")
            ctx = SimpleNamespace(prompt_responses=[{"agent_trajectory_object_url": path.as_uri()}])
            self.assertEqual(_trajectory_end(ctx), (None, 1.25))

            path.write_text(json.dumps([{"num_turns": 4, "total_cost_usd": 0.5}]), encoding="utf-8")
            self.assertEqual(_trajectory_end(ctx), (4, 0.5))

    def test_oversized_trajectory_is_ignored_without_oom(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "big.json"
            # Multi-byte UTF-8 chars: 3 chars, 12 bytes in UTF-8.
            path.write_text(json.dumps([{"num_turns": 3, "note": "😀😀😀"}]), encoding="utf-8")
            ctx = SimpleNamespace(prompt_responses=[{"agent_trajectory_object_url": path.as_uri()}])
            old_limit = solve.MAX_TRAJECTORY_BYTES
            solve.MAX_TRAJECTORY_BYTES = 35
            try:
                self.assertEqual(_trajectory_end(ctx), (None, None))
            finally:
                solve.MAX_TRAJECTORY_BYTES = old_limit

    def test_short_argv_emits_json_error_and_exits_two(self):
        proc = subprocess.run([sys.executable, str(Path(solve.__file__))],
                              capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 2)
        payload = json.loads(proc.stdout.strip())
        self.assertIn("usage: solve.py", payload["error"])


if __name__ == "__main__":
    unittest.main()
