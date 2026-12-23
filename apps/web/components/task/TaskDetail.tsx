'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Bot, User, AlertCircle, Calendar, Copy, Lock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { TaskChecklist } from './TaskChecklist';
import { TaskDependencies } from './TaskDependencies';
import { TaskReadiness } from './TaskReadiness';
import { AuditLog } from './AuditLog';
import { TaskGitRefs } from './TaskGitRefs';
import { ReviewDoneConfirmDialog } from './ReviewDoneConfirmDialog';
import { isExecutionEpochConflictError, useTask, useUpdateTaskStatus, type Task } from '@/lib/api/tasks';
import { TASK_STATUSES, TASK_TRANSITIONS, type TaskStatus } from '@muneral/types';
import { getTaskStatusLabel, TASK_STATUS_LABELS } from '@/lib/task-status-labels';
import { cn } from '@/lib/utils';
import { useI18n } from '@/lib/i18n/useI18n';

interface TaskDetailProps {
  task: Task;
  onReloadCurrentTask?: () => void;
}

// MUN-0043: typed Record<TaskStatus, ...> so a status added to the union fails the
// build at this literal instead of at the indexing site below. Before rev 3 this was
// an untyped object literal and adding `archived` broke `statusConfig[task.status]`.
const statusConfig: Record<
  TaskStatus,
  { variant: 'secondary' | 'info' | 'warning' | 'destructive' | 'success' | 'outline' | 'inactive' }
> = {
  todo: { variant: 'inactive' },
  in_progress: { variant: 'info' },
  review: { variant: 'warning' },
  blocked: { variant: 'inactive' },
  done: { variant: 'success' },
  cancelled: { variant: 'inactive' },
  // archived is terminal and distinct from done (status map rev 3): it is rendered,
  // never dropped, and never styled as a success.
  archived: { variant: 'inactive' },
};

const priorityConfig = {
  critical: { label: 'Critical' as const, variant: 'destructive' as const },
  high: { label: 'High' as const, variant: 'warning' as const },
  medium: { label: 'Medium' as const, variant: 'info' as const },
  low: { label: 'Low' as const, variant: 'secondary' as const },
};

function formatDueDate(value: string, dateLocale: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return value;
    return date.toLocaleDateString(dateLocale, { timeZone: 'UTC' });
  }

  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? value : new Date(timestamp).toLocaleDateString(dateLocale);
}

function isTaskStatus(value: string): value is TaskStatus {
  return TASK_STATUSES.some((status) => status === value);
}

export function TaskDetail({ task, onReloadCurrentTask }: TaskDetailProps) {
  const { t, dateLocale } = useI18n();
  const pConfig = priorityConfig[task.priority];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{task.title}</h1>
        {task.parentId && (
          <ParentTaskReference key={`${task.id}:${task.parentId}`} parentId={task.parentId} />
        )}
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <TaskStatusAction
            key={`${task.id}:${task.status}:${task.updatedAt}`}
            task={task}
            onReloadCurrentTask={onReloadCurrentTask}
          />
          <Badge variant={pConfig.variant}>{t(pConfig.label)}</Badge>

          {task.actorType === 'agent' ? (
            <span className="flex items-center gap-1 text-sm text-muted-foreground">
              <Bot className="h-4 w-4" />
              {t('Agent task')}
            </span>
          ) : task.actorType === 'human' ? (
            <span className="flex items-center gap-1 text-sm text-muted-foreground">
              <User className="h-4 w-4" />
              {t('Human task')}
            </span>
          ) : <span className="text-sm text-muted-foreground">{t('Actor not specified')}</span>}

          {task.dueDate && (
            <span className="flex items-center gap-1 text-sm text-muted-foreground">
              <Calendar className="h-4 w-4" />
              {t('Due {date}', { date: formatDueDate(task.dueDate, dateLocale) })}
            </span>
          )}
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">{t('Task ID')}</span>
        <code className="break-all font-mono text-xs">{task.id}</code>
        <CopyTaskId key={task.id} taskId={task.id} target="current task" />
      </div>

      {/* Description */}
      {task.description && <TaskDescription key={task.id} description={task.description} />}

      {/* Tags */}
      {task.tags && task.tags.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {task.tags.map((tag) => (
            <Badge key={tag} variant="outline" className="text-xs">
              {tag}
            </Badge>
          ))}
        </div>
      )}

      {/* Metadata grid */}
      <div className="grid grid-cols-2 gap-4 rounded-lg border p-4 text-sm">
        <div>
          <p className="text-xs text-muted-foreground">{t('Created')}</p>
          <p>{new Date(task.createdAt).toLocaleString(dateLocale)}</p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">{t('Updated')}</p>
          <p>{new Date(task.updatedAt).toLocaleString(dateLocale)}</p>
        </div>
        {task.estimateHours !== undefined && task.estimateHours !== null && (
          <div>
            <p className="text-xs text-muted-foreground">{t('Estimate')}</p>
            <p>{t('{count}h', { count: task.estimateHours })}</p>
          </div>
        )}
      </div>

      {/* Checklist */}
      <TaskChecklist taskId={task.id} />

      {/* Dependencies */}
      <TaskReadiness taskId={task.id} />
      <TaskDependencies taskId={task.id} />

      {/* Git refs are scoped to the task and loaded through the read API. */}
      <TaskGitRefs taskId={task.id} />

      {/* Audit log */}
      <AuditLog taskId={task.id} />
    </div>
  );
}

function TaskDescription({ description }: { description: string }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(true);
  const descriptionId = useId();

  return (
    <section className="rounded-lg border p-4">
      <h3 className="mb-2">
        <button
          type="button"
          className="text-sm font-medium"
          aria-expanded={expanded}
          aria-controls={descriptionId}
          onClick={() => setExpanded((current) => !current)}
        >
          {t('Description')}
        </button>
      </h3>
      <div id={descriptionId} hidden={!expanded}>
        <div className="max-w-none text-sm text-muted-foreground">
          <p className="whitespace-pre-wrap">{description}</p>
        </div>
      </div>
    </section>
  );
}

function ParentTaskReference({ parentId }: { parentId: string }) {
  const { t, dateLocale } = useI18n();
  const parentTaskQuery = useTask(parentId);
  const parentTaskCandidate =
    parentTaskQuery.isSuccess &&
    parentTaskQuery.fetchStatus === 'idle' &&
    parentTaskQuery.data.id === parentId
      ? parentTaskQuery.data
      : undefined;
  const parentStatus = parentTaskCandidate
    ? getTaskStatusLabel(parentTaskCandidate.status)
    : undefined;
  const parentTask = parentStatus !== undefined ? parentTaskCandidate : undefined;
  const parentTitle = parentTask?.title ?? null;
  const parentPriority = parentTask ? priorityConfig[parentTask.priority] : undefined;
  const parentDueDate = parentTask?.dueDate;

  return (
    <div className="mt-1">
      <p className="flex flex-wrap items-center gap-1 text-sm text-muted-foreground">
        {t('Parent task:')}{' '}
        {parentTitle !== null ? (
          <span>{parentTitle}</span>
        ) : (
          <span className="font-mono">{parentId}</span>
        )}
        <CopyTaskId taskId={parentId} target="parent task" />
      </p>
      {parentStatus !== undefined && (
        <p className="mt-1 text-xs text-muted-foreground">{t('Parent status: {status}', { status: t(parentStatus) })}</p>
      )}
      {typeof parentDueDate === 'string' && parentDueDate.length > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">{t('Parent due date: {date}', { date: formatDueDate(parentDueDate, dateLocale) })}</p>
      )}
      {parentPriority !== undefined && (
        <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
          <span>{t('Parent priority:')}{' '}</span>
          <Badge variant={parentPriority.variant}>{t(parentPriority.label)}</Badge>
        </div>
      )}
    </div>
  );
}

function CopyTaskId({ taskId, target }: { taskId: string; target: 'current task' | 'parent task' }) {
  const { t } = useI18n();
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [isCopying, setIsCopying] = useState(false);
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const copyTaskId = async () => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setCopyState('idle');
    setIsCopying(true);

    try {
      await navigator.clipboard.writeText(taskId);
      if (mountedRef.current) setCopyState('copied');
    } catch {
      if (mountedRef.current) setCopyState('failed');
    } finally {
      if (mountedRef.current) {
        pendingRef.current = false;
        setIsCopying(false);
      }
    }
  };

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-7 w-7 shrink-0"
        onClick={copyTaskId}
        disabled={isCopying}
        aria-label={target === 'parent task'
          ? t('Copy parent task ID {id}', { id: taskId })
          : t('Copy current task ID {id}', { id: taskId })}
      >
        <Copy className="h-3 w-3" />
      </Button>
      {copyState === 'copied' && (
        <span role="status" className="text-xs text-green-700 dark:text-green-400">
          {target === 'parent task' ? t('Parent task ID copied.') : t('Task ID copied.')}
        </span>
      )}
      {copyState === 'failed' && (
        <span role="alert" className="text-xs text-destructive">
          {target === 'parent task'
            ? t('Could not copy parent task ID. Try copying it manually.')
            : t('Could not copy task ID. Try copying it manually.')}
        </span>
      )}
    </>
  );
}

function TaskStatusAction({ task, onReloadCurrentTask }: TaskDetailProps) {
  const { t } = useI18n();
  const [confirmedStatus, setConfirmedStatus] = useState<TaskStatus | null>(null);
  const [isPending, setIsPending] = useState(false);
  const [errorKind, setErrorKind] = useState<'generic' | 'conflict' | null>(null);
  const [confirmReviewDoneOpen, setConfirmReviewDoneOpen] = useState(false);
  const [confirmReviewDoneEpoch, setConfirmReviewDoneEpoch] = useState<number | null>(null);
  const statusSelectRef = useRef<HTMLSelectElement | null>(null);
  const pendingRef = useRef(false);
  const currentVisitRef = useRef(true);
  const statusMutation = useUpdateTaskStatus();
  const currentStatus = confirmedStatus ?? task.status;
  const currentStatusConfig = statusConfig[currentStatus];
  const allowedTargets = TASK_TRANSITIONS[currentStatus];

  useEffect(() => {
    currentVisitRef.current = true;
    return () => {
      currentVisitRef.current = false;
    };
  }, []);

  const updateTaskStatus = (nextStatus: string, expectedExecutionEpoch?: number) => {
    if (!isTaskStatus(nextStatus) || !allowedTargets.includes(nextStatus) || pendingRef.current) {
      return;
    }

    pendingRef.current = true;
    setIsPending(true);
    setErrorKind(null);
    statusMutation.mutate(
      { taskId: task.id, status: nextStatus, expectedExecutionEpoch },
      {
        onSuccess: (updatedTask) => {
          if (!currentVisitRef.current) return;
          const responseStatusIsKnown = TASK_STATUSES.some(
            (status) => status === updatedTask.status,
          );
          if (
            updatedTask.id !== task.id ||
            !responseStatusIsKnown ||
            updatedTask.status !== nextStatus
          ) {
            setErrorKind('generic');
            return;
          }
          setConfirmedStatus(updatedTask.status);
        },
        onError: (error: unknown) => {
          if (!currentVisitRef.current) return;
          if (isExecutionEpochConflictError(error)) {
            setErrorKind('conflict');
            return;
          }
          setErrorKind('generic');
        },
        onSettled: () => {
          pendingRef.current = false;
          if (currentVisitRef.current) {
            setIsPending(false);
            setConfirmReviewDoneOpen(false);
          }
        },
      },
    );
  };

  return (
    <>
      <Badge variant={currentStatusConfig.variant} className="gap-1">
        {currentStatus === 'blocked' && <Lock className="h-3 w-3" aria-hidden="true" />}
        {t(TASK_STATUS_LABELS[currentStatus])}
      </Badge>
      {allowedTargets.length > 0 ? (
        <div className="flex items-center gap-2">
          <label htmlFor={`task-status-${task.id}`} className="text-sm text-muted-foreground">
            {t('Change task status')}
          </label>
          <select
            ref={statusSelectRef}
            id={`task-status-${task.id}`}
            value={currentStatus}
            disabled={isPending}
            onChange={(event) => {
              const nextValue = event.currentTarget.value;
              if (currentStatus === 'review' && nextValue === 'done') {
                setConfirmReviewDoneEpoch(task.executionEpoch ?? null);
                setConfirmReviewDoneOpen(true);
                return;
              }
              updateTaskStatus(nextValue);
            }}
            className="h-9 rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          >
            <option value={currentStatus}>{t('Current: {status}', { status: t(TASK_STATUS_LABELS[currentStatus]) })}</option>
            {allowedTargets.map((status) => (
              <option key={status} value={status}>
                {t(TASK_STATUS_LABELS[status])}
              </option>
            ))}
          </select>
          {isPending && (
            <span aria-live="polite" className="text-sm text-muted-foreground">
              {t('Updating status…')}
            </span>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{t('No status changes are available.')}</p>
      )}
      {errorKind !== null && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">
            {errorKind === 'conflict'
              ? t(
                  'This work item changed while the dialog was open. Reload and review the updated item before approving.',
                )
              : t(
                  'Could not update status. Reload the task to confirm its current status before trying again.',
                )}
          </p>
          {onReloadCurrentTask && (
            <Button
              type="button"
              variant="ghost"
              className="min-h-[44px]"
              onClick={onReloadCurrentTask}
            >
              {t('Reload task')}
            </Button>
          )}
        </div>
      )}
      <ReviewDoneConfirmDialog
        open={confirmReviewDoneOpen}
        taskId={task.id}
        taskTitle={task.title}
        executionEpoch={confirmReviewDoneEpoch}
        pending={isPending}
        getReturnFocusTarget={() => statusSelectRef.current}
        onCancel={() => {
          if (!pendingRef.current) {
            setConfirmReviewDoneOpen(false);
          }
        }}
        onConfirm={() => {
          if (!pendingRef.current) {
            const expectedEpoch =
              typeof confirmReviewDoneEpoch === 'number' &&
              Number.isInteger(confirmReviewDoneEpoch) &&
              confirmReviewDoneEpoch >= 1
                ? confirmReviewDoneEpoch
                : undefined;
            updateTaskStatus('done', expectedEpoch);
          }
        }}
      />
    </>
  );
}
