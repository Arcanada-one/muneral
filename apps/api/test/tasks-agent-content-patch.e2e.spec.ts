/**
 * MUN-0085 (e2e) — `PATCH /tasks/:taskId/content` audited title/description edit
 * with optimistic concurrency (`expectedExecutionEpoch`), transactional
 * `SELECT ... FOR UPDATE` custody enforcement, field-state recompute, and
 * SHA-256 before/after audit log.
 */
import { createHash } from 'node:crypto';
import { jest } from '@jest/globals';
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
import { createDisposablePostgres } from './support/disposable-postgres.js';

@Module({
  imports: [PrismaModule, AuthModule, ActivityModule, AgentsModule, TasksModule],
  providers: [{ provide: KanbanService, useValue: { notify: () => void 0 } }],
})
class TestAppModule {}

const sha = (v: string | null) =>
  v === null ? null : createHash('sha256').update(v, 'utf8').digest('hex');

describe('PATCH /tasks/:taskId/content audited title/description edit (MUN-0085, e2e)', () => {
  jest.setTimeout(60_000);
  const pg = createDisposablePostgres('mun-0085-content');
  let app: INestApplication;
  let prisma: PrismaService;
  let authSvc: AuthService;
  const savedUrl = process.env.DATABASE_URL;

  let workspaceId: string;
  let otherWorkspaceId: string;
  let projectId: string;
  let ownerUserId: string;
  let ownerJwt: string;
  let viewerJwt: string;
  let outsiderJwt: string;
  let creatorAgentId: string;
  let executorAgentId: string;
  let reviewerAgentId: string;
  let leadAgentId: string;
  let creatorKey: string;
  let executorKey: string;
  let reviewerKey: string;
  let leadKey: string;
  let strangerKey: string;
  let foreignKey: string;

  const http = () => supertest(app.getHttpServer());
  const patchContent = (taskId: string, token: string, body: object) =>
    http()
      .patch(`/tasks/${taskId}/content`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  beforeAll(async () => {
    await pg.start();
    process.env.DATABASE_URL = pg.url();
    const moduleRef: TestingModule = await Test.createTestingModule({ imports: [TestAppModule] })
      .overrideProvider(KanbanService)
      .useValue({ notify: () => void 0 })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    prisma = moduleRef.get(PrismaService);
    authSvc = moduleRef.get(AuthService);
  }, 180_000);

  afterAll(async () => {
    if (app) await app.close();
    await pg.stop();
    if (savedUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedUrl;
  }, 60_000);

  beforeEach(async () => {
    const id = uuidv4().slice(0, 8);
    const owner = await prisma.user.create({ data: { name: `owner-${id}` } });
    ownerUserId = owner.id;
    ownerJwt = authSvc.signAccess(owner.id);

    const viewer = await prisma.user.create({ data: { name: `viewer-${id}` } });
    viewerJwt = authSvc.signAccess(viewer.id);

    const outsider = await prisma.user.create({ data: { name: `outsider-${id}` } });
    outsiderJwt = authSvc.signAccess(outsider.id);

    workspaceId = (
      await prisma.workspace.create({
        data: { slug: `ws-85-${id}`, name: `WS ${id}`, ownerId: owner.id },
      })
    ).id;
    await prisma.workspaceMember.create({ data: { workspaceId, userId: owner.id, role: 'owner' } });
    await prisma.workspaceMember.create({ data: { workspaceId, userId: viewer.id, role: 'viewer' } });

    otherWorkspaceId = (
      await prisma.workspace.create({
        data: { slug: `ws-85-o-${id}`, name: `Other ${id}`, ownerId: outsider.id },
      })
    ).id;
    await prisma.workspaceMember.create({
      data: { workspaceId: otherWorkspaceId, userId: outsider.id, role: 'owner' },
    });

    projectId = (
      await prisma.project.create({
        data: { workspaceId, slug: `proj-85-${id}`, name: `Proj ${id}` },
      })
    ).id;

    const mkAgent = async (ws: string, prefix: string) => {
      const a = await prisma.agent.create({ data: { workspaceId: ws, name: `${prefix}-${id}` } });
      const { key } = await authSvc.createApiKey(a.id, prefix);
      return { id: a.id, key };
    };
    ({ id: creatorAgentId, key: creatorKey } = await mkAgent(workspaceId, 'creator'));
    ({ id: executorAgentId, key: executorKey } = await mkAgent(workspaceId, 'executor'));
    ({ id: reviewerAgentId, key: reviewerKey } = await mkAgent(workspaceId, 'reviewer'));
    ({ id: leadAgentId, key: leadKey } = await mkAgent(workspaceId, 'lead'));
    ({ key: strangerKey } = await mkAgent(workspaceId, 'stranger'));
    ({ key: foreignKey } = await mkAgent(otherWorkspaceId, 'foreign'));
  }, 60_000);

  async function seedTask() {
    const task = await prisma.task.create({
      data: {
        projectId,
        title: 'Original title',
        description: 'Original markdown body',
        status: 'in_progress',
        priority: 'medium',
        createdById: creatorAgentId,
        actorType: 'agent',
      },
    });
    await prisma.taskAgent.createMany({
      data: [
        { taskId: task.id, agentId: executorAgentId, role: 'executor' },
        { taskId: task.id, agentId: reviewerAgentId, role: 'reviewer' },
        { taskId: task.id, agentId: leadAgentId, role: 'lead' },
      ],
    });
    return task;
  }

  it('updates title & description for creator and executor with CAS epoch, recomputes fieldState, and logs SHA-256 digests', async () => {
    const task = await seedTask();
    const res1 = await patchContent(task.id, creatorKey, {
      title: '  Refined title  ',
      description: 'Updated markdown body',
      expectedExecutionEpoch: task.executionEpoch,
    }).expect(200);

    expect(res1.body.title).toBe('Refined title');
    expect(res1.body.description).toBe('Updated markdown body');
    expect(res1.body.executionEpoch).toBe(task.executionEpoch + 1);
    expect(typeof res1.body.auditEventId).toBe('string');

    const audit = await prisma.activityLog.findUnique({ where: { id: res1.body.auditEventId } });
    expect(audit).not.toBeNull();
    expect(audit?.action).toBe('task:content_updated');
    expect(audit?.actorType).toBe('agent');
    expect(audit?.actorId).toBe(creatorAgentId);
    expect(audit?.payload).toMatchObject({
      changedFields: ['title', 'description'],
      titleBeforeSha256: sha('Original title'),
      titleAfterSha256: sha('Refined title'),
      descriptionBeforeSha256: sha('Original markdown body'),
      descriptionAfterSha256: sha('Updated markdown body'),
      previousExecutionEpoch: task.executionEpoch,
      executionEpoch: task.executionEpoch + 1,
    });

    const fsRows = await prisma.taskFieldState.findMany({ where: { taskId: task.id } });
    expect(fsRows.length).toBeGreaterThan(0);

    // Assigned executor can also edit description with updated epoch
    const res2 = await patchContent(task.id, executorKey, {
      description: 'Executor follow-up body',
      expectedExecutionEpoch: res1.body.executionEpoch,
    }).expect(200);
    expect(res2.body.title).toBe('Refined title');
    expect(res2.body.description).toBe('Executor follow-up body');
    expect(res2.body.executionEpoch).toBe(task.executionEpoch + 2);
  });

  it('allows workspace owner/member human JWT and refuses viewer and non-member JWTs (403)', async () => {
    const task = await seedTask();
    const res = await patchContent(task.id, ownerJwt, {
      title: 'Human edited title',
      expectedExecutionEpoch: task.executionEpoch,
    }).expect(200);
    expect(res.body.title).toBe('Human edited title');
    const audit = await prisma.activityLog.findUnique({ where: { id: res.body.auditEventId } });
    expect(audit?.actorType).toBe('human');
    expect(audit?.actorId).toBe(ownerUserId);

    await patchContent(task.id, viewerJwt, { title: 'Viewer overwrite' }).expect(403);
    await patchContent(task.id, outsiderJwt, { title: 'Outsider overwrite' }).expect(403);
    const unchanged = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(unchanged.title).toBe('Human edited title');
  });

  it('refuses reviewer, lead, stranger, and foreign-workspace agent keys (403) and unauthenticated (401)', async () => {
    const task = await seedTask();
    for (const key of [reviewerKey, leadKey, strangerKey, foreignKey]) {
      await patchContent(task.id, key, { title: 'Forbidden edit' }).expect(403);
    }
    await http().patch(`/tasks/${task.id}/content`).send({ title: 'No auth' }).expect(401);
    const unchanged = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(unchanged.title).toBe('Original title');
    expect(unchanged.executionEpoch).toBe(task.executionEpoch);
  });

  it('returns HTTP 409 EXECUTION_EPOCH_CONFLICT on stale expectedExecutionEpoch without writing', async () => {
    const task = await seedTask();
    const conflict = await patchContent(task.id, creatorKey, {
      title: 'Stale edit',
      expectedExecutionEpoch: task.executionEpoch + 99,
    }).expect(409);
    expect(conflict.body).toMatchObject({
      code: 'EXECUTION_EPOCH_CONFLICT',
      expectedExecutionEpoch: task.executionEpoch + 99,
      currentExecutionEpoch: task.executionEpoch,
    });
    const unchanged = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(unchanged.title).toBe('Original title');
  });

  it('rejects empty body, whitespace-only title, and non-whitelisted fields (400) while keeping MUN-0077 metadata route unchanged', async () => {
    const task = await seedTask();
    await patchContent(task.id, creatorKey, {}).expect(400);
    await patchContent(task.id, creatorKey, { title: '   ' }).expect(400);
    await patchContent(task.id, creatorKey, { title: 'Valid', status: 'done' }).expect(400);
    await patchContent(task.id, creatorKey, { title: 'Valid', priority: 'critical' }).expect(400);
    // MUN-0077 PATCH /tasks/:taskId must continue refusing title/description
    await http()
      .patch(`/tasks/${task.id}`)
      .set('Authorization', `Bearer ${creatorKey}`)
      .send({ title: 'Should stay refused on metadata route' })
      .expect(400);
  });
});
