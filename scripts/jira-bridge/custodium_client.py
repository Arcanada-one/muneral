"""Secret-redacting Custodium Single-MCP client & typed WorkTasksPort interface."""

from __future__ import annotations

import abc
import json
import re
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from typing import Any

MAX_RESPONSE_BYTES = 4 * 1024 * 1024  # 4 MiB hard cap (DEVIL H3)
MAX_ERROR_BYTES = 64 * 1024           # 64 KiB cap on error bodies
MAX_RETRY_AFTER_S = 300
_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})

_SECRET_PATTERNS = (
    re.compile(r"(?i)(Bearer\s+)[A-Za-z0-9._~+/=-]+"),
    re.compile(r"(?i)(Basic\s+)[A-Za-z0-9+/=]+"),
    re.compile(r"\bmun_sk_[A-Za-z0-9_-]{8,}\b"),
    re.compile(r"\bcst_[A-Za-z0-9_-]{8,}\b"),
    re.compile(r"\bATATT[A-Za-z0-9_=-]{10,}\b"),
    re.compile(r"(https?://)([^:@/\s]+):([^@/\s]+)@"),
)


def redact_secrets(text: str, extra_secrets: tuple[str, ...] = ()) -> str:
    """Scrub bearer tokens, Custodium/Muneral/Jira API keys, Basic auth, and URL credentials."""
    cleaned = text
    for secret in extra_secrets:
        if secret and len(secret) >= 6:
            cleaned = cleaned.replace(secret, "[REDACTED]")
    cleaned = _SECRET_PATTERNS[0].sub(r"\1[REDACTED]", cleaned)
    cleaned = _SECRET_PATTERNS[1].sub(r"\1[REDACTED]", cleaned)
    cleaned = _SECRET_PATTERNS[2].sub("[REDACTED]", cleaned)
    cleaned = _SECRET_PATTERNS[3].sub("[REDACTED]", cleaned)
    cleaned = _SECRET_PATTERNS[4].sub("[REDACTED]", cleaned)
    cleaned = _SECRET_PATTERNS[5].sub(r"\1[REDACTED]:[REDACTED]@", cleaned)
    return cleaned


def validate_mcp_url(mcp_url: str) -> str:
    """Enforce https:// outside loopback and refuse embedded URL credentials (DEUS/DEVIL H1)."""
    parsed = urllib.parse.urlsplit((mcp_url or "").strip())
    scheme = parsed.scheme.lower()
    host = (parsed.hostname or "").lower()
    if not host:
        raise ValueError("mcp_url must include a non-empty hostname")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("mcp_url must not contain embedded userinfo credentials")
    if scheme == "https":
        return mcp_url.strip()
    if scheme == "http" and host in _LOOPBACK_HOSTS:
        return mcp_url.strip()
    raise ValueError(
        f"Refusing insecure mcp_url scheme {scheme!r} for non-loopback host {host!r}; https:// is required"
    )


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Never follow HTTP redirects so Authorization headers can never leak across origins (H1)."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        return None


class ExecutionEpochConflictError(RuntimeError):
    """Raised when Muneral returns HTTP 409 EXECUTION_EPOCH_CONFLICT on a stale CAS write."""


class RateLimitError(RuntimeError):
    """Raised on HTTP 429 Too Many Requests with bounded Retry-After seconds (no blind write retry)."""

    def __init__(self, message: str, *, retry_after_s: int | None = None) -> None:
        super().__init__(message)
        self.retry_after_s = retry_after_s


def _parse_retry_after(value: str | None) -> int | None:
    if not value:
        return None
    stripped = value.strip()
    if stripped.isdigit():
        return max(1, min(MAX_RETRY_AFTER_S, int(stripped)))
    return None


@dataclass(frozen=True)
class WorkItem:
    item_id: str
    title: str
    description: str
    priority: str
    status: str
    updated_at: str
    execution_epoch: int = 1


@dataclass(frozen=True)
class WorkComment:
    comment_id: str
    body: str
    created_at: str


class WorkTasksPort(abc.ABC):
    """Abstract port implemented by Custodium Single-MCP adapters and deterministic offline mocks."""

    @abc.abstractmethod
    def list_items(self, project_id: str) -> list[WorkItem]:
        raise NotImplementedError

    @abc.abstractmethod
    def get_item(self, item_id: str) -> WorkItem:
        raise NotImplementedError

    @abc.abstractmethod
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
        raise NotImplementedError

    @abc.abstractmethod
    def update_content(
        self,
        *,
        item_id: str,
        title: str,
        description: str,
        priority: str,
        expected_epoch: int | None = None,
    ) -> WorkItem:
        raise NotImplementedError

    @abc.abstractmethod
    def transition_status(
        self,
        *,
        item_id: str,
        status: str,
        expected_epoch: int | None = None,
        provenance: str | None = None,
    ) -> WorkItem:
        raise NotImplementedError

    @abc.abstractmethod
    def list_comments(self, item_id: str) -> list[WorkComment]:
        raise NotImplementedError

    @abc.abstractmethod
    def add_comment(self, *, item_id: str, body: str, idempotency_key: str) -> WorkComment:
        raise NotImplementedError


class CustodiumMcpTransport:
    """Minimal stdlib JSON-RPC transport for Custodium Single-MCP (`custodium.mcp/2`)."""

    def __init__(
        self,
        *,
        mcp_url: str,
        bearer_token: str,
        timeout_s: float = 30.0,
        max_response_bytes: int = MAX_RESPONSE_BYTES,
    ) -> None:
        self._mcp_url = validate_mcp_url(mcp_url)
        self._token = bearer_token
        self._timeout_s = timeout_s
        self._max_response_bytes = max(1024, int(max_response_bytes))
        self._opener = urllib.request.build_opener(_NoRedirectHandler)
        self._session_id: str | None = None
        self._catalog: dict[str, tuple[str, str]] = {}

    def _post(self, payload: dict[str, Any]) -> dict[str, Any]:
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "User-Agent": "muneral-jira-bridge/1.0",
        }
        if self._session_id:
            headers["Mcp-Session-Id"] = self._session_id
        req = urllib.request.Request(
            self._mcp_url,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
        )
        try:
            with self._opener.open(req, timeout=self._timeout_s) as resp:
                self._session_id = resp.headers.get("Mcp-Session-Id") or self._session_id
                raw_bytes = resp.read(self._max_response_bytes + 1)
                if len(raw_bytes) > self._max_response_bytes:
                    raise RuntimeError(
                        f"MCP response exceeded {self._max_response_bytes} byte limit"
                    )
                raw = raw_bytes.decode("utf-8")
        except urllib.error.HTTPError as exc:
            err_body = exc.read(MAX_ERROR_BYTES).decode("utf-8", errors="replace")
            safe_msg = redact_secrets(f"HTTP {exc.code}: {err_body[:300]}", (self._token,))
            if exc.code in (301, 302, 303, 307, 308):
                raise RuntimeError(f"Refused HTTP redirect ({exc.code}) from MCP endpoint") from None
            if exc.code == 429:
                retry_s = _parse_retry_after(exc.headers.get("Retry-After") if exc.headers else None)
                raise RateLimitError(safe_msg, retry_after_s=retry_s) from None
            if exc.code == 409 or "EXECUTION_EPOCH_CONFLICT" in err_body:
                raise ExecutionEpochConflictError(safe_msg) from None
            raise RuntimeError(safe_msg) from None
        except RateLimitError:
            raise
        except ExecutionEpochConflictError:
            raise
        except Exception as exc:
            raise RuntimeError(redact_secrets(str(exc), (self._token,))) from None

        if raw.lstrip().startswith("event:") or raw.lstrip().startswith("data:"):
            data_lines = [ln[5:].strip() for ln in raw.splitlines() if ln.startswith("data:")]
            return json.loads(data_lines[-1])
        return json.loads(raw)

    def ensure_initialized(self) -> None:
        if self._session_id is not None:
            return
        self._post({
            "jsonrpc": "2.0",
            "id": str(uuid.uuid4()),
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "muneral-jira-bridge", "version": "1.0"},
            },
        })

    def resolve_operation(self, *, project_id: str, operation_id: str) -> tuple[str, str]:
        cap_id = f"{project_id}:{operation_id}"
        if cap_id in self._catalog:
            return self._catalog[cap_id]
        self.ensure_initialized()
        resp = self._post({
            "jsonrpc": "2.0",
            "id": str(uuid.uuid4()),
            "method": "tools/call",
            "params": {"name": "custodium.describe", "arguments": {"id": cap_id}},
        })
        raw = resp["result"]["content"][0]["text"]
        if not raw.lstrip().startswith("{"):
            raise RuntimeError(redact_secrets(f"describe failed for {cap_id}: {raw[:200]}", (self._token,)))
        obj = json.loads(raw)["object"]
        pair = (str(obj["revision"]), str(obj["contract_digest"]))
        self._catalog[cap_id] = pair
        return pair

    def execute(
        self,
        *,
        project_id: str,
        operation_id: str,
        inp: dict[str, Any],
        purpose: str,
    ) -> Any:
        rev, digest = self.resolve_operation(project_id=project_id, operation_id=operation_id)
        resp = self._post({
            "jsonrpc": "2.0",
            "id": str(uuid.uuid4()),
            "method": "tools/call",
            "params": {
                "name": "custodium.execute",
                "arguments": {
                    "mode": "run",
                    "capability_request": {
                        "schema_version": "1",
                        "request_id": str(uuid.uuid4()),
                        "operation_id": operation_id,
                        "operation_version": rev,
                        "contract_digest": digest,
                        "context": {
                            "project_id": project_id,
                            "environment": "production",
                            "purpose": purpose,
                        },
                        "input": inp,
                        "mandate_ref": None,
                        "trace_id": str(uuid.uuid4()),
                    },
                },
            },
        })
        raw = resp["result"]["content"][0]["text"]
        if not raw.lstrip().startswith("{"):
            safe = redact_secrets(raw[:300], (self._token,))
            if "409" in raw or "EXECUTION_EPOCH_CONFLICT" in raw:
                raise ExecutionEpochConflictError(safe)
            raise RuntimeError(safe)
        parsed = json.loads(raw)
        if parsed.get("state") != "succeeded":
            safe = redact_secrets(json.dumps(parsed)[:300], (self._token,))
            if "409" in safe or "EXECUTION_EPOCH_CONFLICT" in safe:
                raise ExecutionEpochConflictError(safe)
            raise RuntimeError(safe)
        return parsed.get("result")
