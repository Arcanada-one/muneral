// MUN-0040: /health is the only way to tell which build is live, so its
// version must be the package manifest's version, not a hand-copied literal
// that can silently lag a release behind.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HealthController } from '../src/health.controller.js';
import * as url from 'node:url';
import * as path from 'node:path';

// ESM has no __dirname, and declaring that NAME would mark the module CommonJS.
const thisDir = path.dirname(url.fileURLToPath(import.meta.url));

const pkg = JSON.parse(
  readFileSync(join(thisDir, '..', 'package.json'), 'utf8'),
) as { version: string };

describe('HealthController', () => {
  it('reports the version from apps/api/package.json', () => {
    expect(new HealthController().check().version).toBe(pkg.version);
  });

  it('does not report the sentinel when the manifest resolves', () => {
    expect(new HealthController().check().version).not.toBe('0.0.0-unknown');
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  // A2-255: the release and the commit are two answers, and the second is the one that identifies
  // a build. This manifest version has been 0.4.6 since 6c9b48e — the same for every commit after
  // it — so `version` alone cannot tell two deploys apart (A2-251 §5.5).
  it('carries a build object alongside the version', () => {
    const body = new HealthController().check();
    expect(Object.keys(body).sort()).toEqual(['build', 'status', 'version']);
    expect(body.build).toHaveProperty('sha');
    expect(body.build).toHaveProperty('source');
  });

  it('keeps status ok when the commit is unknown — a nameless build is not a sick service', () => {
    const before = process.env.MUNERAL_BUILD_SHA;
    delete process.env.MUNERAL_BUILD_SHA;
    try {
      const body = new HealthController().check();
      expect(body.status).toBe('ok');
      expect(body.build.sha).toBeNull();
      expect(body.build.problem).toBeDefined();
    } finally {
      if (before === undefined) delete process.env.MUNERAL_BUILD_SHA;
      else process.env.MUNERAL_BUILD_SHA = before;
    }
  });

  it('reports the commit the image was built from when it has one', () => {
    const before = process.env.MUNERAL_BUILD_SHA;
    process.env.MUNERAL_BUILD_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    try {
      expect(new HealthController().check().build).toEqual({
        sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
        source: 'MUNERAL_BUILD_SHA',
      });
    } finally {
      if (before === undefined) delete process.env.MUNERAL_BUILD_SHA;
      else process.env.MUNERAL_BUILD_SHA = before;
    }
  });
});

import { ServiceUnavailableException } from '@nestjs/common';
import {
  READINESS_DB_TIMEOUT_MS,
  READINESS_POOL_OPTIONS,
  ReadinessProbeService,
  type ReadinessPgPool,
  type ReadinessPgPoolConfig,
} from '../src/health-readiness.service.js';

describe('HealthController /health/ready (MUN-0039)', () => {
  it('returns 200 payload with build info and database ok when probe succeeds', async () => {
    const seenConfigs: ReadinessPgPoolConfig[] = [];
    const seenQueries: string[] = [];
    const fakePool: ReadinessPgPool = {
      query: async (sql: string) => {
        seenQueries.push(sql);
        return { rows: [{ '?column?': 1 }] };
      },
      end: async () => {},
      on: () => {},
    };
    const probe = new ReadinessProbeService({
      connectionString: 'postgresql://user:supersecret@db.internal:5432/muneral',
      poolFactory: (cfg) => {
        seenConfigs.push(cfg);
        return fakePool;
      },
    });
    const controller = new HealthController(probe);

    const body = await controller.ready();
    expect(body.status).toBe('ok');
    expect(body.version).toBe(pkg.version);
    expect(body.build).toHaveProperty('sha');
    expect(body.checks).toEqual({ database: 'ok' });

    expect(seenQueries).toEqual(['SELECT 1']);
    expect(seenConfigs).toHaveLength(1);
    expect(seenConfigs[0]).toMatchObject({
      max: 1,
      connectionTimeoutMillis: READINESS_DB_TIMEOUT_MS,
      query_timeout: READINESS_DB_TIMEOUT_MS,
      statement_timeout: READINESS_DB_TIMEOUT_MS,
      options: READINESS_POOL_OPTIONS,
    });

    await probe.onModuleDestroy();
  });

  it('throws 503 with zero leaked database details when probe rejects', async () => {
    const probe = new ReadinessProbeService({
      connectionString: 'postgresql://secretuser:topsecret@10.99.0.5:5432/muneral_prod',
      poolFactory: () => ({
        query: async () => {
          throw new Error(
            'connect ECONNREFUSED 10.99.0.5:5432 postgresql://secretuser:topsecret@10.99.0.5:5432/muneral_prod',
          );
        },
        end: async () => {},
      }),
    });
    const controller = new HealthController(probe);

    let caught: unknown;
    try {
      await controller.ready();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ServiceUnavailableException);
    const response = (caught as ServiceUnavailableException).getResponse();
    const serialized = JSON.stringify(response);
    expect(response).toMatchObject({
      status: 'unavailable',
      version: pkg.version,
      checks: { database: 'unavailable' },
    });
    expect(serialized).not.toContain('ECONNREFUSED');
    expect(serialized).not.toContain('10.99.0.5');
    expect(serialized).not.toContain('topsecret');
    expect(serialized).not.toContain('secretuser');
    expect(serialized).not.toContain('5432');

    await probe.onModuleDestroy();
  });

  it('enforces the overall HTTP deadline when the database hangs', async () => {
    const probe = new ReadinessProbeService({
      connectionString: 'postgresql://user@127.0.0.1:5432/muneral',
      httpDeadlineMs: 40,
      poolFactory: () => ({
        query: () => new Promise(() => {}),
        end: async () => {},
      }),
    });
    const controller = new HealthController(probe);

    const start = Date.now();
    await expect(controller.ready()).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(Date.now() - start).toBeLessThan(400);

    await probe.onModuleDestroy();
  });

  it('coalesces concurrent readiness checks into a single in-flight query and recovers cleanly', async () => {
    let queryCalls = 0;
    let shouldFail = true;
    const probe = new ReadinessProbeService({
      connectionString: 'postgresql://user@127.0.0.1:5432/muneral',
      poolFactory: () => ({
        query: async () => {
          queryCalls += 1;
          await new Promise((r) => setTimeout(r, 25));
          if (shouldFail) {
            throw new Error('temporary db outage');
          }
          return { rows: [{ '?column?': 1 }] };
        },
        end: async () => {},
      }),
    });
    const controller = new HealthController(probe);

    const downResults = await Promise.allSettled([
      controller.ready(),
      controller.ready(),
      controller.ready(),
      controller.ready(),
      controller.ready(),
    ]);
    expect(queryCalls).toBe(1);
    for (const r of downResults) {
      expect(r.status).toBe('rejected');
      if (r.status === 'rejected') {
        expect(r.reason).toBeInstanceOf(ServiceUnavailableException);
      }
    }

    shouldFail = false;
    const upResults = await Promise.all([
      controller.ready(),
      controller.ready(),
      controller.ready(),
    ]);
    expect(queryCalls).toBe(2);
    for (const body of upResults) {
      expect(body.status).toBe('ok');
      expect(body.checks).toEqual({ database: 'ok' });
    }

    await probe.onModuleDestroy();
  });

  it('returns 503 when no readiness service is wired (fail-closed)', async () => {
    const controller = new HealthController();
    await expect(controller.ready()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
