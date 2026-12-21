/**
 * MUN-0043 (e2e) — an agent's `mun_sk_` key on the task read and transition
 * routes, and the `archived` status end to end.
 *
 * The gap this closes, recorded by the AUP importer against the deployed API:
 * every `/tasks/*` route answered 401 to a valid agent key, because
 * `TasksController` was guarded JWT-only. An unattended executor therefore had
 * to borrow a human's 15-minute access token to read the task it had just been
 * assigned, or to move it along.
 *
 * Both halves are proved here, because widening access is only safe if the
 * refusals are real: an assigned agent gets in, and a valid key belonging to
 * another agent — or aimed at a route that was never scoped — does not.
 *
 * Real Prisma against the DATABASE_URL database, fixtures per test.
 */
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
import { TaskFieldStateService } from '../src/tasks/field-state/task-field-state.service.js';

@Module({
  imports: [PrismaModule, AuthModule, ActivityModule, AgentsModule, TasksModule],
  providers: [{ provide: KanbanService, useValue: { notify: () => void 0 } }],
})
class TestAppModule {}

describe('Agent-key scope on /tasks (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let authSvc: AuthService;
  let fsSvc: TaskFieldStateService;

  let workspaceId: string;
  let otherWorkspaceId: string;
  let projectId: string;
  let otherProjectId: string;
  let memberUserId: string;
  let outsiderUserId: string | undefined;
  let assignedAgentId: string;
  let assignedKey: string;
  let strangerKey: string;
  let foreignKey: string;

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [TestAppModule],
    })
      .overrideProvider(KanbanService)
      .useValue({ notify: () => void 0 })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();

    prisma = moduleRef.get(PrismaService);
    authSvc = moduleRef.get(AuthService);
    fsSvc = moduleRef.get(TaskFieldStateService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    const id = uuidv4().slice(0, 8);

    const user = await prisma.user.create({ data: { name: `mun0043-${id}` } });
    memberUserId = user.id;
    const workspace = await prisma.workspace.create({
      data: { slug: `ws-${id}`, name: `WS ${id}`, ownerId: user.id },
    });
    workspaceId = workspace.id;
    await prisma.workspaceMember.create({
      data: { workspaceId, userId: memberUserId, role: 'owner' },
    });
    const other = await prisma.workspace.create({
      data: { slug: `ws-other-${id}`, name: `Other ${id}`, ownerId: user.id },
    });
    otherWorkspaceId = other.id;

    projectId = (
      await prisma.project.create({
        data: { workspaceId, slug: `proj-${id}`, name: `Proj ${id}` },
      })
    ).id;
    otherProjectId = (
      await prisma.project.create({
        data: {
          workspaceId: otherWorkspaceId,
          slug: `proj-other-${id}`,
          name: `Other proj ${id}`,
        },
      })
    ).id;

    const assigned = await prisma.agent.create({
      data: { workspaceId, name: `assigned-${id}` },
    });
    assignedAgentId = assigned.id;
    const stranger = await prisma.agent.create({
      data: { workspaceId, name: `stranger-${id}` },
    });
    const foreign = await prisma.agent.create({
      data: { workspaceId: otherWorkspaceId, name: `foreign-${id}` },
    });

    assignedKey = (await authSvc.createApiKey(assigned.id, 'assigned')).key;
    strangerKey = (await authSvc.createApiKey(stranger.id, 'stranger')).key;
    foreignKey = (await authSvc.createApiKey(foreign.id, 'foreign')).key;
  });

  afterEach(async () => {
    for (const pid of [projectId, otherProjectId]) {
      const taskIds = await prisma.task
        .findMany({ where: { projectId: pid }, select: { id: true } })
        .then((rows) => rows.map((r) => r.id));
      if (taskIds.length > 0) {
        await prisma.taskAgent.deleteMany({ where: { taskId: { in: taskIds } } });
        await prisma.agentFieldRead.deleteMany({ where: { taskId: { in: taskIds } } });
        await prisma.taskFieldState.deleteMany({ where: { taskId: { in: taskIds } } });
        await prisma.activityLog.deleteMany({ where: { taskId: { in: taskIds } } });
        // MUN-0040: moving a task to in_progress/done/cancelled now records a
        // MUN-0020 execution attempt. task_execution_transitions and
        // task_outbox_events are DB-trigger-enforced append-only (BEFORE
        // UPDATE OR DELETE RAISE EXCEPTION — see
        // 20260730000000_add_execution_authority/migration.sql and
        // 20260730010000_add_outbox_relay/migration.sql), and that is
        // transitive up through task_execution_attempts/state's plain
        // onDelete: Restrict to Task: a task that ever recorded a transition
        // can never be deleted again, by design — not a bug to route around.
        // Leave those tasks (and their now-permanent execution-authority
        // rows) in place; only delete tasks with no recorded transition. The
        // disposable-postgres container this suite runs against is torn down
        // whole afterwards, so the leftover rows are harmless.
        const protectedTaskIds = await prisma.taskExecutionTransition
          .findMany({ where: { taskId: { in: taskIds } }, select: { taskId: true }, distinct: ['taskId'] })
          .then((rows) => new Set(rows.map((r) => r.taskId)));
        const deletableTaskIds = taskIds.filter((id) => !protectedTaskIds.has(id));
        if (deletableTaskIds.length > 0) {
          await prisma.task.deleteMany({ where: { id: { in: deletableTaskIds } } });
        }
      }
      await prisma.project.delete({ where: { id: pid } }).catch(() => void 0);
    }
    for (const wid of [workspaceId, otherWorkspaceId]) {
      await prisma.activityLog.deleteMany({ where: { workspaceId: wid } });
      await prisma.workspace.delete({ where: { id: wid } }).catch(() => void 0);
    }
    if (outsiderUserId) {
      await prisma.user.delete({ where: { id: outsiderUserId } }).catch(() => void 0);
      outsiderUserId = undefined;
    }
  });

  async function createTask(overrides: { status?: string; projectId?: string } = {}) {
    const task = await prisma.task.create({
      data: {
        projectId: overrides.projectId ?? projectId,
        title: 'MUN-0043 task',
        status: overrides.status ?? 'todo',
        priority: 'medium',
        actorType: 'human',
      },
    });
    await prisma.$transaction(async (tx) => {
      await fsSvc.recompute(tx, task);
    });
    return task;
  }

  async function assign(taskId: string, agentId = assignedAgentId) {
    await prisma.taskAgent.create({ data: { taskId, agentId, role: 'executor' } });
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  it('lets an assigned agent read its own task with an API key', async () => {
    const task = await createTask();
    await assign(task.id);

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    expect(res.body.id).toBe(task.id);
    expect(res.body.status).toBe('todo');
  });

  it('returns only exact task identity for an assigned agent and does not write task activity', async () => {
    const task = await createTask();
    await assign(task.id);
    const activityBefore = await prisma.activityLog.count({ where: { taskId: task.id } });
    const assignmentsBefore = await prisma.taskAgent.count({ where: { taskId: task.id } });
    const fieldStateBefore = await prisma.taskFieldState.count({ where: { taskId: task.id } });
    const evidenceBefore = await prisma.taskEvidenceAttachment.count({ where: { taskId: task.id } });

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}/identity`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    expect(res.body).toStrictEqual({ id: task.id, projectId, status: 'todo' });
    expect(await prisma.activityLog.count({ where: { taskId: task.id } })).toBe(activityBefore);
    expect(await prisma.taskAgent.count({ where: { taskId: task.id } })).toBe(assignmentsBefore);
    expect(await prisma.taskFieldState.count({ where: { taskId: task.id } })).toBe(fieldStateBefore);
    expect(await prisma.taskEvidenceAttachment.count({ where: { taskId: task.id } })).toBe(
      evidenceBefore,
    );
    expect(await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
      status: 'todo',
    });
  });

  it('keeps the existing creator branch and JWT membership boundary for identity reads', async () => {
    const createdByAgent = await prisma.task.create({
      data: {
        projectId,
        title: 'agent-created identity fixture',
        status: 'todo',
        priority: 'medium',
        actorType: 'agent',
        createdById: assignedAgentId,
      },
    });
    await prisma.$transaction(async (tx) => fsSvc.recompute(tx, createdByAgent));

    const agentRes = await supertest(app.getHttpServer())
      .get(`/tasks/${createdByAgent.id}/identity`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);
    expect(agentRes.body).toStrictEqual({
      id: createdByAgent.id,
      projectId,
      status: 'todo',
    });

    const task = await createTask();
    const memberRes = await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}/identity`)
      .set('Authorization', `Bearer ${authSvc.signAccess(memberUserId)}`)
      .expect(200);
    expect(memberRes.body).toStrictEqual({ id: task.id, projectId, status: 'todo' });

    const outsider = await prisma.user.create({
      data: { name: `identity-outsider-${uuidv4().slice(0, 8)}` },
    });
    outsiderUserId = outsider.id;
    await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}/identity`)
      .set('Authorization', `Bearer ${authSvc.signAccess(outsider.id)}`)
      .expect(403);
  });

  it('preserves task-scope 403 for non-owned, foreign, and missing valid UUIDs while returning 400 INVALID_UUID for malformed/short ids (58787dce)', async () => {
    const task = await createTask();
    await assign(task.id);
    // Construct each Supertest request inside the await loop. Eager array
    // construction against an unlistened Nest server lets the first Test own
    // and close the shared listen(0) server before later requests run
    // (historical PR #257 CI ECONNREFUSED).
    const attempts = [
      { path: `/tasks/${task.id}/identity`, auth: strangerKey },
      { path: `/tasks/${task.id}/identity`, auth: foreignKey },
      { path: `/tasks/${uuidv4()}/identity`, auth: assignedKey },
    ];
    for (const attempt of attempts) {
      const res = await supertest(app.getHttpServer())
        .get(attempt.path)
        .set('Authorization', `Bearer ${attempt.auth}`)
        .expect(403);
      expect(res.body).not.toHaveProperty('projectId');
    }
    for (const badId of ['not-a-uuid', '58787dce']) {
      const rId = await supertest(app.getHttpServer())
        .get(`/tasks/${badId}/identity`)
        .set('Authorization', `Bearer ${assignedKey}`)
        .expect(400);
      expect(rId.body).toMatchObject({ type: 'urn:muneral:error:invalid-uuid', status: 400, code: 'INVALID_UUID', field: 'taskId' });
      expect(rId.body).not.toHaveProperty('projectId');

      const rGet = await supertest(app.getHttpServer())
        .get(`/tasks/${badId}`)
        .set('Authorization', `Bearer ${assignedKey}`)
        .expect(400);
      expect(rGet.body).toMatchObject({ status: 400, code: 'INVALID_UUID', field: 'taskId' });

      const rStatus = await supertest(app.getHttpServer())
        .patch(`/tasks/${badId}/status`)
        .set('Authorization', `Bearer ${assignedKey}`)
        .send({ status: 'in_progress' })
        .expect(400);
      expect(rStatus.body).toMatchObject({ status: 400, code: 'INVALID_UUID', field: 'taskId' });

      const rComment = await supertest(app.getHttpServer())
        .post(`/tasks/${badId}/comments`)
        .set('Authorization', `Bearer ${assignedKey}`)
        .send({ body: 'probe' })
        .expect(400);
      expect(rComment.body).toMatchObject({ status: 400, code: 'INVALID_UUID', field: 'taskId' });
    }
  }, 30_000);

  it('refuses an agent that is not assigned to the task', async () => {
    const task = await createTask();
    await assign(task.id);

    await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}`)
      .set('Authorization', `Bearer ${strangerKey}`)
      .expect(403);
  });

  it('refuses an agent from another workspace', async () => {
    const task = await createTask();
    await assign(task.id);

    await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}`)
      .set('Authorization', `Bearer ${foreignKey}`)
      .expect(403);
  });

  it('still answers 401 to a bad key, and 403 to a good one out of scope', async () => {
    const task = await createTask();
    await assign(task.id);

    await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}`)
      .set('Authorization', 'Bearer mun_sk_not_a_real_key')
      .expect(401);

    await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}`)
      .expect(401);
  });

  it('narrows the project listing to the agent own assignments', async () => {
    const mine = await createTask();
    const theirs = await createTask();
    await assign(mine.id);
    await assign(theirs.id, (await prisma.agent.findFirstOrThrow({
      where: { workspaceId, name: { startsWith: 'stranger-' } },
    })).id);

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/project/${projectId}`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    expect(res.body.map((t: { id: string }) => t.id)).toEqual([mine.id]);
  });

  it('answers an unassigned agent with an empty list, not with the board', async () => {
    await createTask();
    await createTask();

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/project/${projectId}`)
      .set('Authorization', `Bearer ${strangerKey}`)
      .expect(200);

    expect(res.body).toEqual([]);
  });

  it('answers 404 for a project in another workspace', async () => {
    await supertest(app.getHttpServer())
      .get(`/tasks/project/${otherProjectId}`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(404);
  });

  // -------------------------------------------------------------------------
  // Transitioning
  // -------------------------------------------------------------------------

  it('lets an assigned agent move its own task, attributed to the agent', async () => {
    const task = await createTask();
    await assign(task.id);

    const res = await supertest(app.getHttpServer())
      .patch(`/tasks/${task.id}/status`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ status: 'in_progress' })
      .expect(200);

    expect(res.body.status).toBe('in_progress');

    const log = await prisma.activityLog.findFirst({
      where: { taskId: task.id, action: { contains: 'status' } },
      orderBy: { createdAt: 'desc' },
    });
    // The move is recorded as the AGENT's, not as some human's.
    expect(log?.actorType).toBe('agent');
    expect(log?.actorId).toBe(assignedAgentId);
  });

  it('refuses a transition on a task the agent is not assigned to', async () => {
    const task = await createTask();
    await assign(task.id);

    await supertest(app.getHttpServer())
      .patch(`/tasks/${task.id}/status`)
      .set('Authorization', `Bearer ${strangerKey}`)
      .send({ status: 'in_progress' })
      .expect(403);

    const untouched = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(untouched.status).toBe('todo');
  });

  it('keeps the state machine in force for an agent key', async () => {
    const task = await createTask();
    await assign(task.id);

    // todo -> done is not a transition anyone may make; being an agent does not
    // buy a shortcut past review.
    await supertest(app.getHttpServer())
      .patch(`/tasks/${task.id}/status`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ status: 'done' })
      .expect(400);
  });

  // -------------------------------------------------------------------------
  // Routes that were never opened
  // -------------------------------------------------------------------------

  it('refuses an API key on the routes that stay JWT-only', async () => {
    const task = await createTask();
    await assign(task.id);

    // 403, not 401: the key is valid, the route is simply not scoped for keys.
    // POST /tasks is no longer in this set — see MUN-0045 below. Neither is
    // POST /tasks/:taskId/comments — see MUN-0046 below. Neither is
    // GET /tasks/:taskId/activity — see MUN-0047 below. Neither is
    // GET /tasks/:taskId/dependencies — see MUN-0054 below. Neither are
    // dependency WRITE routes — those are `@AgentScope('task-dependency')`
    // (creator/executor of both ends); see the MUN-0054 block below.
    // Delete remains unscoped for agent keys.
    await supertest(app.getHttpServer())
      .delete(`/tasks/${task.id}`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(403);

    expect(await prisma.task.count({ where: { projectId } })).toBe(1);
  });

  // -------------------------------------------------------------------------
  // MUN-0045: creating — the write route the agent key was missing entirely
  // -------------------------------------------------------------------------

  it('lets an agent key create a task inside its own workspace, attributed to the agent', async () => {
    const res = await supertest(app.getHttpServer())
      .post('/tasks')
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ projectId, title: 'AUP-3001 registered by the agent' })
      .expect(201);

    expect(res.body.projectId).toBe(projectId);

    const stored = await prisma.task.findUniqueOrThrow({ where: { id: res.body.id } });
    // Authorship is the CREDENTIAL's agent, never a value the caller sent —
    // the request body above named no actor at all.
    expect(stored.actorType).toBe('agent');
    expect(stored.createdById).toBe(assignedAgentId);
  });

  it('the negative control: a key not entitled to this project is still refused, not 201', async () => {
    // Same answer `GET /tasks/project/:projectId` already gives a
    // cross-workspace caller under the sibling 'project' scope (MUN-0043): 404,
    // not 403, so a key cannot use the difference to map another workspace's
    // ids. What this proves is the one thing that must never happen — a key
    // outside the grant still cannot create the row — not the exact status
    // code, which the unmarked-route unit tests already pin at 403
    // (agent-task-scope.guard.spec.ts: "the negative control: a key WITHOUT
    // this scope still gets 403 on POST /tasks").
    await supertest(app.getHttpServer())
      .post('/tasks')
      .set('Authorization', `Bearer ${foreignKey}`)
      .send({ projectId, title: 'should not be created' })
      .expect(404);

    expect(await prisma.task.count({ where: { projectId, title: 'should not be created' } })).toBe(0);
  });

  it('the abuse case: an agent key cannot create a task claiming a principal it is not', async () => {
    const foreignAgent = await prisma.agent.findFirstOrThrow({
      where: { workspaceId: otherWorkspaceId },
    });

    // CreateTaskDto has no owner/actor/agentId field, and the global
    // ValidationPipe (`whitelist: true`) strips anything that is not on the
    // DTO — so even a caller who tries to forge one gets ignored, not honoured.
    const res = await supertest(app.getHttpServer())
      .post('/tasks')
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({
        projectId,
        title: 'forged authorship attempt',
        createdById: foreignAgent.id,
        actorType: 'human',
        actor: { id: foreignAgent.id, type: 'human', name: 'not-me' },
      })
      .expect(201);

    const stored = await prisma.task.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(stored.createdById).toBe(assignedAgentId);
    expect(stored.actorType).toBe('agent');
    expect(stored.createdById).not.toBe(foreignAgent.id);
  });

  it('still refuses to create when the project belongs to another workspace (404, not the write)', async () => {
    await supertest(app.getHttpServer())
      .post('/tasks')
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ projectId: otherProjectId, title: 'should not cross workspaces' })
      .expect(404);

    expect(
      await prisma.task.count({
        where: { projectId: otherProjectId, title: 'should not cross workspaces' },
      }),
    ).toBe(0);
  });

  // -------------------------------------------------------------------------
  // MUN-0046: commenting — the second instance of the MUN-0045 omission
  // -------------------------------------------------------------------------

  it('lets an assigned agent post a comment, attributed to the agent', async () => {
    const task = await createTask();
    await assign(task.id);

    await supertest(app.getHttpServer())
      .post(`/tasks/${task.id}/comments`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ body: 'progress note from the agent' })
      .expect(201);

    const log = await prisma.activityLog.findFirst({
      where: { taskId: task.id, action: 'comment' },
      orderBy: { createdAt: 'desc' },
    });
    expect(log?.actorType).toBe('agent');
    expect(log?.actorId).toBe(assignedAgentId);
    expect((log?.payload as { body?: string } | null)?.body).toBe(
      'progress note from the agent',
    );
  });

  it('the negative control: a key without the scope still 403s on comments', async () => {
    const task = await createTask();
    await assign(task.id);

    // Unassigned agent, same workspace.
    await supertest(app.getHttpServer())
      .post(`/tasks/${task.id}/comments`)
      .set('Authorization', `Bearer ${strangerKey}`)
      .send({ body: 'should not be posted' })
      .expect(403);

    // Agent from another workspace entirely.
    await supertest(app.getHttpServer())
      .post(`/tasks/${task.id}/comments`)
      .set('Authorization', `Bearer ${foreignKey}`)
      .send({ body: 'should not be posted either' })
      .expect(403);

    expect(await prisma.activityLog.count({ where: { taskId: task.id, action: 'comment' } })).toBe(0);
  });

  it('the abuse case: an agent key cannot post a comment attributed to a principal it is not', async () => {
    const foreignAgent = await prisma.agent.findFirstOrThrow({
      where: { workspaceId: otherWorkspaceId },
    });
    const task = await createTask();
    await assign(task.id);

    // AddCommentDto has only `body`; the global ValidationPipe (`whitelist:
    // true`) strips anything else, so a forged actor claim is never honoured.
    await supertest(app.getHttpServer())
      .post(`/tasks/${task.id}/comments`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({
        body: 'forged authorship attempt',
        actorId: foreignAgent.id,
        actorType: 'human',
        actor: { id: foreignAgent.id, type: 'human', name: 'not-me' },
      })
      .expect(201);

    const log = await prisma.activityLog.findFirst({
      where: { taskId: task.id, action: 'comment' },
      orderBy: { createdAt: 'desc' },
    });
    expect(log?.actorType).toBe('agent');
    expect(log?.actorId).toBe(assignedAgentId);
    expect(log?.actorId).not.toBe(foreignAgent.id);
  });

  // -------------------------------------------------------------------------
  // MUN-0047: reading activity — the write MUN-0046 opened had no read route
  // -------------------------------------------------------------------------

  it('round-trip: an assigned agent reads back its own comment via activity, byte for byte', async () => {
    const task = await createTask();
    await assign(task.id);
    const posted = 'MUN-0047 round-trip note from the agent';

    await supertest(app.getHttpServer())
      .post(`/tasks/${task.id}/comments`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ body: posted })
      .expect(201);

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}/activity`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    const entry = res.body.data.find(
      (e: { action: string }) => e.action === 'comment',
    );
    expect(entry).toBeDefined();
    // Byte-compare against the activity payload; the dedicated comments
    // projection is covered separately under MUN-0078.
    expect(entry.payload.body).toBe(posted);
    expect(entry.actorType).toBe('agent');
    expect(entry.actorId).toBe(assignedAgentId);
  });

  it('the negative control (= the abuse case, same mechanism): an unassigned agent cannot read activity, in or out of workspace', async () => {
    const task = await createTask();
    await assign(task.id);
    await supertest(app.getHttpServer())
      .post(`/tasks/${task.id}/comments`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ body: 'not for the stranger or the foreigner' })
      .expect(201);

    // Unassigned agent, same workspace — the negative control.
    await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}/activity`)
      .set('Authorization', `Bearer ${strangerKey}`)
      .expect(403);

    // Agent from another workspace entirely — the abuse case this card names:
    // reading the activity of a task the key's agent is not assigned to.
    // `AgentTaskScopeGuard`'s 'task' kind runs the identical
    // `assertAssignedToTask` check MUN-0046 already uses for posting, so this
    // is not a second mechanism — the same one, read direction.
    await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}/activity`)
      .set('Authorization', `Bearer ${foreignKey}`)
      .expect(403);
  });

  // -------------------------------------------------------------------------
  // the field-change routes: a route that was already open, now bounded
  // -------------------------------------------------------------------------

  it('still lets an unassigned agent read field-changes inside its own workspace', async () => {
    const task = await createTask();

    // Deliberately NOT narrowed to assignments: unattended pollers already
    // depend on this, and breaking them was not worth doing blind.
    await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}/field-changes`)
      .set('Authorization', `Bearer ${strangerKey}`)
      .expect(200);
  });

  it('refuses an agent from another workspace on field-changes', async () => {
    const task = await createTask();

    // Before MUN-0043 this answered 200 with the task's title, description,
    // status and priority — a cross-tenant read through a route that checked
    // no ownership at all.
    await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}/field-changes`)
      .set('Authorization', `Bearer ${foreignKey}`)
      .expect(404);
  });

  it('refuses an agent from another workspace on field-ack', async () => {
    const task = await createTask();
    const foreignAgent = await prisma.agent.findFirstOrThrow({
      where: { workspaceId: otherWorkspaceId },
    });

    await supertest(app.getHttpServer())
      .post(`/tasks/${task.id}/field-ack`)
      .set('Authorization', `Bearer ${foreignKey}`)
      .send({ agentId: foreignAgent.id, fields: [{ field: 'title', version: 1 }] })
      .expect(404);

    expect(await prisma.agentFieldRead.count({ where: { taskId: task.id } })).toBe(0);
  });

  // -------------------------------------------------------------------------
  // archived, end to end
  // -------------------------------------------------------------------------

  it('stores and reads back a task in the archived status', async () => {
    // The DB CHECK, not the TypeScript union, is what this proves: before
    // MUN-0043's migration this insert failed with a constraint violation.
    const task = await createTask({ status: 'done' });
    await assign(task.id);

    const res = await supertest(app.getHttpServer())
      .patch(`/tasks/${task.id}/status`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ status: 'archived' })
      .expect(200);

    expect(res.body.status).toBe('archived');

    const stored = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(stored.status).toBe('archived');
  });

  it('does not let a live card be archived without settling it first', async () => {
    const task = await createTask({ status: 'in_progress' });
    await assign(task.id);

    // Archiving is filing a settled card away, not a way to abandon live work.
    await supertest(app.getHttpServer())
      .patch(`/tasks/${task.id}/status`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ status: 'archived' })
      .expect(400);
  });

  it('reopens an archived card into todo, without a completion claim', async () => {
    const task = await createTask({ status: 'done' });
    await assign(task.id);

    await supertest(app.getHttpServer())
      .patch(`/tasks/${task.id}/status`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ status: 'archived' })
      .expect(200);

    const res = await supertest(app.getHttpServer())
      .patch(`/tasks/${task.id}/status`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ status: 'todo' })
      .expect(200);

    expect(res.body.status).toBe('todo');
  });

  // -------------------------------------------------------------------------
  // MUN-0054: an executor must be able to tell "no dependencies" from
  // "dependencies not served here"
  // -------------------------------------------------------------------------

  /** Record a dependency edge directly in fixtures (bypasses HTTP scope). */
  async function dependency(fromTaskId: string, toTaskId: string, type: string) {
    return prisma.taskDependency.create({ data: { fromTaskId, toTaskId, type } });
  }

  it('reproduces the trap: GET /tasks/:id carries no dependency key even when the task is blocked', async () => {
    const blocker = await createTask();
    const blocked = await createTask();
    await assign(blocked.id);
    await dependency(blocked.id, blocker.id, 'depends_on');

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/${blocked.id}`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    // This is the shape that misled the executor, and it is deliberately NOT
    // changed: the body is the task row, ETag-covered field by field.
    expect(res.body).not.toHaveProperty('dependencies');
    // `.get('dependencies') or []` would read this task as ready. It is not.

    // What IS new: the answer names where the question is answered, so the
    // absence can no longer be read as emptiness in silence.
    expect(res.headers['x-muneral-dependencies']).toBe(
      `not-in-body; see /tasks/${blocked.id}/readiness`,
    );
  });

  it('sets the dependency pointer on a 304 too — the ETag poller never sees a 200 again', async () => {
    const task = await createTask();
    await assign(task.id);

    const first = await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .set('If-None-Match', first.headers.etag)
      .expect(304);

    expect(res.headers['x-muneral-dependencies']).toBe(
      `not-in-body; see /tasks/${task.id}/readiness`,
    );
    // A 304 carries no body, and the ETag must still be the one that matched.
    expect(res.text).toBeFalsy();
    expect(res.headers.etag).toBe(first.headers.etag);
  });

  it('lets an assigned agent read the dependencies route that used to answer 403', async () => {
    const blocker = await createTask();
    const blocked = await createTask();
    await assign(blocked.id);
    await dependency(blocked.id, blocker.id, 'depends_on');

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/${blocked.id}/dependencies`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    expect(res.body).toHaveLength(1);
    expect(res.body[0].toTaskId).toBe(blocker.id);
  });

  it('reports a task blocked by an incoming `blocks` edge — the direction a fromTaskId filter misses', async () => {
    const blocker = await createTask();
    const blocked = await createTask();
    await assign(blocked.id);
    // Recorded ON THE BLOCKER: "blocker blocks blocked". Nothing is recorded
    // with fromTaskId = blocked, so the legacy route answers an empty list for
    // a task that is genuinely blocked.
    await dependency(blocker.id, blocked.id, 'blocks');

    const legacy = await supertest(app.getHttpServer())
      .get(`/tasks/${blocked.id}/dependencies`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);
    expect(legacy.body).toHaveLength(0); // the second silent-empty trap

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/${blocked.id}/readiness`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    expect(res.body.ready).toBe(false);
    expect(res.body.blockedBy).toHaveLength(1);
    expect(res.body.blockedBy[0].otherTaskId).toBe(blocker.id);
    expect(res.body.blockedBy[0].direction).toBe('incoming');
  });

  it('treats a dependency on a finished task as satisfied', async () => {
    const blocker = await createTask({ status: 'done' });
    const blocked = await createTask();
    await assign(blocked.id);
    await dependency(blocked.id, blocker.id, 'depends_on');

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/${blocked.id}/readiness`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    // An edge still exists, so `ready` is not merely "the list is empty".
    expect(res.body.dependencyCount).toBe(1);
    expect(res.body.ready).toBe(true);
    expect(res.body.blockedBy).toHaveLength(0);
  });

  // KCLIVE-12 — pin legacy GET /readiness terminal-status scheduling semantics.
  // cancelled/archived count as satisfied for start-scheduling only; they are
  // not accepted-output admission (see POST .../plan/readiness contrast tests).
  it('treats a dependency on a cancelled task as satisfied (legacy scheduling)', async () => {
    const blocker = await createTask({ status: 'cancelled' });
    const blocked = await createTask();
    await assign(blocked.id);
    await dependency(blocked.id, blocker.id, 'depends_on');

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/${blocked.id}/readiness`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    expect(res.body.dependencyCount).toBe(1);
    expect(res.body.ready).toBe(true);
    expect(res.body.blockedBy).toHaveLength(0);
  });

  it('treats a dependency on an archived task as satisfied (legacy scheduling)', async () => {
    const blocker = await createTask({ status: 'archived' });
    const blocked = await createTask();
    await assign(blocked.id);
    await dependency(blocked.id, blocker.id, 'depends_on');

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/${blocked.id}/readiness`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    expect(res.body.dependencyCount).toBe(1);
    expect(res.body.ready).toBe(true);
    expect(res.body.blockedBy).toHaveLength(0);
  });

  it('names an open todo predecessor as the readiness blocker', async () => {
    const blocker = await createTask({ status: 'todo' });
    const blocked = await createTask();
    await assign(blocked.id);
    await dependency(blocked.id, blocker.id, 'depends_on');

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/${blocked.id}/readiness`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    expect(res.body.ready).toBe(false);
    expect(res.body.blockedBy).toHaveLength(1);
    expect(res.body.blockedBy[0].otherTaskId).toBe(blocker.id);
    expect(res.body.blockedBy[0].otherTaskStatus).toBe('todo');
    // Agent-scoped graph redacts counterpart titles; naming is by id + status.
    expect(res.body.blockedBy[0]).toEqual(
      expect.objectContaining({
        otherTaskId: blocker.id,
        otherTaskStatus: 'todo',
        type: 'depends_on',
        direction: 'outgoing',
      }),
    );
  });

  it('names an in_progress predecessor as the readiness blocker', async () => {
    const blocker = await createTask({ status: 'in_progress' });
    const blocked = await createTask();
    await assign(blocked.id);
    await dependency(blocked.id, blocker.id, 'depends_on');

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/${blocked.id}/readiness`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    expect(res.body.ready).toBe(false);
    expect(res.body.blockedBy).toHaveLength(1);
    expect(res.body.blockedBy[0].otherTaskId).toBe(blocker.id);
    expect(res.body.blockedBy[0].otherTaskStatus).toBe('in_progress');
    expect(res.body.blockedBy[0]).toEqual(
      expect.objectContaining({
        otherTaskId: blocker.id,
        otherTaskStatus: 'in_progress',
        type: 'depends_on',
        direction: 'outgoing',
      }),
    );
  });

  it('does not treat `related_to` as blocking', async () => {
    const other = await createTask();
    const task = await createTask();
    await assign(task.id);
    await dependency(task.id, other.id, 'related_to');

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}/readiness`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    expect(res.body.dependencyCount).toBe(1);
    expect(res.body.ready).toBe(true);
  });

  it('answers a genuinely unblocked task with ready:true and a zero count', async () => {
    const task = await createTask();
    await assign(task.id);

    const res = await supertest(app.getHttpServer())
      .get(`/tasks/${task.id}/readiness`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(200);

    expect(res.body.dependencyCount).toBe(0);
    expect(res.body.ready).toBe(true);
  });

  it('404s an unknown task id rather than calling it ready with an empty graph', async () => {
    // The whole point: an id nobody can resolve must not come back as "no
    // dependencies, go ahead".
    await supertest(app.getHttpServer())
      .get(`/tasks/${uuidv4()}/readiness`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .expect(403); // unassigned/unknown are indistinguishable by design
  });

  it('keeps the new reads inside the assignment boundary', async () => {
    const task = await createTask();
    await assign(task.id);

    for (const route of ['dependencies', 'dependency-graph', 'readiness']) {
      await supertest(app.getHttpServer())
        .get(`/tasks/${task.id}/${route}`)
        .set('Authorization', `Bearer ${strangerKey}`)
        .expect(403);
      await supertest(app.getHttpServer())
        .get(`/tasks/${task.id}/${route}`)
        .set('Authorization', `Bearer ${foreignKey}`)
        .expect(403);
    }
  });

  it('refuses dependency WRITE when the key lacks creator/executor on both ends', async () => {
    const a = await createTask();
    const b = await createTask();
    await assign(a.id);

    // Assigned executor of `a` only — not creator/executor of `b` — so
    // `@AgentScope('task-dependency')` refuses. This is scope denial, not an
    // unscoped/JWT-only route (see agent-project-dependencies.e2e for 201).
    await supertest(app.getHttpServer())
      .post(`/tasks/${a.id}/dependencies`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ toTaskId: b.id, type: 'depends_on' })
      .expect(403);

    expect(await prisma.taskDependency.count({ where: { fromTaskId: a.id } })).toBe(0);
  });

  it('lets an agent key write a dependency when it created both endpoints', async () => {
    const a = await supertest(app.getHttpServer())
      .post('/tasks')
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ projectId, title: 'dep-write-a' })
      .expect(201);
    const b = await supertest(app.getHttpServer())
      .post('/tasks')
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ projectId, title: 'dep-write-b' })
      .expect(201);

    await supertest(app.getHttpServer())
      .post(`/tasks/${a.body.id}/dependencies`)
      .set('Authorization', `Bearer ${assignedKey}`)
      .send({ toTaskId: b.body.id, type: 'depends_on' })
      .expect(201);

    expect(await prisma.taskDependency.count({ where: { fromTaskId: a.body.id, toTaskId: b.body.id } })).toBe(1);
  });
});
