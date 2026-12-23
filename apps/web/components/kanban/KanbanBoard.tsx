'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext,
  DragEndEvent,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable';
// arrayMove used when reordering within same column (future enhancement)
import { useSession } from 'next-auth/react';
import { KanbanColumn } from './KanbanColumn';
import { KanbanCard } from './KanbanCard';
import { ReviewDoneConfirmDialog } from '@/components/task/ReviewDoneConfirmDialog';
import { isExecutionEpochConflictError, useTasks, useUpdateTaskStatus, type Task } from '@/lib/api/tasks';
import { createKanbanWsClient, type KanbanWsClient } from '@/lib/ws/kanban';
import { Button } from '@/components/ui/button';
import { taskDetailHref } from '@/lib/task-detail-href';
import { Copy } from 'lucide-react';
import { isValidTransition, type TaskStatus } from '@muneral/types';
import { useI18n } from '@/lib/i18n/useI18n';

interface KanbanBoardProps {
  projectId: string;
  wsSlug: string;
  projSlug: string;
}

const KANBAN_STATUSES: TaskStatus[] = [
  'todo',
  'in_progress',
  'review',
  'blocked',
  'done',
  'cancelled',
];

export function KanbanBoard({ projectId, wsSlug, projSlug }: KanbanBoardProps) {
  const { t } = useI18n();
  const { data: session } = useSession();
  const [pollingEnabled, setPollingEnabled] = useState(false);
  const [activeTask, setActiveTask] = useState<Task | null>(null);
  const [pendingReviewDoneTask, setPendingReviewDoneTask] = useState<Task | null>(null);
  const [reviewDoneSubmitting, setReviewDoneSubmitting] = useState(false);
  const lastReviewDoneTaskIdRef = useRef<string | null>(null);
  const reviewDoneSubmittingRef = useRef(false);
  const wsClientRef = useRef<KanbanWsClient | null>(null);

  const { data: tasksResult, refetch } = useTasks(projectId, {});
  const updateStatus = useUpdateTaskStatus();

  const tasks = useMemo(() => tasksResult?.data ?? [], [tasksResult]);
  const getTasksByStatus = useCallback(
    (status: TaskStatus) => tasks.filter((t) => t.status === status),
    [tasks],
  );
  const visibleTasks = useMemo(
    () => KANBAN_STATUSES.flatMap((status) => getTasksByStatus(status)),
    [getTasksByStatus],
  );
  const viewKey = JSON.stringify([
    projectId,
    wsSlug,
    projSlug,
    visibleTasks.map((task) => task.id),
  ]);
  const viewToken = useMemo(() => ({ key: viewKey }), [viewKey]);
  const currentViewTokenRef = useRef<object | null>(viewToken);
  const pendingCopyRef = useRef<{ viewToken: object } | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<{
    viewToken: object;
    status: 'pending' | 'success' | 'failed';
  } | null>(null);

  useLayoutEffect(() => {
    currentViewTokenRef.current = viewToken;
  }, [viewToken]);

  useEffect(() => {
    currentViewTokenRef.current = viewToken;
    return () => {
      if (currentViewTokenRef.current === viewToken) {
        currentViewTokenRef.current = null;
      }
    };
  }, [viewToken]);

  const copyVisibleTaskLinks = useCallback(async () => {
    if (pendingCopyRef.current?.viewToken === viewToken || visibleTasks.length === 0) return;

    const request = { viewToken };
    pendingCopyRef.current = request;
    setCopyFeedback({ viewToken, status: 'pending' });

    try {
      const seen = new Set<string>();
      const urls = visibleTasks.flatMap((task) => {
        if (seen.has(task.id)) return [];
        seen.add(task.id);
        return [new URL(taskDetailHref(wsSlug, projSlug, task.id), window.location.origin).href];
      });
      const clipboard = navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== 'function') {
        throw new Error('Clipboard is unavailable');
      }
      await clipboard.writeText(urls.join('\n'));
      if (currentViewTokenRef.current === viewToken && pendingCopyRef.current === request) {
        setCopyFeedback({ viewToken, status: 'success' });
      }
    } catch {
      if (currentViewTokenRef.current === viewToken && pendingCopyRef.current === request) {
        setCopyFeedback({ viewToken, status: 'failed' });
      }
    } finally {
      if (pendingCopyRef.current === request) {
        pendingCopyRef.current = null;
      }
    }
  }, [projSlug, visibleTasks, viewToken, wsSlug]);

  // Status-change errors belong to one project visit and one move attempt. Clear existing
  // feedback on project changes; individual mutation promises check the scope again because
  // an earlier request can fail after the user has moved to another project.
  const statusScope = useMemo(() => ({ projectId }), [projectId]);
  const [statusError, setStatusError] = useState<{
    attempt: number;
    kind: 'generic' | 'conflict';
  } | null>(null);
  const [renderedStatusScope, setRenderedStatusScope] = useState(statusScope);
  if (renderedStatusScope !== statusScope) {
    setRenderedStatusScope(statusScope);
    setStatusError(null);
    setPendingReviewDoneTask(null);
    setReviewDoneSubmitting(false);
  }
  const currentStatusScopeRef = useRef<object>(statusScope);
  const moveAttemptRef = useRef(0);
  const [currentMoveAttempt, setCurrentMoveAttempt] = useState(0);

  useLayoutEffect(() => {
    currentStatusScopeRef.current = statusScope;
    reviewDoneSubmittingRef.current = false;
  }, [statusScope]);

  const changeStatus = useCallback(
    (taskId: string, status: TaskStatus, expectedExecutionEpoch?: number): Promise<void> => {
      const scope = statusScope;
      const attempt = moveAttemptRef.current + 1;
      moveAttemptRef.current = attempt;
      setCurrentMoveAttempt(attempt);
      setStatusError(null);
      return updateStatus
        .mutateAsync({ taskId, status, expectedExecutionEpoch })
        .then(() => undefined)
        .catch((error: unknown) => {
          const isConflict = isExecutionEpochConflictError(error);
          if (isConflict) {
            void refetch();
          }
          if (currentStatusScopeRef.current === scope && moveAttemptRef.current === attempt) {
            setStatusError({ attempt, kind: isConflict ? 'conflict' : 'generic' });
          }
        });
    },
    [refetch, statusScope, updateStatus],
  );
  const currentStatusError = statusError?.attempt === currentMoveAttempt ? statusError : null;

  const currentCopyFeedback = copyFeedback?.viewToken === viewToken ? copyFeedback : null;
  const copyIsPending = currentCopyFeedback?.status === 'pending';

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 8 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  // WebSocket setup with polling fallback
  const accessToken = (session as Record<string, unknown> | null)?.accessToken;
  useEffect(() => {
    if (typeof accessToken !== 'string' || !projectId) return;

    const apiUrl = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3500';
    const client = createKanbanWsClient({
      apiUrl,
      workspaceId: wsSlug,
      accessToken,
      onEvent: (event) => {
        if (event.type === 'task:moved' || event.type === 'task:updated' || event.type === 'task:created') {
          refetch();
        }
      },
      onFallbackToPolling: () => setPollingEnabled(true),
      onPollingCancelled: () => setPollingEnabled(false),
    });

    client.connect();
    wsClientRef.current = client;

    return () => {
      client.disconnect();
      wsClientRef.current = null;
    };
  }, [accessToken, projectId, wsSlug, refetch]);

  // Polling fallback when WS is disconnected
  useEffect(() => {
    if (!pollingEnabled) return;
    const timer = setInterval(() => {
      refetch();
    }, 10_000);
    return () => clearInterval(timer);
  }, [pollingEnabled, refetch]);

  const requestStatusChange = useCallback(
    (taskId: string, newStatus: TaskStatus) => {
      const task = tasks.find((item) => item.id === taskId);
      if (task && task.status === 'review' && newStatus === 'done') {
        lastReviewDoneTaskIdRef.current = task.id;
        // Snapshot the task version shown when the dialog opens so confirmation is bound to it.
        setPendingReviewDoneTask({ ...task });
        return;
      }
      changeStatus(taskId, newStatus);
    },
    [tasks, changeStatus],
  );

  const handleDragStart = useCallback(
    (event: { active: { id: string | number } }) => {
      const task = tasks.find((t) => t.id === String(event.active.id));
      setActiveTask(task ?? null);
    },
    [tasks],
  );

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      setActiveTask(null);
      const { active, over } = event;
      if (!over) return;

      const taskId = String(active.id);
      const overId = String(over.id);

      const task = tasks.find((t) => t.id === taskId);
      if (!task) return;

      // Dropped on a column (status id)
      if (KANBAN_STATUSES.includes(overId as TaskStatus)) {
        const newStatus = overId as TaskStatus;
        if (task.status !== newStatus && isValidTransition(task.status, newStatus)) {
          requestStatusChange(taskId, newStatus);
        }
        return;
      }

      // Dropped on another card — move within or across columns
      const overTask = tasks.find((t) => t.id === overId);
      if (
        overTask &&
        overTask.status !== task.status &&
        isValidTransition(task.status, overTask.status)
      ) {
        requestStatusChange(taskId, overTask.status);
      }
    },
    [tasks, requestStatusChange],
  );

  return (
    <div className="relative">
      {pollingEnabled && (
        <div className="mb-2 flex items-center gap-2 rounded-md bg-amber-50 px-3 py-1.5 text-xs text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
          <span className="h-2 w-2 rounded-full bg-amber-500 animate-pulse" />
          {t('Live updates paused — polling every 10s')}
        </div>
      )}

      <div className="mb-3 flex flex-wrap items-center gap-3" role="group" aria-label={t('Task list actions')}>
        <Button
          type="button"
          onClick={copyVisibleTaskLinks}
          disabled={visibleTasks.length === 0 || copyIsPending}
          aria-describedby="copy-visible-task-links-help"
        >
          <Copy className="h-4 w-4" aria-hidden="true" />
          {copyIsPending ? t('Copying task links…') : t('Copy visible task links')}
        </Button>
        <p id="copy-visible-task-links-help" className="text-sm text-muted-foreground">
          {visibleTasks.length === 0
            ? t('There are no visible task cards to copy.')
            : t('Copies links for the task cards currently shown on this board.')}
        </p>
        {currentCopyFeedback?.status === 'pending' && (
          <p role="status" className="basis-full text-sm text-muted-foreground">
            {t('Copying task links…')}
          </p>
        )}
        {currentCopyFeedback?.status === 'success' && (
          <p role="status" className="basis-full text-sm text-green-700 dark:text-green-400">
            {t('Task links copied.')}
          </p>
        )}
        {currentCopyFeedback?.status === 'failed' && (
          <p role="alert" className="basis-full text-sm text-destructive">
            {t('Could not copy task links. Try again or copy a task link manually.')}
          </p>
        )}
      </div>

      {currentStatusError && (
        <p role="alert" className="mb-3 text-sm text-destructive">
          {currentStatusError.kind === 'conflict'
            ? t(
                'This work item changed while the dialog was open. The list has been reloaded — review the updated item before approving.',
              )
            : t('Could not change the task status. Try again.')}
        </p>
      )}

      <DndContext
        sensors={sensors}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={() => setActiveTask(null)}
      >
        <div
          role="region"
          aria-label={t('Kanban board columns')}
          tabIndex={0}
          className="mn-scroll-region flex gap-4 overflow-x-auto pb-4"
        >
          {KANBAN_STATUSES.map((status) => (
            <KanbanColumn
              key={status}
              status={status}
              tasks={getTasksByStatus(status)}
              wsSlug={wsSlug}
              projSlug={projSlug}
              activeDragStatus={activeTask?.status ?? null}
              onMoveStatus={requestStatusChange}
            />
          ))}
        </div>

        <DragOverlay>
          {activeTask ? (
            <div className="rotate-2">
              <KanbanCard task={activeTask} wsSlug={wsSlug} projSlug={projSlug} />
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>

      <ReviewDoneConfirmDialog
        open={pendingReviewDoneTask !== null}
        taskId={pendingReviewDoneTask?.id ?? ''}
        taskTitle={pendingReviewDoneTask?.title ?? ''}
        executionEpoch={pendingReviewDoneTask?.executionEpoch ?? null}
        pending={reviewDoneSubmitting || updateStatus.isPending}
        getReturnFocusTarget={() => {
          const targetId = pendingReviewDoneTask?.id ?? lastReviewDoneTaskIdRef.current;
          if (!targetId) return null;
          const triggers = document.querySelectorAll<HTMLElement>('[data-task-move-trigger]');
          for (const el of triggers) {
            if (el.getAttribute('data-task-move-trigger') === targetId) {
              return el;
            }
          }
          return null;
        }}
        onCancel={() => {
          if (!reviewDoneSubmittingRef.current && !updateStatus.isPending) {
            setPendingReviewDoneTask(null);
          }
        }}
        onConfirm={() => {
          if (
            !pendingReviewDoneTask ||
            reviewDoneSubmittingRef.current ||
            updateStatus.isPending
          ) {
            return;
          }
          reviewDoneSubmittingRef.current = true;
          setReviewDoneSubmitting(true);
          const targetId = pendingReviewDoneTask.id;
          const expectedEpoch =
            typeof pendingReviewDoneTask.executionEpoch === 'number' &&
            Number.isInteger(pendingReviewDoneTask.executionEpoch) &&
            pendingReviewDoneTask.executionEpoch >= 1
              ? pendingReviewDoneTask.executionEpoch
              : undefined;
          const scope = statusScope;
          void changeStatus(targetId, 'done', expectedEpoch).finally(() => {
            if (currentStatusScopeRef.current === scope) {
              reviewDoneSubmittingRef.current = false;
              setReviewDoneSubmitting(false);
              setPendingReviewDoneTask(null);
            }
          });
        }}
      />
    </div>
  );
}
