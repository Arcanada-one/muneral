import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { TasksService } from '../src/tasks/tasks.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { ActivityService } from '../src/activity/activity.service.js';
import { KanbanService } from '../src/ws/kanban.service.js';
import { TaskFieldStateService } from '../src/tasks/field-state/task-field-state.service.js';
import { TaskExecutionRecorderService } from '../src/execution-authority/task-execution-recorder.service.js';
import type { Actor } from '@muneral/types';
// ESM has no injected globals, so `jest` must be imported for the RUNTIME.
// Its type, though, comes from @types/jest (already in tsconfig `types`),
// which is what the 339 existing jest.fn() call sites are written against —
// @jest/globals ships a stricter generic whose bare jest.fn() infers `never`
// and would red 416 lines that are not otherwise wrong. Value from one,
// type from the other.
import { jest as _jestRuntime } from '@jest/globals';
const jest = _jestRuntime as unknown as typeof globalThis.jest;

const humanActor: Actor = { type: 'human', id: 'user-1', name: 'Pavel' };

const MOCK_PROJECT = { id: 'proj-1', workspaceId: 'ws-1', name: 'Test' };
const MOCK_TASK = {
  id: 'task-1',
  projectId: 'proj-1',
  title: 'Test task',
  status: 'todo' as const,
  priority: 'medium' as const,
};

const makePrisma = () => {
  const taskFieldState = {
    findUnique: jest.fn(),
    create: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const task = {
    create: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
    update: jest.fn(),
    delete: jest.fn().mockResolvedValue(undefined),
  };
  const activityLog = {
    create: jest.fn().mockResolvedValue({}),
  };
  const taskTag = {
    createMany: jest.fn().mockResolvedValue({ count: 0 }),
  };
  const taskChecklist = {
    create: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    delete: jest.fn().mockResolvedValue(undefined),
    findMany: jest.fn().mockResolvedValue([]),
  };
  const taskDependency = {
    create: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
    delete: jest.fn().mockResolvedValue(undefined),
  };

  // $transaction: execute the callback with the mock tx (which is this same object)
  const self = {
    project: {
      findUnique: jest.fn(),
    },
    task,
    taskTag,
    taskChecklist,
    taskDependency,
    taskFieldState,
    activityLog,
    $transaction: jest.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      return fn(self);
    }),
  };
  return self;
};

const makeActivityService = () => ({
  log: jest.fn().mockResolvedValue({}),
  findForTask: jest.fn().mockResolvedValue({ data: [], total: 0, page: 1, limit: 20 }),
});

const makeKanbanService = () => ({
  notify: jest.fn(),
});

const makeFieldStateService = () => ({
  recompute: jest.fn().mockResolvedValue(undefined),
  onModuleInit: jest.fn(),
});

const makeExecutionRecorder = () => ({
  onStatusTransition: jest
    .fn()
    .mockResolvedValue({ verdict: 'skipped', reason: 'stubbed in unit test' }),
});

describe('TasksService', () => {
  let service: TasksService;
  let prisma: ReturnType<typeof makePrisma>;
  let activityService: ReturnType<typeof makeActivityService>;
  let kanbanService: ReturnType<typeof makeKanbanService>;
  let fieldStateService: ReturnType<typeof makeFieldStateService>;
  let executionRecorder: ReturnType<typeof makeExecutionRecorder>;

  beforeEach(async () => {
    prisma = makePrisma();
    activityService = makeActivityService();
    kanbanService = makeKanbanService();
    fieldStateService = makeFieldStateService();
    executionRecorder = makeExecutionRecorder();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TasksService,
        { provide: PrismaService, useValue: prisma },
        { provide: ActivityService, useValue: activityService },
        { provide: KanbanService, useValue: kanbanService },
        { provide: TaskFieldStateService, useValue: fieldStateService },
        { provide: TaskExecutionRecorderService, useValue: executionRecorder },
      ],
    }).compile();

    service = module.get<TasksService>(TasksService);
  });

  describe('create', () => {
    it('creates a task and logs activity', async () => {
      prisma.project.findUnique.mockResolvedValue(MOCK_PROJECT);
      prisma.task.create.mockResolvedValue({ ...MOCK_TASK, id: 'task-new' });

      const result = await service.create(humanActor, {
        projectId: 'proj-1',
        title: 'Test task',
      });

      expect(prisma.task.create).toHaveBeenCalled();
      expect(prisma.taskTag.createMany).not.toHaveBeenCalled();
      // Activity logged via tx.activityLog.create
      expect(prisma.activityLog.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ action: 'task:created' }) }),
      );
      expect(kanbanService.notify).toHaveBeenCalledWith(
        'proj-1',
        'task:created',
        expect.anything(),
      );
      void result;
      expect(executionRecorder.onStatusTransition).not.toHaveBeenCalled();
    });

    it('does not insert any tag rows for an empty tag list', async () => {
      prisma.project.findUnique.mockResolvedValue(MOCK_PROJECT);
      prisma.task.create.mockResolvedValue({ ...MOCK_TASK, id: 'task-new' });

      await service.create(humanActor, { projectId: 'proj-1', title: 'Test task', tags: [] });

      expect(prisma.taskTag.createMany).not.toHaveBeenCalled();
    });

    it('passes tag rows to the transaction in input order, including duplicates', async () => {
      prisma.project.findUnique.mockResolvedValue(MOCK_PROJECT);
      prisma.task.create.mockResolvedValue({ ...MOCK_TASK, id: 'task-new' });

      await service.create(humanActor, {
        projectId: 'proj-1',
        title: 'Test task',
        tags: ['second', 'first', 'second'],
      });

      expect(prisma.taskTag.createMany).toHaveBeenCalledWith({
        data: [
          { taskId: 'task-new', tag: 'second' },
          { taskId: 'task-new', tag: 'first' },
          { taskId: 'task-new', tag: 'second' },
        ],
      });
    });

    it('records an execution attempt when the task is created directly in_progress', async () => {
      prisma.project.findUnique.mockResolvedValue(MOCK_PROJECT);
      prisma.task.create.mockResolvedValue({
        ...MOCK_TASK,
        id: 'task-new',
        status: 'in_progress',
      });

      await service.create(humanActor, {
        projectId: 'proj-1',
        title: 'Test task',
        status: 'in_progress',
      });

      expect(executionRecorder.onStatusTransition).toHaveBeenCalledWith(
        'task-new',
        'in_progress',
        expect.any(String),
      );
    });

    it('throws NotFoundException for missing project', async () => {
      prisma.project.findUnique.mockResolvedValue(null);

      await expect(
        service.create(humanActor, { projectId: 'missing', title: 'Fail' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('calls fieldStateService.recompute inside the transaction', async () => {
      prisma.project.findUnique.mockResolvedValue(MOCK_PROJECT);
      prisma.task.create.mockResolvedValue({ ...MOCK_TASK, id: 'task-new' });

      await service.create(humanActor, { projectId: 'proj-1', title: 'Test' });

      expect(fieldStateService.recompute).toHaveBeenCalledTimes(1);
    });
  });

  describe('findIdentity', () => {
    it('selects exactly id, projectId, and status for an agent task read', async () => {
      const identity = { id: 'task-1', projectId: 'proj-1', status: 'todo' as const };
      prisma.task.findUnique.mockResolvedValue(identity);

      await expect(service.findIdentity('task-1')).resolves.toEqual(identity);
      expect(prisma.task.findUnique).toHaveBeenCalledWith({
        where: { id: 'task-1' },
        select: { id: true, projectId: true, status: true },
      });
    });

    it('uses the same exact select while retaining human workspace membership filtering', async () => {
      const identity = { id: 'task-1', projectId: 'proj-1', status: 'todo' as const };
      prisma.task.findFirst.mockResolvedValue(identity);

      await expect(service.findIdentity('task-1', 'user-1')).resolves.toEqual(identity);
      expect(prisma.task.findFirst).toHaveBeenCalledWith({
        where: {
          id: 'task-1',
          project: { workspace: { members: { some: { userId: 'user-1' } } } },
        },
        select: { id: true, projectId: true, status: true },
      });
    });
  });

  describe('updateStatus (state machine)', () => {
    it('allows valid transition and logs it', async () => {
      prisma.task.findUnique.mockResolvedValue({ ...MOCK_TASK });
      prisma.project.findUnique.mockResolvedValue(MOCK_PROJECT);
      prisma.task.update.mockResolvedValue({ ...MOCK_TASK, status: 'in_progress' });

      const result = await service.updateStatus('task-1', humanActor, {
        status: 'in_progress',
      });

      expect(result.status).toBe('in_progress');
      expect(prisma.activityLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'task:status_changed',
            payload: { from: 'todo', to: 'in_progress' },
          }),
        }),
      );
      expect(kanbanService.notify).toHaveBeenCalledWith(
        'proj-1',
        'task:moved',
        expect.objectContaining({ from: 'todo', to: 'in_progress' }),
      );
      expect(executionRecorder.onStatusTransition).toHaveBeenCalledWith(
        'task-1',
        'in_progress',
        expect.any(String),
      );
    });

    it('does not call the execution recorder on an invalid transition (it never reaches that code)', async () => {
      prisma.task.findUnique.mockResolvedValue({ ...MOCK_TASK, status: 'todo' });
      prisma.project.findUnique.mockResolvedValue(MOCK_PROJECT);

      await expect(
        service.updateStatus('task-1', humanActor, { status: 'done' }),
      ).rejects.toThrow(BadRequestException);

      expect(executionRecorder.onStatusTransition).not.toHaveBeenCalled();
    });

    it('throws BadRequestException for invalid transition', async () => {
      prisma.task.findUnique.mockResolvedValue({ ...MOCK_TASK, status: 'todo' });
      prisma.project.findUnique.mockResolvedValue(MOCK_PROJECT);

      await expect(
        service.updateStatus('task-1', humanActor, { status: 'done' }),
      ).rejects.toThrow(BadRequestException);
    });

    // MUN-0072: review → cancelled is admitted; review → todo stays refused.
    it('allows review → cancelled and refuses review → todo', async () => {
      prisma.task.findUnique.mockResolvedValue({ ...MOCK_TASK, status: 'review' });
      prisma.project.findUnique.mockResolvedValue(MOCK_PROJECT);
      prisma.task.update.mockResolvedValue({ ...MOCK_TASK, status: 'cancelled' });

      const result = await service.updateStatus('task-1', humanActor, {
        status: 'cancelled',
      });
      expect(result.status).toBe('cancelled');
      expect(prisma.activityLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'task:status_changed',
            payload: { from: 'review', to: 'cancelled' },
          }),
        }),
      );

      prisma.task.findUnique.mockResolvedValue({ ...MOCK_TASK, status: 'review' });
      await expect(
        service.updateStatus('task-1', humanActor, { status: 'todo' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException for missing task', async () => {
      prisma.task.findUnique.mockResolvedValue(null);

      await expect(
        service.updateStatus('missing', humanActor, { status: 'in_progress' }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('delete', () => {
    it('removes task and emits WS event', async () => {
      prisma.task.findUnique.mockResolvedValue({ ...MOCK_TASK });
      prisma.project.findUnique.mockResolvedValue(MOCK_PROJECT);

      await service.delete('task-1', humanActor);

      expect(prisma.task.delete).toHaveBeenCalled();
      // c23de150: the audit row must be written through the transaction
      // client and BEFORE the delete; written after, its task FK points at a
      // row that no longer exists (P2003 activity_log_task_id_fkey -> 500).
      expect(prisma.$transaction).toHaveBeenCalled();
      expect(activityService.log).toHaveBeenCalledWith(
        {
          workspaceId: 'ws-1',
          taskId: 'task-1',
          actor: humanActor,
          action: 'task:deleted',
          payload: { title: MOCK_TASK.title },
        },
        prisma,
      );
      expect(activityService.log.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.task.delete.mock.invocationCallOrder[0],
      );
      expect(kanbanService.notify).toHaveBeenCalledWith(
        'proj-1',
        'task:deleted',
        { taskId: 'task-1' },
      );
    });

    it('converts a task_execution_state FK-restrict violation (P2003) into a 409, not a raw 500', async () => {
      prisma.task.findUnique.mockResolvedValue({ ...MOCK_TASK });
      prisma.project.findUnique.mockResolvedValue(MOCK_PROJECT);
      prisma.task.delete.mockRejectedValue({
        code: 'P2003',
        meta: { field_name: 'task_execution_state_task_id_fkey' },
      });

      await expect(service.delete('task-1', humanActor)).rejects.toThrow(
        ConflictException,
      );
      expect(kanbanService.notify).not.toHaveBeenCalledWith(
        'proj-1',
        'task:deleted',
        expect.anything(),
      );
    });

    it('rethrows a delete error that is not a P2003 FK violation', async () => {
      prisma.task.findUnique.mockResolvedValue({ ...MOCK_TASK });
      prisma.project.findUnique.mockResolvedValue(MOCK_PROJECT);
      prisma.task.delete.mockRejectedValue({ code: 'P2025' });

      await expect(service.delete('task-1', humanActor)).rejects.toMatchObject({
        code: 'P2025',
      });
    });
  });
});
