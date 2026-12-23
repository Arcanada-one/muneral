import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import apiClient from './client';
import { readTask, readTaskPage, readChecklist, readDependencies, readDependencyGraph, readTaskReadiness, readActivity, readTaskGitRefs } from './read-contract';
import type {
  TaskStatus,
  TaskPriority,
  ActorType,
  GitRefType,
  PaginatedResult,
} from '@muneral/types';

export interface Task {
  id: string;
  title: string;
  description?: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  projectId: string;
  parentId?: string | null;
  estimateHours?: number | string | null;
  dueDate?: string | null;
  tags?: string[];
  actorType: ActorType | null;
  revision?: number;
  executionEpoch?: number;
  createdAt: string;
  updatedAt: string;
}

export interface TaskFilters {
  status?: TaskStatus;
  priority?: TaskPriority;
  actorType?: ActorType;
  page?: number;
  limit?: number;
}

export interface ChecklistItem {
  id: string;
  taskId: string;
  label: string;
  checked: boolean;
  order: number | null;
}

export interface TaskDependency {
  id: string;
  fromTaskId: string;
  toTaskId: string;
  type: string;
}

export interface TaskDependencyGraphEntry extends TaskDependency {
  direction: 'incoming' | 'outgoing';
  otherTaskId: string;
  otherTaskTitle: string | null;
  otherTaskTitleWithheld?: true;
  otherTaskStatus: string;
}

export interface TaskReadiness {
  taskId: string;
  dependencyCount: number;
  blockedBy: TaskDependencyGraphEntry[];
  ready: boolean;
}

export interface TaskGitRef {
  id: string;
  taskId: string;
  type: GitRefType;
  url: string;
  ref: string | null;
  createdAt: string;
}

export interface ActivityLogEntry {
  id: string;
  taskId: string;
  actorId: string;
  actorName?: string;
  actorType: ActorType;
  action: string;
  payload?: Record<string, unknown> | null;
  createdAt: string;
}

async function fetchTasks(
  projectId: string,
  filters: TaskFilters = {},
): Promise<PaginatedResult<Task>> {
  if (Object.keys(filters).some(key => !['status', 'page', 'limit'].includes(key)) || filters.priority !== undefined || filters.actorType !== undefined)
    throw new Error('Task filter is unavailable: unsupported filter');
  const page = filters.page ?? 1;
  const limit = filters.limit ?? 50;
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger((page - 1) * limit))
    throw new Error('Task filter is unavailable: invalid pagination');
  const params = new URLSearchParams({ projectId, limit: String(limit), offset: String((page - 1) * limit) });
  if (filters.status) params.set('status', filters.status);
  const res = await apiClient.get<unknown>(`/tasks?${params.toString()}`);
  const result = readTaskPage(res.data);
  if (result.limit !== limit || result.page !== page || result.data.some(task => task.projectId !== projectId || (filters.status !== undefined && task.status !== filters.status)))
    throw new Error('Tasks response is unavailable: invalid query binding');
  return result;
}

async function fetchTask(taskId: string): Promise<Task> {
  const res = await apiClient.get<Task>(`/tasks/${taskId}`);
  return readTask(res.data);
}

async function fetchChecklist(taskId: string): Promise<ChecklistItem[]> {
  const res = await apiClient.get<ChecklistItem[]>(`/tasks/${taskId}/checklist`);
  const items = readChecklist(res.data);
  if (items.some((item) => item.taskId !== taskId)) {
    throw new Error('Checklist is unavailable');
  }
  return items;
}

async function fetchDependencies(taskId: string): Promise<TaskDependency[]> {
  const res = await apiClient.get<TaskDependency[]>(`/tasks/${taskId}/dependencies`);
  return readDependencies(res.data);
}

async function fetchDependencyGraph(taskId: string): Promise<TaskDependencyGraphEntry[]> {
  const res = await apiClient.get<unknown>(`/tasks/${taskId}/dependency-graph`);
  const graph = readDependencyGraph(res.data);
  if (graph.some((edge) => {
    const outgoing = edge.fromTaskId === taskId;
    const incoming = edge.toTaskId === taskId;
    const expectedDirection = outgoing ? 'outgoing' : 'incoming';
    const expectedOtherTaskId = outgoing ? edge.toTaskId : edge.fromTaskId;
    return outgoing === incoming || edge.direction !== expectedDirection || edge.otherTaskId !== expectedOtherTaskId;
  })) {
    throw new Error('Dependencies response is unavailable: invalid task binding');
  }
  return graph;
}

async function fetchTaskReadiness(taskId: string): Promise<TaskReadiness> {
  const res = await apiClient.get<unknown>(`/tasks/${taskId}/readiness`);
  const result = readTaskReadiness(res.data);
  const invalidBlocker = result.blockedBy.some((edge) => {
    const outgoing = edge.fromTaskId === taskId;
    const incoming = edge.toTaskId === taskId;
    const expectedDirection = outgoing ? 'outgoing' : 'incoming';
    const expectedOtherTaskId = outgoing ? edge.toTaskId : edge.fromTaskId;
    const isBlockingRelation = (edge.type === 'depends_on' && edge.direction === 'outgoing') ||
      (edge.type === 'blocks' && edge.direction === 'incoming');
    return outgoing === incoming || edge.direction !== expectedDirection ||
      edge.otherTaskId !== expectedOtherTaskId || !isBlockingRelation ||
      ['done', 'cancelled', 'archived'].includes(edge.otherTaskStatus);
  });
  if (result.taskId !== taskId || result.dependencyCount < result.blockedBy.length ||
      result.ready !== (result.blockedBy.length === 0) || invalidBlocker) {
    throw new Error('Task readiness response is unavailable: invalid task binding');
  }
  return result;
}

async function fetchTaskGitRefs(taskId: string): Promise<TaskGitRef[]> {
  const res = await apiClient.get<unknown>(`/projects/tasks/${taskId}/git-refs`);
  const refs = readTaskGitRefs(res.data);
  if (refs.some((ref) => ref.taskId !== taskId)) {
    throw new Error('Git references response is unavailable: invalid task binding');
  }
  return refs;
}

/** Web UI page size (server default). Not the server @Max. */
export const TASK_ACTIVITY_PAGE_LIMIT = 20;
/** Re-export: equals server QueryTaskActivityDto @Max. */
export { TASK_ACTIVITY_MAX_LIMIT } from './read-contract';

async function fetchActivity(
  taskId: string,
  page = 1,
  limit = TASK_ACTIVITY_PAGE_LIMIT,
): Promise<PaginatedResult<ActivityLogEntry>> {
  const res = await apiClient.get<PaginatedResult<ActivityLogEntry>>(
    `/tasks/${taskId}/activity?page=${page}&limit=${limit}`,
  );
  return readActivity(res.data);
}

export function useTasks(projectId: string, filters: TaskFilters = {}) {
  return useQuery({
    queryKey: ['tasks', 'project', projectId, filters],
    queryFn: () => fetchTasks(projectId, filters),
    enabled: Boolean(projectId),
  });
}

export function useTask(taskId: string) {
  return useQuery({
    queryKey: ['tasks', taskId],
    queryFn: () => fetchTask(taskId),
    enabled: Boolean(taskId),
  });
}

export function useChecklist(taskId: string) {
  return useQuery({
    queryKey: ['tasks', taskId, 'checklist'],
    queryFn: () => fetchChecklist(taskId),
    enabled: Boolean(taskId),
  });
}

export function useDependencies(taskId: string) {
  return useQuery({
    queryKey: ['tasks', taskId, 'dependencies'],
    queryFn: () => fetchDependencies(taskId),
    enabled: Boolean(taskId),
  });
}

export function useDependencyGraph(taskId: string) {
  return useQuery({
    queryKey: ['tasks', taskId, 'dependency-graph'],
    queryFn: () => fetchDependencyGraph(taskId),
    enabled: Boolean(taskId),
  });
}

export function useTaskReadiness(taskId: string) {
  return useQuery({
    queryKey: ['tasks', taskId, 'readiness'],
    queryFn: () => fetchTaskReadiness(taskId),
    enabled: Boolean(taskId),
  });
}

export function useTaskGitRefs(taskId: string) {
  return useQuery({
    queryKey: ['tasks', taskId, 'git-refs'],
    queryFn: () => fetchTaskGitRefs(taskId),
    enabled: Boolean(taskId),
  });
}

export function useActivity(taskId: string, page = 1) {
  return useQuery({
    queryKey: ['tasks', taskId, 'activity', page],
    queryFn: () => fetchActivity(taskId, page),
    enabled: Boolean(taskId),
  });
}

export function isExecutionEpochConflictError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    code?: unknown;
    response?: { data?: { code?: unknown } };
  };
  return (
    candidate.response?.data?.code === 'EXECUTION_EPOCH_CONFLICT' ||
    candidate.code === 'EXECUTION_EPOCH_CONFLICT'
  );
}

export function useUpdateTaskStatus() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      taskId,
      status,
      expectedExecutionEpoch,
    }: {
      taskId: string;
      status: TaskStatus;
      expectedExecutionEpoch?: number;
    }) => {
      const payload: { status: TaskStatus; expectedExecutionEpoch?: number } = { status };
      if (
        typeof expectedExecutionEpoch === 'number' &&
        Number.isInteger(expectedExecutionEpoch) &&
        expectedExecutionEpoch >= 1
      ) {
        payload.expectedExecutionEpoch = expectedExecutionEpoch;
      }
      return apiClient.patch<Task>(`/tasks/${taskId}/status`, payload).then((r) => r.data);
    },
    onSuccess: (_, { taskId }) => {
      queryClient.invalidateQueries({ queryKey: ['tasks', taskId] });
      queryClient.invalidateQueries({ queryKey: ['tasks', 'project'] });
    },
    onError: (error, { taskId }) => {
      if (isExecutionEpochConflictError(error)) {
        queryClient.invalidateQueries({ queryKey: ['tasks', taskId] });
        queryClient.invalidateQueries({ queryKey: ['tasks', 'project'] });
      }
    },
  });
}

export function useCreateTask() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (
      data: Omit<Task, 'id' | 'createdAt' | 'updatedAt' | 'tags' | 'description' | 'estimateHours' | 'dueDate' | 'actorType'> & { tags?: string[]; description?: string; estimateHours?: number; dueDate?: string; actorType: ActorType },
    ) => apiClient.post<Task>('/tasks', data).then((r) => r.data),
    onSuccess: (task) => {
      queryClient.invalidateQueries({ queryKey: ['tasks', 'project', task.projectId] });
    },
  });
}

export function useToggleChecklistItem() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      taskId,
      itemId,
      checked,
    }: {
      taskId: string;
      itemId: string;
      checked: boolean;
    }) =>
      apiClient
        .patch<ChecklistItem>(`/tasks/${taskId}/checklist/${itemId}`, { checked })
        .then((r) => r.data),
    onSuccess: (_, { taskId }) => {
      queryClient.invalidateQueries({ queryKey: ['tasks', taskId, 'checklist'] });
    },
  });
}
