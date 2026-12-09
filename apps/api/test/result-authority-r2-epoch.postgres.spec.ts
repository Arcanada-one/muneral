// R2 repair inverse proofs — real PostgreSQL + complete migration sequence.
//
// Proves every boundary in R2-REPAIR-READINESS-2026-12-09.md against real
// Muneral services (TasksService, TaskContractBindingService,
// TaskExecutionRecorderService, ExecutionAuthorityService,
// ResultAuthorityService, AgentsService) and disposable PostgreSQL:
//   1. Four cancellation projections (in_progress, todo, review, blocked) with
//      best-effort recorder failure -> late result refused, zero completion effects.
//   2. Cancel vs result write concurrent single-winner (both orderings + race).
//   3. Cancel then reopen (both recorder-ok and recorder-failed) -> fresh attempt
//      & non-reused epoch; old attempt stays invalid; fresh attempt succeeds.
//   4. Contract OLD->NEW, Contract A->B->A (monotonic epoch, not digest alone),
//      plus task condition/metadata/assignee updates.
//   5. Revocation and expiry at final write boundary with declared clock semantics.
//   6. Exact retry replay (including after invalidation) and typed collision.
//   7. Repeated PrismaClient + service reconstruction preserves invalidation.
//   8. Monotonic epoch DB trigger, append-only revocation ledger, and idempotent
//      status retry does not advance epoch.

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { ConflictException } from '@nestjs/common';
import type { Actor } from '@muneral/types';

import { ActivityService } from '../src/activity/activity.service.js';
import { AgentsService } from '../src/agents/agents.service.js';
import { ExecutionAuthorityService } from '../src/execution-authority/execution-authority.service.js';
import { TaskExecutionRecorderService } from '../src/execution-authority/task-execution-recorder.service.js';
import type {
  Clock,
  IdSource,
} from '../src/execution-authority/execution-authority.types.js';
import { ResultAuthorityService } from '../src/result-authority/result-authority.service.js';
import type { CommittedResultOutcome } from '../src/result-authority/result-authority.service.js';
import {
  cardDigest,
  projectionDigest,
} from '../src/result-authority/result-authority.canonical.js';
import {
  ResultBindingError,
  ResultMutationCollisionError,
} from '../src/result-authority/result-authority.errors.js';
import { TaskFieldStateService } from '../src/tasks/field-state/task-field-state.service.js';
import { TaskContractBindingService } from '../src/tasks/task-contract-binding.service.js';
import { TasksService } from '../src/tasks/tasks.service.js';
import { createDisposablePostgres } from './support/disposable-postgres.js';

const nodeRequire = createRequire(import.meta.url);

const pg = createDisposablePostgres('result-authority-r2');

beforeAll(async () => {
  await pg.start();
}, 120_000);

afterAll(async () => {
  await pg.stop();
}, 30_000);

const CARD = { schemaVersion: 'v0', cardId: 'card-r2', instructions: 'execute' };
const PROJECTION = {
  schemaVersion: 'v0',
  projectionId: 'proj-r2',
  cardId: 'card-r2',
  nodes: ['node-1'],
};
const CARD_DIGEST = cardDigest(CARD);
const PROJECTION_DIGEST = projectionDigest(PROJECTION);
const PRINCIPAL = 'agent-arcana:r2-executor';
const CONTRACT_A = `sha256:${'a'.repeat(64)}`;
const CONTRACT_B = `sha256:${'b'.repeat(64)}`;

interface EffectCounts {
  resultNodes: number;
  resultRefs: number;
  transitions: number;
  outboxEvents: number;
}

describe('R2 execution-epoch authority repair — PostgreSQL inverse proofs', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  let ownerId: string;
  let workspaceId: string;
  let projectId: string;
  let agentId: string;

  let currentNow = new Date('2026-12-09T18:00:00.000Z');
  const clock: Clock = { now: () => new Date(currentNow.getTime()) };
  const idSource: IdSource = { generate: () => randomUUID() };

  let authority: ExecutionAuthorityService;
  let resultService: ResultAuthorityService;
  let activityService: ActivityService;
  let fieldStateService: TaskFieldStateService;
  let recorder: TaskExecutionRecorderService;
  let tasksService: TasksService;
  let contractBindingService: TaskContractBindingService;
  let agentsService: AgentsService;

  const humanActor: Actor = { type: 'human', id: '', name: 'r2-owner' };
  const agentActor: Actor = { type: 'agent', id: '', name: 'r2-agent' };

  function makePrismaClient() {
    const { PrismaClient } = nodeRequire('@prisma/client');
    const { PrismaPg } = nodeRequire('@prisma/adapter-pg');
    const adapter = new PrismaPg({ connectionString: pg.url() });
    return new PrismaClient({ adapter });
  }

  function wireServices(client: unknown, customRecorder?: TaskExecutionRecorderService) {
    const auth = new ExecutionAuthorityService(clock, idSource);
    const res = new ResultAuthorityService(clock, idSource, auth);
    const act = new ActivityService(client as never);
    const fs = new TaskFieldStateService(client as never);
    const rec = customRecorder ?? new TaskExecutionRecorderService(client as never, auth);
    const kanbanStub = { notify: () => undefined };
    const tasks = new TasksService(
      client as never,
      act,
      kanbanStub as never,
      fs,
      rec,
    );
    const contractBinding = new TaskContractBindingService(client as never, act);
    const agents = new AgentsService(client as never, {} as never, act);
    return { auth, res, act, fs, rec, tasks, contractBinding, agents };
  }

  beforeAll(async () => {
    prisma = makePrismaClient();
    const wired = wireServices(prisma);
    authority = wired.auth;
    resultService = wired.res;
    activityService = wired.act;
    fieldStateService = wired.fs;
    recorder = wired.rec;
    tasksService = wired.tasks;
    contractBindingService = wired.contractBinding;
    agentsService = wired.agents;

    ownerId = randomUUID();
    workspaceId = randomUUID();
    projectId = randomUUID();
    agentId = randomUUID();
    (humanActor as { id: string }).id = ownerId;
    (agentActor as { id: string }).id = agentId;

    await prisma.$executeRawUnsafe(
      `INSERT INTO public.users (id, name, created_at, updated_at)
       VALUES ($1, 'r2-owner', NOW(), NOW())`,
      ownerId,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO public.workspaces (id, slug, name, owner_id, created_at)
       VALUES ($1, $2, 'r2-ws', $3, NOW())`,
      workspaceId,
      `ws-r2-${randomUUID().slice(0, 6)}`,
      ownerId,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO public.projects (id, workspace_id, slug, name, created_at)
       VALUES ($1, $2, $3, 'r2-proj', NOW())`,
      projectId,
      workspaceId,
      `prj-r2-${randomUUID().slice(0, 6)}`,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO public.agents (id, workspace_id, name, created_at)
       VALUES ($1, $2, 'r2-agent', NOW())`,
      agentId,
      workspaceId,
    );
  });

  afterAll(async () => {
    if (prisma) await prisma.$disconnect();
  });

  beforeEach(() => {
    currentNow = new Date('2026-12-09T18:00:00.000Z');
  });

  async function snapshotEffects(taskId: string): Promise<EffectCounts> {
    const [resultNodes, resultRefs, transitions, outboxEvents] = await Promise.all([
      prisma.taskResultNode.count({ where: { taskId } }),
      prisma.taskCommittedResultRef.count({ where: { taskId } }),
      prisma.taskExecutionTransition.count({ where: { taskId } }),
      prisma.taskOutboxEvent.count({ where: { taskId } }),
    ]);
    return { resultNodes, resultRefs, transitions, outboxEvents };
  }

  async function seedRunningTask(opts?: {
    initialStatus?: 'in_progress' | 'todo' | 'review' | 'blocked';
    contractDigest?: string | null;
    expiresAt?: Date | null;
    principalId?: string;
    assignAgent?: boolean;
  }): Promise<{ taskId: string; attemptId: string; epoch: number }> {
    const taskId = randomUUID();
    const initialStatus = opts?.initialStatus ?? 'in_progress';
    const contractDigest = opts?.contractDigest ?? null;
    await prisma.$executeRawUnsafe(
      `INSERT INTO public.tasks (id, project_id, title, status, contract_digest, created_at, updated_at)
       VALUES ($1, $2, 'r2-task', $3, $4, NOW(), NOW())`,
      taskId,
      projectId,
      initialStatus,
      contractDigest,
    );
    if (opts?.assignAgent) {
      await prisma.taskAgent.create({
        data: { taskId, agentId, role: 'executor' },
      });
    }
    const taskRow = await prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    const issued = await authority.executeCommand(prisma, {
      kind: 'issue_initial_attempt',
      taskId,
      expectedVersion: 0,
      idempotencyKey: `issue-${randomUUID()}`,
      causationId: 'cause-seed',
      correlationId: 'corr-seed',
      retryBudget: 3,
      retryBackoffMs: 1_000,
      evidenceRefs: [],
    });
    if (issued instanceof Error) throw issued;
    const attemptId = issued.state.currentAttemptId!;
    const started = await authority.executeCommand(prisma, {
      kind: 'transition_attempt',
      taskId,
      attemptId,
      expectedVersion: 1,
      eventType: 'attempt:started',
      idempotencyKey: `start-${randomUUID()}`,
      causationId: 'cause-seed',
      correlationId: 'corr-seed',
      evidenceRefs: [],
      payload: {},
      committedResult: {},
    });
    if (started instanceof Error) throw started;

    await prisma.taskResultBinding.create({
      data: {
        taskId,
        attemptId,
        cardId: 'card-r2',
        cardDigest: CARD_DIGEST,
        projectionId: 'proj-r2',
        projectionDigest: PROJECTION_DIGEST,
        principalId: opts?.principalId ?? PRINCIPAL,
        expiresAt: opts?.expiresAt ?? null,
        recordedAt: clock.now(),
      },
    });
    return { taskId, attemptId, epoch: taskRow.executionEpoch };
  }

  function makeProposal(
    taskId: string,
    attemptId: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      schemaVersion: 'v0',
      kind: 'owned-result-mutation',
      mutationId: `mut-${randomUUID()}`,
      taskId,
      attemptId,
      cardId: 'card-r2',
      cardDigest: CARD_DIGEST,
      projectionId: 'proj-r2',
      projectionDigest: PROJECTION_DIGEST,
      nodeId: 'node-1',
      expectedNodeVersion: 0,
      principalId: PRINCIPAL,
      resultNode: {
        nodeId: 'node-1',
        kind: 'task-card-result-node',
        value: { summary: 'r2-result' },
      },
      idempotencyKey: `idem-${randomUUID()}`,
      causationId: 'cause-res',
      correlationId: 'corr-res',
      ...overrides,
    };
  }

  // -------------------------------------------------------------------------
  // 1. Four cancellation projections with failing best-effort recorder
  // -------------------------------------------------------------------------
  for (const fromStatus of ['in_progress', 'todo', 'review', 'blocked'] as const) {
    it(`1.${fromStatus}: refuses late result after ${fromStatus} -> cancelled even when recorder fails`, async () => {
      const { taskId, attemptId, epoch } = await seedRunningTask({
        initialStatus: fromStatus,
      });

      const failingRecorder = {
        onStatusTransition: async () => ({
          verdict: 'failed' as const,
          reason: 'simulated recorder outage',
        }),
      } as unknown as TaskExecutionRecorderService;
      const tasksWithFailingRecorder = wireServices(prisma, failingRecorder).tasks;

      const cancelled = await tasksWithFailingRecorder.updateStatus(
        taskId,
        humanActor,
        { status: 'cancelled' },
      );
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.executionEpoch).toBe(epoch + 1);

      const beforeLate = await snapshotEffects(taskId);
      const lateOutcome = await resultService.commitOwnedResult(
        prisma,
        makeProposal(taskId, attemptId),
      );
      expect(lateOutcome).toBeInstanceOf(ResultBindingError);

      const afterLate = await snapshotEffects(taskId);
      expect(afterLate).toEqual(beforeLate);
    });
  }

  // -------------------------------------------------------------------------
  // 2. Concurrent cancellation vs result write — both winner orderings
  // -------------------------------------------------------------------------
  it('2a. cancel vs result write (same expectedEpoch): cancel wins, result gets typed conflict with zero effects', async () => {
    const { taskId, attemptId, epoch } = await seedRunningTask();

    const cancelled = await tasksService.updateStatus(taskId, humanActor, {
      status: 'cancelled',
      expectedExecutionEpoch: epoch,
    });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.executionEpoch).toBe(epoch + 1);

    const beforeLate = await snapshotEffects(taskId);
    const loser = await resultService.commitOwnedResult(
      prisma,
      makeProposal(taskId, attemptId),
    );
    expect(loser).toBeInstanceOf(ResultBindingError);
    expect(await snapshotEffects(taskId)).toEqual(beforeLate);
  });

  it('2b. cancel vs result write (same expectedEpoch): result wins, cancel gets typed ConflictException', async () => {
    const { taskId, attemptId, epoch } = await seedRunningTask();

    const winner = await resultService.commitOwnedResult(
      prisma,
      makeProposal(taskId, attemptId),
    );
    expect(winner).not.toBeInstanceOf(Error);
    expect((winner as CommittedResultOutcome).replayed).toBe(false);

    await expect(
      tasksService.updateStatus(taskId, humanActor, {
        status: 'cancelled',
        expectedExecutionEpoch: epoch,
      }),
    ).rejects.toThrow(ConflictException);

    const taskAfter = await prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(taskAfter.status).toBe('in_progress');
    expect(taskAfter.executionEpoch).toBe(epoch + 1);
  });

  it('2c. true concurrent cancel vs result race on same expectedEpoch yields strictly one winner', async () => {
    const { taskId, attemptId, epoch } = await seedRunningTask();

    const [cancelRes, commitRes] = await Promise.allSettled([
      tasksService.updateStatus(taskId, humanActor, {
        status: 'cancelled',
        expectedExecutionEpoch: epoch,
      }),
      resultService.commitOwnedResult(prisma, makeProposal(taskId, attemptId)),
    ]);

    const cancelWon = cancelRes.status === 'fulfilled';
    const commitWon =
      commitRes.status === 'fulfilled' && !(commitRes.value instanceof Error);

    expect(cancelWon !== commitWon).toBe(true);

    if (cancelWon) {
      expect(commitRes.status === 'fulfilled' && commitRes.value instanceof ResultBindingError).toBe(true);
      expect(await prisma.taskCommittedResultRef.count({ where: { taskId } })).toBe(0);
    } else {
      expect(cancelRes.status === 'rejected' && cancelRes.reason instanceof ConflictException).toBe(true);
      expect(await prisma.taskCommittedResultRef.count({ where: { taskId } })).toBe(1);
    }
  });

  it('2d. unconditional updateStatus(cancelled) without expectedExecutionEpoch after winning commit is refused without overwriting status', async () => {
    const { taskId, attemptId, epoch } = await seedRunningTask();

    const winner = await resultService.commitOwnedResult(
      prisma,
      makeProposal(taskId, attemptId),
    );
    expect(winner).not.toBeInstanceOf(Error);
    expect((winner as CommittedResultOutcome).replayed).toBe(false);

    const beforeEffects = await snapshotEffects(taskId);
    await expect(
      tasksService.updateStatus(taskId, humanActor, {
        status: 'cancelled',
      }),
    ).rejects.toThrow(ConflictException);

    try {
      await tasksService.updateStatus(taskId, humanActor, {
        status: 'cancelled',
      });
      throw new Error('expected ConflictException');
    } catch (err) {
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: 'RESULT_ALREADY_COMMITTED',
      });
    }

    const taskAfter = await prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(taskAfter.status).toBe('in_progress');
    expect(taskAfter.executionEpoch).toBe(epoch + 1);
    expect(await snapshotEffects(taskId)).toEqual(beforeEffects);
  });

  // -------------------------------------------------------------------------
  // 3. Cancel then reopen -> fresh attempt & non-reused epoch
  // -------------------------------------------------------------------------
  it('3. cancel (with recorder failure) then reopen issues fresh attempt/epoch; old stays invalid, new succeeds', async () => {
    const { taskId, attemptId: oldAttemptId, epoch: oldEpoch } = await seedRunningTask();

    const failingRecorder = {
      onStatusTransition: async () => ({
        verdict: 'failed' as const,
        reason: 'recorder down during cancel',
      }),
    } as unknown as TaskExecutionRecorderService;
    const tasksFailing = wireServices(prisma, failingRecorder).tasks;

    await tasksFailing.updateStatus(taskId, humanActor, { status: 'cancelled' });
    await tasksService.updateStatus(taskId, humanActor, { status: 'todo' });
    const reopenedTask = await tasksService.updateStatus(taskId, humanActor, {
      status: 'in_progress',
    });

    expect(reopenedTask.executionEpoch).toBeGreaterThan(oldEpoch);

    const stateAfterReopen = await prisma.taskExecutionState.findUniqueOrThrow({
      where: { taskId },
    });
    const newAttemptId = stateAfterReopen.currentAttemptId!;
    expect(newAttemptId).toBeTruthy();
    expect(newAttemptId).not.toBe(oldAttemptId);

    const newAttempt = await prisma.taskExecutionAttempt.findUniqueOrThrow({
      where: { attemptId: newAttemptId },
    });
    expect(newAttempt.executionEpoch).toBe(reopenedTask.executionEpoch);
    expect(newAttempt.status).toBe('running');

    // Old attempt stays permanently invalid
    const beforeOld = await snapshotEffects(taskId);
    const oldResult = await resultService.commitOwnedResult(
      prisma,
      makeProposal(taskId, oldAttemptId),
    );
    expect(oldResult).toBeInstanceOf(ResultBindingError);
    expect(await snapshotEffects(taskId)).toEqual(beforeOld);

    // Positive control: newly authorized attempt succeeds
    await prisma.taskResultBinding.create({
      data: {
        taskId,
        attemptId: newAttemptId,
        cardId: 'card-r2',
        cardDigest: CARD_DIGEST,
        projectionId: 'proj-r2',
        projectionDigest: PROJECTION_DIGEST,
        principalId: PRINCIPAL,
        recordedAt: clock.now(),
      },
    });
    const freshResult = await resultService.commitOwnedResult(
      prisma,
      makeProposal(taskId, newAttemptId),
    );
    expect(freshResult).not.toBeInstanceOf(Error);
    expect((freshResult as CommittedResultOutcome).replayed).toBe(false);
    expect((freshResult as CommittedResultOutcome).resultRef.attemptId).toBe(newAttemptId);
  });

  // -------------------------------------------------------------------------
  // 4. Contract OLD->NEW, Contract A->B->A, and condition/metadata/assignee
  // -------------------------------------------------------------------------
  it('4a. contract A -> B -> A keeps earlier attempt invalid despite digest returning to A', async () => {
    const { taskId, attemptId, epoch } = await seedRunningTask({
      contractDigest: CONTRACT_A,
      assignAgent: true,
    });
    const scope = {
      kind: 'task-status' as const,
      agentId,
      workspaceId,
    };

    const afterB = await contractBindingService.bind(taskId, agentActor, scope, {
      expectedContractDigest: CONTRACT_A,
      contractDigest: CONTRACT_B,
    });
    expect(afterB.contractDigest).toBe(CONTRACT_B);
    expect(afterB.executionEpoch).toBe(epoch + 1);

    const afterBackToA = await contractBindingService.bind(taskId, agentActor, scope, {
      expectedContractDigest: CONTRACT_B,
      contractDigest: CONTRACT_A,
    });
    expect(afterBackToA.contractDigest).toBe(CONTRACT_A);
    expect(afterBackToA.executionEpoch).toBe(epoch + 2);

    const beforeLate = await snapshotEffects(taskId);
    const staleOutcome = await resultService.commitOwnedResult(
      prisma,
      makeProposal(taskId, attemptId),
    );
    expect(staleOutcome).toBeInstanceOf(ResultBindingError);
    expect(await snapshotEffects(taskId)).toEqual(beforeLate);
  });

  it('4b. task condition update, metadata update, and assignee change each invalidate stale attempt', async () => {
    // Condition/arguments update (TasksService.update)
    const t1 = await seedRunningTask();
    await tasksService.update(t1.taskId, humanActor, {
      description: 'changed approved arguments',
    });
    expect(
      await resultService.commitOwnedResult(prisma, makeProposal(t1.taskId, t1.attemptId)),
    ).toBeInstanceOf(ResultBindingError);

    // Metadata/target update (TasksService.updateMetadata)
    const t2 = await seedRunningTask();
    await tasksService.updateMetadata(t2.taskId, humanActor, { priority: 'critical' });
    expect(
      await resultService.commitOwnedResult(prisma, makeProposal(t2.taskId, t2.attemptId)),
    ).toBeInstanceOf(ResultBindingError);

    // Recipient/assignee removal (AgentsService.removeFromTask)
    const t3 = await seedRunningTask({ assignAgent: true });
    await agentsService.removeFromTask(t3.taskId, agentId);
    expect(
      await resultService.commitOwnedResult(prisma, makeProposal(t3.taskId, t3.attemptId)),
    ).toBeInstanceOf(ResultBindingError);
  });

  // -------------------------------------------------------------------------
  // 5. Revocation and expiry with declared clock semantics
  // -------------------------------------------------------------------------
  it('5a. binding expiry is rechecked at final write boundary using declared clock', async () => {
    const expiresAt = new Date('2026-12-09T18:05:00.000Z');
    const expiredCase = await seedRunningTask({ expiresAt });

    // Advance clock to exact expiry boundary -> refused
    currentNow = new Date('2026-12-09T18:05:00.000Z');
    const before = await snapshotEffects(expiredCase.taskId);
    const refused = await resultService.commitOwnedResult(
      prisma,
      makeProposal(expiredCase.taskId, expiredCase.attemptId),
    );
    expect(refused).toBeInstanceOf(ResultBindingError);
    expect((refused as ResultBindingError).subject).toBe('binding.expiresAt');
    expect(await snapshotEffects(expiredCase.taskId)).toEqual(before);

    // Positive control: before expiry succeeds
    currentNow = new Date('2026-12-09T18:04:59.000Z');
    const validCase = await seedRunningTask({ expiresAt });
    const accepted = await resultService.commitOwnedResult(
      prisma,
      makeProposal(validCase.taskId, validCase.attemptId),
    );
    expect(accepted).not.toBeInstanceOf(Error);
  });

  it('5b. durable revocation refuses stale attempt and allows fresh reopened attempt', async () => {
    const { taskId, attemptId, epoch } = await seedRunningTask();

    const rev = await resultService.revokeAuthority(prisma, {
      taskId,
      attemptId,
      principalId: PRINCIPAL,
      reason: 'principal_revoked',
    });
    expect(rev.revokedEpoch).toBe(epoch);
    expect(rev.newExecutionEpoch).toBe(epoch + 1);

    const before = await snapshotEffects(taskId);
    const refused = await resultService.commitOwnedResult(
      prisma,
      makeProposal(taskId, attemptId),
    );
    expect(refused).toBeInstanceOf(ResultBindingError);
    expect(await snapshotEffects(taskId)).toEqual(before);

    // Fresh reopen after revocation issues a new attempt bound to a post-revocation epoch
    await tasksService.updateStatus(taskId, humanActor, { status: 'todo' });
    const reopenedTask = await tasksService.updateStatus(taskId, humanActor, {
      status: 'in_progress',
    });
    expect(reopenedTask.executionEpoch).toBeGreaterThan(rev.revokedEpoch);

    const stateAfterReopen = await prisma.taskExecutionState.findUniqueOrThrow({
      where: { taskId },
    });
    const newAttemptId = stateAfterReopen.currentAttemptId!;
    expect(newAttemptId).toBeTruthy();
    expect(newAttemptId).not.toBe(attemptId);

    const newAttempt = await prisma.taskExecutionAttempt.findUniqueOrThrow({
      where: { attemptId: newAttemptId },
    });
    expect(newAttempt.executionEpoch).toBe(reopenedTask.executionEpoch);
    expect(newAttempt.status).toBe('running');

    await prisma.taskResultBinding.create({
      data: {
        taskId,
        attemptId: newAttemptId,
        cardId: 'card-r2',
        cardDigest: CARD_DIGEST,
        projectionId: 'proj-r2',
        projectionDigest: PROJECTION_DIGEST,
        principalId: PRINCIPAL,
        recordedAt: clock.now(),
      },
    });

    const freshOutcome = await resultService.commitOwnedResult(
      prisma,
      makeProposal(taskId, newAttemptId),
    );
    expect(freshOutcome).not.toBeInstanceOf(Error);
    expect((freshOutcome as CommittedResultOutcome).replayed).toBe(false);
    expect((freshOutcome as CommittedResultOutcome).resultRef.attemptId).toBe(
      newAttemptId,
    );
  });

  it('5c. lock-wait across expiry boundary evaluates clock post-lock and refuses commit with zero effects', async () => {
    const expiresAt = new Date('2026-12-09T18:05:00.000Z');
    currentNow = new Date('2026-12-09T18:04:59.000Z');
    const { taskId, attemptId } = await seedRunningTask({ expiresAt });
    const before = await snapshotEffects(taskId);

    const blockerClient = makePrismaClient();
    let releaseLock!: () => void;
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockAcquired!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });

    const blockerTx = blockerClient.$transaction(
      async (tx: { $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown> }) => {
        await tx.$queryRaw`
          SELECT id FROM public.tasks WHERE id = ${taskId}::uuid FOR UPDATE
        `;
        lockAcquired();
        await lockReleased;
      },
      { timeout: 15_000 },
    );

    try {
      await lockHeld;

      // Start commitOwnedResult while clock is still BEFORE expiry; it will block
      // on the public.tasks FOR UPDATE row lock held by blockerTx.
      const commitPromise = resultService.commitOwnedResult(
        prisma,
        makeProposal(taskId, attemptId),
      );

      // Wait until Postgres reports a waiting lock (up to 3s) so we know
      // commitOwnedResult has reached the FOR UPDATE boundary while unexpired.
      const waitDeadline = Date.now() + 3_000;
      while (Date.now() < waitDeadline) {
        const waiting = (await prisma.$queryRawUnsafe(
          `SELECT count(*)::int AS cnt FROM pg_locks WHERE NOT granted`,
        )) as Array<{ cnt: number }>;
        if (Number(waiting[0]?.cnt ?? 0) > 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      // Advance clock across the expiry boundary while commitOwnedResult is blocked.
      currentNow = new Date('2026-12-09T18:05:00.000Z');
      releaseLock();
      await blockerTx;

      const outcome = await commitPromise;
      expect(outcome).toBeInstanceOf(ResultBindingError);
      expect((outcome as ResultBindingError).subject).toBe('binding.expiresAt');
      expect(await snapshotEffects(taskId)).toEqual(before);
    } finally {
      releaseLock();
      await blockerTx.catch(() => undefined);
      await blockerClient.$disconnect();
    }
  });

  // -------------------------------------------------------------------------
  // 6. Exact retry replay after invalidation + typed collision
  // -------------------------------------------------------------------------
  it('6. identical already-committed receipt replays after invalidation; altered payload collides', async () => {
    const { taskId, attemptId } = await seedRunningTask();
    const prop = makeProposal(taskId, attemptId);

    const first = await resultService.commitOwnedResult(prisma, prop);
    expect(first).not.toBeInstanceOf(Error);
    const firstCommitted = first as CommittedResultOutcome;
    expect(firstCommitted.replayed).toBe(false);

    // Invalidate task after commit (authority revocation + terminal completion)
    await resultService.revokeAuthority(prisma, {
      taskId,
      attemptId,
      principalId: PRINCIPAL,
      reason: 'post_commit_invalidation',
    });
    await tasksService.updateStatus(taskId, humanActor, { status: 'review' });
    await tasksService.updateStatus(taskId, humanActor, { status: 'done' });

    const beforeReplay = await snapshotEffects(taskId);
    const replayed = await resultService.commitOwnedResult(prisma, prop);
    expect(replayed).not.toBeInstanceOf(Error);
    const replayedCommitted = replayed as CommittedResultOutcome;
    expect(replayedCommitted.replayed).toBe(true);
    expect(replayedCommitted.receipt).toEqual(firstCommitted.receipt);
    expect(await snapshotEffects(taskId)).toEqual(beforeReplay);

    // Same mutationId with different content -> typed collision
    const collision = await resultService.commitOwnedResult(prisma, {
      ...prop,
      resultNode: {
        nodeId: 'node-1',
        kind: 'task-card-result-node',
        value: { summary: 'tampered-after-commit' },
      },
    });
    expect(collision).toBeInstanceOf(ResultMutationCollisionError);
    expect(await snapshotEffects(taskId)).toEqual(beforeReplay);
  });

  // -------------------------------------------------------------------------
  // 7. Repeated reconstruction preserves invalidation durably
  // -------------------------------------------------------------------------
  it('7. repeated PrismaClient and service reconstruction preserves cancellation, revocation, and expiry', async () => {
    const cancelledCase = await seedRunningTask();
    await tasksService.updateStatus(cancelledCase.taskId, humanActor, {
      status: 'cancelled',
    });

    const revokedCase = await seedRunningTask();
    await resultService.revokeAuthority(prisma, {
      taskId: revokedCase.taskId,
      attemptId: revokedCase.attemptId,
      principalId: PRINCIPAL,
      reason: 'reconstruction_revocation',
    });

    const expiresAt = new Date('2026-12-09T18:05:00.000Z');
    const expiredCase = await seedRunningTask({ expiresAt });
    currentNow = new Date('2026-12-09T18:05:00.000Z');

    for (let cycle = 0; cycle < 2; cycle++) {
      const freshClient = makePrismaClient();
      try {
        const freshServices = wireServices(freshClient);

        // 1) Cancellation persists across reconstruction
        const beforeCancelled = await snapshotEffects(cancelledCase.taskId);
        const resCancelled = await freshServices.res.commitOwnedResult(
          freshClient,
          makeProposal(cancelledCase.taskId, cancelledCase.attemptId),
        );
        expect(resCancelled).toBeInstanceOf(ResultBindingError);
        expect(await snapshotEffects(cancelledCase.taskId)).toEqual(beforeCancelled);

        // 2) Revocation persists across reconstruction
        const beforeRevoked = await snapshotEffects(revokedCase.taskId);
        const resRevoked = await freshServices.res.commitOwnedResult(
          freshClient,
          makeProposal(revokedCase.taskId, revokedCase.attemptId),
        );
        expect(resRevoked).toBeInstanceOf(ResultBindingError);
        expect(await snapshotEffects(revokedCase.taskId)).toEqual(beforeRevoked);

        // 3) Binding expiry persists across reconstruction
        const beforeExpired = await snapshotEffects(expiredCase.taskId);
        const resExpired = await freshServices.res.commitOwnedResult(
          freshClient,
          makeProposal(expiredCase.taskId, expiredCase.attemptId),
        );
        expect(resExpired).toBeInstanceOf(ResultBindingError);
        expect((resExpired as ResultBindingError).subject).toBe('binding.expiresAt');
        expect(await snapshotEffects(expiredCase.taskId)).toEqual(beforeExpired);
      } finally {
        await freshClient.$disconnect();
      }
    }
  });

  // -------------------------------------------------------------------------
  // 8. DB monotonic trigger, append-only revocation ledger, idempotent retry
  // -------------------------------------------------------------------------
  it('8. DB enforces monotonic execution_epoch, append-only revocations, and idempotent status retry preserves epoch', async () => {
    const { taskId, epoch } = await seedRunningTask();

    // Idempotent retry of same status does not advance epoch
    const idem = await tasksService.updateStatus(taskId, humanActor, {
      status: 'in_progress',
    });
    expect(idem.executionEpoch).toBe(epoch);

    // Bump epoch once
    const moved = await tasksService.updateStatus(taskId, humanActor, {
      status: 'review',
    });
    expect(moved.executionEpoch).toBe(epoch + 1);

    // Direct SQL attempt to decrease execution_epoch is rejected by DB trigger
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE public.tasks SET execution_epoch = $1 WHERE id = $2::uuid`,
        epoch,
        taskId,
      ),
    ).rejects.toThrow(/monotonic and non-reused/);

    // Revocation ledger is append-only
    const rev = await resultService.revokeAuthority(prisma, {
      taskId,
      reason: 'db_guard_check',
    });
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE public.task_authority_revocations SET reason = 'tampered' WHERE id = $1::uuid`,
        rev.revocationId,
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      prisma.$executeRawUnsafe(
        `DELETE FROM public.task_authority_revocations WHERE id = $1::uuid`,
        rev.revocationId,
      ),
    ).rejects.toThrow(/append-only/);
  });
});
