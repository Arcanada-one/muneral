"""Bidirectional Atlassian Document Format (ADF) <-> Markdown helpers and canonical hashing."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any

SYNC_MARKER_PREFIX = "<!-- work-bridge:v1 "
SYNC_MARKER_RE = re.compile(r"\n?<!--\s*work-bridge:v1\s+([^>]+?)\s*-->\s*$", re.DOTALL)


def strip_sync_marker(text: str | None) -> str:
    """Remove trailing bridge provenance marker before computing canonical content hashes."""
    if not text:
        return ""
    return SYNC_MARKER_RE.sub("", text).rstrip()


def append_sync_marker(text: str, *, origin: str, content_hash: str) -> str:
    """Attach an idempotent sync origin marker so bridged writes never re-trigger loops."""
    base = strip_sync_marker(text)
    marker = f"{SYNC_MARKER_PREFIX}origin={origin} hash={content_hash} -->"
    return f"{base}\n\n{marker}" if base else marker


def extract_sync_marker(text: str | None) -> dict[str, str] | None:
    """Extract key=value fields from a trailing bridge marker, or None if absent."""
    if not text:
        return None
    m = SYNC_MARKER_RE.search(text)
    if not m:
        return None
    out: dict[str, str] = {}
    for token in m.group(1).split():
        if "=" in token:
            k, v = token.split("=", 1)
            out[k.strip()] = v.strip()
    return out or None


def canonical_content_digest(
    *,
    title: str,
    description: str | None,
    priority: str,
    status: str,
) -> str:
    """Compute a deterministic SHA-256 digest of canonical normalized item fields."""
    payload = {
        "title": " ".join((title or "").strip().split()),
        "description": strip_sync_marker(description).replace("\r\n", "\n").strip(),
        "priority": (priority or "medium").strip().lower(),
        "status": (status or "todo").strip().lower(),
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def comment_content_hash(body: str) -> str:
    """Compute canonical SHA-256 hash of comment body ignoring bridge markers & CRLF."""
    norm = strip_sync_marker(body).replace("\r\n", "\n").strip()
    return hashlib.sha256(norm.encode("utf-8")).hexdigest()


def deterministic_idempotency_key(*, tenant_id: str, source_side: str, source_id: str) -> str:
    """Build a printable ASCII idempotency key (<= 64 chars) for retry-safe first writes."""
    raw = f"bridge:v1:{tenant_id}:{source_side}:{source_id}".encode("utf-8")
    return f"wb-{hashlib.sha256(raw).hexdigest()[:40]}"


def markdown_to_adf(markdown: str | None) -> dict[str, Any]:
    """Convert common Markdown blocks (headings, lists, code fences, paragraphs) to Jira ADF v1."""
    text = (markdown or "").replace("\r\n", "\n").strip()
    if not text:
        return {"type": "doc", "version": 1, "content": []}

    lines = text.split("\n")
    content: list[dict[str, Any]] = []
    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if not stripped:
            i += 1
            continue

        if stripped.startswith("```"):
            lang = stripped[3:].strip() or None
            code_lines: list[str] = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith("```"):
                code_lines.append(lines[i])
                i += 1
            if i < len(lines):
                i += 1
            node: dict[str, Any] = {
                "type": "codeBlock",
                "content": [{"type": "text", "text": "\n".join(code_lines)}],
            }
            if lang:
                node["attrs"] = {"language": lang}
            content.append(node)
            continue

        h_match = re.match(r"^(#{1,6})\s+(.*)$", stripped)
        if h_match:
            level = len(h_match.group(1))
            content.append({
                "type": "heading",
                "attrs": {"level": level},
                "content": [{"type": "text", "text": h_match.group(2).strip()}],
            })
            i += 1
            continue

        if re.match(r"^[-*]\s+", stripped):
            items: list[dict[str, Any]] = []
            while i < len(lines) and re.match(r"^[-*]\s+", lines[i].strip()):
                item_text = re.sub(r"^[-*]\s+", "", lines[i].strip())
                items.append({
                    "type": "listItem",
                    "content": [{
                        "type": "paragraph",
                        "content": [{"type": "text", "text": item_text}],
                    }],
                })
                i += 1
            content.append({"type": "bulletList", "content": items})
            continue

        para_lines: list[str] = []
        while (
            i < len(lines)
            and lines[i].strip()
            and not lines[i].strip().startswith("```")
            and not re.match(r"^#{1,6}\s+", lines[i].strip())
            and not re.match(r"^[-*]\s+", lines[i].strip())
        ):
            para_lines.append(lines[i].rstrip())
            i += 1
        content.append({
            "type": "paragraph",
            "content": [{"type": "text", "text": "\n".join(para_lines)}],
        })

    return {"type": "doc", "version": 1, "content": content}


def adf_to_markdown(adf: Any) -> str:
    """Convert a Jira ADF v1 dict, JSON-serialized ADF string, or plain string cleanly to Markdown."""
    if adf is None:
        return ""
    if isinstance(adf, str):
        stripped = adf.strip()
        if stripped.startswith("{") and '"type"' in stripped:
            try:
                parsed = json.loads(stripped)
                if isinstance(parsed, dict) and parsed.get("type") == "doc":
                    adf = parsed
                else:
                    return adf
            except json.JSONDecodeError:
                return adf
        else:
            return adf
    if not isinstance(adf, dict):
        return str(adf)

    def render_inline(nodes: list[dict[str, Any]]) -> str:
        parts: list[str] = []
        for n in nodes:
            ntype = n.get("type")
            if ntype == "text":
                parts.append(str(n.get("text", "")))
            elif ntype == "hardBreak":
                parts.append("\n")
            elif ntype == "mention":
                parts.append(str((n.get("attrs") or {}).get("text", "@user")))
            elif isinstance(n.get("content"), list):
                parts.append(render_inline(n["content"]))
        return "".join(parts)

    blocks: list[str] = []
    for node in adf.get("content") or []:
        if not isinstance(node, dict):
            continue
        ntype = node.get("type")
        children = node.get("content") or []
        if ntype == "heading":
            level = int((node.get("attrs") or {}).get("level", 1))
            level = max(1, min(6, level))
            blocks.append(f"{'#' * level} {render_inline(children)}")
        elif ntype == "paragraph":
            blocks.append(render_inline(children))
        elif ntype == "codeBlock":
            lang = (node.get("attrs") or {}).get("language") or ""
            blocks.append(f"```{lang}\n{render_inline(children)}\n```")
        elif ntype == "bulletList":
            li_lines: list[str] = []
            for item in children:
                item_text = adf_to_markdown({"type": "doc", "content": item.get("content") or []}).strip()
                li_lines.append(f"- {item_text}")
            blocks.append("\n".join(li_lines))
        elif ntype == "orderedList":
            li_lines = []
            for idx, item in enumerate(children, start=1):
                item_text = adf_to_markdown({"type": "doc", "content": item.get("content") or []}).strip()
                li_lines.append(f"{idx}. {item_text}")
            blocks.append("\n".join(li_lines))
        elif isinstance(children, list):
            rendered = render_inline(children).strip()
            if rendered:
                blocks.append(rendered)

    return "\n\n".join(b for b in blocks if b).strip()
