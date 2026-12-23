# Muneral Arcana — Project canon

Standard: ProjectCanon/v1, `documentation/mandates/project-canon-mandate.md` in `Arcanada-one/arcanada-workspace`.
Authored by `Muneral-Brain` (`arcanada`), delivered to `Arcanada-one/muneral` `main` by integrator `Arcana-SWE`.

## 1. Identity

| Field | Value |
|---|---|
| Project | Muneral Arcana |
| Repository | Arcanada-one/muneral |
| Space | arcanada (`spaces/arcanada/space.yml`, id `muneral`) |
| Task prefix / Muneral project | MUN / `munera` (`e1696c17-7d4d-4072-b1aa-015db9baa638`) |
| Owner role(s) | `Muneral-Brain` (product, architecture, acceptance, project canon, evolution ledger); `Arcana-Brain` (laboratory priority); `Arcana-Design` (web/landing UX & UI) |
| Integrator | `Arcana-SWE` (sole executor/integrator in canonical `/home/dev/arcanada/Projects/Muneral/code` on `main`) |
| Status | active (`api.muneral.com` live; `app.muneral.com` dormant behind compose profile `web`, HTTP 502 as of 2026-12-16) |
| Canon revision | r2, 2026-12-17 |

## 2. Purpose and direction

- **Mission:** Serve as the single authoritative **Work Item & Agent Intent Platform** and execution-evidence ledger for every AI agent and human across the Arcanada galaxy, so every work item has one truth, one owner, bound cryptographic contracts, auditable status transitions, and verifiable delivery receipts.
- **Direction (12 months):** Harden agent-first ergonomics and fail-closed governance (eliminate misleading error codes such as short-UUID false 403s, enforce review-before-done evidence gates, expose durable budget/execution-authority APIs, and activate the trilingual `app.muneral.com` web dashboard with `Arcana-Design` sign-off) while progressing through independently assessed autonomy gates toward L7.
- **North-star metric:** `ready_to_prod_lead_time_p50`.
- **Goals:**

| Id | Goal | Metric | Target | Horizon |
|---|---|---|---|---|
| G1 | Deliver ready Muneral items to verified production faster | `ready_to_prod_lead_time_p50` | Reduce p50 by >=25% vs initial measured baseline (baseline NOT_MEASURED) | 2027-Q1 |
| G2 | Enforce review and evidence discipline on every completed item | `reviewed_done_share` | >=95% of `done` transitions pass through `review` with linked CONTENT evidence and non-author assessor | 2027-Q1 |
| G3 | Eliminate misleading agent API failures (including short-UUID false 403s) | `agent_api_false_403_and_error_rate` | 0% false-403 on malformed UUIDs; total unexpected 4xx/5xx <1% | 2027-Q1 |
| G4 | Keep CI-to-production delivery within the 5-minute laboratory ceiling | `lead_time` | <=5 minutes from push on `main` to verified `/health` read-back | 2026-12-31 |
| G5 | Publish weekly measured self-reports and reach first independent L2 certificate | `demonstrated_autonomy_level` | Weekly `reports/self-report.json` fresh <=7 days; independent L2 certificate issued | 2027-Q1 |

- **Non-goals:** Not a mail transport (use Collective Mailbox), not a secret store (secrets live under host-protected credentials or Custodium), not an external publisher (Publisher mandate applies), and not an execution runtime/orchestrator.

## 3. Autonomy

| Field | Value |
|---|---|
| target_level | L7 (operator direction 2026-12-14, `docs/agents/evolution-engine.md`; staged progression L2 -> L3 -> L4 -> L5 -> L6 -> L7, no level skipping) |
| demonstrated_level | NOT_MEASURED (no current independent assessment certificate per `ArcanadaAutonomy/v1`) |
| authorized_level_cap | L2 (bounded atomic execution with contract, isolation, independent acceptance; no higher delegation grant issued yet) |

| Action class | effective_level | Without a human | Needs a steward decision | Hard gate |
|---|---|---|---|---|
| build and test | NOT_MEASURED | yes: integrator runs local and self-hosted CI suites | no | self-hosted runners only; no GitHub-hosted runners |
| deploy to production | NOT_MEASURED | yes: accepted push to `main` triggers self-hosted deploy broker with `/health` SHA read-back | workflow/broker capability changes or activating dormant `muneral-web` profile | production only via `main` and pipeline; never edit code on servers |
| data migration | NOT_MEASURED | additive forward migrations reviewed at exact head | destructive or schema-breaking migrations (`DEUS-Arcana` / operator) | no irreversible data loss; tested on disposable PostgreSQL 16 |
| external publication | NOT_MEASURED | no | yes | Publisher mandate; public surfaces EN/RU/zh-Hans |
| spending | NOT_MEASURED | no | yes | payments and cost circuit breaker |

- **Capability gaps:** No independent assessment certificate exists yet; missing automated production error-code telemetry for `agent_api_false_403_and_error_rate`, missing automated weekly self-report generation, `app.muneral.com` web surface dormant (HTTP 502), and no tested crash-recovery/SLO drill receipt for L3/L4.
- **Hard gates and state:**
  - cost circuit breaker: durable budget reservation ledger landed in code at `5668399a` (`BudgetLedgerService`, no HTTP surface yet; production breaker `NOT_MEASURED`);
  - fallback: API serves statelessly with PostgreSQL backing; degraded/fail-fast fallback for external dependencies `NOT_MEASURED`;
  - validation: DTO validation (`class-validator`), state-machine transitions (`isValidTransition`), and `graph-admission.yml` / `ci.yml` gates on `main`; gap: `AgentTaskScopeGuard` catches malformed UUID Postgres errors into HTTP 403 before `ParseUUIDPipe`;
  - health and observability: `GET https://api.muneral.com/health` live (HTTP 200, version `0.4.6`, build SHA `5668399a72de11b4b06ae5821e9e9652e9f424a5`, measured 2026-12-16T08:37Z); `https://app.muneral.com` HTTP/2 502 (dormant `web` profile); 30-day availability monitor `NOT_MEASURED`;
  - scoped tools: per-runtime `mun_sk_` API keys (MUN-0066), allowlisted `AgentTaskScopeGuard`, explicit `MUN-0052` project-read grants;
  - tested recovery: `NOT_MEASURED` (no live backup/restore drill receipt yet).

## 4. Path

| Milestone | Evidence gate | Horizon | Owner |
|---|---|---|---|
| M1: Project canon & self-report live on `main` | `project_canon_check.py` exits 0 (`CONFORMS`) on `Arcanada-one/muneral` `main` + first `reports/self-report.json` | 2026-12-23 | `Muneral-Brain`, `Arcana-SWE` |
| M2: Agent API ergonomics & review-gate hardening | Short-UUID requests return 400 `INVALID_UUID` (0% false 403) + `mun --walk` / API review-evidence discipline verified by regression tests and non-author review | 2027-01-15 | `Muneral-Brain`, `Arcana-SWE` |
| M3: L2 independent assessment readiness | >=20 distinct scoped tasks with isolation, negative controls, and non-author acceptance receipts compiled for independent assessor | 2027-Q1 | `Muneral-Brain`, `Arcana-Brain` |
| M4: `app.muneral.com` activation (MUN-0084) | `Arcana-Design` UX/trilingual sign-off, deploy broker probe green on `127.0.0.1:3501/login`, external HTTP 200 read-back without regressing `api.muneral.com/health` | 2027-Q1 | `Arcana-SWE`, `Arcana-Design`, `Muneral-Brain` |

- **Next three steps:**
  1. Integrate `PROJECT-CANON.md`, `README.md` `## Project canon` section, and `AGENTS.md` pointer into `Arcanada-one/muneral` `main` (`Arcana-SWE` integrator; `Muneral-Brain` author; Muneral task to be registered by integrator).
  2. Execute hypothesis `H-Muneral-Brain-20261216-1`: validate UUID syntax in `AgentTaskScopeGuard` before Prisma queries so short/malformed IDs return HTTP 400 `INVALID_UUID` instead of false 403 (`Arcana-SWE` executor; `Muneral-Brain` assessor; Muneral task to be registered).
  3. Grant `MUN-0052` standing project-read access on `munera` (`e1696c17-7d4d-4072-b1aa-015db9baa638`) for `muneral-brain` and reconcile review/closure of `fa312ac1-9c16-49c3-91d0-9b92ffbc618d` (R2.5 budget ledger at `5668399a`) (`Arcana-SWE`, `Arcana-Brain`, `Muneral-Brain`).
- **Verification policy:** Graph-verified change (`documentation/mandates/graph-verified-change-mandate.md`), main-only delivery (`documentation/mandates/main-only-delivery.md`), self-hosted CI (`lint-and-test`, `network-exposure-lint`, `graph-admission`), disposable PostgreSQL 16 proof for DB/concurrency changes, and exact-head `/health` SHA read-back after deploy. Refusal gate: never weaken cross-workspace 403/404 isolation or accept `NOT_MEASURED` as pass. Rollback: forward-revert commit on `main` (no force push, no history rewrite); additive DB migrations stay backward-compatible across one release.
- **Dependencies:**
  - `Arcanada-one/collective-mailbox` canon: `https://github.com/Arcanada-one/collective-mailbox/blob/main/PROJECT-CANON.md`
  - `Arcanada-one/arcanada-workspace` mandates: `https://github.com/Arcanada-one/arcanada-workspace/blob/main/AGENTS.md`

## 5. Reporting contract

### 5.1 Metrics

| metric | definition | unit | source of measurement | collection method | frequency | target | latest value | measured at |
|---|---|---|---|---|---|---|---|---|
| ready_to_prod_lead_time_p50 | Median elapsed time from a Muneral work item entering ready/`in_progress` to verified production read-back (north-star outcome) | minutes | Muneral `activity_log` + deploy read-back receipts | Query `status-transition-counts` / `transition-report` + CI deploy timestamps | weekly | -25% vs baseline | NOT_MEASURED (baseline collector not yet wired) | — |
| reviewed_done_share | Share of items transitioning to `done` that passed through `review` with linked CONTENT evidence and non-author assessor (outcome) | % | Muneral `activity_log` + task artifacts | Weekly query over `done` transitions in workspace | weekly | >=95% | NOT_MEASURED (audit query not yet wired) | — |
| agent_api_false_403_and_error_rate | Share of agent API-key calls returning unexpected 4xx/5xx, with short/non-UUID false-403 count broken out | % (and false-403 count) | `muneral-api` structured HTTP logs + regression test | Log aggregation on `arcana-prd` + unit/e2e probe | weekly | 0% false-403 on malformed UUID; <1% unexpected errors | NOT_MEASURED (live log aggregation not yet wired; 100% false-403 confirmed in `agent-task-scope.guard.ts:219-244`) | 2026-12-16T08:40Z |
| deployment_frequency | Production deploys of `muneral-api` (and `muneral-web` once active) from `main` | count/week | GitHub Actions `ci.yml` deploy job on `main` | GitHub Actions API | weekly | >=1/week when changes land | NOT_MEASURED (GitHub Actions API query not yet run) | — |
| lead_time | Commit timestamp on `main` to verified `/health` SHA match in production | minutes | `ci.yml` run timestamps + `/health` probe | GitHub Actions API | weekly | <=5 | NOT_MEASURED (not yet aggregated) | — |
| change_failure_rate | Production deploys followed by a hotfix or rollback within 7 days | % | `ci.yml` deploy log + incident records | Manual / script correlation | weekly | <=10% | NOT_MEASURED (no incident log yet) | — |
| time_to_restore | Incident open time to verified service restoration (`/health` 200) | minutes | `ops.arcanada.ai/events` + incident records | Per-incident calculation | per incident | <=30 | NOT_MEASURED (no incident baseline recorded) | — |
| availability | Successful `GET https://api.muneral.com/health` HTTP 200 probes / all probes over 30 days | % | External availability monitor | Automated probe | daily | >=99.5% | NOT_MEASURED (point probe HTTP 200 at 2026-12-16T08:37Z; 30-day window monitor not yet wired) | 2026-12-16T08:37Z |
| api_latency_p95 | 95th percentile response time of `api.muneral.com` agent task endpoints | ms | `muneral-api` / nginx request logs | Log percentile extraction | weekly | <=250 | NOT_MEASURED (not yet collected) | — |
| tests_on_main | CI `lint-and-test`, `network-exposure-lint`, and `graph-admission` status on `main` head | pass/fail | GitHub Actions `ci.yml` on `main` | GitHub Actions API | per commit | pass | NOT_MEASURED (API check not yet run for `5668399a`) | — |
| open_defects_by_severity | Open bug tasks in project `munera` grouped by priority (`critical`/`high`/`medium`/`low`) | count by severity | Muneral project `munera` (`e1696c17-7d4d-4072-b1aa-015db9baa638`) | `mun index` (requires `MUN-0052` grant) | weekly | 0 critical | NOT_MEASURED (`mun index` returns 404 without `MUN-0052` grant; own-key slice shows 22 non-done items) | 2026-12-16T08:39Z |
| security_alerts | Open Dependabot and secret-scan alerts on `Arcanada-one/muneral` | count | GitHub Security API | `gh api` check | weekly | 0 | NOT_MEASURED (not yet queried in this cycle) | — |
| demonstrated_autonomy_level | Current independently certified autonomy level and certificate expiry | level + expiry | Assessment certificate registry | Certificate lookup | monthly | L2 first, then staged to L7 | NOT_MEASURED (no certificate issued) | — |
| autonomy_share | Share of `main` changes delivered without human intervention | % | Git history + review records | Commit/review audit | monthly | >=80% at L2+ | NOT_MEASURED (no collector yet) | — |
| self_heal_events | Count of `category: self_heal` events for Muneral | count | `ops.arcanada.ai/events` | Event feed query | monthly | tracked | NOT_MEASURED (not yet queried) | — |
| monthly_cost | Monthly hosting/LLM/infrastructure spend attributed to Muneral | USD/month | Billing / host allocation | Monthly ledger | monthly | within host budget | NOT_MEASURED (shared `arcana-prd` host cost not yet split per service) | — |
| research_questions | Research program questions open/closed | count | N/A | N/A | N/A | N/A | N/A: Muneral is an operational engineering product, not a research program | — |

### 5.2 Formats
- `reports/self-report.json` — machine-readable, schema `ProjectSelfReport/v1` (`documentation/mandates/project-canon-mandate.md` § 5).
- `reports/SELF-REPORT.md` — human summary of the same data: changes since last report, metrics table, goals progress, autonomy state, incidents, risks, and every `NOT_MEASURED` item.

### 5.3 Cadence
At least weekly; on every production release; within 24 hours of any service incident.

### 5.4 Channels
Commit of both artifacts to `Arcanada-one/muneral` `main` (via `Arcana-SWE`); a `report` letter from `Muneral-Brain` with the commit SHA to `DEUS-Arcana` and `DEVIL-Arcana` via the Collective Mailbox; incidents also posted to `ops.arcanada.ai/events`.

### 5.5 Honesty
Every reported value names its source and UTC timestamp. Missing measurements are `NOT_MEASURED` with a reason, never zero and never a pass. Values copied from another role name that role.

## 6. Links
- README: [README.md](README.md)
- Agent instructions: [AGENTS.md](AGENTS.md)
- Latest self-report: [reports/SELF-REPORT.md](reports/SELF-REPORT.md) (pending first weekly generation)
- Agent task contract: [apps/api/docs/agent-task-contract.md](apps/api/docs/agent-task-contract.md)
- Status transition discipline: [docs/how-to/agent-status-transition-discipline.md](docs/how-to/agent-status-transition-discipline.md)
- Web activation runbook: [docs/how-to/activate-muneral-web.md](docs/how-to/activate-muneral-web.md)
- Space registry entry: `https://github.com/Arcanada-one/arcanada-workspace/blob/main/spaces/arcanada/space.yml` (`projects[id=muneral]`)
- Role canon and evolution ledger: `https://github.com/Arcanada-one/collective-mailbox/blob/main/docs/arcanada/roles/Muneral-Brain/CANON.md` and `EVOLUTION.md`

## 7. Canon history

| Revision | Date | Author role | Change |
|---|---|---|---|
| r1 | 2026-12-16 | `Muneral-Brain` | First project canon under ProjectCanon/v1 (drafted in `Muneral-Brain` cycle c001 for `Arcana-SWE` integration) |
| r2 | 2026-12-17 | `Arcana-SWE` | Reposition headline and mission to **Work Item & Agent Intent Platform** (`MUN-SITE-V2-03`) |
