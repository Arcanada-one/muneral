import supertest from 'supertest';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe, Module } from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { TasksModule } from '../src/tasks/tasks.module.js';
import { AgentsModule } from '../src/agents/agents.module.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { ActivityModule } from '../src/activity/activity.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { AuthService } from '../src/auth/auth.service.js';
import { KanbanService } from '../src/ws/kanban.service.js';

const kanbanNotifySpy: Array<{ projectId: string; event: string }> = [];

@Module({
  imports: [PrismaModule, AuthModule, ActivityModule, AgentsModule, TasksModule],
  providers: [
    {
      provide: KanbanService,
      useValue: {
        notify: (projectId: string, event: string) => {
          kanbanNotifySpy.push({ projectId, event });
        },
      },
    },
  ],
})
class TestAppModule {}

describe('POST /tasks first-write Idempotency-Key deduplication (b0b8992f / TRIAL #58)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let authSvc: AuthService;

  let userId: string;
  let workspaceId: string;
  let projectId: string;
  let agentAKey: string;
  let agentBKey: string;

  const http = () => supertest(app.getHttpServer());

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [TestAppModule],
    })
      .overrideProvider(KanbanService)
      .useValue({
        notify: (pid: string, event: string) => {
          kanbanNotifySpy.push({ projectId: pid, event });
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();

    prisma = moduleRef.get(PrismaService);
    authSvc = moduleRef.get(AuthService);

    const tag = uuidv4().slice(0, 8);
    const user = await prisma.user.create({ data: { name: `idem-${tag}` } });
    userId = user.id;
    const ws = await prisma.workspace.create({
      data: { slug: `ws-idem-${tag}`, name: `Idem WS ${tag}`, ownerId: user.id },
    });
    workspaceId = ws.id;
    await prisma.workspaceMember.create({ data: { workspaceId, userId, role: 'owner' } });
    const proj = await prisma.project.create({
      data: { workspaceId, slug: `proj-idem-${tag}`, name: `Idem Project ${tag}` },
    });
    projectId = proj.id;

    const agentA = await prisma.agent.create({ data: { workspaceId, name: `idem-a-${tag}` } });
    const agentB = await prisma.agent.create({ data: { workspaceId, name: `idem-b-${tag}` } });
    agentAKey = (await authSvc.createApiKey(agentA.id, 'idem-a')).key;
    agentBKey = (await authSvc.createApiKey(agentB.id, 'idem-b')).key;
  });

  beforeEach(() => {
    kanbanNotifySpy.length = 0;
  });

  afterAll(async () => {
    const taskIds = await prisma.task
      .findMany({ where: { projectId }, select: { id: true } })
      .then((rows) => rows.map((r) => r.id));
    if (taskIds.length > 0) {
      await prisma.taskAgent.deleteMany({ where: { taskId: { in: taskIds } } });
      await prisma.taskTag.deleteMany({ where: { taskId: { in: taskIds } } });
      await prisma.taskFieldState.deleteMany({ where: { taskId: { in: taskIds } } });
      await prisma.activityLog.deleteMany({ where: { taskId: { in: taskIds } } });
      await prisma.task.deleteMany({ where: { id: { in: taskIds } } });
    }
    await prisma.activityLog.deleteMany({ where: { workspaceId } });
    await prisma.project.delete({ where: { id: projectId } }).catch(() => undefined);
    await prisma.workspace.delete({ where: { id: workspaceId } }).catch(() => undefined);
    await prisma.user.delete({ where: { id: userId } }).catch(() => undefined);
    await app.close();
  });

  it('replays identical Idempotency-Key with HTTP 200, Idempotency-Replayed: true, is_replay: true, and strictly 1 task/activity/notify', async () => {
    const key = `idem-exact-${uuidv4()}`;
    const payload = {
      projectId,
      title: 'Retry-safe task creation',
      description: 'First write with idempotency key',
      priority: 'high',
      tags: ['b', 'a'],
    };

    const first = await http()
      .post('/tasks')
      .set('Authorization', `Bearer ${agentAKey}`)
      .set('Idempotency-Key', key)
      .send(payload);
    expect(first.status).toBe(201);
    expect(first.headers['idempotency-key']).toBe(key);
    expect(first.headers['idempotency-replayed']).toBeUndefined();
    expect(first.body.is_replay).toBeUndefined();

    // Exact retry (even with different tag ordering) returns 200 + is_replay: true
    const replay = await http()
      .post('/tasks')
      .set('Authorization', `Bearer ${agentAKey}`)
      .set('Idempotency-Key', key)
      .send({ ...payload, tags: ['a', 'b'] });
    expect(replay.status).toBe(200);
    expect(replay.headers['idempotency-key']).toBe(key);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.is_replay).toBe(true);

    const count = await prisma.task.count({
      where: { projectId, title: 'Retry-safe task creation' },
    });
    expect(count).toBe(1);

    const activities = await prisma.activityLog.count({
      where: { taskId: first.body.id, action: 'task:created' },
    });
    expect(activities).toBe(1);
    expect(kanbanNotifySpy.filter((e) => e.event === 'task:created')).toHaveLength(1);
  });

  it('accepts X-Idempotency-Key alias and rejects mismatched payload with HTTP 422 IDEMPOTENCY_PAYLOAD_MISMATCH', async () => {
    const key = `idem-alias-${uuidv4()}`;
    const first = await http()
      .post('/tasks')
      .set('Authorization', `Bearer ${agentAKey}`)
      .set('X-Idempotency-Key', key)
      .send({ projectId, title: 'Original title', priority: 'medium' });
    expect(first.status).toBe(201);

    const replay = await http()
      .post('/tasks')
      .set('Authorization', `Bearer ${agentAKey}`)
      .set('Idempotency-Key', key)
      .send({ projectId, title: 'Original title', priority: 'medium' });
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.is_replay).toBe(true);

    const mismatch = await http()
      .post('/tasks')
      .set('Authorization', `Bearer ${agentAKey}`)
      .set('Idempotency-Key', key)
      .send({ projectId, title: 'Mutated title', priority: 'medium' });
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    expect(mismatch.body.status).toBe(422);

    const extra = await prisma.task.count({ where: { projectId, title: 'Mutated title' } });
    expect(extra).toBe(0);
  });

  it('isolates Idempotency-Key scope per actor (no cross-actor leakage or collision)', async () => {
    const sharedKey = `idem-actor-${uuidv4()}`;
    const resA = await http()
      .post('/tasks')
      .set('Authorization', `Bearer ${agentAKey}`)
      .set('Idempotency-Key', sharedKey)
      .send({ projectId, title: 'Actor A work item' });
    expect(resA.status).toBe(201);

    const resB = await http()
      .post('/tasks')
      .set('Authorization', `Bearer ${agentBKey}`)
      .set('Idempotency-Key', sharedKey)
      .send({ projectId, title: 'Actor B work item' });
    expect(resB.status).toBe(201);
    expect(resB.body.id).not.toBe(resA.body.id);
  });

  it('handles concurrent identical retries safely without 500s or duplicate rows', async () => {
    const key = `idem-race-${uuidv4()}`;
    const payload = { projectId, title: `Concurrent storm ${key.slice(-6)}` };

    const results = await Promise.all([
      http().post('/tasks').set('Authorization', `Bearer ${agentAKey}`).set('Idempotency-Key', key).send(payload),
      http().post('/tasks').set('Authorization', `Bearer ${agentAKey}`).set('Idempotency-Key', key).send(payload),
      http().post('/tasks').set('Authorization', `Bearer ${agentAKey}`).set('Idempotency-Key', key).send(payload),
    ]);

    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 201]);
    const ids = new Set(results.map((r) => r.body.id));
    expect(ids.size).toBe(1);

    const rows = await prisma.task.count({ where: { projectId, title: payload.title } });
    expect(rows).toBe(1);
  });

  it('rejects malformed or conflicting Idempotency-Key headers with 400 and preserves keyless 201 behavior', async () => {
    const bad = await http()
      .post('/tasks')
      .set('Authorization', `Bearer ${agentAKey}`)
      .set('Idempotency-Key', 'has space invalid')
      .send({ projectId, title: 'Should fail 400' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVALID_IDEMPOTENCY_KEY');

    const conflictHeaders = await http()
      .post('/tasks')
      .set('Authorization', `Bearer ${agentAKey}`)
      .set('Idempotency-Key', 'key-one')
      .set('X-Idempotency-Key', 'key-two')
      .send({ projectId, title: 'Should fail 400 conflict' });
    expect(conflictHeaders.status).toBe(400);
    expect(conflictHeaders.body.code).toBe('IDEMPOTENCY_KEY_HEADER_CONFLICT');

    const keyless1 = await http()
      .post('/tasks')
      .set('Authorization', `Bearer ${agentAKey}`)
      .send({ projectId, title: 'Keyless create' });
    const keyless2 = await http()
      .post('/tasks')
      .set('Authorization', `Bearer ${agentAKey}`)
      .send({ projectId, title: 'Keyless create' });
    expect(keyless1.status).toBe(201);
    expect(keyless2.status).toBe(201);
    expect(keyless1.body.id).not.toBe(keyless2.body.id);
    expect(keyless1.body.is_replay).toBeUndefined();
  });
});
