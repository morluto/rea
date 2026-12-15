"""Project selected verifier facts and trajectory totals without importing or running agentenv."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from bridge.agentenv.solve import _solve_facts, _trajectory_end

HELPER = Path(__file__).with_name("solve.py")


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


def responses(*urls):
    return {"prompt_responses": [{"agent_trajectory_object_url": url} for url in urls]}


def store_url(path: Path) -> str:
    """The URL agentenv's local object store gives an object: ``f"file://{path.resolve()}"``, not percent-encoded."""
    return f"file://{path.resolve()}"


class TrajectoryEndTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name) / "Application Support"
        self.folder.mkdir()

    def trajectory(self, last, name="trajectory.json"):
        path = self.folder / name
        path.write_text(json.dumps([{"num_turns": 0}, last]), encoding="utf-8")
        return path

    def test_reads_the_store_path_verbatim_without_percent_decoding(self):
        # A literal "%20" in a file name is part of the path, as agentenv's own store reads it back.
        path = self.trajectory({"num_turns": 7, "total_cost_usd": 0.25}, name="run %20 1.json")
        self.assertEqual(_trajectory_end(responses("https://example.com/t.json", store_url(path), None)), (7, 0.25))

    def test_keeps_only_totals_that_reas_report_contract_admits(self):
        cases = (
            ({"num_turns": True, "total_cost_usd": False}, (None, None)),
            ({"num_turns": -1, "total_cost_usd": -0.5}, (None, None)),
            ({"num_turns": 1.0, "total_cost_usd": "0.5"}, (None, None)),
            ({"num_turns": 0, "total_cost_usd": 0}, (0, 0.0)),
            ({"num_turns": 12, "total_cost_usd": 10 ** 400}, (12, None)),
            ({"num_turns": 2 ** 53 - 1, "total_cost_usd": 1}, (2 ** 53 - 1, 1.0)),
            ({"num_turns": 2 ** 53, "total_cost_usd": 1}, (None, 1.0)),
        )
        for last, expected in cases:
            with self.subTest(last=last):
                self.assertEqual(_trajectory_end(responses(store_url(self.trajectory(last)))), expected)
        # Python's json reads these, but they have no JSON spelling for REA to parse.
        for literal in ("NaN", "Infinity", "-Infinity"):
            with self.subTest(literal=literal):
                path = self.folder / "nonfinite.json"
                path.write_text(f'[{{"num_turns": 4, "total_cost_usd": {literal}}}]', encoding="utf-8")
                turns, usd = _trajectory_end(responses(store_url(path)))
                self.assertEqual((turns, usd), (4, None))
                json.loads(json.dumps({"usd": usd}, allow_nan=False))

    def test_unreadable_trajectory_reports_neither_total(self):
        missing = self.folder / "missing.json"
        broken = self.folder / "broken.json"
        broken.write_text("[", encoding="utf-8")
        for path in (missing, broken):
            with self.subTest(path=path.name):
                self.assertEqual(_trajectory_end(responses(store_url(path))), (None, None))


class SolveArgumentsTest(unittest.TestCase):
    def test_wrong_argument_count_prints_one_error_line_and_exits_2(self):
        for arguments in ([], ["bundle", "task", "model"], ["bundle", "task", "model", "agent", "extra"]):
            with self.subTest(count=len(arguments)):
                done = subprocess.run([sys.executable, "-I", str(HELPER), *arguments],
                                      capture_output=True, text=True, timeout=60, check=False)
                self.assertEqual(done.returncode, 2, done.stderr)
                self.assertEqual(done.stderr, "")
                report = json.loads(done.stdout)
                self.assertEqual(report, {
                    "error": f"usage: solve.py <bundle folder> <task> <model> <agent>; "
                             f"received {len(arguments)} arguments",
                    "cleanup": {"unknown": False, "sandboxes": []},
                })


if __name__ == "__main__":
    unittest.main()
