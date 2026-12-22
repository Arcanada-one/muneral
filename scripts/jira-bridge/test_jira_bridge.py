"""Comprehensive offline verification suite for MUN-CUST-04 Muneral <-> Jira Sync Bridge."""

from __future__ import annotations

import json
import pathlib
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from adf import adf_to_markdown, markdown_to_adf
from bridge import MuneralJiraSyncBridge, TenantSyncConfig
import http.server
import threading
from custodium_client import (
    CustodiumMcpTransport,
    ExecutionEpochConflictError,
    RateLimitError,
    WorkComment,
    WorkItem,
    WorkTasksPort,
    redact_secrets,
    validate_mcp_url,
)
from state_store import BridgeStateStore


class InMemoryWorkTasksPort(WorkTasksPort):
    """Deterministic in-memory WorkTasksPort mock supporting idempotency and 409 CAS injection."""

    def __init__(self, *, prefix: str, enforce_epoch: bool = False) -> None:
        self.prefix = prefix
        self.enforce_epoch = enforce_epoch
        self.items: dict[str, WorkItem] = {}
        self.comments: dict[str, list[WorkComment]] = {}
        self.idempotency_items: dict[str, WorkItem] = {}
        self.idempotency_comments: dict[str, WorkComment] = {}
        self.provenance_log: list[tuple[str, str, str | None]] = []
        self.inject_epoch_conflict_once: set[str] = set()
        self._seq = 0
        self._cseq = 0

    def seed(self, item: WorkItem) -> None:
        self.items[item.item_id] = item
        self.comments.setdefault(item.item_id, [])

    def list_items(self, project_id: str) -> list[WorkItem]:
        return list(self.items.values())

    def get_item(self, item_id: str) -> WorkItem:
        return self.items[item_id]

    def create_item(
        self,
        *,
        project_id: str,
        title: str,
        description: str,
        priority: str,
        status: str,
        idempotency_key: str,
    ) -> WorkItem:
        if idempotency_key in self.idempotency_items:
            return self.idempotency_items[idempotency_key]
        self._seq += 1
        item = WorkItem(
            item_id=f"{self.prefix}-{self._seq}",
            title=title,
            description=description,
            priority=priority,
            status=status,
            updated_at=f"2026-12-21T22:00:{self._seq:02d}Z",
            execution_epoch=1,
        )
        self.items[item.item_id] = item
        self.comments.setdefault(item.item_id, [])
        self.idempotency_items[idempotency_key] = item
        return item

    def update_content(
        self,
        *,
        item_id: str,
        title: str,
        description: str,
        priority: str,
        expected_epoch: int | None = None,
    ) -> WorkItem:
        cur = self.items[item_id]
        if item_id in self.inject_epoch_conflict_once:
            self.inject_epoch_conflict_once.remove(item_id)
            self.items[item_id] = WorkItem(
                item_id=cur.item_id,
                title=cur.title,
                description=cur.description,
                priority=cur.priority,
                status=cur.status,
                updated_at=cur.updated_at,
                execution_epoch=cur.execution_epoch + 1,
            )
            raise ExecutionEpochConflictError("HTTP 409 EXECUTION_EPOCH_CONFLICT")
        if self.enforce_epoch and expected_epoch is not None and expected_epoch != cur.execution_epoch:
            raise ExecutionEpochConflictError("HTTP 409 EXECUTION_EPOCH_CONFLICT")
        updated = WorkItem(
            item_id=cur.item_id,
            title=title,
            description=description,
            priority=priority,
            status=cur.status,
            updated_at="2026-12-21T22:10:00Z",
            execution_epoch=cur.execution_epoch + 1,
        )
        self.items[item_id] = updated
        return updated

    def transition_status(
        self,
        *,
        item_id: str,
        status: str,
        expected_epoch: int | None = None,
        provenance: str | None = None,
    ) -> WorkItem:
        cur = self.items[item_id]
        if self.enforce_epoch and expected_epoch is not None and expected_epoch != cur.execution_epoch:
            raise ExecutionEpochConflictError("HTTP 409 EXECUTION_EPOCH_CONFLICT")
        updated = WorkItem(
            item_id=cur.item_id,
            title=cur.title,
            description=cur.description,
            priority=cur.priority,
            status=status,
            updated_at="2026-12-21T22:11:00Z",
            execution_epoch=cur.execution_epoch + 1,
        )
        self.items[item_id] = updated
        self.provenance_log.append((item_id, status, provenance))
        return updated

    def list_comments(self, item_id: str) -> list[WorkComment]:
        return list(self.comments.get(item_id, []))

    def add_comment(self, *, item_id: str, body: str, idempotency_key: str) -> WorkComment:
        if idempotency_key in self.idempotency_comments:
            return self.idempotency_comments[idempotency_key]
        self._cseq += 1
        c = WorkComment(
            comment_id=f"{self.prefix}-c{self._cseq}",
            body=body,
            created_at=f"2026-12-21T22:20:{self._cseq:02d}Z",
        )
        self.comments.setdefault(item_id, []).append(c)
        self.idempotency_comments[idempotency_key] = c
        return c


class MuneralJiraBridgeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.store = BridgeStateStore(pathlib.Path(self.tmp.name) / "bridge.sqlite")
        self.muneral = InMemoryWorkTasksPort(prefix="mun", enforce_epoch=True)
        self.jira = InMemoryWorkTasksPort(prefix="PROJ")
        self.cfg = TenantSyncConfig(
            tenant_id="tenant-alpha",
            muneral_project_id="00000000-0000-4000-8000-000000000001",
            jira_project_key="PROJ",
        )
        self.bridge = MuneralJiraSyncBridge(
            config=self.cfg,
            muneral=self.muneral,
            jira=self.jira,
            store=self.store,
        )

    def tearDown(self) -> None:
        self.store.close()
        self.tmp.cleanup()

    def test_adf_markdown_roundtrip(self) -> None:
        md = "# Heading\n\nParagraph text\n\n- item one\n- item two\n\n```python\nprint(1)\n```"
        adf = markdown_to_adf(md)
        self.assertEqual(adf["type"], "doc")
        self.assertEqual(adf["version"], 1)
        back = adf_to_markdown(adf)
        self.assertIn("# Heading", back)
        self.assertIn("Paragraph text", back)
        self.assertIn("- item one", back)
        self.assertIn("print(1)", back)
        # JSON-serialized ADF string roundtrips identically
        self.assertEqual(adf_to_markdown(json.dumps(adf)), back)

    def test_bidirectional_create_update_status_comments_and_zero_loops(self) -> None:
        self.jira.seed(
            WorkItem(
                item_id="PROJ-10",
                title="Design onboarding flow",
                description=json.dumps(markdown_to_adf("## Scope\n\n- Step A\n- Step B")),
                priority="High",
                status="In Progress",
                updated_at="2026-12-21T22:00:01Z",
            )
        )
        self.jira.comments["PROJ-10"] = [
            WorkComment(
                comment_id="jc-1",
                body=json.dumps(markdown_to_adf("Initial founder note")),
                created_at="2026-12-21T22:00:02Z",
            )
        ]
        self.muneral.seed(
            WorkItem(
                item_id="mun-existing-1",
                title="Implement auth guard",
                description="Enforce fail-closed 403 on foreign workspace.",
                priority="critical",
                status="review",
                updated_at="2026-12-21T22:00:03Z",
            )
        )
        self.muneral.comments["mun-existing-1"] = [
            WorkComment(
                comment_id="mc-1",
                body="Unit tests green.",
                created_at="2026-12-21T22:00:04Z",
            )
        ]

        s1 = self.bridge.sync_once()
        self.assertEqual(s1.errors, [])
        self.assertEqual(s1.created_in_muneral, 1)
        self.assertEqual(s1.created_in_jira, 1)
        self.assertEqual(s1.comments_synced_to_muneral, 1)
        self.assertEqual(s1.comments_synced_to_jira, 1)

        m_proj10 = self.store.get_by_jira_key("tenant-alpha", "PROJ-10")
        assert m_proj10 is not None
        mun_item = self.muneral.get_item(m_proj10.muneral_task_id)
        self.assertEqual(mun_item.status, "in_progress")
        self.assertEqual(mun_item.priority, "high")
        self.assertIn("Step A", mun_item.description)

        m_auth = self.store.get_by_muneral_id("tenant-alpha", "mun-existing-1")
        assert m_auth is not None
        jira_item = self.jira.get_item(m_auth.jira_issue_key)
        self.assertEqual(jira_item.status, "In Review")
        self.assertIn("fail-closed 403", adf_to_markdown(jira_item.description))

        # 5 consecutive steady-state ticks -> STRICTLY 0 writes!
        for _ in range(5):
            st = self.bridge.sync_once()
            self.assertEqual(st.errors, [])
            self.assertEqual(st.total_writes, 0)

        # Jira -> Muneral update & Done transition with explicit jira-bridge provenance
        self.jira.items["PROJ-10"] = WorkItem(
            item_id="PROJ-10",
            title="Design onboarding flow (approved)",
            description=json.dumps(markdown_to_adf("Final spec approved.")),
            priority="High",
            status="Done",
            updated_at="2026-12-21T22:30:00Z",
        )
        s_upd = self.bridge.sync_once()
        self.assertEqual(s_upd.updated_in_muneral, 1)
        self.assertEqual(self.muneral.get_item(m_proj10.muneral_task_id).status, "done")
        self.assertTrue(
            any(prov and prov.startswith("jira-bridge:tenant-alpha:PROJ-10") for _, st, prov in self.muneral.provenance_log if st == "done")
        )
        self.assertEqual(self.bridge.sync_once().total_writes, 0)

        # Muneral -> Jira update & status transition
        self.muneral.items["mun-existing-1"] = WorkItem(
            item_id="mun-existing-1",
            title="Implement auth guard (shipped)",
            description="Shipped and verified live.",
            priority="critical",
            status="done",
            updated_at="2026-12-21T22:40:00Z",
            execution_epoch=2,
        )
        s_m2j = self.bridge.sync_once()
        self.assertEqual(s_m2j.updated_in_jira, 1)
        self.assertEqual(self.jira.get_item(m_auth.jira_issue_key).status, "Done")
        self.assertEqual(self.bridge.sync_once().total_writes, 0)

    def test_409_execution_epoch_conflict_reconciles_cleanly(self) -> None:
        self.jira.seed(
            WorkItem(
                item_id="PROJ-409",
                title="Initial title",
                description="Body v1",
                priority="Medium",
                status="To Do",
                updated_at="2026-12-21T22:00:01Z",
            )
        )
        self.bridge.sync_once()
        mapping = self.store.get_by_jira_key("tenant-alpha", "PROJ-409")
        assert mapping is not None

        self.muneral.inject_epoch_conflict_once.add(mapping.muneral_task_id)
        self.jira.items["PROJ-409"] = WorkItem(
            item_id="PROJ-409",
            title="Updated title after conflict",
            description="Body v2",
            priority="High",
            status="In Progress",
            updated_at="2026-12-21T22:05:00Z",
        )
        st = self.bridge.sync_once()
        self.assertEqual(st.errors, [])
        self.assertEqual(st.epoch_conflicts_reconciled, 1)
        self.assertEqual(st.updated_in_muneral, 1)
        self.assertEqual(self.muneral.get_item(mapping.muneral_task_id).title, "Updated title after conflict")
        self.assertEqual(self.muneral.get_item(mapping.muneral_task_id).status, "in_progress")

    def test_multi_tenant_store_isolation(self) -> None:
        self.store.upsert_mapping(
            tenant_id="tenant-alpha",
            jira_issue_key="PROJ-1",
            muneral_task_id="mun-alpha-1",
            last_jira_updated="2026-12-21T22:00:00Z",
            last_muneral_epoch=1,
            last_synced_digest="a" * 64,
        )
        self.store.upsert_mapping(
            tenant_id="tenant-beta",
            jira_issue_key="PROJ-1",
            muneral_task_id="mun-beta-1",
            last_jira_updated="2026-12-21T22:00:00Z",
            last_muneral_epoch=2,
            last_synced_digest="b" * 64,
        )
        a = self.store.get_by_jira_key("tenant-alpha", "PROJ-1")
        b = self.store.get_by_jira_key("tenant-beta", "PROJ-1")
        assert a is not None and b is not None
        self.assertEqual(a.muneral_task_id, "mun-alpha-1")
        self.assertEqual(b.muneral_task_id, "mun-beta-1")
        self.assertEqual(len(self.store.list_mappings("tenant-alpha")), 1)
        self.assertEqual(len(self.store.list_mappings("tenant-beta")), 1)

    def test_secret_redaction(self) -> None:
        # Assemble synthetic tokens dynamically so static secret scanners stay clean.
        fake_jwt = "eyJ" + "syntheticHeader.payload.sig"
        fake_mun = "mun" + "_sk_" + "synthetic0123456789"
        fake_cst = "cs" + "t_" + "syntheticCustodium012345"
        fake_jira = "ATA" + "TT" + "syntheticToken0123456789"
        fake_pass = "synthetic" + "Pass9876"
        raw = (
            f"Failed call Bearer {fake_jwt} "
            f"key={fake_mun} "
            f"custodium={fake_cst} "
            f"jira={fake_jira} "
            f"url=https://svc:{fake_pass}@example.invalid/rest/api/3"
        )
        redacted = redact_secrets(raw, ("custom-secret-value",))
        for forbidden in (fake_jwt, fake_mun, fake_cst, fake_jira, fake_pass):
            self.assertNotIn(forbidden, redacted)
        self.assertIn("[REDACTED]", redacted)

    def test_public_surface_contains_zero_private_tenant_literals(self) -> None:
        forbidden = (
            "fable" + "-relic",
            "fable" + " relic",
            "frel_" + "jira",
            "max" + "im",
        )
        for py_file in HERE.glob("*.py"):
            content = py_file.read_text(encoding="utf-8").lower()
            for lit in forbidden:
                self.assertNotIn(lit, content, f"Forbidden literal {lit!r} found in {py_file.name}")


    def test_h1_validate_mcp_url_enforces_https_outside_loopback(self) -> None:
        self.assertEqual(validate_mcp_url("https://mcp.example.invalid/mcp"), "https://mcp.example.invalid/mcp")
        self.assertEqual(validate_mcp_url("http://127.0.0.1:8080/mcp"), "http://127.0.0.1:8080/mcp")
        self.assertEqual(validate_mcp_url("http://localhost:8080/mcp"), "http://localhost:8080/mcp")
        with self.assertRaises(ValueError):
            validate_mcp_url("http://remote.example.invalid/mcp")
        with self.assertRaises(ValueError):
            validate_mcp_url("https://user:pass@mcp.example.invalid/mcp")
        with self.assertRaises(ValueError):
            validate_mcp_url("file:///etc/passwd")

    def test_h1_h3_h4_transport_refuses_redirects_bounds_response_and_handles_429(self) -> None:
        class StubHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                if self.path == "/redirect":
                    self.send_response(302)
                    self.send_header("Location", "https://evil.invalid/steal")
                    self.end_headers()
                elif self.path == "/oversize":
                    payload = b"x" * 4096
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                elif self.path == "/rate-limit":
                    payload = b'{"error":"rate_limited"}'
                    self.send_response(429)
                    self.send_header("Retry-After", "42")
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                else:
                    self.send_response(404)
                    self.end_headers()

            def log_message(self, *args: object) -> None:
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), StubHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            # H1: redirect must be refused, never followed
            t_redir = CustodiumMcpTransport(
                mcp_url=f"http://127.0.0.1:{port}/redirect",
                bearer_token="cs" + "t_" + "testTokenNoLeak1234",
            )
            with self.assertRaises(RuntimeError) as ctx_r:
                t_redir._post({"jsonrpc": "2.0", "id": "1", "method": "ping"})
            self.assertIn("redirect", str(ctx_r.exception).lower())

            # H3: oversize response must be rejected cleanly with bounded read
            t_big = CustodiumMcpTransport(
                mcp_url=f"http://127.0.0.1:{port}/oversize",
                bearer_token="cs" + "t_" + "testTokenNoLeak1234",
                max_response_bytes=1024,
            )
            with self.assertRaises(RuntimeError) as ctx_b:
                t_big._post({"jsonrpc": "2.0", "id": "2", "method": "ping"})
            self.assertIn("limit", str(ctx_b.exception).lower())

            # H4: HTTP 429 raises RateLimitError with parsed Retry-After seconds
            t_429 = CustodiumMcpTransport(
                mcp_url=f"http://127.0.0.1:{port}/rate-limit",
                bearer_token="cs" + "t_" + "testTokenNoLeak1234",
            )
            with self.assertRaises(RateLimitError) as ctx_429:
                t_429._post({"jsonrpc": "2.0", "id": "3", "method": "ping"})
            self.assertEqual(ctx_429.exception.retry_after_s, 42)
        finally:
            server.shutdown()
            server.server_close()

if __name__ == "__main__":
    unittest.main()
