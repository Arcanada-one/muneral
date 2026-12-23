import { z } from 'zod';
import { TASK_STATUSES, type TaskStatus } from '@muneral/types';

// Persisted UUIDs use the hyphenated hex form, including IDs without RFC variant bits.
const persistedUuid = {
  abort: false,
  pattern: /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i,
} satisfies Pick<z.core.$ZodUUIDDef, 'abort' | 'pattern'>;
const id = z.uuid(persistedUuid);
const timestamp = z.iso.datetime({ offset: true });
const task = z.object({
  id, projectId: id, title: z.string(), status: z.custom<TaskStatus>((value) => TASK_STATUSES.includes(value as TaskStatus)),
  priority: z.enum(['critical', 'high', 'medium', 'low']), actorType: z.enum(['human', 'agent']).nullable(),
  createdAt: timestamp, updatedAt: timestamp,
  description: z.string().nullable().optional(), tags: z.array(z.string()).optional(),
  estimateHours: z.union([z.number().finite(), z.string().regex(/^-?\d+(?:\.\d+)?$/)]).nullable().optional(), dueDate: z.string().nullable().optional(),
  parentId: id.nullable().optional(),
  revision: z.number().int().nonnegative().optional(),
  executionEpoch: z.number().int().nonnegative().optional(),
});
const workspace = z.object({ id, slug: z.string().min(1), name: z.string(), createdAt: timestamp,
  description: z.string().nullable().optional(), memberCount: z.number().int().nonnegative().optional() });
const project = z.object({ id, workspaceId: id, slug: z.string().min(1), name: z.string(), createdAt: timestamp,
  repoUrl: z.string().nullable().optional(),
  description: z.string().nullable().optional(), status: z.enum(['active', 'archived']).optional(),
  taskCount: z.number().int().nonnegative().optional() });
const checklist = z.object({ id, taskId: id, text: z.string(), checked: z.boolean(),
  position: z.number().int().nullable() });
const activity = z.object({ id, taskId: id, actorId: id, actorType: z.enum(['human', 'agent']),
  actorName: z.string().optional(), action: z.string(), createdAt: timestamp,
  payload: z.record(z.string(), z.unknown()).nullable().optional() });
const dependency = z.object({ id, fromTaskId: id, toTaskId: id, type: z.string() });
const dependencyGraphEntry = z.object({
  id,
  type: z.string(),
  direction: z.enum(['incoming', 'outgoing']),
  fromTaskId: id,
  toTaskId: id,
  otherTaskId: id,
  otherTaskTitle: z.string().nullable(),
  otherTaskTitleWithheld: z.literal(true).optional(),
  otherTaskStatus: z.string(),
});
const taskGitRef = z.object({
  id,
  taskId: id,
  type: z.enum(['repo', 'branch', 'commit']),
  url: z.string().min(1),
  ref: z.string().nullable(),
  createdAt: timestamp,
});

function read<S extends z.ZodType>(schema: S, value: unknown, label: string): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`${label} response is unavailable: invalid response shape`);
  return parsed.data;
}
export const readTask = (value: unknown) => read(task, value, 'Task');
export const readWorkspaces = (value: unknown) => read(z.array(workspace), value, 'Workspaces');
export const readProjects = (value: unknown) => read(z.array(project), value, 'Projects');
export const readDependencies = (value: unknown) => read(z.array(dependency), value, 'Dependencies');
export const readDependencyGraph = (value: unknown) => read(z.array(dependencyGraphEntry), value, 'Dependencies');
export function readTaskReadiness(value: unknown) {
  return read(z.object({
    taskId: id,
    dependencyCount: z.number().int().nonnegative(),
    blockedBy: z.array(dependencyGraphEntry),
    ready: z.boolean(),
  }), value, 'Task readiness');
}
export const readTaskGitRefs = (value: unknown) => read(z.array(taskGitRef), value, 'Git references');
export function readChecklist(value: unknown) {
  return read(z.array(checklist), value, 'Checklist').map(({ text, position, ...item }) =>
    ({ ...item, label: text, order: position }));
}
export function readTaskPage(value: unknown) {
  const page = read(z.object({ items: z.array(task), total: z.number().int().nonnegative(),
    limit: z.number().int().min(1).max(200), offset: z.number().int().nonnegative() }), value, 'Tasks');
  if (page.offset % page.limit !== 0 || page.items.length > page.limit || page.items.length > page.total)
    throw new Error('Tasks response is unavailable: invalid pagination');
  return { data: page.items, total: page.total, limit: page.limit, page: page.offset / page.limit + 1 };
}
/** Equals apps/api QueryTaskActivityDto TASK_ACTIVITY_MAX_LIMIT (@Max). */
export const TASK_ACTIVITY_MAX_LIMIT = 500;

export function readActivity(value: unknown) {
  // Cap equals server TASK_ACTIVITY_MAX_LIMIT; web page default remains 20.
  return read(z.object({ data: z.array(activity).max(TASK_ACTIVITY_MAX_LIMIT), total: z.number().int().nonnegative(),
    page: z.number().int().positive(), limit: z.number().int().positive().max(TASK_ACTIVITY_MAX_LIMIT) }), value, 'Activity');
}
export function uniqueSlug<T extends { slug: string }>(rows: T[], slug: string, label: string): T {
  const matches = rows.filter(row => row.slug === slug);
  if (matches.length !== 1) throw new Error(`${label} is unavailable`);
  return matches[0];
}
