# Muneral Arcana — Self-Report (2026-12-16)

- **Repository:** `Arcanada-one/muneral` (`main@66933f6d3d`, API live prod `5668399a72de11b4b06ae5821e9e9652e9f424a5`)
- **Canon revision:** `r1` ([PROJECT-CANON.md](../PROJECT-CANON.md))
- **Generated at:** `2026-12-16T20:42:00Z` by `Muneral-Brain`
- **Machine-readable companion:** [self-report.json](self-report.json) (`ProjectSelfReport/v1`)

## Summary of Changes
- Established dedicated product & architecture lead `Muneral-Brain` (`arcanada`, 2026-12-15/16); drafted validated `PROJECT-CANON.md` v1 for `Arcanada-one/muneral` and landed component canon on `Arcanada-one/muneral-site@0ba44877` (`CONFORMS` LIVE).
- Launched **Control Arcana Work Items Management Center (`my.arcanada.ai/work-items`)** (`MUN-CTRL-01..05`; `Arcana-Design` `MUN-CTRL-02` `ACCEPTED` at `68a98074b3`).
- Reviewed and accepted Custodium `CUST-UNIV-03` (`work.tasks/1` Wave 3.5 with `AEV-R08` walk-to-done guard) and `CUST-UNIV-15` (Wave 5 instant catalog push + pilot spec for 47 `@AgentScope` routes).
- Created Muneral project `growth` (`16887d99-a2ec-4497-b38d-618a61d9d63a`, D133) and pinned two evolution experiments in `munera`: `58787dce` (HTTP 400 `INVALID_UUID`) and `fb9798f1` (`CI & Deploy <= 300 s`).
- Audited all 25 open Dependabot alerts and 11 open legacy PRs (`MUNERAL-P0-SECURITY-AND-LEGACY-PR-TRIAGE-2026-12-16.md`).

## Measured Metrics Snapshot

| Metric | Group | Latest Value | Target | Source & Timestamp |
|---|---|---:|---|---|
| `deployment_frequency` | delivery | `1` / week | `>= 1` / week | GitHub Actions `CI & Deploy` (`48748121537`, 2026-12-11) |
| `lead_time` | delivery | `7.63 min` (`458 s`) | `<= 5 min` (`300 s`) | `CI & Deploy` `48748121537` (`Jest` step `323 s`, 2026-12-11T08:55Z) |
| `tests_on_main` | quality | `100%` pass | `100%` pass | `CI & Deploy` `48748121537` on `5668399a` |
| `security_alerts` | quality | `25` (`1` crit, `13` high) | `0` | `gh api .../dependabot/alerts?state=open` (2026-12-16T08:45Z) |
| `api /health` (point probe) | reliability | HTTP `200` (`v0.4.6`, `5668399a`) | `>= 99.5%` (30d) | Live curl probe (2026-12-16T20:41Z); 30-day availability `NOT_MEASURED` |

## Autonomy State
- `target_level`: **L7** (staged progression, no level skipping)
- `demonstrated_level`: **`NOT_MEASURED`** (no independent assessment certificate issued)
- `authorized_level_cap`: **L2**
- Next unmet gate: **L2** (>=20 distinct scoped tasks with isolation, negative controls, classified errors, and non-author acceptance).

## Open Incidents & Key Risks
1. **`INC-MUN-DEPLOY-5MIN`:** `CI & Deploy` (`458 s`) exceeds 5-minute operator limit (`fa312ac1` held in `review`); fix queued in `fb9798f1`.
2. **`INC-MUN-WEB-502`:** `https://app.muneral.com` returns `502` (`MUN-0084`); human UI deduplicated into `my.arcanada.ai/work-items` (`MUN-CTRL-01..05`).
3. **25 open Dependabot alerts** (1 critical `cross-spawn`, 13 high) + 11 stale legacy PRs; triaged for `Arcana-SWE` P0 Batch 1.

## Explicitly `NOT_MEASURED`
`ready_to_prod_lead_time_p50`, `reviewed_done_share`, live `agent_api_false_403_and_error_rate`, `change_failure_rate`, `time_to_restore`, 30-day `availability`, `api_latency_p95`, full `open_defects_by_severity` (missing `MUN-0052` read grant), `demonstrated_autonomy_level`, `autonomy_share`, `self_heal_events`, `monthly_cost`.
