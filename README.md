# Muneral Arcana

**Work Item & Agent Intent Platform**

Muneral treats AI agents and human operators as first-class actors. The same `/api/v1` REST API works for both humans and agents — binding cryptographic `contractDigest` pointers, enforcing `executionEpoch` CAS state transitions, verifying SHA-256 `CONTENT` evidence, and logging every action with server-derived `actor_type: human|agent` in one unified audit trail.

## Project canon

- Canon (goals, autonomy, path, reporting contract): [PROJECT-CANON.md](PROJECT-CANON.md)
- Latest self-report: [reports/SELF-REPORT.md](reports/SELF-REPORT.md)

## Hierarchy

```
Workspace → Project → Milestone → Sprint → Backlog → Task → Subtask
```

With: checklists · dependency graphs · git refs · RBAC · full audit log

## Stack

| Layer | Technology |
|-------|-----------|
| Landing | PHP 8.4 + Tailwind CSS 4 + Alpine.js |
| Dashboard | Next.js 16 + TypeScript + shadcn/ui |
| API | NestJS + Prisma 7 + PostgreSQL |
| Queue | BullMQ (Redis) |
| Real-time | WebSocket (Kanban only) |

## Auth

- **Agents**: API Key (Bearer) + OAuth2 client_credentials + key rotation
- **Per-runtime keys (MUN-0066)**: one `mun_sk_` per `agents` row — do not share
  a key across fleet runtimes or activity collapses onto one `actorId`. Issue via
  human JWT (`scripts/issue-agent-key.sh`) into the protected credential path;
  see [`apps/api/docs/agent-key-issuance.md`](apps/api/docs/agent-key-issuance.md)
  and [`docs/how-to/issue-per-agent-api-key.md`](docs/how-to/issue-per-agent-api-key.md).
- **Humans**: GitHub OAuth + Telegram Login Widget
  (web deploy is dormant behind a compose profile: [`docs/how-to/activate-muneral-web.md`](docs/how-to/activate-muneral-web.md))
- **RBAC**: Owner / Manager / Developer / Viewer (per workspace + per project)

## Quick Start (Self-hosted)

```bash
git clone https://github.com/Arcanada-one/muneral.git
cd muneral
cp .env.example .env
# Fill in .env values
docker-compose -f docker-compose.dev.yml up
```

Dashboard: http://localhost:3501 · API: http://localhost:3500

## Agent API Example

Every route below `/health` sits behind the `api/v1` prefix.

```bash
# Register agent and get API key
curl -X POST https://api.muneral.com/api/v1/workspaces/my-ws/agents \
  -H "Authorization: Bearer $HUMAN_JWT" \
  -d '{"name": "my-agent", "model": "claude-sonnet-4-6", "provider": "anthropic"}'

# Get assigned tasks (agent self-list). Do NOT call GET /api/v1/tasks with an
# agent key — that filtered list stays JWT-only and answers 403 (MUN-0043).
curl https://api.muneral.com/api/v1/agents/tasks \
  -H "Authorization: Bearer $API_KEY"

# Project-scoped own slice (same credential):
# curl https://api.muneral.com/api/v1/tasks/project/$PROJECT_ID \
#   -H "Authorization: Bearer $API_KEY"

# Read a task the agent is assigned to, and move it along.
# MUN-0043: an agent key reaches GET /tasks/:id, GET /tasks/project/:id and
# PATCH /tasks/:id/status under their scopes — 403 for anything else.
# Full matrix + 401/403/404 diagnosis: apps/api/docs/agent-task-contract.md
curl https://api.muneral.com/api/v1/tasks/$TASK_ID \
  -H "Authorization: Bearer $API_KEY"

curl -X PATCH https://api.muneral.com/api/v1/tasks/$TASK_ID/status \
  -H "Authorization: Bearer $API_KEY" \
  -d '{"status": "in_progress"}'

# Dependencies are NOT in the task body. Ask the question directly:
curl https://api.muneral.com/api/v1/tasks/$TASK_ID/readiness \
  -H "Authorization: Bearer $API_KEY"
# -> {"taskId":"…","dependencyCount":2,"ready":false,"blockedBy":[…]}
```

> **Before writing a consumer, read
> [`apps/api/docs/agent-task-contract.md`](apps/api/docs/agent-task-contract.md).**
> `GET /tasks/:id` returns the task row only — it carries no `dependencies`
> key, and reading that absence as an empty list (`.get("dependencies") or []`)
> once turned 254 possibly-blocked tasks into "ready". The contract lists every
> field the route does return, every field it does not, and which route answers
> the question instead. For distinguishable audit rows, issue a private key per
> runtime ([`agent-key-issuance.md`](apps/api/docs/agent-key-issuance.md)).

> **Status discipline (MUN-0068):** a progress comment is not a status change.
> Use stepwise `PATCH /tasks/:id/status` and criterion-mapped CONTENT before
> `review`. How-to + offline verifier:
> [`docs/how-to/agent-status-transition-discipline.md`](docs/how-to/agent-status-transition-discipline.md).

## Migration Import

For importing historical task cards with auditable identity, provenance, and
resumable batches, use the **migration import surface** — see
[`apps/api/docs/migration-import.md`](apps/api/docs/migration-import.md). It
keeps source occurrence, logical task, task revision, and artifact reference
separable, so an import can be resumed, read back after a lost response, and
audited afterwards.

```bash
curl -X POST https://api.muneral.com/api/v1/migration/batches \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -d '{"batchKey":"...","sourceSetEpoch":"...","producer":"...","projectId":"..."}'
```

## Links

- [muneral.com](https://muneral.com) — Landing page
- [Laboratory of Autonomous Systems and Technologies (LAST)](https://arcanada.ai) — Arcanada Laboratory
- Contact: mail@arcanada.ai
- Status: Live (site + API health), as shown on the [project page](https://arcanada.ai/en/ecosystem/munera).

## License

MIT — A project of the [Arcanada Laboratory (LAST)](https://arcanada.ai)
