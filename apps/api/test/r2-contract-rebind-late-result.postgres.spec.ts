// R2.3 adverse characterization: a task contract pointer may change after an
// execution attempt and its result binding were issued. The production result
// authority currently validates the attempt/card/projection/principal binding,
// but not the task's current contract digest, so the old attempt can still
// commit a result under the superseded contract.
//
// This is a test-only red/green handoff. It must not be merged as acceptance of
// the adverse behaviour. The owner repair should invert the central assertion:
// a result bound before contract rebinding must receive a typed stale-binding
// refusal with zero new result/reference/transition/outbox effects.

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

import { ActivityService } from '../src/activity/activity.service.js';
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
import {
  CONTRACT_BINDING_ACTION,
  TaskContractBindingService,
} from '../src/tasks/task-contract-binding.service.js';
import { createDisposablePostgres } from './support/disposable-postgres.js';

const nodeRequire = createRequire(import.meta.url);
const pg = createDisposablePostgres('r2-contract-rebind-late-result');

beforeAll(async () => {
  await pg.start();
}, 120_000);

afterAll(async () => {
  await pg.stop();
}, 30_000);

const OLD_CONTRACT = `sha256:${'1'.repeat(64)}`;
const NEW_CONTRACT = `sha256:${'2'.repeat(64)}`;
const CARD = {
  schemaVersion: 'v0',
  cardId: 'card-r2-old-contract',
  instructions: 'produce one bounded result under the original contract',
};
const PROJECTION = {
  schemaVersion: 'v0',
  projectionId: 'projection-r2-old-contract',
  cardId: CARD.cardId,
  nodes: ['node-r2-old-contract'],
};
const CARD_DIGEST = cardDigest(CARD);
const PROJECTION_DIGEST = projectionDigest(PROJECTION);
const PRINCIPAL = 'agent-arcana:r2-contract-rebind';

describe('R2.3 contract rebinding — PostgreSQL adverse characterization', () => {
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

  it('commits the old attempt result after the production contract-binding service changes the task contract', async () => {
    const ownerId = randomUUID();
    const agentId = randomUUID();
    const workspaceId = randomUUID();
    const projectId = randomUUID();
    const taskId = randomUUID();

    await prisma.user.create({
      data: { id: ownerId, name: 'r2-contract-owner' },
    });
    await prisma.workspace.create({
      data: {
        id: workspaceId,
        slug: `r2-contract-ws-${randomUUID().slice(0, 8)}`,
        name: 'r2-contract-workspace',
        ownerId,
      },
    });
    await prisma.project.create({
      data: {
        id: projectId,
        workspaceId,
        slug: `r2-contract-project-${randomUUID().slice(0, 8)}`,
        name: 'r2-contract-project',
      },
    });
    await prisma.agent.create({
      data: {
        id: agentId,
        workspaceId,
        name: 'r2-contract-agent',
      },
    });
    await prisma.task.create({
      data: {
        id: taskId,
        projectId,
        title: 'r2-contract-rebind-task',
        status: 'in_progress',
        createdById: agentId,
        actorType: 'agent',
        contractDigest: OLD_CONTRACT,
      },
    });

    const issued = await authority.executeCommand(prisma, {
      kind: 'issue_initial_attempt',
      taskId,
      expectedVersion: 0,
      idempotencyKey: `issue-${randomUUID()}`,
      causationId: 'r2-contract-cause',
      correlationId: 'r2-contract-correlation',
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
      causationId: 'r2-contract-cause',
      correlationId: 'r2-contract-correlation',
      evidenceRefs: [],
      payload: {},
      committedResult: {},
    });
    if (started instanceof Error) throw started;

    // The binding is established while OLD_CONTRACT is current. The existing
    // relation has no task-contract digest or task execution epoch column.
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

    const activity = new ActivityService(prisma);
    const contractBinding = new TaskContractBindingService(prisma, activity);
    const actor = {
      type: 'agent' as const,
      id: agentId,
      name: 'r2-contract-agent',
    };
    const rebound = await contractBinding.bind(
      taskId,
      actor,
      {
        agentId,
        kind: 'task-status',
        workspaceId,
      },
      {
        expectedProjectId: projectId,
        expectedContractDigest: OLD_CONTRACT,
        contractDigest: NEW_CONTRACT,
      },
    );

    expect(rebound.contractDigest).toBe(NEW_CONTRACT);
    expect(
      await prisma.activityLog.count({
        where: { taskId, action: CONTRACT_BINDING_ACTION },
      }),
    ).toBe(1);

    const taskBefore = await prisma.task.findUniqueOrThrow({
      where: { id: taskId },
      select: { status: true, contractDigest: true },
    });
    const stateBefore = await prisma.taskExecutionState.findUniqueOrThrow({
      where: { taskId },
    });
    const attemptBefore = await prisma.taskExecutionAttempt.findUniqueOrThrow({
      where: { attemptId },
    });

    expect(taskBefore).toEqual({
      status: 'in_progress',
      contractDigest: NEW_CONTRACT,
    });
    expect(stateBefore.currentAttemptId).toBe(attemptId);
    expect(attemptBefore.status).toBe('running');

    const nodesBefore = await prisma.taskResultNode.count({ where: { taskId } });
    const refsBefore = await prisma.taskCommittedResultRef.count({
      where: { taskId },
    });
    const transitionsBefore = await prisma.taskExecutionTransition.count({
      where: { taskId },
    });
    const outboxBefore = await prisma.taskOutboxEvent.count({ where: { taskId } });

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
      nodeId: 'node-r2-old-contract',
      expectedNodeVersion: 0,
      principalId: PRINCIPAL,
      resultNode: {
        nodeId: 'node-r2-old-contract',
        kind: 'task-card-result-node',
        value: { summary: 'result produced under the superseded contract' },
      },
      idempotencyKey: `result-${randomUUID()}`,
      causationId: 'r2-contract-result-cause',
      correlationId: 'r2-contract-correlation',
    });

    // Current adverse behaviour: contract rebinding does not revoke or
    // supersede the already-running attempt/result binding.
    expect(outcome).not.toBeInstanceOf(Error);
    expect((outcome as CommittedResultOutcome).replayed).toBe(false);

    const taskAfter = await prisma.task.findUniqueOrThrow({
      where: { id: taskId },
      select: { status: true, contractDigest: true },
    });
    const stateAfter = await prisma.taskExecutionState.findUniqueOrThrow({
      where: { taskId },
    });
    const attemptAfter = await prisma.taskExecutionAttempt.findUniqueOrThrow({
      where: { attemptId },
    });

    expect(taskAfter).toEqual({
      status: 'in_progress',
      contractDigest: NEW_CONTRACT,
    });
    expect(stateAfter.currentAttemptId).toBeNull();
    expect(attemptAfter.status).toBe('succeeded');
    expect(await prisma.taskResultNode.count({ where: { taskId } })).toBe(
      nodesBefore + 1,
    );
    expect(
      await prisma.taskCommittedResultRef.count({ where: { taskId } }),
    ).toBe(refsBefore + 1);
    expect(
      await prisma.taskExecutionTransition.count({ where: { taskId } }),
    ).toBe(transitionsBefore + 1);
    expect(await prisma.taskOutboxEvent.count({ where: { taskId } })).toBe(
      outboxBefore + 1,
    );
  });
});
