import * as net from 'node:net';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { HealthController } from '../src/health.controller.js';
import {
  READINESS_PROBE_OPTIONS,
  ReadinessProbeService,
  type ReadinessProbeOptions,
} from '../src/health-readiness.service.js';

async function getRefusedLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('unexpected socket address')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function createHealthHttpApp(
  options?: ReadinessProbeOptions,
): Promise<INestApplication> {
  const providers =
    options !== undefined
      ? [
          { provide: READINESS_PROBE_OPTIONS, useValue: options },
          ReadinessProbeService,
        ]
      : [ReadinessProbeService];

  const moduleRef = await Test.createTestingModule({
    controllers: [HealthController],
    providers,
  }).compile();

  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api/v1', {
    exclude: ['health', 'health/ready', 'health/routes'],
  });
  await app.init();
  return app;
}

describe('GET /health/ready HTTP falsification (MUN-0039)', () => {
  it('returns 503 with zero DB details on refused PostgreSQL port while /health stays 200', async () => {
    const refusedPort = await getRefusedLoopbackPort();
    const app = await createHealthHttpApp({
      connectionString: `postgresql://postgres:falsification-secret@127.0.0.1:${refusedPort}/muneral`,
    });
    try {
      const liveRes = await request(app.getHttpServer()).get('/health').expect(200);
      expect(liveRes.body.status).toBe('ok');

      const readyRes = await request(app.getHttpServer())
        .get('/health/ready')
        .expect(503);
      expect(readyRes.body).toMatchObject({
        status: 'unavailable',
        checks: { database: 'unavailable' },
      });
      expect(readyRes.body.build).toHaveProperty('sha');

      const raw = JSON.stringify(readyRes.body);
      expect(raw).not.toContain('falsification-secret');
      expect(raw).not.toContain(String(refusedPort));
      expect(raw).not.toContain('ECONNREFUSED');
      expect(raw).not.toContain('127.0.0.1');
    } finally {
      await app.close();
    }
  });

  const liveDbUrl = process.env.DATABASE_URL;
  const maybeIt = liveDbUrl ? it : it.skip;

  maybeIt('returns 200 against live PostgreSQL via default Nest DI without options provider', async () => {
    const app = await createHealthHttpApp();
    try {
      const readyRes = await request(app.getHttpServer())
        .get('/health/ready')
        .expect(200);
      expect(readyRes.body).toMatchObject({
        status: 'ok',
        checks: { database: 'ok' },
      });
      expect(readyRes.body.build).toHaveProperty('sha');

      await request(app.getHttpServer()).get('/api/v1/health/ready').expect(404);
    } finally {
      await app.close();
    }
  });
});
