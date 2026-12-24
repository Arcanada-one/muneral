#!/usr/bin/env python3
"""Fail when CI, tests or scripts of this repository would start a PostgreSQL server.

A text check, not a proof. A green result does NOT see: a GenericContainer of a database image in test code,
compose started from test code, a server started through init.d, an image name held in a variable.

It reads .github/workflows, follows what a run line executes (local scripts,
package.json scripts, make, compose files, local composite actions) and reads all test and script files.
It refuses what it cannot see: a service image that is not on the allowed list, a compose command with no
readable compose file, a remote reusable workflow that is not on the reviewed list.
NOT covered: the inside of remote actions and of the reviewed remote workflows, Dockerfiles, verbs of host
brokers, a command or image name assembled at run time, and a runner that already runs PostgreSQL.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from pathlib import Path

# ---- per repository -------------------------------------------------------------------------------
SELF = {"scripts/ci/no_database_server.py", "scripts/ci/test_no_database_server.py"}
ALLOWED_REMOTE_WORKFLOWS = {"Arcanada-one/datarim/.github/workflows/network-exposure-lint.yml"}
# Reviewed files whose matching lines start nothing. The exemption lapses when the file changes.
REVIEWED = {}
# ---------------------------------------------------------------------------------------------------
ALLOWED_SERVICE = re.compile(r"""^["']?(?:redis|valkey)(?::[\w.-]+)?(?:@sha256:[0-9a-f]+)?["']?$""")
DB = r"(?:postgres|postgresql|postgis|pgvector|timescaledb|paradedb)"
REPO = r"(?:[\w.-]+/)*"
IMAGE = ("database image", re.compile(
    rf"(?<![\w./-]){REPO}{DB}(?:-ha)?(?::(?!//)(?=[\w.-]*\d|latest|alpine)[A-Za-z0-9_][\w.-]*|@sha256:)"))
COMMAND = ("server command", re.compile(
    r"(?<![\w.-])(?:initdb|pg_ctl|pg_ctlcluster|pg_createcluster|pg_virtualenv|postmaster)(?![\w.-])"
    r"|(?:^|[\s\"'/])postgres[\"']?\s+-D\b"))
EMBEDDED = ("embedded server", re.compile(
    r"PostgreSqlContainer|PostgresContainer|testcontainers[./]postgres|embedded-postgres|@testcontainers/postgresql"))
CONTAINER = ("container run", re.compile(
    rf"\b(?:docker|podman|nerdctl)\b.*\b(?:run|create|pull)\b.*[\s\"']{REPO}{DB}(?=[\s\"'@]|$)"))
CODE_RULES = [IMAGE, COMMAND, EMBEDDED, CONTAINER]
RULES = CODE_RULES + [
    ("database image", re.compile(rf"\b(?:image|container):\s*[\"']?{REPO}{DB}[\"']?\s*$")),
    ("image variable", re.compile(rf"\b\w*(?:IMG|IMAGE|img|image)\w*\s*[=:]\s*[\"']?{REPO}{DB}[\"']?\s*(?:$|;)")),
    ("package install", re.compile(
        r"\b(?:apt|apt-get|apk|yum|dnf|brew)\b[^;&|]*\b(?:install|add)\b[^;&|]*"
        r"\bpostgresql(?!-client|-common)(?:-?\d+)?\b")),
    ("package install", re.compile(
        r"\bpip3?\s+install\b[^;&|]*(?:pytest-postgresql|testing\.postgresql|postgresql-wheel|testcontainers)")),
    ("service start", re.compile(
        r"\b(?:service\s+postgresql\s+(?:re)?start|systemctl\s+(?:re)?start\b[^;&|]*postgresql)")),
    ("setup action", re.compile(r"(?i)\buses:\s*\S*postgres")),
    ("server programs named", re.compile(r"\bPGBIN\s*[=:]\s*(?![\"']?/nonexistent)\S")),
]
DATA_SUFFIXES = {".json", ".md", ".yaml", ".yml", ".lock", ".txt", ".sql", ".toml", ".csv", ".prisma", ".log"}
CODE_SUFFIXES = {".py", ".ts", ".tsx", ".js", ".mjs", ".cjs"}
SKIP_DIRS = {"node_modules", ".git", "dist", "dist-test", ".next", "coverage", "__pycache__"}
TEST_DIRS = {"test", "tests", "__tests__", "e2e", "scripts"}


def uncomment(line):
    """Drop a trailing ` # comment` that is not inside quotes."""
    for match in re.finditer(r"\s#", line):
        head = line[:match.start()]
        if head.count('"') % 2 == 0 and head.count("'") % 2 == 0:
            return head
    return line


def logical_lines(text):
    """(number, line) with comment lines dropped and backslash continuations joined."""
    held, start = "", 0
    for number, line in enumerate(text.splitlines(), 1):
        if line.lstrip().startswith(("#", "//", "* ", "/*")):
            continue
        start = start or number
        if line.rstrip().endswith("\\"):
            held += line.rstrip()[:-1] + " "
            continue
        yield start, held + line
        held, start = "", 0
    if held:
        yield start, held


def jobs(text):
    body = re.split(r"(?m)^jobs:\s*$", text, maxsplit=1)
    return re.split(r"(?m)^(?=  [\w-]+:\s*$)", body[1]) if len(body) == 2 else []


def only_callable(text):
    match = re.search(r"(?ms)^on:\s*\n(.*?)(?=^\S)", text)
    return bool(match) and re.findall(r"(?m)^  (\w+):", match.group(1)) == ["workflow_call"]


def called(name, texts):
    for text in texts.values():
        for job in jobs(text):
            if re.search(rf"(?m)^    uses:\s*[\"']?\./\.github/workflows/{re.escape(name)}[\"']?\s*(?:#.*)?$", job) \
                    and not re.search(r"(?m)^    if:\s*(?:false|\$\{\{\s*false\s*\}\})\s*(?:#.*)?$", job):
                return True
    return False


def service_findings(rel, text):
    """Every service image must be on the allowed list; a job container must not be a database."""
    lines = [uncomment(x) for x in text.splitlines() if not x.lstrip().startswith("#")]
    out = []
    for index, line in enumerate(lines):
        match = re.match(r"^(\s*)(?:-\s+)?(services|container):\s*(.*)$", line)
        if not match:
            continue
        indent, key, rest = len(match.group(1)), match.group(2), match.group(3).strip()
        block = [rest] if rest else []
        for follow in lines[index + 1:]:
            if follow.strip() and len(follow) - len(follow.lstrip()) <= indent:
                break
            block.append(follow.strip())
        images = [m.strip() for part in block for m in re.findall(r"\bimage:\s*(\$\{\{.*?\}\}|[^,}\s]+)", part)]
        if key == "container":
            if rest and not rest.startswith("{"):
                images.append(rest)
            out += [f"{rel}: job container by variable or database: {i}" for i in images
                    if i.startswith("${{") or re.search(DB, i)]
            continue
        if not images and any(block):
            out.append(f"{rel}: services block with no readable image")
        out += [f"{rel}: service image not on the allowed list: {i}" for i in images if not ALLOWED_SERVICE.match(i)]
    return out


def repo_files(root):
    found = []
    for folder, folders, names in os.walk(root):
        folders[:] = [f for f in folders if f not in SKIP_DIRS]
        found += [Path(folder, name) for name in names]
    return [path for path in sorted(found) if path.is_file()]


def is_test_or_script(rel):
    parts = rel.parts
    name = parts[-1]
    if rel.suffix not in CODE_SUFFIXES | {".sh", ""} or parts[0] == ".github":
        return False
    return bool(TEST_DIRS.intersection(parts[:-1])) or bool(
        re.search(r"(?:^test_.*\.py|_test\.py|\.(?:spec|test)\.[cm]?[jt]sx?|\.test\.sh)$", name))


def package_scripts(root):
    found = {}
    for path in repo_files(root):
        if path.name == "package.json":
            try:
                scripts = json.loads(path.read_text(encoding="utf-8")).get("scripts", {})
            except (ValueError, AttributeError):
                continue
            for name, command in scripts.items():
                found.setdefault(name, []).append((path.relative_to(root).as_posix(), command))
    return found


def reviewed(root, rel):
    pin = REVIEWED.get(rel)
    return bool(pin) and hashlib.sha256((root / rel).read_bytes()).hexdigest() == pin


def scan(root: Path):
    root = root.resolve()
    texts = {p.name: p.read_text(encoding="utf-8")
             for p in sorted((root / ".github/workflows").glob("*.y*ml"))}
    scripts = package_scripts(root)
    findings, notes, seen, ran_scripts = [], [], set(), set()
    queue = []
    for name, text in texts.items():
        if only_callable(text) and not called(name, texts):
            notes.append(f"not run: {name} is called by no enabled job")
            continue
        queue.append(root / ".github/workflows" / name)

    def apply(rules, rel, number, line):
        for kind, rule in rules:
            if rule.search(line):
                findings.append(f"{rel}:{number}: {kind}: {line.strip()[:120]}")
                return

    def commands(rel, base, rows):
        """Command lines of one file: rules first, then what each line executes."""
        cwds = [root, base]
        for number, line in rows:
            line = uncomment(line)
            if not reviewed(root, rel):
                apply(RULES, rel, number, line)
            remote = re.match(r"\s*(?:-\s+)?uses:\s*[\"']?([\w.-]+/[\w.-]+/\.github/workflows/[^@\s\"']+)@", line)
            if remote and remote.group(1) not in ALLOWED_REMOTE_WORKFLOWS:
                findings.append(f"{rel}:{number}: remote workflow not reviewed: {remote.group(1)}")
            action = re.match(r"\s*(?:-\s+)?uses:\s*[\"']?(\./[^\s\"'#]+)", line)
            if action:
                for leaf in ("action.yml", "action.yaml"):
                    if (root / action.group(1) / leaf).is_file():
                        queue.append((root / action.group(1) / leaf).resolve())
            cwds += [root / d for d in re.findall(r"\bcd\s+[\"']?([\w./-]+)", line)]
            cwds += [root / d for d in re.findall(r"^\s*working-directory:\s*[\"']?([\w./-]+)", line)]
            if re.search(r"\b(?:docker|podman)[ -]compose\b.*\s(?:up|run|start|create)\b", line):
                names = re.findall(r"(?:\s-f|--file)[ =][\"']?([\w./-]+)", line) or [
                    "compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"]
                found = [d / n for d in cwds for n in names if (d / n).is_file()]
                if not found:
                    findings.append(f"{rel}:{number}: compose command with no compose file to read: {line.strip()[:120]}")
                queue.extend(p.resolve() for p in found)
            if re.search(r"(?:^|[;&|(\s])make(?:\s|$)", line):
                queue.extend((d / "Makefile").resolve() for d in cwds if (d / "Makefile").is_file())
            for call in re.findall(r"\b(?:pnpm|npm|yarn|bun|turbo)\b([^;&|]*)", line):
                for token in re.findall(r"[\w:.-]+", call):
                    for where, command in scripts.get(token, []):
                        if (where, token) not in ran_scripts:
                            ran_scripts.add((where, token))
                            commands(f"{where}#{token}", (root / where).parent, [(0, command)])
            if re.search(r"\b(?:bash|sh)\s+-n\b", line):
                continue  # syntax check only
            for token in re.split(r"[\s;&|()<>=]+", line):
                token = re.sub(r"^(?:\$\{\{\s*github\.workspace\s*\}\}|\$\{?\w+\}?|\$\(dirname[^/]*)/", "",
                               token.strip("\"'`,[]"))
                token = token.strip("\"'")
                if not token or token.startswith(("-", "/")) or len(token) > 200:
                    continue
                for directory in cwds:
                    target = (directory / token).resolve()
                    suffix = target.suffix
                    if not target.is_file() or root not in target.parents or suffix in DATA_SUFFIXES:
                        continue
                    if "/" not in token and suffix not in CODE_SUFFIXES | {".sh"}:
                        continue
                    if not SKIP_DIRS.intersection(target.relative_to(root).parts):
                        queue.append(target)

    while queue:
        path = queue.pop(0)
        rel = path.relative_to(root).as_posix()
        if path in seen or rel in SELF:
            continue
        seen.add(path)
        text = path.read_text(encoding="utf-8", errors="replace")
        if rel.startswith(".github/workflows/"):
            findings += service_findings(rel, text)
        if path.suffix in CODE_SUFFIXES:
            if not reviewed(root, rel):
                for number, line in logical_lines(text):
                    apply(CODE_RULES, rel, number, line)
            continue  # a usage line in a program's text is not a command
        commands(rel, path.parent, logical_lines(text))

    for path in repo_files(root):
        rel = path.relative_to(root)
        if path in seen or rel.as_posix() in SELF or not is_test_or_script(rel) or reviewed(root, rel.as_posix()):
            continue
        for number, line in logical_lines(path.read_text(encoding="utf-8", errors="replace")):
            apply(CODE_RULES, rel.as_posix(), number, line)
    return sorted(set(findings)), notes


def main():
    findings, notes = scan(Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[2])
    for note in sorted(set(notes)):
        print(note)
    for finding in findings:
        print(f"::error::CI would start a database server: {finding}")
    print(f"no-database-server: {len(findings)} finding(s)")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
