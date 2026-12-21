/**
 * MUN-0052 (e2e) — the project task index for agent keys holding a read grant
 * (DEC-AUP-0029), over real HTTP against the DATABASE_URL database.
 *
 * `GET /tasks/project/:projectId/index` answers every task of the project as
 * ids, status and title hashes to a key named for that project in the grant
 * list, and a 404 — the answer an unknown project gets — to every other key.
 * A grant also opens only the metadata projection of one task GET; history and
 * write routes retain their own-slice checks. Each admitted read writes one
 * activity row whose id is in the answer.
 */
import supertest from 'supertest';
import { createHash } from 'crypto';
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
import {
  PROJECT_READ_GRANTS,
  GRANT_RENEWAL_LEAD_DAYS,
  STANDING_PROJECT_READ_GRANT_UNTIL,
} from '../src/auth/project-read-grants.js';
import type { ProjectReadGrantEntry } from '../src/auth/project-read-grants.js';
import { PROJECT_INDEX_COUNTED, PROJECT_INDEX_READ_ACTION } from '../src/tasks/tasks.service.js';
import { TaskFieldStateService } from '../src/tasks/field-state/task-field-state.service.js';

@Module({
  imports: [PrismaModule, AuthModule, ActivityModule, AgentsModule, TasksModule],
  providers: [{ provide: KanbanService, useValue: { notify: () => void 0 } }],
})
class TestAppModule {}

/** The exact keys of one index row (DEC-AUP-0029 R3). */
const ROW_KEYS = ['actorType', 'createdAt', 'id', 'parentId', 'priority', 'status', 'titleSha256', 'updatedAt'];
const ENVELOPE_KEYS = ['auditEventId', 'auditReadCount', 'counted', 'generatedAt', 'grant', 'projectId', 'tasks', 'total'];
const FUTURE = '2999-01-01T00:00:00Z';
const PAST = '2000-01-01T00:00:00Z';

describe('MUN-0052 — project task index for granted agent keys (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let authSvc: AuthService;
  let fsSvc: TaskFieldStateService;
  // The guard reads this very array through DI; each test fills it.
  const grants: ProjectReadGrantEntry[] = [];

  let userId: string;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let projectId: string;
  let siblingProjectId: string;
  let foreignProjectId: string;
  const ids: Record<string, string> = {};
  const keys: Record<string, string> = {};

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({ imports: [TestAppModule] })
      .overrideProvider(KanbanService)
      .useValue({ notify: () => void 0 })
      .overrideProvider(PROJECT_READ_GRANTS)
      .useValue(grants)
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
    grants.length = 0;
    const id = uuidv4().slice(0, 8);
    const user = await prisma.user.create({ data: { name: `mun0052-${id}` } });
    userId = user.id;
    workspaceId = (
      await prisma.workspace.create({ data: { slug: `ws-${id}`, name: `WS ${id}`, ownerId: user.id } })
    ).id;
    // Raw fixture creation bypasses WorkspacesService.create's owner membership.
    // Human positive controls require the same relationship as normal creation.
    await prisma.workspaceMember.create({ data: { workspaceId, userId, role: 'owner' } });
    otherWorkspaceId = (
      await prisma.workspace.create({ data: { slug: `ws-o-${id}`, name: `Other ${id}`, ownerId: user.id } })
    ).id;
    projectId = (await prisma.project.create({ data: { workspaceId, slug: `p-${id}`, name: `P ${id}` } })).id;
    siblingProjectId = (
      await prisma.project.create({ data: { workspaceId, slug: `s-${id}`, name: `S ${id}` } })
    ).id;
    foreignProjectId = (
      await prisma.project.create({ data: { workspaceId: otherWorkspaceId, slug: `f-${id}`, name: `F ${id}` } })
    ).id;
    for (const [name, ws] of [
      ['reader', workspaceId],
      ['creator', workspaceId],
      ['stranger', workspaceId],
      ['foreign', otherWorkspaceId],
    ] as const) {
      ids[name] = (await prisma.agent.create({ data: { workspaceId: ws, name: `${name}-${id}` } })).id;
      keys[name] = (await authSvc.createApiKey(ids[name], name)).key;
    }
  });

  afterEach(async () => {
    grants.length = 0;
    const projectIds = [projectId, siblingProjectId, foreignProjectId];
    const taskIds = await prisma.task
      .findMany({ where: { projectId: { in: projectIds } }, select: { id: true } })
      .then((rows) => rows.map((r) => r.id));
    if (taskIds.length > 0) {
      await prisma.taskChecklist.deleteMany({ where: { taskId: { in: taskIds } } });
      await prisma.taskAgent.deleteMany({ where: { taskId: { in: taskIds } } });
      await prisma.taskFieldState.deleteMany({ where: { taskId: { in: taskIds } } });
      await prisma.activityLog.deleteMany({ where: { taskId: { in: taskIds } } });
      await prisma.task.deleteMany({ where: { id: { in: taskIds } } });
    }
    await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
    for (const wid of [workspaceId, otherWorkspaceId]) {
      await prisma.activityLog.deleteMany({ where: { workspaceId: wid } });
      // explicit, not by cascade: leaked keys slow every later test's legacy scan
      await prisma.apiKey.deleteMany({ where: { agent: { workspaceId: wid } } });
      await prisma.agent.deleteMany({ where: { workspaceId: wid } });
      await prisma.workspace.delete({ where: { id: wid } }).catch(() => void 0);
    }
    await prisma.user.delete({ where: { id: userId } }).catch(() => void 0);
  });

  const grant = (agent: string, project: string, until = FUTURE) =>
    grants.push({
      agentId: ids[agent],
      agentName: agent,
      projectId: project,
      until,
      decision: 'DEC-TEST',
      evidence: 'e2e',
    });

  /** A task the reader neither created nor is assigned to: another agent's. */
  async function othersTask(project = projectId, status = 'todo') {
    return prisma.task.create({
      data: {
        projectId: project,
        title: `secret-bearing title ${uuidv4()}`,
        description: 'must never reach the index',
        status,
        priority: 'high',
        createdById: ids.creator,
        actorType: 'agent',
        bootstrapStamp: { receipt: 'must never reach the index' },
      },
    });
  }

  const http = () => supertest(app.getHttpServer());
  const bearer = (k: string) => ({ Authorization: `Bearer ${k}` });
  const index = (project: string, k: string) => http().get(`/tasks/project/${project}/index`).set(bearer(k));

  // -------------------------------------------------------------------------
  // the read the grant opens
  // -------------------------------------------------------------------------

  it('a granted key lists every task of the project — none of them its own — as ids, status and title hashes', async () => {
    grant('reader', projectId);
    const a = await othersTask(projectId, 'todo');
    const b = await othersTask(projectId, 'cancelled');
    await othersTask(siblingProjectId); // another project: never in this index

    const res = await index(projectId, keys.reader).expect(200);

    expect(Object.keys(res.body).sort()).toEqual(ENVELOPE_KEYS);
    expect(res.body.projectId).toBe(projectId);
    expect(res.body.total).toBe(2);
    expect(res.body.tasks).toHaveLength(res.body.total);
    expect(res.body.counted).toBe(PROJECT_INDEX_COUNTED);
    expect(PROJECT_INDEX_COUNTED).toBe('every task of the project, all statuses including cancelled and archived');
    // MUN-0055: `renewalDueAt` rides the read so a lapse is visible before it
    // happens — GRANT_RENEWAL_LEAD_DAYS before `until`.
    expect(res.body.grant).toEqual({
      decision: 'DEC-TEST',
      until: FUTURE,
      renewalDueAt: new Date(Date.parse(FUTURE) - GRANT_RENEWAL_LEAD_DAYS * 86_400_000).toISOString(),
    });
    expect(res.body.tasks.map((t: { id: string }) => t.id).sort()).toEqual([a.id, b.id].sort());
    for (const row of res.body.tasks) {
      expect(Object.keys(row).sort()).toEqual(ROW_KEYS);
    }
    const rowA = res.body.tasks.find((t: { id: string }) => t.id === a.id);
    expect(rowA.titleSha256).toBe(createHash('sha256').update(a.title, 'utf8').digest('hex'));
    expect(rowA.status).toBe('todo');
    // no free text and no provenance anywhere in the answer
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('secret-bearing title');
    expect(raw).not.toContain('must never reach the index');
    expect(raw).not.toContain(ids.creator);
  });

  it('a STANDING grant (DEC-AUP-0033 A3) answers 200 and carries no renewalDueAt', async () => {
    grants.push({
      agentId: ids.reader,
      agentName: 'reader',
      projectId,
      until: STANDING_PROJECT_READ_GRANT_UNTIL,
      standing: true,
      decision: 'DEC-TEST',
      evidence: 'e2e',
    });
    const a = await othersTask(projectId, 'todo');

    const res = await index(projectId, keys.reader).expect(200);

    expect(res.body.grant).toEqual({ decision: 'DEC-TEST', until: STANDING_PROJECT_READ_GRANT_UNTIL });
    expect(res.body.tasks.map((t: { id: string }) => t.id)).toEqual([a.id]);
    for (const row of res.body.tasks) {
      expect(Object.keys(row).sort()).toEqual(ROW_KEYS);
    }
    expect(JSON.stringify(res.body)).not.toContain('secret-bearing title');
  });

  it('the index is exactly the project: all seven statuses, nothing from a sibling project or another workspace', async () => {
    grant('reader', projectId);
    const statuses = ['todo', 'in_progress', 'review', 'blocked', 'done', 'cancelled', 'archived'];
    const mine = [];
    for (const status of statuses) mine.push(await othersTask(projectId, status));
    // the reader's own task is in the index too, in the same shape
    const own = await prisma.task.create({
      data: { projectId, title: 'own', status: 'todo', priority: 'low', createdById: ids.reader, actorType: 'agent' },
    });
    await othersTask(siblingProjectId, 'todo');
    await othersTask(foreignProjectId, 'todo');

    const res = await index(projectId, keys.reader).expect(200);

    expect(res.body.tasks.map((t: { id: string }) => t.id).sort()).toEqual([...mine.map((t) => t.id), own.id].sort());
    expect(res.body.tasks.map((t: { status: string }) => t.status).sort()).toEqual([...statuses, 'todo'].sort());
    expect(res.body.total).toBe(8);
  });

  it('every read writes one activity row, and the answer carries its id', async () => {
    grant('reader', projectId);
    await othersTask();

    const first = await index(projectId, keys.reader).expect(200);
    const second = await index(projectId, keys.reader).expect(200);

    expect(first.body.auditEventId).not.toBe(second.body.auditEventId);
    expect([first.body.auditReadCount, second.body.auditReadCount]).toEqual([1, 2]);
    const rows = await prisma.activityLog.findMany({
      where: { workspaceId, action: PROJECT_INDEX_READ_ACTION },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows.map((r) => r.id)).toEqual([first.body.auditEventId, second.body.auditEventId]);
    for (const row of rows) {
      expect(row.taskId).toBeNull();
      expect(row.actorType).toBe('agent');
      expect(row.actorId).toBe(ids.reader);
      expect(row.payload).toEqual({ projectId, decision: 'DEC-TEST', rowCount: 1 });
    }
  });

  // -------------------------------------------------------------------------
  // who the index refuses — all with the same 404
  // -------------------------------------------------------------------------

  it('without a live grant for THIS project the answer is the unknown-project 404', async () => {
    await othersTask();
    const shapeOf = (res: supertest.Response, project: string) => ({
      status: res.status,
      body: JSON.stringify(res.body).split(project).join('<id>'),
    });
    const unknown = uuidv4();
    const reference = shapeOf(await index(unknown, keys.reader), unknown);
    expect(reference.status).toBe(404);

    // no grant at all
    expect(shapeOf(await index(projectId, keys.stranger), projectId)).toEqual(reference);
    // an expired grant for ANOTHER project tells this one nothing
    grant('stranger', siblingProjectId, PAST);
    expect(shapeOf(await index(projectId, keys.stranger), projectId)).toEqual(reference);
    grants.length = 0;
    // a grant for a sibling project of the same workspace
    grant('reader', siblingProjectId);
    expect(shapeOf(await index(projectId, keys.reader), projectId)).toEqual(reference);
    // another workspace's key, even when the list names it for this project
    grant('foreign', projectId);
    expect(shapeOf(await index(projectId, keys.foreign), projectId)).toEqual(reference);
    // a grant that names another workspace's project admits nothing there
    grant('reader', foreignProjectId);
    expect(shapeOf(await index(foreignProjectId, keys.reader), foreignProjectId)).toEqual(reference);
    // a malformed id returns 400 INVALID_UUID before Prisma (58787dce), still logging 0 reads
    const malformed = await index('not-a-uuid', keys.reader).expect(400);
    expect(malformed.body).toMatchObject({
      type: 'urn:muneral:error:invalid-uuid',
      status: 400,
      code: 'INVALID_UUID',
      field: 'projectId',
    });

    expect(
      await prisma.activityLog.count({ where: { action: PROJECT_INDEX_READ_ACTION, workspaceId: { in: [workspaceId, otherWorkspaceId] } } }),
    ).toBe(0);
  });

  // MUN-0055 (DEC-AUP-0033 R1) — the one refusal that is NOT the blanket 404.
  it('an expired grant for THIS project answers 403 GRANT_EXPIRED, never 404, and logs no read', async () => {
    await othersTask();
    grant('reader', projectId, PAST);

    const res = await index(projectId, keys.reader).expect(403);

    expect(res.body.code).toBe('GRANT_EXPIRED');
    expect(res.body.until).toBe(PAST);
    expect(res.body.decision).toBe('DEC-TEST');
    expect(res.body.projectId).toBe(projectId);
    // the refusal names no task and no free text
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('secret-bearing title');
    expect(raw).not.toContain('must never reach the index');
    // a refused read is not an index read
    expect(
      await prisma.activityLog.count({ where: { action: PROJECT_INDEX_READ_ACTION, workspaceId } }),
    ).toBe(0);
  });

  it('a foreign-workspace key whose grant on this project expired still gets the blanket 404', async () => {
    grant('foreign', projectId, PAST);
    const res = await index(projectId, keys.foreign).expect(404);
    expect(res.body.code).toBeUndefined();
  });

  // The third leg of the card's acceptance: the grant opens the INDEX, and
  // nothing else. `GET /tasks` carries no @AgentScope at all, so it stays the
  // MUN-0043 default refusal — for the granted key exactly as for any other.
  it('GET /tasks stays 403 MUN-0043 for an agent key, granted or not', async () => {
    for (const setup of [() => void 0, () => grant('reader', projectId)]) {
      grants.length = 0;
      setup();
      const res = await http().get('/tasks').set(bearer(keys.reader)).expect(403);
      expect(JSON.stringify(res.body)).toContain('MUN-0043');
      expect(res.body.code).toBeUndefined();
    }
  });

  it('a JWT is refused on the index (users have the full list on the project route)', async () => {
    await index(projectId, authSvc.signAccess(userId)).expect(403);
  });

  // -------------------------------------------------------------------------
  // what the grant does NOT open — one test per route, granted key, other's task
  // -------------------------------------------------------------------------

  describe('the grant changes nothing else — each route answers the same with the grant present and removed', () => {
    let taskId: string;
    beforeEach(async () => {
      taskId = (await othersTask()).id;
    });
    const k = () => bearer(keys.reader);

    /** Run `call` with the reader granted on this project, then with no grant
     *  at all; both answers must carry `status`, and `check` holds after each. */
    async function differential(
      call: () => supertest.Test,
      status: number,
      check: () => Promise<void> = async () => void 0,
    ) {
      grants.length = 0;
      grant('reader', projectId);
      grant('reader', foreignProjectId);
      const withGrant = await call();
      await check();
      grants.length = 0;
      const withoutGrant = await call();
      await check();
      expect([withGrant.status, withoutGrant.status]).toEqual([status, status]);
      return [withGrant, withoutGrant];
    }

    it('GET /tasks/:taskId returns audited metadata under a grant and preserves the legacy 403 without one', async () => {
      grants.length = 0;
      grant('reader', projectId);
      const task = await prisma.task.findUniqueOrThrow({ where: { id: taskId } });
      const auditCount = await prisma.activityLog.count({
        where: { action: 'project:index_read', actorId: ids.reader },
      });

      const withGrant = await http().get(`/tasks/${taskId}`).set(k()).expect(200);
      expect(Object.keys(withGrant.body).sort()).toEqual([
        'auditEventId', 'description', 'id', 'projectId', 'status', 'title',
      ]);
      expect(withGrant.body).toMatchObject({
        id: task.id,
        projectId: task.projectId,
        title: task.title,
        description: task.description,
        status: task.status,
      });
      const audit = await prisma.activityLog.findUniqueOrThrow({
        where: { id: withGrant.body.auditEventId },
      });
      expect(audit).toMatchObject({
        workspaceId,
        taskId: null,
        actorType: 'agent',
        actorId: ids.reader,
        action: 'project:index_read',
      });
      expect(await prisma.activityLog.count({
        where: { action: 'project:index_read', actorId: ids.reader },
      })).toBe(auditCount + 1);

      grants.length = 0;
      const withoutGrant = await http().get(`/tasks/${taskId}`).set(k()).expect(403);
      expect(JSON.stringify(withoutGrant.body)).not.toContain(taskId);
      expect(await prisma.activityLog.count({
        where: { action: 'project:index_read', actorId: ids.reader },
      })).toBe(auditCount + 1);
    });

    it('keeps assigned, creator, and human task reads on the existing full response', async () => {
      grants.length = 0;
      const assigned = await othersTask();
      await prisma.taskAgent.create({ data: { taskId: assigned.id, agentId: ids.reader, role: 'executor' } });
      const created = await prisma.task.create({
        data: {
          projectId,
          title: 'reader-created full task',
          description: 'creator compatibility',
          status: 'todo',
          priority: 'high',
          createdById: ids.reader,
          actorType: 'agent',
          bootstrapStamp: { receipt: 'full response remains for creator' },
        },
      });

      for (const task of [assigned, created]) {
        const response = await http().get(`/tasks/${task.id}`).set(k()).expect(200);
        expect(response.body).toMatchObject({
          id: task.id,
          projectId,
          title: task.title,
          description: task.description,
          status: task.status,
          priority: task.priority,
        });
        expect(response.body).toHaveProperty('bootstrapStamp');
        expect(response.body).not.toHaveProperty('auditEventId');
      }

      const humanResponse = await http()
        .get(`/tasks/${assigned.id}`)
        .set(bearer(authSvc.signAccess(userId)))
        .expect(200);
      expect(humanResponse.body).toMatchObject({
        id: assigned.id,
        projectId,
        title: assigned.title,
        description: assigned.description,
        status: assigned.status,
        priority: assigned.priority,
      });
      expect(humanResponse.body).not.toHaveProperty('auditEventId');
    });

    it('GET /tasks/project/:projectId stays the own slice (empty)', async () => {
      const answers = await differential(() => http().get(`/tasks/project/${projectId}`).set(k()), 200);
      for (const res of answers) expect(res.body).toEqual([]);
    });

    it('GET /tasks/project/:projectId/staleness stays the own slice', async () => {
      await prisma.task.update({ where: { id: taskId }, data: { status: 'in_progress' } });
      const answers = await differential(() => http().get(`/tasks/project/${projectId}/staleness`).set(k()), 200);
      for (const res of answers) expect(JSON.stringify(res.body)).not.toContain(taskId);
    });

    it('GET /tasks/:taskId/activity → 403', async () => {
      await differential(() => http().get(`/tasks/${taskId}/activity`).set(k()), 403);
    });

    it('POST /tasks/:taskId/comments → 403, nothing written', async () => {
      await differential(
        () => http().post(`/tasks/${taskId}/comments`).set(k()).send({ body: 'x' }),
        403,
        async () => expect(await prisma.activityLog.count({ where: { taskId } })).toBe(0),
      );
    });

    it('PATCH /tasks/:taskId/status → 403, status unchanged', async () => {
      await differential(
        () => http().patch(`/tasks/${taskId}/status`).set(k()).send({ status: 'in_progress' }),
        403,
        async () => expect((await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).status).toBe('todo'),
      );
    });

    it('POST /tasks/:taskId/redactions → 403', async () => {
      await differential(
        () =>
          http()
            .post(`/tasks/${taskId}/redactions`)
            .set(k())
            .send({ field: 'title', span_sha256: '0'.repeat(64), rule: 'x', replacement: 'x' }),
        403,
      );
    });

    it('POST /agents/tasks/:taskId/assign (self, executor) → 403, no row', async () => {
      await differential(
        () => http().post(`/agents/tasks/${taskId}/assign`).set(k()).send({ agentId: ids.reader, role: 'executor' }),
        403,
        async () => expect(await prisma.taskAgent.count({ where: { taskId } })).toBe(0),
      );
    });

    it('POST /tasks/:taskId/checklist → 403 (unmarked route)', async () => {
      await differential(
        () => http().post(`/tasks/${taskId}/checklist`).set(k()).send({ title: 'x' }),
        403,
        async () => expect(await prisma.taskChecklist.count({ where: { taskId } })).toBe(0),
      );
    });

    it('POST /tasks/:taskId/dependencies → 403 (index grant does not open dependency writes)', async () => {
      const other = await othersTask();
      // Project-index grant is read-only for the index route. Dependency writes
      // need `@AgentScope('task-dependency')` (creator/executor of both ends);
      // a granted reader without that authority still gets 403 — not because
      // the route is unmarked.
      await differential(
        () =>
          http()
            .post(`/tasks/${taskId}/dependencies`)
            .set(k())
            .send({ toTaskId: other.id, type: 'depends_on' }),
        403,
      );
    });

    it('DELETE /tasks/:taskId → 403 (unmarked route), task still there', async () => {
      await differential(
        () => http().delete(`/tasks/${taskId}`).set(k()),
        403,
        async () => expect(await prisma.task.findUnique({ where: { id: taskId } })).not.toBeNull(),
      );
    });

    it("POST /tasks into another workspace's project → 404, nothing created", async () => {
      await differential(
        () => http().post('/tasks').set(k()).send({ projectId: foreignProjectId, title: 'x' }),
        404,
        async () => expect(await prisma.task.count({ where: { projectId: foreignProjectId } })).toBe(0),
      );
    });

    // DEC-AUP-0033 R4, as A2-294 corrected it. DEC-AUP-0029 R7 accepted, for one
    // week, that a key could pair the index (which ids) with this read (which
    // values) and rebuild every title and description of the project. MUN-0055
    // set out to remove that pairing and removed it FOR THE GRANTED KEY ONLY:
    // the guard returned early on "holds no live project-read grant" with "do
    // not withhold", so the key with LESS entitlement kept reading plaintext.
    // This very spec pinned that, asserting `value` present for the ungranted
    // leg — the assertion below is what it used to be, inverted.
    //
    // Measured live before the fix: an in-workspace key holding no grant at all
    // read 926 tasks with `title` and `description` in clear, `valueWithheld` on
    // none (`runs/A2-294/out/title-scan-20260925T000214Z.json`).
    //
    // So the withholding is not differential any more. Both legs withhold,
    // because `taskId` here is `othersTask()` — a task the reader neither created
    // nor is assigned to — and ownership is now the whole rule. The change signal
    // (version, hash, changed) and every other field stay byte-for-byte.
    it('GET /tasks/:taskId/field-changes: title/description values are withheld from a key that does not own the task — with the grant AND without it', async () => {
      // real field state, written by the service that owns it, so `version` and
      // `hash` below are the component's own values and not a default
      const seeded = await prisma.task.findUniqueOrThrow({ where: { id: taskId } });
      await prisma.$transaction(async (tx) => {
        await fsSvc.recompute(tx, seeded);
      });

      const answers = await differential(() => http().get(`/tasks/${taskId}/field-changes`).set(k()), 200);
      const [granted, ungranted] = answers.map((a) => a.body.fields as Array<Record<string, unknown>>);

      const freeText = (fields: Array<Record<string, unknown>>) =>
        fields.filter((f) => f.field === 'title' || f.field === 'description');
      const rest = (fields: Array<Record<string, unknown>>) =>
        fields.filter((f) => f.field !== 'title' && f.field !== 'description');

      for (const [label, fields] of [
        ['granted', granted],
        ['ungranted', ungranted],
      ] as const) {
        expect({ label, values: freeText(fields).map((f) => f.value) }).toEqual({
          label,
          values: [null, null],
        });
        expect({ label, withheld: freeText(fields).every((f) => f.valueWithheld === true) }).toEqual({
          label,
          withheld: true,
        });
        expect({ label, leaked: JSON.stringify(fields).includes('secret-bearing title') }).toEqual({
          label,
          leaked: false,
        });
        expect({ label, leaked: JSON.stringify(fields).includes('must never reach the index') }).toEqual({
          label,
          leaked: false,
        });
      }

      // the grant list is not an input to this route: the two answers are equal,
      // field for field, including the change signal every poller reads
      expect(granted).toEqual(ungranted);

      // The change signal must survive the withholding, and "survive" is measured
      // against what the component that WRITES it actually wrote — the
      // `task_field_state` rows TaskFieldStateService.recompute produced above —
      // not against a shape this test made up. A guard that nulled `version`/`hash`
      // along with `value` would pass an `expect(granted).toEqual(ungranted)` and
      // fail here, which is the regression a poller would feel.
      const rows = await prisma.taskFieldState.findMany({
        where: { taskId, fieldName: { in: ['title', 'description'] } },
        select: { fieldName: true, version: true, hash: true },
      });
      expect(rows).toHaveLength(2);
      expect(
        freeText(granted)
          .map((f) => ({ fieldName: f.field, version: f.version, hash: f.hash }))
          .sort((a, b) => String(a.fieldName).localeCompare(String(b.fieldName))),
      ).toEqual(
        rows
          .map((r) => ({ fieldName: r.fieldName, version: Number(r.version), hash: r.hash }))
          .sort((a, b) => a.fieldName.localeCompare(b.fieldName)),
      );
      expect(rest(granted)).toEqual(rest(ungranted));
    });

    // The other half of R4, and the reason the route is not simply closed: a key
    // DOES read the values of a task it owns, grant or no grant. Without this the
    // spec above would also pass a guard that withheld from everyone always.
    it('GET /tasks/:taskId/field-changes: a key that OWNS the task still reads the values', async () => {
      const own = await prisma.task.create({
        data: {
          projectId,
          title: 'reader-owned title',
          description: 'reader-owned description',
          status: 'todo',
          priority: 'high',
          createdById: ids.reader,
          actorType: 'agent',
        },
      });
      const answers = await differential(() => http().get(`/tasks/${own.id}/field-changes`).set(k()), 200);
      for (const res of answers) {
        const fields = res.body.fields as Array<Record<string, unknown>>;
        const freeText = fields.filter((f) => f.field === 'title' || f.field === 'description');
        expect(freeText.map((f) => f.value)).toEqual(['reader-owned title', 'reader-owned description']);
        expect(freeText.every((f) => f.valueWithheld === undefined)).toBe(true);
      }
    });

    // MUN-0055 (DEC-AUP-0033 R4a) — the second door onto the same plaintext,
    // found by the blind review of this decision. `@AgentScope('task')` checks
    // the PATH task only; the counterpart at the other end of a dependency edge
    // had its title returned in clear, so a key that owned one task could read
    // the titles of tasks it did not own, one edge at a time.
    it('GET /tasks/:taskId/dependency-graph withholds the title of a counterpart the key does NOT own', async () => {
      const own = await prisma.task.create({
        data: { projectId, title: 'the reader owns this', status: 'todo', priority: 'low', createdById: ids.reader, actorType: 'agent' },
      });
      const other = await othersTask(projectId, 'todo');
      await prisma.taskDependency.create({
        data: { fromTaskId: own.id, toTaskId: other.id, type: 'depends_on' },
      });
      grants.length = 0;
      grant('reader', projectId);

      const res = await http().get(`/tasks/${own.id}/dependency-graph`).set(k()).expect(200);

      expect(res.body).toHaveLength(1);
      const edge = res.body[0];
      expect(edge.otherTaskId).toBe(other.id);
      expect(edge.otherTaskTitle).toBeNull();
      expect(edge.otherTaskTitleWithheld).toBe(true);
      // the status stays: it is not free text, and readiness is computed from it
      expect(edge.otherTaskStatus).toBe('todo');
      expect(JSON.stringify(res.body)).not.toContain('secret-bearing title');

      // readiness is built on the same edges and must not reintroduce it
      const ready = await http().get(`/tasks/${own.id}/readiness`).set(k()).expect(200);
      expect(ready.body.ready).toBe(false);
      expect(ready.body.blockedBy).toHaveLength(1);
      expect(ready.body.blockedBy[0].otherTaskTitle).toBeNull();
      expect(JSON.stringify(ready.body)).not.toContain('secret-bearing title');
    });

    it('GET /tasks/:taskId/dependency-graph keeps the title of a counterpart the key DOES own', async () => {
      const a = await prisma.task.create({
        data: { projectId, title: 'reader task A', status: 'todo', priority: 'low', createdById: ids.reader, actorType: 'agent' },
      });
      const b = await prisma.task.create({
        data: { projectId, title: 'reader task B', status: 'done', priority: 'low', createdById: ids.reader, actorType: 'agent' },
      });
      await prisma.taskDependency.create({ data: { fromTaskId: a.id, toTaskId: b.id, type: 'depends_on' } });

      const res = await http().get(`/tasks/${a.id}/dependency-graph`).set(k()).expect(200);
      expect(res.body[0].otherTaskTitle).toBe('reader task B');
      expect(res.body[0].otherTaskTitleWithheld).toBeUndefined();
    });

    it('a workspace member JWT sees permitted counterpart titles', async () => {
      const own = await prisma.task.create({
        data: { projectId, title: 'path task', status: 'todo', priority: 'low', createdById: ids.reader, actorType: 'agent' },
      });
      const other = await othersTask(projectId, 'todo');
      await prisma.taskDependency.create({ data: { fromTaskId: own.id, toTaskId: other.id, type: 'depends_on' } });

      const res = await http()
        .get(`/tasks/${own.id}/dependency-graph`)
        .set({ Authorization: `Bearer ${authSvc.signAccess(userId)}` })
        .expect(200);
      expect(res.body[0].otherTaskTitle).toBe(other.title);
      expect(res.body[0].otherTaskTitleWithheld).toBeUndefined();
    });

    it('GET /tasks/:taskId/field-changes: a granted key still reads the values of a task it OWNS', async () => {
      const own = await prisma.task.create({
        data: {
          projectId,
          title: 'the reader\'s own task',
          description: 'its own description',
          status: 'todo',
          priority: 'low',
          createdById: ids.reader,
          actorType: 'agent',
        },
      });
      grants.length = 0;
      grant('reader', projectId);

      const res = await http().get(`/tasks/${own.id}/field-changes`).set(k()).expect(200);
      const title = res.body.fields.find((f: { field: string }) => f.field === 'title');
      expect(title.value).toBe("the reader's own task");
      expect(title.valueWithheld).toBeUndefined();
    });

    it("GET /tasks/:taskId/field-changes on another workspace's task → 404", async () => {
      const foreignTask = await othersTask(foreignProjectId);
      await differential(() => http().get(`/tasks/${foreignTask.id}/field-changes`).set(k()), 404);
    });

    it("POST /tasks/:taskId/field-ack: own workspace answers as before (a key's own watermark), another workspace's task 404", async () => {
      const foreignTask = await othersTask(foreignProjectId);
      await differential(
        () => http().post(`/tasks/${foreignTask.id}/field-ack`).set(k()).send({ agentId: ids.reader, fields: [] }),
        404,
      );
      const own = await differential(
        () => http().post(`/tasks/${taskId}/field-ack`).set(k()).send({ agentId: ids.reader, fields: [] }),
        (await http().post(`/tasks/${taskId}/field-ack`).set(k()).send({ agentId: ids.reader, fields: [] })).status,
      );
      expect(own[0].status).toBe(own[1].status);
    });
  });
});
