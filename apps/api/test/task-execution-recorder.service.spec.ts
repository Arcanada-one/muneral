// MUN-0040: unit tests for TaskExecutionRecorderService — the piece that
// turns a Task.status transition into MUN-0020 execution-authority commands.
// ExecutionAuthorityService.executeCommand is mocked; these tests verify the
// recorder picks the right command for each state, and stays best-effort
// (never throws) exactly as its own contract promises.

import { TaskExecutionRecorderService } from '../src/execution-authority/task-execution-recorder.service.js';
import { ExecutionAuthorityService } from '../src/execution-authority/execution-authority.service.js';
import { StaleVersionError } from '../src/execution-authority/execution-authority.errors.js';
// ESM has no injected globals, so `jest` must be imported for the RUNTIME.
// Its type, though, comes from @types/jest (already in tsconfig `types`),
// which is what the 339 existing jest.fn() call sites are written against —
// @jest/globals ships a stricter generic whose bare jest.fn() infers `never`
// and would red 416 lines that are not otherwise wrong. Value from one,
// type from the other.
import { jest as _jestRuntime } from '@jest/globals';
const jest = _jestRuntime as unknown as typeof globalThis.jest;

const makePrisma = () => ({
  taskExecutionState: { findUnique: jest.fn() },
  taskExecutionAttempt: { findUnique: jest.fn() },
});

const makeAuthority = () => ({
  executeCommand: jest.fn(),
});

describe('TaskExecutionRecorderService', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let authority: ReturnType<typeof makeAuthority>;
  let recorder: TaskExecutionRecorderService;

  beforeEach(() => {
    prisma = makePrisma();
    authority = makeAuthority();
    recorder = new TaskExecutionRecorderService(
      prisma as never,
      authority as unknown as ExecutionAuthorityService,
    );
  });

  describe('entering in_progress', () => {
    it('issues and starts an initial attempt when no state exists', async () => {
      prisma.taskExecutionState.findUnique.mockResolvedValue(null);
      authority.executeCommand
        .mockResolvedValueOnce({
          state: { currentAttemptId: 'att-1', aggregateVersion: 1 },
        })
        .mockResolvedValueOnce({
          state: { currentAttemptId: 'att-1', aggregateVersion: 2 },
        });

      const outcome = await recorder.onStatusTransition('task-1', 'in_progress', 'corr-1');

      expect(outcome.verdict).toBe('recorded');
      expect(authority.executeCommand).toHaveBeenCalledTimes(2);
      expect(authority.executeCommand.mock.calls[0][1]).toMatchObject({
        kind: 'issue_initial_attempt',
        taskId: 'task-1',
        expectedVersion: 0,
      });
      expect(authority.executeCommand.mock.calls[1][1]).toMatchObject({
        kind: 'transition_attempt',
        attemptId: 'att-1',
        eventType: 'attempt:started',
        expectedVersion: 1,
      });
    });

    it('reopens with a fresh attempt when the prior episode already reached a terminal state', async () => {
      prisma.taskExecutionState.findUnique.mockResolvedValue({
        taskId: 'task-1',
        aggregateVersion: 5n,
        currentAttemptId: null,
        retryCount: 0,
        retryEligibleAt: null,
      });
      authority.executeCommand
        .mockResolvedValueOnce({
          state: { currentAttemptId: 'att-reopen-2', aggregateVersion: 6 },
        })
        .mockResolvedValueOnce({
          state: { currentAttemptId: 'att-reopen-2', aggregateVersion: 7 },
        });

      const outcome = await recorder.onStatusTransition('task-1', 'in_progress', 'corr-1');

      expect(outcome.verdict).toBe('recorded');
      expect(outcome.reason).toMatch(/reopened/);
      expect(authority.executeCommand).toHaveBeenCalledTimes(2);
      expect(authority.executeCommand.mock.calls[0][1]).toMatchObject({
        kind: 'issue_reopen_attempt',
        taskId: 'task-1',
        expectedVersion: 5,
      });
      expect(authority.executeCommand.mock.calls[1][1]).toMatchObject({
        kind: 'transition_attempt',
        attemptId: 'att-reopen-2',
        eventType: 'attempt:started',
        expectedVersion: 6,
      });
    });

    it('is idempotent when the current attempt is already running', async () => {
      prisma.taskExecutionState.findUnique.mockResolvedValue({
        taskId: 'task-1',
        aggregateVersion: 2n,
        currentAttemptId: 'att-1',
        retryCount: 0,
        retryEligibleAt: null,
      });
      prisma.taskExecutionAttempt.findUnique.mockResolvedValue({
        attemptId: 'att-1',
        status: 'running',
      });

      const outcome = await recorder.onStatusTransition('task-1', 'in_progress', 'corr-1');

      expect(outcome).toEqual({ verdict: 'skipped', reason: 'attempt already running' });
      expect(authority.executeCommand).not.toHaveBeenCalled();
    });

    it('starts an issued attempt that was never started', async () => {
      prisma.taskExecutionState.findUnique.mockResolvedValue({
        taskId: 'task-1',
        aggregateVersion: 1n,
        currentAttemptId: 'att-1',
        retryCount: 0,
        retryEligibleAt: null,
      });
      prisma.taskExecutionAttempt.findUnique.mockResolvedValue({
        attemptId: 'att-1',
        status: 'issued',
      });
      authority.executeCommand.mockResolvedValue({
        state: { currentAttemptId: 'att-1', aggregateVersion: 2 },
      });

      const outcome = await recorder.onStatusTransition('task-1', 'in_progress', 'corr-1');

      expect(outcome.verdict).toBe('recorded');
      expect(authority.executeCommand).toHaveBeenCalledTimes(1);
      expect(authority.executeCommand.mock.calls[0][1]).toMatchObject({
        kind: 'transition_attempt',
        eventType: 'attempt:started',
        expectedVersion: 1,
      });
    });

    it('issues a retry when the current attempt failed and backoff has elapsed', async () => {
      prisma.taskExecutionState.findUnique.mockResolvedValue({
        taskId: 'task-1',
        aggregateVersion: 3n,
        currentAttemptId: 'att-1',
        retryCount: 1n,
        retryEligibleAt: new Date('2020-01-01T00:00:00Z'),
      });
      prisma.taskExecutionAttempt.findUnique.mockResolvedValue({
        attemptId: 'att-1',
        status: 'failed',
      });
      authority.executeCommand
        .mockResolvedValueOnce({ state: { currentAttemptId: 'att-2', aggregateVersion: 4 } })
        .mockResolvedValueOnce({ state: { currentAttemptId: 'att-2', aggregateVersion: 5 } });

      const outcome = await recorder.onStatusTransition('task-1', 'in_progress', 'corr-1');

      expect(outcome.verdict).toBe('recorded');
      expect(authority.executeCommand.mock.calls[0][1]).toMatchObject({
        kind: 'issue_retry_attempt',
        expectedVersion: 3,
      });
      expect(authority.executeCommand.mock.calls[1][1]).toMatchObject({
        kind: 'transition_attempt',
        attemptId: 'att-2',
        eventType: 'attempt:started',
      });
    });

    it('skips the retry while the backoff window is still open', async () => {
      prisma.taskExecutionState.findUnique.mockResolvedValue({
        taskId: 'task-1',
        aggregateVersion: 3n,
        currentAttemptId: 'att-1',
        retryCount: 1n,
        retryEligibleAt: new Date(Date.now() + 3_600_000),
      });
      prisma.taskExecutionAttempt.findUnique.mockResolvedValue({
        attemptId: 'att-1',
        status: 'failed',
      });

      const outcome = await recorder.onStatusTransition('task-1', 'in_progress', 'corr-1');

      expect(outcome).toEqual({
        verdict: 'skipped',
        reason: 'retry not yet eligible (backoff window open)',
      });
      expect(authority.executeCommand).not.toHaveBeenCalled();
    });

    it('scopes retry idempotency keys to the episode so a reopened episode does not collide with a prior episode', async () => {
      const prismaWithTask = {
        ...makePrisma(),
        task: { findUnique: jest.fn() },
      };
      const scopedRecorder = new TaskExecutionRecorderService(
        prismaWithTask as never,
        authority as unknown as ExecutionAuthorityService,
      );

      // Episode 1: executionEpoch = 1, retryCount = 0 -> first retry
      prismaWithTask.task.findUnique.mockResolvedValueOnce({ executionEpoch: 1 });
      prismaWithTask.taskExecutionState.findUnique.mockResolvedValueOnce({
        taskId: 'task-1',
        aggregateVersion: 3n,
        currentAttemptId: 'att-ep1-1',
        retryCount: 0n,
        retryEligibleAt: new Date('2020-01-01T00:00:00Z'),
      });
      prismaWithTask.taskExecutionAttempt.findUnique.mockResolvedValueOnce({
        attemptId: 'att-ep1-1',
        status: 'failed',
        executionEpoch: 1,
      });
      authority.executeCommand
        .mockResolvedValueOnce({ state: { currentAttemptId: 'att-ep1-2', aggregateVersion: 4 } })
        .mockResolvedValueOnce({ state: { currentAttemptId: 'att-ep1-2', aggregateVersion: 5 } });

      const ep1Outcome = await scopedRecorder.onStatusTransition('task-1', 'in_progress', 'corr-ep1');
      expect(ep1Outcome.verdict).toBe('recorded');
      const ep1RetryCmd = authority.executeCommand.mock.calls[0][1];

      // Replay within the same episode (same failed attempt, epoch, retryCount) produces the exact same key
      prismaWithTask.task.findUnique.mockResolvedValueOnce({ executionEpoch: 1 });
      prismaWithTask.taskExecutionState.findUnique.mockResolvedValueOnce({
        taskId: 'task-1',
        aggregateVersion: 3n,
        currentAttemptId: 'att-ep1-1',
        retryCount: 0n,
        retryEligibleAt: new Date('2020-01-01T00:00:00Z'),
      });
      prismaWithTask.taskExecutionAttempt.findUnique.mockResolvedValueOnce({
        attemptId: 'att-ep1-1',
        status: 'failed',
        executionEpoch: 1,
      });
      authority.executeCommand
        .mockResolvedValueOnce({ state: { currentAttemptId: 'att-ep1-2', aggregateVersion: 4 } })
        .mockResolvedValueOnce({ state: { currentAttemptId: 'att-ep1-2', aggregateVersion: 5 } });

      await scopedRecorder.onStatusTransition('task-1', 'in_progress', 'corr-ep1-replay');
      const ep1ReplayRetryCmd = authority.executeCommand.mock.calls[2][1];
      expect(ep1ReplayRetryCmd.idempotencyKey).toBe(ep1RetryCmd.idempotencyKey);

      // Episode 2 (after reopen resets retryCount to 0): executionEpoch = 2, fresh attempt
      prismaWithTask.task.findUnique.mockResolvedValueOnce({ executionEpoch: 2 });
      prismaWithTask.taskExecutionState.findUnique.mockResolvedValueOnce({
        taskId: 'task-1',
        aggregateVersion: 9n,
        currentAttemptId: 'att-ep2-1',
        retryCount: 0n,
        retryEligibleAt: new Date('2020-01-01T00:00:00Z'),
      });
      prismaWithTask.taskExecutionAttempt.findUnique.mockResolvedValueOnce({
        attemptId: 'att-ep2-1',
        status: 'failed',
        executionEpoch: 2,
      });
      authority.executeCommand
        .mockResolvedValueOnce({ state: { currentAttemptId: 'att-ep2-2', aggregateVersion: 10 } })
        .mockResolvedValueOnce({ state: { currentAttemptId: 'att-ep2-2', aggregateVersion: 11 } });

      const ep2Outcome = await scopedRecorder.onStatusTransition('task-1', 'in_progress', 'corr-ep2');
      expect(ep2Outcome.verdict).toBe('recorded');
      const ep2RetryCmd = authority.executeCommand.mock.calls[4][1];

      expect(ep1RetryCmd.kind).toBe('issue_retry_attempt');
      expect(ep2RetryCmd.kind).toBe('issue_retry_attempt');
      expect(ep1RetryCmd.idempotencyKey).toBe('retry:task-1:e1:att-ep1-1:1');
      expect(ep2RetryCmd.idempotencyKey).toBe('retry:task-1:e2:att-ep2-1:1');
      expect(ep2RetryCmd.idempotencyKey).not.toBe(ep1RetryCmd.idempotencyKey);
    });
  });

  describe('leaving in_progress to a terminal task status', () => {
    it('marks the running attempt succeeded on done', async () => {
      prisma.taskExecutionState.findUnique.mockResolvedValue({
        taskId: 'task-1',
        aggregateVersion: 2n,
        currentAttemptId: 'att-1',
      });
      prisma.taskExecutionAttempt.findUnique.mockResolvedValue({
        attemptId: 'att-1',
        status: 'running',
      });
      authority.executeCommand.mockResolvedValue({ state: {} });

      const outcome = await recorder.onStatusTransition('task-1', 'done', 'corr-1');

      expect(outcome.verdict).toBe('recorded');
      expect(authority.executeCommand.mock.calls[0][1]).toMatchObject({
        kind: 'transition_attempt',
        eventType: 'attempt:succeeded',
        expectedVersion: 2,
      });
    });

    it('marks the running attempt cancelled on cancelled', async () => {
      prisma.taskExecutionState.findUnique.mockResolvedValue({
        taskId: 'task-1',
        aggregateVersion: 2n,
        currentAttemptId: 'att-1',
      });
      prisma.taskExecutionAttempt.findUnique.mockResolvedValue({
        attemptId: 'att-1',
        status: 'running',
      });
      authority.executeCommand.mockResolvedValue({ state: {} });

      const outcome = await recorder.onStatusTransition('task-1', 'cancelled', 'corr-1');

      expect(authority.executeCommand.mock.calls[0][1]).toMatchObject({
        eventType: 'attempt:cancelled',
      });
      expect(outcome.verdict).toBe('recorded');
    });

    it('is a no-op when there is no execution state to close', async () => {
      prisma.taskExecutionState.findUnique.mockResolvedValue(null);

      const outcome = await recorder.onStatusTransition('task-1', 'done', 'corr-1');

      expect(outcome).toEqual({
        verdict: 'skipped',
        reason: 'no running execution attempt to close',
      });
      expect(authority.executeCommand).not.toHaveBeenCalled();
    });
  });

  it('takes no execution-authority action for transitions that are neither entry nor exit', async () => {
    const outcome = await recorder.onStatusTransition('task-1', 'review', 'corr-1');

    expect(outcome).toEqual({
      verdict: 'skipped',
      reason: 'no execution-authority action for transition to review',
    });
    expect(prisma.taskExecutionState.findUnique).not.toHaveBeenCalled();
  });

  describe('failure handling — never throws', () => {
    it('reports failed when executeCommand returns a typed error', async () => {
      prisma.taskExecutionState.findUnique.mockResolvedValue(null);
      authority.executeCommand.mockResolvedValue(
        new StaleVersionError('task-1', 0, 3),
      );

      const outcome = await recorder.onStatusTransition('task-1', 'in_progress', 'corr-1');

      expect(outcome.verdict).toBe('failed');
      expect(outcome.reason).toMatch(/issue_initial_attempt/);
    });

    it('catches a thrown infrastructure error instead of propagating it', async () => {
      prisma.taskExecutionState.findUnique.mockRejectedValue(new Error('connection reset'));

      const outcome = await recorder.onStatusTransition('task-1', 'in_progress', 'corr-1');

      expect(outcome).toEqual({ verdict: 'failed', reason: 'connection reset' });
    });
  });
});
