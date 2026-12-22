'use client';

import { useDroppable } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { Check, Lock, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { KanbanCard } from './KanbanCard';
import type { Task } from '@/lib/api/tasks';
import { isValidTransition, type TaskStatus } from '@muneral/types';
import { useI18n } from '@/lib/i18n/useI18n';
import type { MessageKey } from '@/lib/i18n/messages';

interface KanbanColumnProps {
  status: TaskStatus;
  tasks: Task[];
  wsSlug: string;
  projSlug: string;
  activeDragStatus?: TaskStatus | null;
  onMoveStatus?: (taskId: string, newStatus: TaskStatus) => void;
}

const COLUMN_CONFIG: Record<TaskStatus, { label: MessageKey; color: string; bg: string; stripe?: string }> = {
  todo: {
    label: 'To Do',
    color: 'text-[var(--arcanada-status-inactive-fg)]',
    bg: 'bg-[var(--arcanada-status-inactive-bg)]',
  },
  in_progress: {
    label: 'In Progress',
    color: 'text-[var(--arcanada-status-info-fg)]',
    bg: 'bg-[var(--arcanada-status-info-bg)]',
  },
  review: {
    label: 'Review',
    color: 'text-[var(--arcanada-status-warning-fg)]',
    bg: 'bg-[var(--arcanada-status-warning-bg)]',
  },
  blocked: {
    label: 'Blocked',
    color: 'text-[var(--arcanada-status-inactive-fg)]',
    bg: 'bg-[var(--arcanada-status-inactive-bg)]',
    stripe: 'border-t-2 border-dashed border-[var(--arcanada-border-strong)]',
  },
  done: {
    label: 'Done',
    color: 'text-[var(--arcanada-status-success-fg)]',
    bg: 'bg-[var(--arcanada-status-success-bg)]',
  },
  cancelled: {
    label: 'Cancelled',
    color: 'text-[var(--arcanada-status-inactive-fg)]',
    bg: 'bg-[var(--arcanada-status-inactive-bg)]',
  },
  // MUN-0043: archived cards have left the board, so `archived` is absent from
  // KANBAN_STATUSES and no column is rendered for it. The entry exists because
  // the config is total over TaskStatus — a card that reaches this component
  // by any other route still gets a label instead of an undefined config.
  archived: {
    label: 'Archived',
    color: 'text-[var(--arcanada-status-inactive-fg)]',
    bg: 'bg-[var(--arcanada-status-inactive-bg)]',
  },
};

export function KanbanColumn({
  status,
  tasks,
  wsSlug,
  projSlug,
  activeDragStatus = null,
  onMoveStatus,
}: KanbanColumnProps) {
  const { t, dateLocale } = useI18n();
  const { setNodeRef, isOver } = useDroppable({ id: status });
  const config = COLUMN_CONFIG[status];
  const taskIds = tasks.map((item) => item.id);

  const dndState =
    activeDragStatus && activeDragStatus !== status
      ? isValidTransition(activeDragStatus, status)
        ? 'valid'
        : 'invalid'
      : undefined;

  return (
    <div
      data-status={status}
      data-dnd-state={dndState}
      className={cn(
        'mn-kanban-col flex flex-col rounded-xl p-3 min-w-[280px] w-72 border border-transparent transition-colors',
        config.bg,
        config.stripe,
        dndState === 'valid' &&
          'border-[3px] border-solid border-[var(--arcanada-action-primary)]',
        dndState === 'invalid' &&
          'border-2 border-dotted border-[var(--arcanada-border-strong)]',
      )}
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className={cn('flex items-center gap-1.5 text-sm font-semibold', config.color)}>
          {status === 'blocked' && <Lock className="h-3.5 w-3.5" aria-hidden="true" />}
          {t(config.label)}
        </h3>
        <span className="mn-tabular rounded-full bg-card px-2 py-0.5 text-xs font-medium text-muted-foreground shadow-sm">
          {new Intl.NumberFormat(dateLocale).format(tasks.length)}
        </span>
      </div>

      {dndState === 'valid' && (
        <p className="mb-2 inline-flex items-center gap-1 text-xs font-medium text-[var(--arcanada-action-primary)]">
          <Check className="h-3.5 w-3.5" aria-hidden="true" />
          {t('Valid drop target')}
        </p>
      )}
      {dndState === 'invalid' && (
        <p className="mb-2 inline-flex items-center gap-1 text-xs font-medium text-[var(--arcanada-status-inactive-fg)]">
          <X className="h-3.5 w-3.5" aria-hidden="true" />
          {t('Transition not allowed')}
        </p>
      )}

      <SortableContext items={taskIds} strategy={verticalListSortingStrategy}>
        <div
          ref={setNodeRef}
          className={cn(
            'flex flex-col gap-2 min-h-[200px] rounded-lg transition-colors',
            isOver &&
              dndState !== 'invalid' &&
              'bg-[var(--arcanada-state-selected)] border-2 border-dashed border-[var(--arcanada-action-primary)]',
          )}
        >
          {tasks.map((task) => (
            <KanbanCard
              key={task.id}
              task={task}
              wsSlug={wsSlug}
              projSlug={projSlug}
              onMoveStatus={onMoveStatus}
            />
          ))}
        </div>
      </SortableContext>
    </div>
  );
}
