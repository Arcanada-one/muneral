#!/usr/bin/env bash
set -euo pipefail
IFS=$'\n\t'

# MUN-0020 execution-authority database proofs.
# Runs on an existing, empty test database that the caller names in
# MUNERAL_SMOKE_DATABASE_URL (a database whose name ends in "_test"). It applies
# all committed migrations and runs the contract proofs. It starts no server.
# Without that variable it fails: an unrun proof is not a passing one.
# The password belongs in PGPASSWORD or a password file, not in the URL.

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PRISMA_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd -- "$PRISMA_DIR/../../.." && pwd)"

if [[ -z "${MUNERAL_SMOKE_DATABASE_URL:-}" ]]; then
  echo 'NOT_MEASURED: execution-authority database proofs: MUNERAL_SMOKE_DATABASE_URL is not set' >&2
  exit 3
fi
pg_url="$MUNERAL_SMOKE_DATABASE_URL"
pg_db="${pg_url%%\?*}"
pg_db="${pg_db##*/}"
if [[ ! "$pg_db" =~ ^[A-Za-z0-9_]+_test$ || "$pg_db" == *prod* ]]; then
  echo "refusing database name '$pg_db': it must end in _test and not contain prod" >&2
  exit 2
fi

pg_psql() {
  psql "$pg_url" -X -v ON_ERROR_STOP=1 -At "$@"
}

if ! table_count="$(pg_psql -c "SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname = 'public'")"; then
  echo 'the test database does not answer' >&2
  exit 1
fi
if [[ "$table_count" != '0' ]]; then
  echo "refusing: the test database already has $table_count public tables, it must be empty" >&2
  exit 2
fi
echo 'MUNERAL_EXEC_AUTH_PHASE_FINAL_POSTGRES_READY'

export MUN0020_DB_URL="$pg_url"

# ---- Apply all committed migrations in order ----
pg_psql -f - < "$PRISMA_DIR/migrations/20260607103126_init_schema/migration.sql" >/dev/null
echo 'MUNERAL_EXEC_AUTH_PHASE_INIT_SCHEMA_APPLIED'
pg_psql -f - < "$PRISMA_DIR/migrations/20260607200000_add_field_tracking/migration.sql" >/dev/null
echo 'MUNERAL_EXEC_AUTH_PHASE_FIELD_TRACKING_APPLIED'
pg_psql -f - < "$PRISMA_DIR/migrations/20260715170000_add_muneral_kb_task_changes/migration.sql" >/dev/null
echo 'MUNERAL_EXEC_AUTH_PHASE_KB_REGISTRY_APPLIED'
pg_psql -f - < "$PRISMA_DIR/migrations/20260730000000_add_execution_authority/migration.sql" >/dev/null
echo 'MUNERAL_EXEC_AUTH_PHASE_EXECUTION_AUTHORITY_APPLIED'
pg_psql -f - < "$PRISMA_DIR/migrations/20260730010000_add_outbox_relay/migration.sql" >/dev/null
echo 'MUNERAL_EXEC_AUTH_PHASE_OUTBOX_RELAY_APPLIED'
pg_psql -f - < "$PRISMA_DIR/migrations/20260731010000_add_committed_result_refs/migration.sql" >/dev/null
echo 'MUNERAL_EXEC_AUTH_PHASE_COMMITTED_RESULT_REFS_APPLIED'
pg_psql -f - < "$PRISMA_DIR/migrations/20260731090000_add_execution_truncate_guard/migration.sql" >/dev/null
echo 'MUNERAL_EXEC_AUTH_PHASE_TRUNCATE_GUARD_APPLIED'

# ---- Preseed minimal workspace/project/task rows ----
pg_psql -f - < "$SCRIPT_DIR/execution_authority_preseed.sql" >/dev/null
echo 'MUNERAL_EXEC_AUTH_PHASE_PRESEED_APPLIED'

# ---- Run contract proofs ----
smoke_status=0
smoke_output="$(pg_psql -f - < "$SCRIPT_DIR/execution_authority_smoke.sql" 2>&1)" ||
  smoke_status="$?"
if [[ "$smoke_status" -ne 0 ]]; then
  echo "execution-authority SQL proofs failed (psql exit $smoke_status)" >&2
  echo "--- smoke output ---" >&2
  echo "$smoke_output" >&2
  exit "$smoke_status"
fi
echo 'MUNERAL_EXEC_AUTH_PHASE_SQL_PROOFS_EXECUTED'
if ! grep -qF 'MUNERAL_EXEC_AUTH_SMOKE_PASS' <<< "$smoke_output"; then
  echo 'execution-authority smoke did not emit its success marker' >&2
  echo "--- smoke output ---" >&2
  echo "$smoke_output" >&2
  exit 1
fi

# ---- Count individual proof passes ----
# 13/14 are the TRUNCATE-guard proofs and 15 the retry-to-success lifecycle that
# gives proof 9 a discriminating journal. They carry appended numbers so the
# existing ordered scenario did not have to be renumbered.
for proof_num in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  marker="MUNERAL_EXEC_AUTH_PROOF_${proof_num}_PASS"
  if ! grep -qF "$marker" <<< "$smoke_output"; then
    echo "Proof $proof_num did not pass" >&2
    exit 1
  fi
done

# ---- Rollback refusal proof (real rollback.sql execution) ----
# Single-row deterministic fingerprint: trigger + sorted index set + row counts.
fingerprint_sql()
{
  pg_psql -f - << 'ENDFP'
SELECT
  (SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
                  WHERE tgname = 'task_execution_transitions_append_only'))::text
  || ' | truncate_guards=' ||
  (SELECT string_agg(tgname, ',' ORDER BY tgname)
   FROM pg_catalog.pg_trigger
   WHERE tgname IN ('task_execution_transitions_no_truncate',
                    'task_execution_attempts_no_truncate'))
  || ' | ' ||
  (SELECT string_agg(indexname, ',' ORDER BY indexname)
   FROM pg_catalog.pg_indexes
   WHERE indexname IN ('idx_task_exec_attempts_task_id',
                       'idx_task_exec_transitions_task_id',
                       'idx_task_exec_transitions_attempt_id'))
  || ' | state=' || (SELECT count(*) FROM public.task_execution_state)::text
  || ' | attempts=' || (SELECT count(*) FROM public.task_execution_attempts)::text
  || ' | transitions=' || (SELECT count(*) FROM public.task_execution_transitions)::text
  AS fingerprint;
ENDFP
}

pre_fp="$(fingerprint_sql 2>&1)"

# Assert both statement-level TRUNCATE guards are installed before rollback
if ! grep -qF 'truncate_guards=task_execution_attempts_no_truncate,task_execution_transitions_no_truncate' <<< "$pre_fp"; then
  echo "pre-rollback fingerprint missing the statement-level TRUNCATE guards: $pre_fp" >&2
  exit 1
fi

# Assert the expected index set exists before rollback
if ! grep -qF 'idx_task_exec_attempts_task_id,idx_task_exec_transitions_attempt_id,idx_task_exec_transitions_task_id' <<< "$pre_fp"; then
  echo "pre-rollback fingerprint missing expected index set: $pre_fp" >&2
  exit 1
fi
if ! grep -qF 'true' <<< "$pre_fp"; then
  echo "pre-rollback fingerprint: append-only trigger not present: $pre_fp" >&2
  exit 1
fi

# Run every rollback.sql — each MUST fail
for rollback_migration in \
  20260730000000_add_execution_authority \
  20260731090000_add_execution_truncate_guard
do
  rollback_status=0
  pg_psql -f - < "$PRISMA_DIR/migrations/$rollback_migration/rollback.sql" >/dev/null 2>&1 ||
    rollback_status="$?"
  if [[ "$rollback_status" -eq 0 ]]; then
    echo "rollback.sql for $rollback_migration unexpectedly succeeded" >&2
    exit 1
  fi
done

# Post-rollback fingerprint must be byte-identical
post_fp="$(fingerprint_sql 2>&1)"
if [[ "$pre_fp" != "$post_fp" ]]; then
  echo 'rollback.sql weakened schema: fingerprint mismatch' >&2
  echo "pre:  $pre_fp" >&2
  echo "post: $post_fp" >&2
  exit 1
fi
echo 'MUNERAL_EXEC_AUTH_ROLLBACK_PROOF_PASS'

# ---- Service-path integration tests (ExecutionAuthorityService via PrismaPg) ----
# Match CI: the generated client must reflect every model in the current schema,
# including MUN-0021's taskOutboxEvent delegate used by the rebased service.
(cd "$REPO_ROOT" && DATABASE_URL="$pg_url" pnpm exec prisma generate >/dev/null)
echo 'MUNERAL_EXEC_AUTH_PHASE_PRISMA_CLIENT_GENERATED'

service_status=0
service_output="$(cd "$PRISMA_DIR/.." && MUN0020_DB_URL="$pg_url" npx jest --testPathPattern='execution-authority.service-smoke' --no-coverage --forceExit 2>&1)" ||
  service_status="$?"
if [[ "$service_status" -ne 0 ]]; then
  echo "service-path integration tests failed (Jest exit $service_status)" >&2
  echo "--- service output ---" >&2
  echo "$service_output" >&2
  exit "$service_status"
fi

# Require every test in the suite to have run and passed: passed == total, and
# total is at least the number of tests the suite is known to contain. A bare
# equality against a hard-coded count also fails when tests are legitimately
# added; a floor plus passed==total still catches a silently skipped or
# describe.skip'd suite, which is what this guard exists for.
MIN_SERVICE_TESTS=24
tests_line="$(grep -E '^Tests:' <<< "$service_output" | tail -1)"
# NOTE: this script sets IFS=$'\n\t', so `read` will not split on spaces.
# Restore a space-only IFS for this one command.
IFS=' ' read -r service_passed service_total <<< "$(
  sed -nE 's/^Tests:[[:space:]]+([0-9]+) passed,[[:space:]]+([0-9]+) total[[:space:]]*$/\1 \2/p' \
    <<< "$tests_line"
)"
if [[ -z "${service_passed:-}" || -z "${service_total:-}" ]] ||
   [[ "$service_passed" != "$service_total" ]] ||
   [[ "$service_total" -lt "$MIN_SERVICE_TESTS" ]]; then
  echo "service-path integration smoke: expected N passed, N total with N >= $MIN_SERVICE_TESTS" >&2
  echo "got: ${tests_line:-<no Tests: line>}" >&2
  echo "--- service output ---" >&2
  echo "$service_output" >&2
  exit 1
fi

echo 'MUNERAL_EXEC_AUTH_REAL_PG_SMOKE_PASS'
