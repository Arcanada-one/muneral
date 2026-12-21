import { createRequire } from 'node:module';
import { Inject, Injectable, OnModuleDestroy, Optional } from '@nestjs/common';

export const READINESS_DB_TIMEOUT_MS = 500;
export const READINESS_HTTP_DEADLINE_MS = 1000;
export const READINESS_POOL_OPTIONS = '-c default_transaction_read_only=on';
export const READINESS_PROBE_OPTIONS = Symbol('READINESS_PROBE_OPTIONS');

export interface ReadinessPgPool {
  query(text: string): Promise<unknown>;
  end(): Promise<void>;
  on?(event: 'error', listener: (err: Error) => void): unknown;
}

export interface ReadinessPgPoolConfig {
  connectionString: string;
  max: number;
  connectionTimeoutMillis: number;
  query_timeout: number;
  statement_timeout: number;
  options: string;
}

interface ReadinessPgModule {
  Pool: new (config: ReadinessPgPoolConfig) => ReadinessPgPool;
}

export interface ReadinessProbeOptions {
  connectionString?: string;
  dbTimeoutMs?: number;
  httpDeadlineMs?: number;
  poolFactory?: (config: ReadinessPgPoolConfig) => ReadinessPgPool;
}

const require = createRequire(import.meta.url);

function createDefaultPgPool(config: ReadinessPgPoolConfig): ReadinessPgPool {
  const pg = require('pg') as ReadinessPgModule;
  return new pg.Pool(config);
}

/**
 * MUN-0039: Real PostgreSQL readiness probe for `GET /health/ready`.
 *
 * Keeps liveness (`/health`) cheap and static while giving deploy gates and load balancers
 * a bounded database check:
 * - executes `SELECT 1` only on a dedicated single-connection read-only pool
 * - enforces 500 ms connect/query/statement timeouts and a 1000 ms overall HTTP deadline
 * - coalesces concurrent in-flight probes so bursts cannot amplify DB load
 * - never surfaces database connection strings, hosts, ports, or driver errors to callers
 */
@Injectable()
export class ReadinessProbeService implements OnModuleDestroy {
  private pool: ReadinessPgPool | null = null;
  private inFlight: Promise<boolean> | null = null;
  private readonly dbTimeoutMs: number;
  private readonly httpDeadlineMs: number;
  private readonly connectionStringOverride?: string;
  private readonly poolFactory: (config: ReadinessPgPoolConfig) => ReadinessPgPool;

  constructor(
    @Optional()
    @Inject(READINESS_PROBE_OPTIONS)
    options?: ReadinessProbeOptions,
  ) {
    const resolved = options ?? {};
    this.dbTimeoutMs = resolved.dbTimeoutMs ?? READINESS_DB_TIMEOUT_MS;
    this.httpDeadlineMs = resolved.httpDeadlineMs ?? READINESS_HTTP_DEADLINE_MS;
    this.connectionStringOverride = resolved.connectionString;
    this.poolFactory = resolved.poolFactory ?? createDefaultPgPool;
  }

  check(): Promise<boolean> {
    if (this.inFlight) {
      return this.inFlight;
    }

    const run = this.executeBoundedProbe().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  async onModuleDestroy(): Promise<void> {
    const activePool = this.pool;
    this.pool = null;
    if (activePool) {
      try {
        await activePool.end();
      } catch {
        // Shutdown must remain clean even when PostgreSQL is already unreachable.
      }
    }
  }

  private resolveConnectionString(): string | null {
    const raw =
      this.connectionStringOverride !== undefined
        ? this.connectionStringOverride
        : process.env.DATABASE_URL;
    if (typeof raw !== 'string') {
      return null;
    }
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private getOrCreatePool(): ReadinessPgPool | null {
    if (this.pool) {
      return this.pool;
    }
    const connectionString = this.resolveConnectionString();
    if (!connectionString) {
      return null;
    }
    const pool = this.poolFactory({
      connectionString,
      max: 1,
      connectionTimeoutMillis: this.dbTimeoutMs,
      query_timeout: this.dbTimeoutMs,
      statement_timeout: this.dbTimeoutMs,
      options: READINESS_POOL_OPTIONS,
    });
    // Idle clients emit `error` when PostgreSQL restarts or drops connections;
    // swallowing it keeps liveness alive and lets the next probe reconnect cleanly.
    pool.on?.('error', () => {});
    this.pool = pool;
    return pool;
  }

  private async executeBoundedProbe(): Promise<boolean> {
    const pool = this.getOrCreatePool();
    if (!pool) {
      return false;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), this.httpDeadlineMs);
        timer.unref?.();
      });

      const queryAttempt = pool
        .query('SELECT 1')
        .then(() => true)
        .catch(() => false);

      return await Promise.race([queryAttempt, deadline]);
    } catch {
      return false;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}
