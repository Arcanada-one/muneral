"""Tenant-partitioned SQLite state store for Muneral <-> Jira bidirectional sync."""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass(frozen=True)
class SyncMapping:
    tenant_id: str
    jira_issue_key: str
    muneral_task_id: str
    last_jira_updated: str
    last_muneral_epoch: int
    last_synced_digest: str
    created_at: str
    updated_at: str


class BridgeStateStore:
    """Durable, tenant-scoped mapping and comment deduplication store (SQLite WAL)."""

    def __init__(self, db_path: str | Path) -> None:
        self._db_path = str(db_path)
        self._conn = sqlite3.connect(self._db_path)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL;")
        self._conn.execute("PRAGMA foreign_keys=ON;")
        self._init_schema()

    def _init_schema(self) -> None:
        self._conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS sync_mappings (
                tenant_id TEXT NOT NULL,
                jira_issue_key TEXT NOT NULL,
                muneral_task_id TEXT NOT NULL,
                last_jira_updated TEXT NOT NULL,
                last_muneral_epoch INTEGER NOT NULL,
                last_synced_digest TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (tenant_id, jira_issue_key),
                UNIQUE (tenant_id, muneral_task_id)
            );

            CREATE TABLE IF NOT EXISTS sync_comments (
                tenant_id TEXT NOT NULL,
                jira_issue_key TEXT NOT NULL,
                jira_comment_id TEXT NOT NULL,
                muneral_comment_id TEXT NOT NULL,
                content_hash TEXT NOT NULL,
                synced_at TEXT NOT NULL,
                PRIMARY KEY (tenant_id, jira_comment_id),
                UNIQUE (tenant_id, muneral_comment_id)
            );
            """
        )
        self._conn.commit()

    def close(self) -> None:
        self._conn.close()

    def get_by_jira_key(self, tenant_id: str, jira_issue_key: str) -> SyncMapping | None:
        row = self._conn.execute(
            "SELECT * FROM sync_mappings WHERE tenant_id = ? AND jira_issue_key = ?",
            (tenant_id, jira_issue_key),
        ).fetchone()
        return self._row_to_mapping(row) if row else None

    def get_by_muneral_id(self, tenant_id: str, muneral_task_id: str) -> SyncMapping | None:
        row = self._conn.execute(
            "SELECT * FROM sync_mappings WHERE tenant_id = ? AND muneral_task_id = ?",
            (tenant_id, muneral_task_id),
        ).fetchone()
        return self._row_to_mapping(row) if row else None

    def list_mappings(self, tenant_id: str) -> list[SyncMapping]:
        rows = self._conn.execute(
            "SELECT * FROM sync_mappings WHERE tenant_id = ? ORDER BY jira_issue_key ASC",
            (tenant_id,),
        ).fetchall()
        return [self._row_to_mapping(r) for r in rows]

    def upsert_mapping(
        self,
        *,
        tenant_id: str,
        jira_issue_key: str,
        muneral_task_id: str,
        last_jira_updated: str,
        last_muneral_epoch: int,
        last_synced_digest: str,
    ) -> SyncMapping:
        now = _utc_now()
        existing = self.get_by_jira_key(tenant_id, jira_issue_key)
        created_at = existing.created_at if existing else now
        self._conn.execute(
            """
            INSERT INTO sync_mappings (
                tenant_id, jira_issue_key, muneral_task_id,
                last_jira_updated, last_muneral_epoch, last_synced_digest,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(tenant_id, jira_issue_key) DO UPDATE SET
                muneral_task_id = excluded.muneral_task_id,
                last_jira_updated = excluded.last_jira_updated,
                last_muneral_epoch = excluded.last_muneral_epoch,
                last_synced_digest = excluded.last_synced_digest,
                updated_at = excluded.updated_at
            """,
            (
                tenant_id,
                jira_issue_key,
                muneral_task_id,
                last_jira_updated,
                int(last_muneral_epoch),
                last_synced_digest,
                created_at,
                now,
            ),
        )
        self._conn.commit()
        return SyncMapping(
            tenant_id=tenant_id,
            jira_issue_key=jira_issue_key,
            muneral_task_id=muneral_task_id,
            last_jira_updated=last_jira_updated,
            last_muneral_epoch=int(last_muneral_epoch),
            last_synced_digest=last_synced_digest,
            created_at=created_at,
            updated_at=now,
        )

    def has_jira_comment(self, tenant_id: str, jira_comment_id: str) -> bool:
        row = self._conn.execute(
            "SELECT 1 FROM sync_comments WHERE tenant_id = ? AND jira_comment_id = ?",
            (tenant_id, jira_comment_id),
        ).fetchone()
        return row is not None

    def has_muneral_comment(self, tenant_id: str, muneral_comment_id: str) -> bool:
        row = self._conn.execute(
            "SELECT 1 FROM sync_comments WHERE tenant_id = ? AND muneral_comment_id = ?",
            (tenant_id, muneral_comment_id),
        ).fetchone()
        return row is not None

    def has_comment_hash(self, tenant_id: str, jira_issue_key: str, content_hash: str) -> bool:
        row = self._conn.execute(
            "SELECT 1 FROM sync_comments WHERE tenant_id = ? AND jira_issue_key = ? AND content_hash = ?",
            (tenant_id, jira_issue_key, content_hash),
        ).fetchone()
        return row is not None

    def record_comment(
        self,
        *,
        tenant_id: str,
        jira_issue_key: str,
        jira_comment_id: str,
        muneral_comment_id: str,
        content_hash: str,
    ) -> None:
        self._conn.execute(
            """
            INSERT OR IGNORE INTO sync_comments (
                tenant_id, jira_issue_key, jira_comment_id,
                muneral_comment_id, content_hash, synced_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (tenant_id, jira_issue_key, jira_comment_id, muneral_comment_id, content_hash, _utc_now()),
        )
        self._conn.commit()

    @staticmethod
    def _row_to_mapping(row: sqlite3.Row) -> SyncMapping:
        return SyncMapping(
            tenant_id=row["tenant_id"],
            jira_issue_key=row["jira_issue_key"],
            muneral_task_id=row["muneral_task_id"],
            last_jira_updated=row["last_jira_updated"],
            last_muneral_epoch=int(row["last_muneral_epoch"]),
            last_synced_digest=row["last_synced_digest"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )
