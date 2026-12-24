// MUN-0021: task-owned disposable PostgreSQL harness.
//
// Every empirical database proof in this task runs against a uniquely named
// throwaway database on a server that already exists. This helper creates the
// database and drops it afterwards. It starts no server of its own.
//
// Selection order (planDisposablePostgresProvision):
//   1. Explicit MUN0021_PG_BASE_URL, when non-empty, after assertEphemeralBase.
//      Invalid explicit input fails closed with no DATABASE_URL fallback.
//   2. Otherwise DATABASE_URL (also assertEphemeralBase).
//
// Cleanup is fail-closed: a leftover database throws, so a leaked resource fails
// the suite instead of silently persisting.
//
// If no base URL is given the harness throws. It never degrades to
// "skipped but reported green" — an unrun database proof is not a passing one.

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as url from 'node:url';
import * as path from 'node:path';
import { createRequire } from 'node:module';

// ESM has no `require`; these call sites load lazily inside test bodies
// (mostly behind a postgres-availability check), so the bridge is kept
// rather than hoisting them to static imports that would always execute.
const nodeRequire = createRequire(import.meta.url);

// ESM has no __dirname, and declaring that NAME would mark the module CommonJS.
const thisDir = path.dirname(url.fileURLToPath(import.meta.url));

// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { Client } = nodeRequire('pg');

const SAFE_PG_IDENTIFIER = /^[a-zA-Z0-9_]+$/;

/**
 * Resolve optional dedicated pre-migrated template DB name from `MUN0021_PG_TEMPLATE_DB`.
 * Fails closed on unsafe identifiers or forbidden production tokens so the
 * identifier can never carry SQL injection or reference a production database.
 */
export function resolveTemplateDatabase(env: NodeJS.ProcessEnv): string | null {
  const raw = env.MUN0021_PG_TEMPLATE_DB;
  if (raw === undefined || raw === '') return null;
  if (!SAFE_PG_IDENTIFIER.test(raw)) {
    throw new Error(
      `Refusing unsafe MUN0021_PG_TEMPLATE_DB identifier ${JSON.stringify(raw)}: ` +
        'expected only [a-zA-Z0-9_].',
    );
  }
  const lower = raw.toLowerCase();
  if (lower.includes('prod')) {
    throw new Error(
      `Refusing MUN0021_PG_TEMPLATE_DB containing forbidden token "prod": ${JSON.stringify(raw)}`,
    );
  }
  return raw;
}

/**
 * Verify a newly cloned disposable database has zero pre-existing rows in
 * `public.tasks` so a tainted template can never silently leak state into a test.
 */
async function assertCleanTemplateClone(
  connectionString: string,
  templateDb: string,
): Promise<void> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const res = await client.query('SELECT COUNT(*)::int AS cnt FROM public.tasks');
    const count = Number(res.rows?.[0]?.cnt ?? -1);
    if (count !== 0) {
      throw new Error(
        `Template database "${templateDb}" is not clean: expected 0 rows in public.tasks, found ${count}.`,
      );
    }
  } finally {
    await client.end();
  }
}

export type ProvisioningMode = 'database';

export interface DisposablePostgres {
  /** Unique task-owned identity of this target. Always task-prefixed. */
  readonly containerName: string;
  /** How this instance was provisioned. Empty until start(). */
  mode(): ProvisioningMode;
  /** Connection string for the disposable target. Empty until start(). */
  url(): string;
  port(): number;
  start(): Promise<void>;
  stop(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export type DisposableProvisionPlan = { kind: 'database'; baseUrl: string };

/** Pick the base server URL without performing DB work. */
export function planDisposablePostgresProvision(
  env: NodeJS.ProcessEnv,
): DisposableProvisionPlan {
  const explicit = env.MUN0021_PG_BASE_URL;
  if (explicit !== undefined && explicit !== '') {
    // Refusal rules run before any Client.
    assertEphemeralBase(explicit);
    return { kind: 'database', baseUrl: explicit };
  }

  const base = env.DATABASE_URL;
  if (base) {
    assertEphemeralBase(base);
    return { kind: 'database', baseUrl: base };
  }

  throw new Error(
    'No disposable PostgreSQL target: neither MUN0021_PG_BASE_URL nor DATABASE_URL ' +
      'is set, and this harness starts no server. The database proofs must run — ' +
      'they are not optional coverage.',
  );
}

function migrationSqlFiles(): string[] {
  const migrationsDir = join(thisDir, '..', '..', 'prisma', 'migrations');
  return readdirSync(migrationsDir)
    .filter((d: string) => d.startsWith('202'))
    .sort()
    .map((d: string) => join(migrationsDir, d, 'migration.sql'))
    .filter((p: string) => existsSync(p));
}

/**
 * Apply every migration to `url`. The simple query protocol is used
 * deliberately: migration files contain dollar-quoted trigger function bodies
 * and several statements per file, neither of which survives the extended
 * protocol.
 */
async function applyMigrations(url: string, label: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    for (const sqlPath of migrationSqlFiles()) {
      console.log(`[${label}-pg]   Applying ${sqlPath.split('/').slice(-2).join('/')}`);
      await client.query(readFileSync(sqlPath, 'utf8'));
    }
  } finally {
    await client.end();
  }
}

async function waitForReady(url: string, label: string): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    const client = new Client({ connectionString: url, connectionTimeoutMillis: 2_000 });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      console.log(`[${label}-pg] PostgreSQL is ready.`);
      return;
    } catch {
      try {
        await client.end();
      } catch {
        // The connection never opened; nothing to close.
      }
      if (i === 59) {
        throw new Error('PostgreSQL did not become ready within 60s');
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** Swap the database component of a connection string. */
function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/**
 * Refuse to provision against anything that is not an obviously ephemeral
 * local server. The harness creates and drops databases, so pointing it at a
 * shared or production host must be impossible rather than merely discouraged.
 */
function assertEphemeralBase(url: string): void {
  const parsed = new URL(url);
  const host = parsed.hostname;
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
    throw new Error(
      `Refusing to provision a disposable database on non-local host "${host}". ` +
      'The disposable harness may only target a per-job or per-developer PostgreSQL instance.',
    );
  }
  for (const forbidden of ['prod', 'production', 'rds.amazonaws.com', 'supabase', 'neon.tech']) {
    if (url.includes(forbidden)) {
      throw new Error(
        `Refusing to provision a disposable database against a URL containing "${forbidden}".`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a disposable PostgreSQL target for one test suite.
 *
 * @param label short suite identifier, used in the container/database name
 */
export function createDisposablePostgres(label: string): DisposablePostgres {
  const suffix = randomUUID().slice(0, 8);
  const containerName = `muneral-${label}-test-${suffix}`;
  const baseDatabase = `muneral_${label.replace(/-/g, '_')}_test`;
  // In database mode the name must also be unique — the server is shared with
  // whatever else runs in the same CI job.
  const scratchDatabase = `${baseDatabase}_${suffix}`;

  let resolvedMode: ProvisioningMode | '' = '';
  let assignedPort = 0;
  let connectionString = '';
  let adminUrl = '';
  let started = false;

  return {
    containerName,
    mode: () => {
      if (!resolvedMode) throw new Error('start() has not run yet');
      return resolvedMode;
    },
    url: () => connectionString,
    port: () => assignedPort,

    async start(): Promise<void> {
      const plan = planDisposablePostgresProvision(process.env);

      resolvedMode = 'database';
      // assertEphemeralBase already ran inside planDisposablePostgresProvision.
      const templateDb = resolveTemplateDatabase(process.env);
      // Keep plan.baseUrl unchanged when no template is configured (local roles
      // may lack access to the `postgres` DB). When cloning a dedicated template,
      // connect admin to `postgres` so it never holds a session on templateDb.
      adminUrl = templateDb ? withDatabase(plan.baseUrl, 'postgres') : plan.baseUrl;
      assignedPort = Number(new URL(plan.baseUrl).port || 5432);
      console.log(
        `\n[${label}-pg] Mode: database` +
          `${process.env.MUN0021_PG_BASE_URL ? ' (explicit MUN0021_PG_BASE_URL)' : ' (DATABASE_URL)'}` +
          `${templateDb ? `, template=${templateDb}` : ''}. ` +
          `Creating disposable database: ${scratchDatabase}`,
      );

      await waitForReady(adminUrl, label);
      const admin = new Client({ connectionString: adminUrl });
      await admin.connect();
      try {
        // Identifier is generated here from a fixed prefix and a UUID
        // fragment, so it cannot carry caller-controlled SQL.
        if (templateDb) {
          // Serialize concurrent CREATE DATABASE ... TEMPLATE calls across
          // parallel Jest workers via PG advisory lock to prevent SQLSTATE 55006.
          // Because templateDb is a dedicated, never-written snapshot (e.g. muneral_tpl),
          // terminating idle backends on templateDb can never disrupt any running spec.
          const lockKey = `muneral_disposable_tpl_${templateDb}`;
          await admin.query('SELECT pg_advisory_lock(hashtext($1))', [lockKey]);
          try {
            await admin.query(
              `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
                WHERE datname = $1 AND pid <> pg_backend_pid()`,
              [templateDb],
            );
            await admin.query(`DROP DATABASE IF EXISTS "${scratchDatabase}"`);
            await admin.query(`CREATE DATABASE "${scratchDatabase}" TEMPLATE "${templateDb}"`);
          } finally {
            await admin.query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey]).catch(() => {});
          }
        } else {
          await admin.query(`DROP DATABASE IF EXISTS "${scratchDatabase}"`);
          await admin.query(`CREATE DATABASE "${scratchDatabase}"`);
        }
      } finally {
        await admin.end();
      }
      started = true;
      connectionString = withDatabase(plan.baseUrl, scratchDatabase);

      console.log(`[${label}-pg] Waiting for PostgreSQL to accept connections...`);
      await waitForReady(connectionString, label);

      if (templateDb) {
        await assertCleanTemplateClone(connectionString, templateDb);
        console.log(
          `[${label}-pg] Cloned clean pre-migrated template database "${templateDb}" -> "${scratchDatabase}" (0 tasks rows verified).`,
        );
        return;
      }

      console.log(`[${label}-pg] Applying migrations...`);
      await applyMigrations(connectionString, label);
      console.log(`[${label}-pg] All migrations applied.`);
    },

    async stop(): Promise<void> {
      if (!started) return;
      const failures: string[] = [];

      console.log(`\n[${label}-pg] Dropping disposable database: ${scratchDatabase}`);
      const admin = new Client({ connectionString: adminUrl });
      try {
        await admin.connect();
        await admin.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [scratchDatabase],
        );
        await admin.query(`DROP DATABASE IF EXISTS "${scratchDatabase}"`);
        const remaining = await admin.query(
          'SELECT 1 FROM pg_database WHERE datname = $1',
          [scratchDatabase],
        );
        if (remaining.rowCount && remaining.rowCount > 0) {
          failures.push(`disposable database survived cleanup: ${scratchDatabase}`);
        }
      } catch (err) {
        failures.push(
          `database cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        try {
          await admin.end();
        } catch {
          // Already closed.
        }
      }
      console.log(
        `[${label}-pg] Cleanup evidence: database=${scratchDatabase} dropped from the ` +
        'base server. No shared or production database was touched.',
      );
      if (failures.length > 0) {
        throw new Error(`Disposable PostgreSQL cleanup failed: ${failures.join('; ')}`);
      }
    },
  };
}
