#!/usr/bin/env python3
"""Controls of the no-database-server check: forms it must refuse and forms it must let pass."""
from __future__ import annotations

import importlib.util
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve()
_spec = importlib.util.spec_from_file_location("guard", HERE.with_name("no_database_server.py"))
guard = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(guard)

HEAD = "on:\n  push:\n    branches: [main]\njobs:\n  a:\n    runs-on: x\n"
W = ".github/workflows/w.yml"


def run(command):
    return HEAD + "    steps:\n      - run: |\n" + "".join(f"          {line}\n" for line in command.split("\n"))


def service(image):
    return HEAD + f"    services:\n      db:\n        image: {image}\n"


def findings(files):
    with tempfile.TemporaryDirectory() as work:
        root = Path(work)
        for name, text in files.items():
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_text(text)
        return guard.scan(root)[0]


def compose(name):
    return {name: "services:\n  d:\n    image: postgres\n"}


def package(scripts):
    return {"package.json": '{"scripts":' + scripts + "}"}


START = "initdb -D d\n"
REFUSED = {
    "server programs named": {W: run("PGBIN=/usr/lib/postgresql/18/bin python3 -B t.py"), "t.py": "pass\n"},
    "service with a tag": {W: service("postgres:16")},
    "service with a comment": {W: service("postgres  # db")},
    "service by digest": {W: service("postgres@sha256:" + "0" * 64)},
    "service of another vendor": {W: service("bitnami/postgresql:16")},
    "service under another name": {W: service("paradedb/paradedb:latest")},
    "service image by matrix": {W: service("${{ matrix.db }}")},
    "service image by variable": {W: service("${{ vars.DB_IMAGE }}")},
    "services as a flow mapping": {W: HEAD + "    services: {db: {image: postgres}}\n"},
    "job container": {W: HEAD + "    container: postgres:16\n"},
    "docker run": {W: run("docker run -d postgres")},
    "docker run quoted": {W: run("docker run -d 'postgres'")},
    "docker run by variable": {W: run('IMG=postgres\ndocker run -d "$IMG"')},
    "compose default file": {W: run("docker compose up -d"), **compose("docker-compose.yml")},
    "compose.yaml": {W: run("docker compose up -d"), **compose("compose.yaml")},
    "compose in a subfolder": {W: run("cd ci && docker compose up -d"), **compose("ci/docker-compose.yml")},
    "compose with no readable file": {W: run("docker compose up -d")},
    "server binary": {W: run("/usr/lib/postgresql/16/bin/postgres -D d &")},
    "initdb": {W: run("initdb -D d")},
    "pg_ctlcluster": {W: run("sudo pg_ctlcluster 16 main start")},
    "package install": {W: run("sudo apt-get -y install postgresql")},
    "package install pinned": {W: run("sudo apt install -y postgresql=16.4-1")},
    "python server package": {W: run("pip install pytest-postgresql")},
    "setup action": {W: HEAD + "    steps:\n      - uses: ikalnytskyi/action-setup-postgres@v7\n"},
    "remote reusable workflow": {W: "on:\n  push:\njobs:\n  a:\n    uses: org/repo/.github/workflows/db.yml@main\n"},
    "local composite action": {W: HEAD + "    steps:\n      - uses: ./.github/actions/db\n",
                               ".github/actions/db/action.yml": "runs:\n  steps:\n    - run: initdb -D d\n"},
    "script by path": {W: run("./ci/x.sh"), "ci/x.sh": START},
    "script without suffix": {W: run("./ci/start-db"), "ci/start-db": START},
    "script after cd": {W: run("cd ci && bash x.sh"), "ci/x.sh": START},
    "script from the workspace variable": {W: run('bash "$GITHUB_WORKSPACE/x.sh"'), "x.sh": START},
    "script behind timeout": {W: run("timeout 60 ./x.sh"), "x.sh": START},
    "testcontainers in a python test": {W: run("python -m pytest"),
                                        "test_x.py": "from testcontainers.postgres import PostgresContainer\n"},
    "testcontainers in a spec": {W: run("pnpm test"), **package('{"test":"vitest run"}'),
                                 "a.spec.ts": "new PostgreSqlContainer()\n"},
    "image string in test support": {"apps/api/test/support/h.ts": "const PG = 'postgres:16-alpine';\n"},
    "docker run in a script nobody calls": {"apps/api/prisma/tests/smoke.sh": "docker run -d postgres:18\n"},
    "package script by filter": {W: run("pnpm --filter x db:up"), **package('{"db:up":"initdb"}')},
    "package script by yarn": {W: run("yarn db:up"), **package('{"db:up":"initdb"}')},
    "nested package script": {W: run("pnpm a"), **package('{"a":"pnpm b","b":"initdb"}')},
    "make": {W: run("make db"), "Makefile": "db:\n\tinitdb -D d\n"},
    "called workflow, plain": {".github/workflows/g.yml": "on:\n  workflow_call:\njobs:\n  s:\n    steps:\n      - run: initdb\n",
                               ".github/workflows/c.yml": "on:\n  push:\njobs:\n  c:\n    uses: './.github/workflows/g.yml'  # x\n"},
}
PASSED = {
    "a redis service": {W: service("redis:7-alpine")},
    "a connection string": {W: run("DATABASE_URL=postgresql://postgres:x@localhost:5432/placeholder pnpm generate")},
    "a client package": {W: run("sudo apt-get install -y postgresql-client")},
    "a comment": {W: run("# docker run -d postgres:16")},
    "a syntax check": {W: run("bash -n ci/x.sh"), "ci/x.sh": START},
    "a workflow that is switched off": {
        ".github/workflows/g.yml": "on:\n  workflow_call:\njobs:\n  s:\n    steps:\n      - run: initdb\n",
        ".github/workflows/c.yml": "on:\n  push:\njobs:\n  c:\n    if: false\n    uses: ./.github/workflows/g.yml\n"},
}


class Controls(unittest.TestCase):
    def test_refused_forms(self):
        for name, files in REFUSED.items():
            with self.subTest(name):
                self.assertTrue(findings(files), name)

    def test_passed_forms(self):
        for name, files in PASSED.items():
            with self.subTest(name):
                self.assertEqual(findings(files), [], name)

    def test_reviewed_exemption_lapses_when_the_file_changes(self):
        import hashlib
        text = "run('pg_ctl')\n"
        files = {W: run("python3 t.py"), "t.py": text}
        guard.REVIEWED["t.py"] = hashlib.sha256(text.encode()).hexdigest()
        try:
            self.assertEqual(findings(files), [])
            self.assertTrue(findings({**files, "t.py": text + "\n"}))
        finally:
            del guard.REVIEWED["t.py"]

    def test_this_repository_starts_none(self):
        self.assertEqual(guard.scan(HERE.parents[2])[0], [])


if __name__ == "__main__":
    unittest.main()
