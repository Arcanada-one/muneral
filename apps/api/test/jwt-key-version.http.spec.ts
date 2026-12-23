// The JWT signing key is derived from JWT_SECRET and a version (src/auth/jwt-secret.ts). A token
// signed with JWT_SECRET itself, the key before the version existed, signs in nowhere.
//
// The routes and their guards are read from the booted AppModule. Only the database, the queue and
// the request limiter are stand-ins, so a handler may fail after sign-in: what counts here is
// whether the answer is 401.
import { INestApplication, RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { getQueueToken } from '@nestjs/bullmq';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerStorage } from '@nestjs/throttler';
import { jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import supertest from 'supertest';
import { AppModule } from '../src/app.module.js';
import { AuthService } from '../src/auth/auth.service.js';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard.js';
import { JwtOrApiKeyGuard } from '../src/auth/guards/jwt-or-api-key.guard.js';
import { getJwtSecret } from '../src/auth/jwt-secret.js';
import { ProjectMembershipService } from '../src/plan-graph/project-membership.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { servedRoutes } from '../src/route-table.controller.js';
import { WebhookDispatchProcessor } from '../src/webhooks/webhook-dispatch.processor.js';
import { WEBHOOK_QUEUE } from '../src/webhooks/webhooks.service.js';
import { KanbanGateway } from '../src/ws/kanban.gateway.js';

const USER = { id: '10000000-0000-4000-8000-000000000001' };
const AGENT = { id: '20000000-0000-4000-8000-000000000001', name: 'agent', workspaceId: USER.id };
const VERBS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const PREFIX = 'api/v1';

const earlierKey = () => process.env.JWT_SECRET!;
const sign = (key: string, type: 'access' | 'refresh') =>
  new JwtService({ secret: key }).sign({ sub: USER.id, type }, { expiresIn: '5m' });

/** `METHOD /path` of every route whose own or whose controller's guards sign people in. */
function humanRoutes(app: INestApplication): string[] {
  const join = (...parts: string[]) => `/${parts.map((part) => part.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/')}`;
  const guards = (target: object) => (Reflect.getMetadata(GUARDS_METADATA, target) as unknown[] | undefined) ?? [];
  return [...app.get(ModulesContainer).values()]
    .flatMap((module) => [...module.controllers.values()].map(({ metatype }) => metatype as unknown as { prototype: Record<string, object> }))
    .flatMap((controller) => Object.getOwnPropertyNames(controller.prototype)
      .filter((key) => key !== 'constructor')
      .map((key) => controller.prototype[key])
      .filter((handler) => Reflect.getMetadata(METHOD_METADATA, handler) !== undefined)
      .filter((handler) => [...guards(controller), ...guards(handler)].some((guard) => guard === JwtAuthGuard || guard === JwtOrApiKeyGuard))
      .map((handler) => `${RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number]} ${
        join(PREFIX, Reflect.getMetadata(PATH_METADATA, controller) as string, Reflect.getMetadata(PATH_METADATA, handler) as string)}`));
}

describe('the version of the JWT signing key', () => {
  let app: INestApplication;
  let agentKey: string;
  let human: string[];
  /** Status of every served route without a token, with one of the earlier and one of the current key. */
  const answers = new Map<string, { anonymous: number; earlier: number; current: number }>();
  /** Everything the application answered or logged. */
  const output: string[] = [];

  beforeAll(async () => {
    const record = (...line: unknown[]) => { output.push(line.map(String).join(' ')); };
    const keys: Array<{ id: string; keyHash: string; lookupHash: string; agentId: string }> = [];
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService).useValue({
        user: { findUnique: async ({ where }: { where: { id: string } }) => (where.id === USER.id ? USER : null) },
        apiKey: {
          create: async ({ data }: { data: (typeof keys)[number] }) => { keys.push({ ...data, id: 'key' }); return keys[0]; },
          findUnique: async ({ where }: { where: { id?: string; lookupHash?: string } }) => {
            // The key routes for people answer 401 to an id they do not know.
            if (where.id) return { id: where.id, agentId: AGENT.id };
            const found = keys.find((key) => key.lookupHash === where.lookupHash);
            return found ? { ...found, revokedAt: null, expiresAt: null, agent: AGENT } : null;
          },
          findMany: async () => [],
          update: async () => ({}),
        },
      })
      .overrideProvider(ProjectMembershipService)
      .useValue({ lookup: async () => ({ userId: USER.id, projectId: 'p1', isMember: true }) })
      .overrideProvider(ThrottlerStorage)
      .useValue({ increment: async () => ({ totalHits: 1, timeToExpire: 0, isBlocked: false, timeToBlockExpire: 0 }) })
      .overrideProvider(getQueueToken(WEBHOOK_QUEUE)).useValue({ addBulk: async () => [] })
      .overrideProvider(WebhookDispatchProcessor).useValue({})
      .compile();
    app = mod.createNestApplication();
    app.useLogger({ log: record, warn: record, error: record, debug: record, verbose: record, fatal: record });
    app.setGlobalPrefix(PREFIX, { exclude: ['health', 'health/ready', 'health/routes'] });
    await app.init();
    agentKey = (await app.get(AuthService, { strict: false }).createApiKey(AGENT.id, 'test')).key;

    human = humanRoutes(app);
    const served = servedRoutes(app.getHttpAdapter().getInstance())!.filter(({ method }) => VERBS.includes(method));
    for (const { method, path } of served) {
      const status = async (token?: string) => (await call(method, path, token)).status;
      answers.set(`${method} ${path}`, {
        anonymous: await status(),
        earlier: await status(sign(earlierKey(), 'access')),
        current: await status(sign(getJwtSecret(), 'access')),
      });
    }
  }, 180_000);

  afterAll(async () => app?.close());

  async function call(method: string, path: string, token?: string, body?: object) {
    const verb = method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
    const url = path.replace(/:\w+/g, '30000000-0000-4000-8000-000000000001');
    const request = supertest(app.getHttpServer())[verb](url);
    if (token) request.set('Authorization', `Bearer ${token}`);
    const response = await (body ? request.send(body) : request);
    output.push(JSON.stringify(response.headers), response.text);
    return response;
  }
  const refresh = (token: string) => call('POST', `/${PREFIX}/auth/refresh`, undefined, { refresh_token: token });
  const routesWhere = (test: (answer: { anonymous: number; earlier: number; current: number }, route: string) => boolean) =>
    [...answers].filter(([route, answer]) => test(answer, route)).map(([route]) => route);

  it('reads the routes from the running application', () => {
    expect(human.length).toBeGreaterThan(75);
    expect(human.filter((route) => !answers.has(route))).toEqual([]);
    expect(routesWhere(({ anonymous }, route) => human.includes(route) && anonymous !== 401)).toEqual([]);
  });

  it('refuses an access token of the earlier key on every route for people, and it opens no other route', () => {
    expect(routesWhere(({ earlier }, route) => human.includes(route) && earlier !== 401)).toEqual([]);
    expect(routesWhere(({ anonymous, earlier }) => earlier !== anonymous)).toEqual([]);
  });

  it('takes an access token of the current key on every route for people', () => {
    expect(routesWhere(({ current }, route) => human.includes(route) && current === 401)).toEqual([]);
  });

  it('refuses a refresh token of the earlier key and issues nothing for it', async () => {
    const response = await refresh(sign(earlierKey(), 'refresh'));
    expect(response.status).toBe(401);
    expect(response.body).not.toHaveProperty('access_token');
  });

  it('takes a refresh token of the current key, and the token it issues signs in', async () => {
    const response = await refresh(sign(getJwtSecret(), 'refresh'));
    expect(response.status).toBe(200);
    const [method, path] = human[0].split(' ');
    expect((await call(method, path, response.body.access_token)).status).not.toBe(401);
  });

  async function connect(token: string) {
    const gateway = app.get(KanbanGateway, { strict: false });
    const socket = { handshake: { auth: { token } }, data: {}, disconnect: jest.fn(), join: jest.fn() };
    await gateway.handleConnection(socket as never);
    const { ok } = await gateway.handleJoinProject({ projectId: 'p1' }, socket as never);
    return { ok, rooms: socket.join.mock.calls.length, disconnected: socket.disconnect.mock.calls.length > 0 };
  }

  it('disconnects a Kanban socket with a token of the earlier key, and it joins no room', async () => {
    expect(await connect(sign(earlierKey(), 'access'))).toEqual({ ok: false, rooms: 0, disconnected: true });
  });

  it('keeps a Kanban socket with a token of the current key, and it joins its room', async () => {
    expect(await connect(sign(getJwtSecret(), 'access'))).toEqual({ ok: true, rooms: 1, disconnected: false });
  });

  it('gives every JwtService of the application the current key', () => {
    const services = [...app.get(ModulesContainer).values()]
      .flatMap((module) => [...module.providers.values()])
      .map(({ instance }) => instance as unknown)
      .filter((instance): instance is JwtService => instance instanceof JwtService);
    expect(new Set(services).size).toBe(2); // AuthModule and WsModule
    for (const service of services) {
      expect(() => service.verify(sign(getJwtSecret(), 'access'))).not.toThrow();
      expect(() => service.verify(sign(earlierKey(), 'access'))).toThrow('invalid signature');
    }
  });

  it('leaves agent keys working', async () => {
    const own = await call('GET', `/${PREFIX}/agents/me`, agentKey);
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ id: AGENT.id });
  });

  it('answers and logs neither key', () => {
    expect(output.length).toBeGreaterThan(answers.size);
    // Counted, not matched: a failure must not print the text that holds the key.
    for (const key of [earlierKey(), getJwtSecret(), agentKey]) {
      expect(output.filter((text) => text.includes(key)).length).toBe(0);
    }
  });
});
