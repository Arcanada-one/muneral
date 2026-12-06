// R2.4 adverse characterization: a failed cancellation recorder leaves the
// original execution attempt current and running in PostgreSQL. Reconstructing
// Prisma and the authority services (a process-restart boundary) restores that
// stale aggregate unchanged, so the pre-cancellation result is still accepted.
//
// This is a test-only red/green handoff. The fixed implementation must persist
// cancellation/supersession in the authoritative transaction and refuse this
// result after restart with zero new completion effects.

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

import { ExecutionAuthorityService } from '../src/execution-authority/execution-authority.service.js';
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
const pg = createDisposablePostgres('r2-cross-plane-restart-late-result');

beforeAll(async () => {
  await pg.start();
}, 120_000);

afterAll(async () => {
  await pg.stop();
}, 30_000);

const CARD = {
  schemaVersion: 'v0',
  cardId: 'card-r2-restart',
  instructions: 'produce one bounded result before cancellation',
};
const PROJECTION = {
  schemaVersion: 'v0',
  projectionId: 'projection-r2-restart',
  cardId: 'card-r2-restart',
  nodes: ['node-r2-restart'],
};
const CARD_DIGEST = cardDigest(CARD);
const PROJECTION_DIGEST = projectionDigest(PROJECTION);
const PRINCIPAL = 'agent-arcana:r2-restart-old-attempt';

describe('R2.4 cancellation restart boundary — PostgreSQL adverse characterization', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;

  function createPrisma(): any {
    const { PrismaClient } = nodeRequire('@prisma/client');
    const { PrismaPg } = nodeRequire('@prisma/adapter-pg');
    const adapter = new PrismaPg({ connectionString: pg.url() });
    return new PrismaClient({ adapter });
  }

  beforeAll(async () => {
    prisma = createPrisma();
  });

  afterAll(async () => {
    if (prisma) await prisma.$disconnect();
  });

  it('accepts the pre-cancellation result after all process-local services are reconstructed', async () => {
    const clock: Clock = { now: () => new Date() };
    const idSource: IdSource = { generate: () => randomUUID() };
    const authority = new ExecutionAuthorityService(clock, idSource);

    const ownerId = randomUUID();
    const workspaceId = randomUUID();
    const projectId = randomUUID();
    const taskId = randomUUID();

    await prisma.$executeRawUnsafe(
      `INSERT INTO public.users (id, name, created_at, updated_at)
       VALUES ($1, 'r2-restart-owner', NOW(), NOW())`,
      ownerId,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO public.workspaces
         (id, slug, name, owner_id, created_at)
       VALUES ($1, $2, 'r2-restart-workspace', $3, NOW())`,
      workspaceId,
      `r2-restart-ws-${randomUUID().slice(0, 8)}`,
      ownerId,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO public.projects
         (id, workspace_id, slug, name, created_at)
       VALUES ($1, $2, $3, 'r2-restart-project', NOW())`,
      projectId,
      workspaceId,
      `r2-restart-project-${randomUUID().slice(0, 8)}`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO public.tasks
         (id, project_id, title, status, created_at, updated_at)
       VALUES ($1, $2, 'r2-restart-task', 'in_progress', NOW(), NOW())`,
      taskId,
      projectId,
    );

    const issued = await authority.executeCommand(prisma, {
      kind: 'issue_initial_attempt',
      taskId,
      expectedVersion: 0,
      idempotencyKey: `issue-${randomUUID()}`,
      causationId: 'r2-restart-cause',
      correlationId: 'r2-restart-correlation',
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
      causationId: 'r2-restart-cause',
      correlationId: 'r2-restart-correlation',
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

    const recorderCalls: string[] = [];
    const tasks = new TasksService(
      prisma,
      {} as never,
      { notify: () => undefined } as never,
      { recompute: async () => undefined } as never,
      {
        onStatusTransition: async (_taskId: string, status: string) => {
          recorderCalls.push(status);
          return {
            verdict: 'failed',
            reason: 'controlled post-commit cancellation recorder failure',
          };
        },
      } as never,
    );

    const cancelled = await tasks.updateStatus(
      taskId,
      {
        type: 'agent',
        id: ownerId,
        name: 'r2-restart-test-agent',
      },
      { status: 'cancelled' },
    );
    expect(cancelled.status).toBe('cancelled');
    expect(recorderCalls).toEqual(['cancelled']);

    const taskBeforeRestart = await prisma.task.findUnique({
      where: { id: taskId },
      select: { status: true },
    });
    const stateBeforeRestart = await prisma.taskExecutionState.findUnique({
      where: { taskId },
    });
    const attemptBeforeRestart = await prisma.taskExecutionAttempt.findUnique({
      where: { attemptId: oldAttemptId },
    });

    expect(taskBeforeRestart?.status).toBe('cancelled');
    expect(stateBeforeRestart?.currentAttemptId).toBe(oldAttemptId);
    expect(attemptBeforeRestart?.status).toBe('running');

    const transitionsBefore = await prisma.taskExecutionTransition.count({
      where: { taskId },
    });
    const outboxBefore = await prisma.taskOutboxEvent.count({
      where: { taskId },
    });

    // Process restart boundary: close the original database client and discard
    // every process-local service instance. The new process reconstructs its
    // state exclusively from durable PostgreSQL rows.
    await prisma.$disconnect();
    prisma = createPrisma();

    const restartedClock: Clock = { now: () => new Date() };
    const restartedIdSource: IdSource = { generate: () => randomUUID() };
    const restartedAuthority = new ExecutionAuthorityService(
      restartedClock,
      restartedIdSource,
    );
    const restartedResultAuthority = new ResultAuthorityService(
      restartedClock,
      restartedIdSource,
      restartedAuthority,
    );

    const taskAfterRestart = await prisma.task.findUnique({
      where: { id: taskId },
      select: { status: true },
    });
    const stateAfterRestart = await prisma.taskExecutionState.findUnique({
      where: { taskId },
    });
    const attemptAfterRestart = await prisma.taskExecutionAttempt.findUnique({
      where: { attemptId: oldAttemptId },
    });

    expect(taskAfterRestart?.status).toBe('cancelled');
    expect(stateAfterRestart?.currentAttemptId).toBe(oldAttemptId);
    expect(attemptAfterRestart?.status).toBe('running');

    const outcome = await restartedResultAuthority.commitOwnedResult(prisma, {
      schemaVersion: 'v0',
      kind: 'owned-result-mutation',
      mutationId: `mutation-${randomUUID()}`,
      taskId,
      attemptId: oldAttemptId,
      cardId: CARD.cardId,
      cardDigest: CARD_DIGEST,
      projectionId: PROJECTION.projectionId,
      projectionDigest: PROJECTION_DIGEST,
      nodeId: 'node-r2-restart',
      expectedNodeVersion: 0,
      principalId: PRINCIPAL,
      resultNode: {
        nodeId: 'node-r2-restart',
        kind: 'task-card-result-node',
        value: { summary: 'late result accepted after process restart' },
      },
      idempotencyKey: `result-${randomUUID()}`,
      causationId: 'r2-restart-result-cause',
      correlationId: 'r2-restart-correlation',
    });

    // Current adverse behaviour survives restart because the stale running
    // attempt and binding are durable while the cancellation is only reflected
    // in the separate Task row.
    expect(outcome).not.toBeInstanceOf(Error);
    expect((outcome as CommittedResultOutcome).replayed).toBe(false);

    const taskAfterResult = await prisma.task.findUnique({
      where: { id: taskId },
      select: { status: true },
    });
    const stateAfterResult = await prisma.taskExecutionState.findUnique({
      where: { taskId },
    });
    const oldAttemptAfterResult = await prisma.taskExecutionAttempt.findUnique({
      where: { attemptId: oldAttemptId },
    });

    expect(taskAfterResult?.status).toBe('cancelled');
    expect(stateAfterResult?.currentAttemptId).toBeNull();
    expect(oldAttemptAfterResult?.status).toBe('succeeded');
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
