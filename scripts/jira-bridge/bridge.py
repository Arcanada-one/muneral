#!/usr/bin/env python3
"""Generic tenant-scoped Muneral <-> Jira bidirectional sync bridge (MUN-CUST-04 Phase 1).

Consumes abstract WorkTasksPort endpoints (backed in production by Custodium Single-MCP
`<tenant>-tasks` and `<tenant>-jira`) with:
- Durable tenant-partitioned SQLite mapping & comment deduplication store
- Canonical content-hash + sync-marker loop prevention (0 ping-pong writes on steady-state ticks)
- Deterministic first-write Idempotency-Key generation (0 duplicate creates on retries)
- Retry-safe 409 EXECUTION_EPOCH_CONFLICT reconciliation
- Explicit `jira-bridge` provenance note on external status transitions to `done` (AEV-R08)
- Strict secret redaction on logs/errors and zero hardcoded tenant literals (Galaxy Canon §4)
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from adf import (
    adf_to_markdown,
    append_sync_marker,
    canonical_content_digest,
    comment_content_hash,
    deterministic_idempotency_key,
    extract_sync_marker,
    markdown_to_adf,
    strip_sync_marker,
)
from custodium_client import (
    ExecutionEpochConflictError,
    WorkComment,
    WorkItem,
    WorkTasksPort,
    redact_secrets,
)
from state_store import BridgeStateStore, SyncMapping

DEFAULT_JIRA_TO_MUNERAL_STATUS: dict[str, str] = {
    "to do": "todo",
    "open": "todo",
    "backlog": "todo",
    "in progress": "in_progress",
    "in review": "review",
    "review": "review",
    "blocked": "blocked",
    "done": "done",
    "closed": "done",
    "cancelled": "cancelled",
}

DEFAULT_MUNERAL_TO_JIRA_STATUS: dict[str, str] = {
    "todo": "To Do",
    "in_progress": "In Progress",
    "review": "In Review",
    "blocked": "Blocked",
    "done": "Done",
    "cancelled": "Cancelled",
}

DEFAULT_PRIORITY_MAP: dict[str, str] = {
    "highest": "critical",
    "critical": "critical",
    "high": "high",
    "medium": "medium",
    "low": "low",
    "lowest": "low",
}


@dataclass(frozen=True)
class TenantSyncConfig:
    tenant_id: str
    muneral_project_id: str
    jira_project_key: str
    jira_to_muneral_status: dict[str, str] = field(default_factory=lambda: dict(DEFAULT_JIRA_TO_MUNERAL_STATUS))
    muneral_to_jira_status: dict[str, str] = field(default_factory=lambda: dict(DEFAULT_MUNERAL_TO_JIRA_STATUS))
    priority_map: dict[str, str] = field(default_factory=lambda: dict(DEFAULT_PRIORITY_MAP))
    max_conflict_retries: int = 2

    @classmethod
    def from_json_file(cls, path: str | Path) -> "TenantSyncConfig":
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
        return cls(
            tenant_id=str(raw["tenant_id"]).strip(),
            muneral_project_id=str(raw["muneral_project_id"]).strip(),
            jira_project_key=str(raw["jira_project_key"]).strip(),
            jira_to_muneral_status={
                k.strip().lower(): v.strip().lower()
                for k, v in (raw.get("jira_to_muneral_status") or DEFAULT_JIRA_TO_MUNERAL_STATUS).items()
            },
            muneral_to_jira_status={
                k.strip().lower(): str(v).strip()
                for k, v in (raw.get("muneral_to_jira_status") or DEFAULT_MUNERAL_TO_JIRA_STATUS).items()
            },
            priority_map={
                k.strip().lower(): v.strip().lower()
                for k, v in (raw.get("priority_map") or DEFAULT_PRIORITY_MAP).items()
            },
            max_conflict_retries=int(raw.get("max_conflict_retries", 2)),
        )


@dataclass
class SyncTickStats:
    created_in_muneral: int = 0
    created_in_jira: int = 0
    updated_in_muneral: int = 0
    updated_in_jira: int = 0
    comments_synced_to_muneral: int = 0
    comments_synced_to_jira: int = 0
    epoch_conflicts_reconciled: int = 0
    errors: list[str] = field(default_factory=list)

    @property
    def total_writes(self) -> int:
        return (
            self.created_in_muneral
            + self.created_in_jira
            + self.updated_in_muneral
            + self.updated_in_jira
            + self.comments_synced_to_muneral
            + self.comments_synced_to_jira
        )


class MuneralJiraSyncBridge:
    """Idempotent bidirectional polling sync engine for one tenant contour."""

    def __init__(
        self,
        *,
        config: TenantSyncConfig,
        muneral: WorkTasksPort,
        jira: WorkTasksPort,
        store: BridgeStateStore,
    ) -> None:
        self._cfg = config
        self._muneral = muneral
        self._jira = jira
        self._store = store

    def _map_jira_status(self, jira_status: str) -> str:
        return self._cfg.jira_to_muneral_status.get(jira_status.strip().lower(), "todo")

    def _map_muneral_status(self, muneral_status: str) -> str:
        return self._cfg.muneral_to_jira_status.get(muneral_status.strip().lower(), "To Do")

    def _map_priority(self, priority: str) -> str:
        return self._cfg.priority_map.get(priority.strip().lower(), "medium")

    def _digest_jira(self, item: WorkItem) -> str:
        md = adf_to_markdown(item.description)
        return canonical_content_digest(
            title=item.title,
            description=md,
            priority=self._map_priority(item.priority),
            status=self._map_jira_status(item.status),
        )

    def _digest_muneral(self, item: WorkItem) -> str:
        return canonical_content_digest(
            title=item.title,
            description=item.description,
            priority=self._map_priority(item.priority),
            status=item.status.strip().lower(),
        )

    def _sync_muneral_update_with_cas(
        self,
        *,
        mapping: SyncMapping,
        jira_item: WorkItem,
        target_status: str,
        target_priority: str,
        target_desc_marked: str,
        stats: SyncTickStats,
    ) -> WorkItem:
        """Apply content + status updates to Muneral with 409 EXECUTION_EPOCH_CONFLICT retry."""
        current = self._muneral.get_item(mapping.muneral_task_id)
        for attempt in range(self._cfg.max_conflict_retries + 1):
            try:
                updated = self._muneral.update_content(
                    item_id=current.item_id,
                    title=jira_item.title,
                    description=target_desc_marked,
                    priority=target_priority,
                    expected_epoch=current.execution_epoch,
                )
                if updated.status.strip().lower() != target_status:
                    provenance = (
                        f"jira-bridge:{self._cfg.tenant_id}:{jira_item.item_id}"
                        if target_status == "done"
                        else None
                    )
                    updated = self._muneral.transition_status(
                        item_id=updated.item_id,
                        status=target_status,
                        expected_epoch=updated.execution_epoch,
                        provenance=provenance,
                    )
                return updated
            except ExecutionEpochConflictError:
                stats.epoch_conflicts_reconciled += 1
                if attempt >= self._cfg.max_conflict_retries:
                    raise
                current = self._muneral.get_item(mapping.muneral_task_id)
        raise RuntimeError("unreachable")

    def _sync_comments_for_pair(
        self,
        *,
        jira_key: str,
        muneral_id: str,
        stats: SyncTickStats,
    ) -> None:
        tid = self._cfg.tenant_id

        for jc in self._jira.list_comments(jira_key):
            if self._store.has_jira_comment(tid, jc.comment_id):
                continue
            md = adf_to_markdown(jc.body)
            marker = extract_sync_marker(md)
            if marker and marker.get("origin") == "muneral":
                continue
            chash = comment_content_hash(md)
            if self._store.has_comment_hash(tid, jira_key, chash):
                continue
            marked_md = append_sync_marker(md, origin="jira", content_hash=chash)
            idem = deterministic_idempotency_key(
                tenant_id=tid, source_side="jira-comment", source_id=jc.comment_id
            )
            mc = self._muneral.add_comment(item_id=muneral_id, body=marked_md, idempotency_key=idem)
            self._store.record_comment(
                tenant_id=tid,
                jira_issue_key=jira_key,
                jira_comment_id=jc.comment_id,
                muneral_comment_id=mc.comment_id,
                content_hash=chash,
            )
            stats.comments_synced_to_muneral += 1

        for mc in self._muneral.list_comments(muneral_id):
            if self._store.has_muneral_comment(tid, mc.comment_id):
                continue
            marker = extract_sync_marker(mc.body)
            if marker and marker.get("origin") == "jira":
                continue
            chash = comment_content_hash(mc.body)
            if self._store.has_comment_hash(tid, jira_key, chash):
                continue
            marked_md = append_sync_marker(mc.body, origin="muneral", content_hash=chash)
            adf_body: Any = json.dumps(markdown_to_adf(marked_md), ensure_ascii=False)
            idem = deterministic_idempotency_key(
                tenant_id=tid, source_side="muneral-comment", source_id=mc.comment_id
            )
            jc = self._jira.add_comment(item_id=jira_key, body=adf_body, idempotency_key=idem)
            self._store.record_comment(
                tenant_id=tid,
                jira_issue_key=jira_key,
                jira_comment_id=jc.comment_id,
                muneral_comment_id=mc.comment_id,
                content_hash=chash,
            )
            stats.comments_synced_to_jira += 1

    def sync_once(self) -> SyncTickStats:
        """Run one deterministic, idempotent bidirectional sync tick."""
        stats = SyncTickStats()
        tid = self._cfg.tenant_id

        jira_items = {it.item_id: it for it in self._jira.list_items(self._cfg.jira_project_key)}
        muneral_items = {it.item_id: it for it in self._muneral.list_items(self._cfg.muneral_project_id)}

        for jira_key, j_item in sorted(jira_items.items()):
            try:
                mapping = self._store.get_by_jira_key(tid, jira_key)
                j_md = strip_sync_marker(adf_to_markdown(j_item.description))
                j_status = self._map_jira_status(j_item.status)
                j_priority = self._map_priority(j_item.priority)
                j_digest = self._digest_jira(j_item)

                if mapping is None:
                    marked_md = append_sync_marker(j_md, origin="jira", content_hash=j_digest)
                    idem = deterministic_idempotency_key(
                        tenant_id=tid, source_side="jira-issue", source_id=jira_key
                    )
                    created = self._muneral.create_item(
                        project_id=self._cfg.muneral_project_id,
                        title=j_item.title,
                        description=marked_md,
                        priority=j_priority,
                        status=j_status,
                        idempotency_key=idem,
                    )
                    muneral_items[created.item_id] = created
                    mapping = self._store.upsert_mapping(
                        tenant_id=tid,
                        jira_issue_key=jira_key,
                        muneral_task_id=created.item_id,
                        last_jira_updated=j_item.updated_at,
                        last_muneral_epoch=created.execution_epoch,
                        last_synced_digest=j_digest,
                    )
                    stats.created_in_muneral += 1
                else:
                    m_item = muneral_items.get(mapping.muneral_task_id)
                    m_digest = self._digest_muneral(m_item) if m_item else mapping.last_synced_digest
                    jira_changed = j_digest != mapping.last_synced_digest
                    muneral_changed = m_digest != mapping.last_synced_digest

                    if jira_changed and (not muneral_changed or j_item.updated_at >= (m_item.updated_at if m_item else "")):
                        marked_md = append_sync_marker(j_md, origin="jira", content_hash=j_digest)
                        updated = self._sync_muneral_update_with_cas(
                            mapping=mapping,
                            jira_item=j_item,
                            target_status=j_status,
                            target_priority=j_priority,
                            target_desc_marked=marked_md,
                            stats=stats,
                        )
                        muneral_items[updated.item_id] = updated
                        mapping = self._store.upsert_mapping(
                            tenant_id=tid,
                            jira_issue_key=jira_key,
                            muneral_task_id=updated.item_id,
                            last_jira_updated=j_item.updated_at,
                            last_muneral_epoch=updated.execution_epoch,
                            last_synced_digest=j_digest,
                        )
                        stats.updated_in_muneral += 1

                self._sync_comments_for_pair(
                    jira_key=mapping.jira_issue_key,
                    muneral_id=mapping.muneral_task_id,
                    stats=stats,
                )
            except Exception as exc:
                stats.errors.append(redact_secrets(f"jira->{jira_key}: {exc}"))

        for m_id, m_item in sorted(muneral_items.items()):
            try:
                mapping = self._store.get_by_muneral_id(tid, m_id)
                m_md = strip_sync_marker(m_item.description)
                m_priority = self._map_priority(m_item.priority)
                m_digest = self._digest_muneral(m_item)
                j_status_target = self._map_muneral_status(m_item.status)

                if mapping is None:
                    marked_md = append_sync_marker(m_md, origin="muneral", content_hash=m_digest)
                    adf_json = json.dumps(markdown_to_adf(marked_md), ensure_ascii=False)
                    idem = deterministic_idempotency_key(
                        tenant_id=tid, source_side="muneral-task", source_id=m_id
                    )
                    created_j = self._jira.create_item(
                        project_id=self._cfg.jira_project_key,
                        title=m_item.title,
                        description=adf_json,
                        priority=m_priority,
                        status=j_status_target,
                        idempotency_key=idem,
                    )
                    mapping = self._store.upsert_mapping(
                        tenant_id=tid,
                        jira_issue_key=created_j.item_id,
                        muneral_task_id=m_id,
                        last_jira_updated=created_j.updated_at,
                        last_muneral_epoch=m_item.execution_epoch,
                        last_synced_digest=m_digest,
                    )
                    stats.created_in_jira += 1
                    self._sync_comments_for_pair(
                        jira_key=mapping.jira_issue_key,
                        muneral_id=mapping.muneral_task_id,
                        stats=stats,
                    )
                elif m_digest != mapping.last_synced_digest:
                    marked_md = append_sync_marker(m_md, origin="muneral", content_hash=m_digest)
                    adf_json = json.dumps(markdown_to_adf(marked_md), ensure_ascii=False)
                    updated_j = self._jira.update_content(
                        item_id=mapping.jira_issue_key,
                        title=m_item.title,
                        description=adf_json,
                        priority=m_priority,
                    )
                    if updated_j.status.strip().lower() != j_status_target.strip().lower():
                        updated_j = self._jira.transition_status(
                            item_id=mapping.jira_issue_key,
                            status=j_status_target,
                        )
                    self._store.upsert_mapping(
                        tenant_id=tid,
                        jira_issue_key=mapping.jira_issue_key,
                        muneral_task_id=m_id,
                        last_jira_updated=updated_j.updated_at,
                        last_muneral_epoch=m_item.execution_epoch,
                        last_synced_digest=m_digest,
                    )
                    stats.updated_in_jira += 1
                    self._sync_comments_for_pair(
                        jira_key=mapping.jira_issue_key,
                        muneral_id=mapping.muneral_task_id,
                        stats=stats,
                    )
            except Exception as exc:
                stats.errors.append(redact_secrets(f"muneral->{m_id}: {exc}"))

        return stats
