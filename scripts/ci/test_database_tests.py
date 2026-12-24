#!/usr/bin/env python3
"""What is not measured is shown where people look, and no suite reports green with all its cases skipped."""
import contextlib
import importlib.util
import io
import os
import re
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve()
ROOT = HERE.parents[2]
_spec = importlib.util.spec_from_file_location("lists", HERE.with_name("database_tests.py"))
lists = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(lists)
SMOKE = "test/execution-authority.service-smoke.spec.ts"
STEP = "Show what is NOT_MEASURED"


class Report(unittest.TestCase):
    def report(self):
        with tempfile.TemporaryDirectory() as directory:
            summary = Path(directory, "summary.md")
            old = os.environ.get("GITHUB_STEP_SUMMARY")
            os.environ["GITHUB_STEP_SUMMARY"] = str(summary)
            try:
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    self.assertEqual(lists.main(["--report"]), 0)
                return out.getvalue(), summary.read_text(encoding="utf-8")
            finally:
                if old is None:
                    del os.environ["GITHUB_STEP_SUMMARY"]
                else:
                    os.environ["GITHUB_STEP_SUMMARY"] = old

    def test_one_warning_and_the_summary_name_every_suite_and_the_gate_that_is_off(self):
        out, summary = self.report()
        warnings = [line for line in out.splitlines() if line.startswith("::warning")]
        self.assertEqual(len(warnings), 1, "GitHub keeps only 10 annotations of a step: one warning holds all")
        for name in lists.NOT_RUN + lists.PARTIAL:
            self.assertIn(name, warnings[0])
            self.assertIn(name, summary)
        for text in (warnings[0], summary):
            self.assertIn("graph admission is off", text)

    def test_the_step_runs_also_when_a_run_is_reused(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        job = re.split(r"(?m)^  static-and-web-checks:\n", workflow)[1]
        job = re.split(r"(?m)^  [\w-]+:\n", job)[0]
        steps = [s for s in re.split(r"(?m)^      - ", job) if s.startswith(f"name: {STEP}\n")]
        self.assertEqual(len(steps), 1)
        self.assertNotIn("if:", steps[0])
        self.assertIn("scripts/ci/database_tests.py --report", steps[0])


class WholeSuites(unittest.TestCase):
    def test_the_smoke_suite_is_named_and_not_run(self):
        self.assertIn(SMOKE, lists.NOT_RUN)
        self.assertIsNotNone(re.search(lists.pattern(), "/" + SMOKE))

    def test_a_suite_whose_whole_describe_is_gated_cannot_stay_in_the_run(self):
        kept = lists.NOT_RUN, lists.PARTIAL
        lists.NOT_RUN = [n for n in kept[0] if n != SMOKE]
        lists.PARTIAL = kept[1] + [SMOKE]
        try:
            self.assertTrue([p for p in lists.check() if SMOKE in p and "every case" in p])
        finally:
            lists.NOT_RUN, lists.PARTIAL = kept

    def test_the_committed_lists_hold(self):
        self.assertEqual(lists.check(), [])


if __name__ == "__main__":
    unittest.main()
