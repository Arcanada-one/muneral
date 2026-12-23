// R2.4 adverse characterization: a failed cancellation recorder leaves the
// original execution attempt current. Reopening the Task row through the real
// status service then reuses that old attempt, so a result issued before the
// cancellation can complete the reopened task episode.
//
// This is a test-only red/green handoff. The fixed implementation must create a
// new execution epoch and attempt on reopen, permanently supersede the old one,
// and refuse the old result with zero new result/transition/outbox effects.

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

import type { TaskStatus } from '@muneral/types';
import { ExecutionAuthorityService } from '../src/execution-authority/execution-authority.service.js';
import { TaskExecutionRecorderService } from '../src/execution-authority/task-execution-recorder.service.js';
import type {
  Clock,
  IdSource,
} from '../src/execution-authority/execution-authority.types.js';
import {
  ResultAuthorityService,
  type CommittedResultOutcome,
} from '../src/result-authority/result-authority.service.js';
import {
  cardDigest,
  projectionDigest,
} from '../src/result-authority/result-authority.canonical.js';
import { TasksService } from '../src/tasks/tasks.service.js';
import { createDisposablePostgres } from './support/disposable-postgres.js';

const nodeRequire = createRequire(import.meta.url);
const pg = createDisposablePostgres('r2-cross-plane-reopen-old-attempt');

beforeAll(async () => {
  await pg.start();
}, 120_000);

afterAll(async () => {
  await pg.stop();
}, 30_000);

const CARD = {
  schemaVersion: 'v0',
  cardId: 'card-r2-reopen',
  instructions: 'produce one result for the original execution episode',
};
const PROJECTION = {
  schemaVersion: 'v0',
  projectionId: 'projection-r2-reopen',
  cardId: 'card-r2-reopen',
  nodes: ['node-r2-reopen'],
};
const CARD_DIGEST = cardDigest(CARD);
const PROJECTION_DIGEST = projectionDigest(PROJECTION);
const PRINCIPAL = 'agent-arcana:r2-reopen-old-attempt';

describe('R2.4 cancel → reopen — PostgreSQL adverse characterization', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;

  const clock: Clock = { now: () => new Date() };
  const idSource: IdSource = { generate: () => randomUUID() };
  const authority = new ExecutionAuthorityService(clock, idSource);
  const resultAuthority = new ResultAuthorityService(
    clock,
    idSource,
    authority,
  );

  beforeAll(async () => {
    const { PrismaClient } = nodeRequire('@prisma/client');
    const { PrismaPg } = nodeRequire('@prisma/adapter-pg');
    const adapter = new PrismaPg({ connectionString: pg.url() });
    prisma = new PrismaClient({ adapter });
  });

  afterAll(async () => {
    if (prisma) await prisma.$disconnect();
  });

  it('reuses the pre-cancellation attempt and accepts its result after reopen', async () => {
    const ownerId = randomUUID();
    const workspaceId = randomUUID();
    const projectId = randomUUID();
    const taskId = randomUUID();

    await prisma.$executeRawUnsafe(
      `INSERT INTO public.users (id, name, created_at, updated_at)
       VALUES ($1, 'r2-reopen-owner', NOW(), NOW())`,
      ownerId,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO public.workspaces
         (id, slug, name, owner_id, created_at)
       VALUES ($1, $2, 'r2-reopen-workspace', $3, NOW())`,
      workspaceId,
      `r2-reopen-ws-${randomUUID().slice(0, 8)}`,
      ownerId,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO public.projects
         (id, workspace_id, slug, name, created_at)
       VALUES ($1, $2, $3, 'r2-reopen-project', NOW())`,
      projectId,
      workspaceId,
      `r2-reopen-project-${randomUUID().slice(0, 8)}`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO public.tasks
         (id, project_id, title, status, created_at, updated_at)
       VALUES ($1, $2, 'r2-cancel-reopen-task', 'in_progress', NOW(), NOW())`,
      taskId,
      projectId,
    );

    const issued = await authority.executeCommand(prisma, {
      kind: 'issue_initial_attempt',
      taskId,
      expectedVersion: 0,
      idempotencyKey: `issue-${randomUUID()}`,
      causationId: 'r2-reopen-cause',
      correlationId: 'r2-reopen-correlation',
      retryBudget: 3,
      retryBackoffMs: 1_000,
      evidenceRefs: [],
    });
    if (issued instanceof Error) throw issued;

    const oldAttemptId = issued.state.currentAttemptId;
    if (!oldAttemptId) throw new Error('initial attempt was not issued');

    const started = await authority.executeCommand(prisma, {
      kind: 'transition_attempt',
      taskId,
      attemptId: oldAttemptId,
      expectedVersion: issued.state.aggregateVersion,
      eventType: 'attempt:started',
      idempotencyKey: `start-${oldAttemptId}`,
      causationId: 'r2-reopen-cause',
      correlationId: 'r2-reopen-correlation',
      evidenceRefs: [],
      payload: {},
      committedResult: {},
    });
    if (started instanceof Error) throw started;

    await prisma.taskResultBinding.create({
      data: {
        taskId,
        attemptId: oldAttemptId,
        cardId: CARD.cardId,
        cardDigest: CARD_DIGEST,
        projectionId: PROJECTION.projectionId,
        projectionDigest: PROJECTION_DIGEST,
        principalId: PRINCIPAL,
        recordedAt: new Date(),
      },
    });

    const productionRecorder = new TaskExecutionRecorderService(
      prisma,
      authority,
    );
    const recorderCalls: Array<{ status: string; verdict: string }> = [];
    const recorder = {
      onStatusTransition: async (
        recordedTaskId: string,
        status: TaskStatus,
        correlationId: string,
      ) => {
        if (status === 'cancelled') {
          const outcome = {
            verdict: 'failed' as const,
            reason: 'controlled post-commit cancellation recorder failure',
          };
          recorderCalls.push({ status, verdict: outcome.verdict });
          return outcome;
        }
        const outcome = await productionRecorder.onStatusTransition(
          recordedTaskId,
          status,
          correlationId,
        );
        recorderCalls.push({ status, verdict: outcome.verdict });
        return outcome;
      },
    };

    const tasks = new TasksService(
      prisma,
      {} as never,
      { notify: () => undefined } as never,
      { recompute: async () => undefined } as never,
      recorder as never,
    );
    const actor = {
      type: 'agent' as const,
      id: ownerId,
      name: 'r2-reopen-test-agent',
    };

    const cancelled = await tasks.updateStatus(
      taskId,
      actor,
      { status: 'cancelled' },
    );
    expect(cancelled.status).toBe('cancelled');

    // Reopen through the production status machine: cancelled → todo →
    // in_progress. The real recorder skips todo, then sees the old attempt still
    // running and therefore does not issue a new attempt for the reopened work.
    const reopened = await tasks.updateStatus(
      taskId,
      actor,
      { status: 'todo' },
    );
    expect(reopened.status).toBe('todo');
    const resumed = await tasks.updateStatus(
      taskId,
      actor,
      { status: 'in_progress' },
    );
    expect(resumed.status).toBe('in_progress');

    expect(recorderCalls).toEqual([
      { status: 'cancelled', verdict: 'failed' },
      { status: 'todo', verdict: 'skipped' },
      { status: 'in_progress', verdict: 'skipped' },
    ]);

    const taskBefore = await prisma.task.findUnique({
      where: { id: taskId },
      select: { status: true },
    });
    const stateBefore = await prisma.taskExecutionState.findUnique({
      where: { taskId },
    });
    const oldAttemptBefore = await prisma.taskExecutionAttempt.findUnique({
      where: { attemptId: oldAttemptId },
    });

    expect(taskBefore?.status).toBe('in_progress');
    expect(stateBefore?.currentAttemptId).toBe(oldAttemptId);
    expect(oldAttemptBefore?.status).toBe('running');
    expect(
      await prisma.taskExecutionAttempt.count({ where: { taskId } }),
    ).toBe(1);
    expect(
      await prisma.activityLog.count({
        where: { taskId, action: 'task:status_changed' },
      }),
    ).toBe(3);

    const transitionsBefore = await prisma.taskExecutionTransition.count({
      where: { taskId },
    });
    const outboxBefore = await prisma.taskOutboxEvent.count({
      where: { taskId },
    });

    const outcome = await resultAuthority.commitOwnedResult(prisma, {
      schemaVersion: 'v0',
      kind: 'owned-result-mutation',
      mutationId: `mutation-${randomUUID()}`,
      taskId,
      attemptId: oldAttemptId,
      cardId: CARD.cardId,
      cardDigest: CARD_DIGEST,
      projectionId: PROJECTION.projectionId,
      projectionDigest: PROJECTION_DIGEST,
      nodeId: 'node-r2-reopen',
      expectedNodeVersion: 0,
      principalId: PRINCIPAL,
      resultNode: {
        nodeId: 'node-r2-reopen',
        kind: 'task-card-result-node',
        value: { summary: 'result from the execution episode before cancellation' },
      },
      idempotencyKey: `result-${randomUUID()}`,
      causationId: 'r2-reopen-result-cause',
      correlationId: 'r2-reopen-correlation',
    });

    // Current adverse behaviour: the pre-cancellation attempt is still current
    // after reopen, so its old binding is sufficient to complete the reopened
    // task episode.
    expect(outcome).not.toBeInstanceOf(Error);
    expect((outcome as CommittedResultOutcome).replayed).toBe(false);

    const taskAfter = await prisma.task.findUnique({
      where: { id: taskId },
      select: { status: true },
    });
    const stateAfter = await prisma.taskExecutionState.findUnique({
      where: { taskId },
    });
    const oldAttemptAfter = await prisma.taskExecutionAttempt.findUnique({
      where: { attemptId: oldAttemptId },
    });

    expect(taskAfter?.status).toBe('in_progress');
    expect(stateAfter?.currentAttemptId).toBeNull();
    expect(oldAttemptAfter?.status).toBe('succeeded');
    expect(
      await prisma.taskCommittedResultRef.count({ where: { taskId } }),
    ).toBe(1);
    expect(await prisma.taskResultNode.count({ where: { taskId } })).toBe(1);
    expect(
      await prisma.taskExecutionTransition.count({ where: { taskId } }),
    ).toBe(transitionsBefore + 1);
    expect(await prisma.taskOutboxEvent.count({ where: { taskId } })).toBe(
      outboxBefore + 1,
    );
  });
});
