#!/usr/bin/env python3
"""The API suites that need a PostgreSQL server, listed by name.

CI starts no database server, so these are NOT_MEASURED until test logins on the shared test server exist.
  (no argument)  print every suite and partial suite as NOT_MEASURED
  --pattern      print the Jest ignore pattern for the suites that are not run
  --report       the same list as one warning and in the run summary, for every run, a reused one too
  --check        fail when the lists are stale, or a suite left in the run opens a database
A suite that is not listed and needs a database fails in CI: it has no server to reach.
"""
from __future__ import annotations

import os
import re
import sys
from pathlib import Path

API = Path(__file__).resolve().parents[2] / "apps/api"
# Not run at all.
NOT_RUN = [
    "test/agent-key-assign-scope.e2e.spec.ts",
    "test/agent-key-attribution.e2e.spec.ts",
    "test/agent-project-dependencies.e2e.spec.ts",
    "test/agent-project-index.e2e.spec.ts",
    "test/agent-workspace-digest.e2e.spec.ts",
    "test/budget-ledger.postgres.spec.ts",
    "test/execution-authority.service-smoke.spec.ts",
    "test/field-changes.e2e.spec.ts",
    "test/human-task-read-isolation.e2e.spec.ts",
    "test/migration-workspace-scope.e2e.spec.ts",
    "test/migration.archive-projection.postgres.spec.ts",
    "test/migration.postgres.spec.ts",
    "test/mun-artifacts-web-canary.measure.spec.ts",
    "test/outbox-relay-probe.postgres.spec.ts",
    "test/outbox-relay-wired.e2e.spec.ts",
    "test/outbox.relay.postgres.spec.ts",
    "test/outbox.replay-harness.postgres.spec.ts",
    "test/projects-agent-git-refs.e2e.spec.ts",
    "test/result-authority-r2-epoch.postgres.spec.ts",
    "test/result-authority.postgres.spec.ts",
    "test/solution-log-head.postgres.spec.ts",
    "test/sync-import-scope.e2e.spec.ts",
    "test/task-content.e2e.spec.ts",
    "test/task-contract-binding.e2e.spec.ts",
    "test/task-contract-digest.e2e.spec.ts",
    "test/task-create-idempotency.e2e.spec.ts",
    "test/task-evidence.e2e.spec.ts",
    "test/task-redactions.e2e.spec.ts",
    "test/tasks-agent-assignees.e2e.spec.ts",
    "test/tasks-agent-checklist-get.e2e.spec.ts",
    "test/tasks-agent-comments.e2e.spec.ts",
    "test/tasks-agent-content-patch.e2e.spec.ts",
    "test/tasks-agent-metadata.e2e.spec.ts",
    "test/tasks-agent-scope.e2e.spec.ts",
    "test/tasks-agent-status.e2e.spec.ts",
    "test/work-outcome-ledger.ac014.postgres.spec.ts",
]
# Run; the database cases inside skip themselves without a database variable.
PARTIAL = [
    "test/health-readiness.e2e.spec.ts",
]
HELPER_UNIT = "test/support/disposable-postgres.unit.spec.ts"
USES_HELPER = re.compile(r"""from\s+['"][./]*(?:support/)?disposable-postgres(?:\.js)?['"]""")
GATED = re.compile(r"process\.env\.(?:DATABASE_URL|MUN0020_DB_URL|MUN0021_PG_BASE_URL)")
SKIPS = re.compile(r"\b(?:describe|it|test)\.skip\b")
# The whole suite is behind one switch: run without it, the file is green with no case executed.
WHOLE = re.compile(r"\?\s*describe\s*:\s*describe\.skip\b")


def specs():
    for folder in ("src", "test"):
        for path in sorted((API / folder).rglob("*.spec.ts")):
            yield path.relative_to(API).as_posix()


def pattern():
    names = "|".join(re.escape(n.removeprefix("test/").removesuffix(".spec.ts")).replace("\\-", "-") for n in NOT_RUN)
    return rf"/node_modules/|/test/(?:{names})\.spec\.ts$"


def check():
    present = set(specs())
    problems = [f"listed suite does not exist: {n}" for n in NOT_RUN + PARTIAL if n not in present]
    problems += [f"listed twice: {n}" for n in sorted(set(NOT_RUN + PARTIAL)) if (NOT_RUN + PARTIAL).count(n) > 1]
    for name in sorted(present - set(NOT_RUN) - {HELPER_UNIT}):
        text = (API / name).read_text(encoding="utf-8")
        if name not in PARTIAL and USES_HELPER.search(text):
            problems.append(f"uses the database helper but is left in the run: {name}")
        if name not in PARTIAL and GATED.search(text) and SKIPS.search(text):
            problems.append(f"skips without a database and is not listed as partial: {name}")
    problems += [f"skips every case and is left in the run: {n}" for n in sorted(present - set(NOT_RUN))
                 if WHOLE.search((API / n).read_text(encoding="utf-8"))]
    ignored = re.compile(pattern())
    matched = {n for n in present if ignored.search("/" + n)}
    if matched != set(NOT_RUN):
        problems.append(f"the ignore pattern does not match exactly the list: {sorted(matched ^ set(NOT_RUN))}")
    return problems


def report():
    workflow = (API.parents[1] / ".github/workflows/ci.yml").read_text(encoding="utf-8")
    off = re.search(r"(?m)^  graph-admission:\n(?:(?:    .*|\s*)\n)*?    if: false$", workflow)
    lines = [f"NOT_MEASURED suite: apps/api/{n}" for n in NOT_RUN]
    lines += [f"NOT_MEASURED database cases: apps/api/{n}" for n in PARTIAL]
    if off:
        lines.append("graph admission is off: the change is not admitted by graph")
    head = f"A green run is not a whole one: {len(NOT_RUN)} database suites do not run."
    print("::warning title=NOT_MEASURED::" + "%0A".join([head, *lines]))
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write("\n".join([f"## NOT_MEASURED", "", head, "", *(f"- {x}" for x in lines)]) + "\n")


def main(argv):
    if argv == ["--report"]:
        report()
        return 0
    if argv == ["--pattern"]:
        print(pattern())
        return 0
    if argv == ["--check"]:
        problems = check()
        for problem in problems:
            print(f"::error::database test list: {problem}")
        print(f"database-tests: {len(problems)} problem(s), {len(NOT_RUN)} suites not run, {len(PARTIAL)} partial")
        return 1 if problems else 0
    if argv:
        print("usage: database_tests.py [--pattern|--check|--report]", file=sys.stderr)
        return 2
    for name in NOT_RUN:
        print(f"NOT_MEASURED suite: apps/api/{name}")
    for name in PARTIAL:
        print(f"NOT_MEASURED database cases: apps/api/{name}")
    print("NOT_MEASURED: database migrations applied to an empty database")
    print("NOT_MEASURED: semantic aggregate readback against PostgreSQL (apps/api/scripts/semantic-aggregate-readback.mjs)")
    print("NOT_MEASURED: execution-authority proofs (apps/api/prisma/tests/run_execution_authority_smoke.sh)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
