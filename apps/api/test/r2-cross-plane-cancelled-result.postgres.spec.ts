// R2.4 adverse characterization: a cancelled Task row and a still-running
// execution attempt may coexist when the post-commit best-effort execution
// recorder fails. The production ResultAuthorityService currently validates
// only the execution aggregate, so it accepts the late result and commits a
// receipt while the Task row remains cancelled.
//
// This file is intentionally an adverse characterization for owner review. It
// must not be treated as acceptance of that behaviour. The R2.4 fix should
// invert the central assertion: commitOwnedResult must return a typed binding
// refusal and write zero result/transition/outbox rows for this state.
//
// Run with:
//   npx jest --no-coverage --runInBand \
//     --testPathPattern='r2-cross-plane-cancelled-result.postgres'
//
// Requires the same disposable PostgreSQL capability as the existing
// result-authority.postgres suite.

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
const pg = createDisposablePostgres('r2-cross-plane-cancelled-result');

beforeAll(async () => {
  await pg.start();
}, 120_000);

afterAll(async () => {
  await pg.stop();
}, 30_000);

const CARD = {
  schemaVersion: 'v0',
  cardId: 'card-r2-cancel',
  instructions: 'produce one bounded result',
};
const PROJECTION = {
  schemaVersion: 'v0',
  projectionId: 'projection-r2-cancel',
  cardId: 'card-r2-cancel',
  nodes: ['node-r2-cancel'],
};
const CARD_DIGEST = cardDigest(CARD);
const PROJECTION_DIGEST = projectionDigest(PROJECTION);
const PRINCIPAL = 'agent-arcana:r2-cancelled-result';
const PRE_CANCEL_STATUSES = [
  'in_progress',
  'todo',
  'review',
  'blocked',
] as const;

describe('R2.4 cross-plane cancellation — PostgreSQL adverse characterization', () => {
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

  for (const preCancelStatus of PRE_CANCEL_STATUSES) {
    it(`commits a late result after cancelling ${preCancelStatus} work when the recorder fails`, async () => {
      const ownerId = randomUUID();
      const workspaceId = randomUUID();
      const projectId = randomUUID();
      const taskId = randomUUID();

      await prisma.$executeRawUnsafe(
        `INSERT INTO public.users (id, name, created_at, updated_at)
         VALUES ($1, 'r2-owner', NOW(), NOW())`,
        ownerId,
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO public.workspaces
           (id, slug, name, owner_id, created_at)
         VALUES ($1, $2, 'r2-workspace', $3, NOW())`,
        workspaceId,
        `r2-ws-${randomUUID().slice(0, 8)}`,
        ownerId,
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO public.projects
           (id, workspace_id, slug, name, created_at)
         VALUES ($1, $2, $3, 'r2-project', NOW())`,
        projectId,
        workspaceId,
        `r2-project-${randomUUID().slice(0, 8)}`,
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO public.tasks
           (id, project_id, title, status, created_at, updated_at)
         VALUES ($1, $2, 'r2-cross-plane-task', 'in_progress', NOW(), NOW())`,
        taskId,
        projectId,
      );

      const issued = await authority.executeCommand(prisma, {
        kind: 'issue_initial_attempt',
        taskId,
        expectedVersion: 0,
        idempotencyKey: `issue-${randomUUID()}`,
        causationId: 'r2-cause',
        correlationId: 'r2-correlation',
        retryBudget: 3,
        retryBackoffMs: 1_000,
        evidenceRefs: [],
      });
      if (issued instanceof Error) throw issued;

      const attemptId = issued.state.currentAttemptId;
      if (!attemptId) throw new Error('initial attempt was not issued');

      const started = await authority.executeCommand(prisma, {
        kind: 'transition_attempt',
        taskId,
        attemptId,
        expectedVersion: issued.state.aggregateVersion,
        eventType: 'attempt:started',
        idempotencyKey: `start-${attemptId}`,
        causationId: 'r2-cause',
        correlationId: 'r2-correlation',
        evidenceRefs: [],
        payload: {},
        committedResult: {},
      });
      if (started instanceof Error) throw started;

      await prisma.taskResultBinding.create({
        data: {
          taskId,
          attemptId,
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
            if (status === 'cancelled') {
              return {
                verdict: 'failed',
                reason: 'controlled post-commit recorder failure',
              };
            }
            return {
              verdict: 'skipped',
              reason: 'production recorder has no authority action for this status',
            };
          },
        } as never,
      );

      const actor = {
        type: 'agent' as const,
        id: ownerId,
        name: 'r2-test-agent',
      };

      // `todo`, `review` and `blocked` represent queued/paused projections
      // reached through the production status writer while the execution
      // attempt remains running, matching the recorder's documented lifecycle.
      if (preCancelStatus !== 'in_progress') {
        const projected = await tasks.updateStatus(
          taskId,
          actor,
          { status: preCancelStatus },
        );
        expect(projected.status).toBe(preCancelStatus);
      }

      // Exercise the production cancellation writer. It commits the task
      // transaction, invokes the additive recorder afterwards, and still
      // returns success when that recorder reports failure.
      const cancelled = await tasks.updateStatus(
        taskId,
        actor,
        { status: 'cancelled' },
      );
      expect(cancelled.status).toBe('cancelled');
      expect(recorderCalls).toEqual(
        preCancelStatus === 'in_progress'
          ? ['cancelled']
          : [preCancelStatus, 'cancelled'],
      );

      const taskBefore = await prisma.task.findUnique({
        where: { id: taskId },
        select: { status: true },
      });
      const stateBefore = await prisma.taskExecutionState.findUnique({
        where: { taskId },
      });
      const attemptBefore = await prisma.taskExecutionAttempt.findUnique({
        where: { attemptId },
      });

      expect(taskBefore?.status).toBe('cancelled');
      expect(stateBefore?.currentAttemptId).toBe(attemptId);
      expect(attemptBefore?.status).toBe('running');
      expect(
        await prisma.activityLog.count({
          where: { taskId, action: 'task:status_changed' },
        }),
      ).toBe(preCancelStatus === 'in_progress' ? 1 : 2);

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
        attemptId,
        cardId: CARD.cardId,
        cardDigest: CARD_DIGEST,
        projectionId: PROJECTION.projectionId,
        projectionDigest: PROJECTION_DIGEST,
        nodeId: 'node-r2-cancel',
        expectedNodeVersion: 0,
        principalId: PRINCIPAL,
        resultNode: {
          nodeId: 'node-r2-cancel',
          kind: 'task-card-result-node',
          value: {
            summary: `late result after cancelling ${preCancelStatus}`,
          },
        },
        idempotencyKey: `result-${randomUUID()}`,
        causationId: 'r2-result-cause',
        correlationId: 'r2-correlation',
      });

      // Current adverse behaviour: the result plane accepts because it sees a
      // running current attempt, even though the authoritative Task row is
      // already cancelled.
      expect(outcome).not.toBeInstanceOf(Error);
      expect((outcome as CommittedResultOutcome).replayed).toBe(false);

      const taskAfter = await prisma.task.findUnique({
        where: { id: taskId },
        select: { status: true },
      });
      const stateAfter = await prisma.taskExecutionState.findUnique({
        where: { taskId },
      });
      const attemptAfter = await prisma.taskExecutionAttempt.findUnique({
        where: { attemptId },
      });

      expect(taskAfter?.status).toBe('cancelled');
      expect(stateAfter?.currentAttemptId).toBeNull();
      expect(attemptAfter?.status).toBe('succeeded');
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
  }
});
