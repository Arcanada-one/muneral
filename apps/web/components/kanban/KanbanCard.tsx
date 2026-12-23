'use client';

import { useState } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical, Bot, User, Lock, MoreVertical } from 'lucide-react';
import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { taskDetailHref } from '@/lib/task-detail-href';
import type { Task } from '@/lib/api/tasks';
import { TASK_TRANSITIONS, type TaskStatus } from '@muneral/types';
import { TASK_STATUS_LABELS } from '@/lib/task-status-labels';
import { useI18n } from '@/lib/i18n/useI18n';

interface KanbanCardProps {
  task: Task;
  wsSlug: string;
  projSlug: string;
  onMoveStatus?: (taskId: string, newStatus: TaskStatus) => void;
}

const priorityConfig = {
  critical: { label: 'Critical' as const, variant: 'destructive' as const },
  high: { label: 'High' as const, variant: 'warning' as const },
  medium: { label: 'Medium' as const, variant: 'info' as const },
  low: { label: 'Low' as const, variant: 'secondary' as const },
};

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  );
}

export function KanbanCard({ task, wsSlug, projSlug, onMoveStatus }: KanbanCardProps) {
  const { t, dateLocale } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);

  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: task.id });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  const pConfig = priorityConfig[task.priority];
  const allowedTargets = TASK_TRANSITIONS[task.status] ?? [];

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-dragging={isDragging ? 'true' : undefined}
      onKeyDown={(event) => {
        if (
          (event.key === 'm' || event.key === 'M') &&
          !event.repeat &&
          !menuOpen &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          !isDragging &&
          onMoveStatus &&
          allowedTargets.length > 0 &&
          !isEditableTarget(event.target)
        ) {
          event.preventDefault();
          setMenuOpen((prev) => !prev);
        }
      }}
      className={cn(
        'mn-card mn-kanban-card group relative rounded-lg border bg-card p-3 shadow-sm hover:shadow-md transition-shadow',
        isDragging && 'border-2 border-dashed border-[var(--arcanada-border-strong)] ring-2 ring-ring',
      )}
    >
      {/* Keyboard-accessible drag handle */}
      <button
        type="button"
        {...attributes}
        {...listeners}
        className="absolute left-1 top-3 flex h-7 w-6 items-center justify-center rounded cursor-grab touch-none text-muted-foreground hover:text-foreground focus-visible:text-foreground"
        aria-label={t('Drag task')}
      >
        <GripVertical className="h-4 w-4" aria-hidden="true" />
      </button>

      <div className="pl-6 pr-10">
        <Link
          href={taskDetailHref(wsSlug, projSlug, task.id)}
          className="text-sm font-medium leading-tight hover:underline line-clamp-2"
        >
          {task.title}
        </Link>

        <div className="mt-2 flex items-center gap-2 flex-wrap">
          <Badge variant={pConfig.variant} className="text-xs">
            {t(pConfig.label)}
          </Badge>

          {task.actorType === 'agent' ? (
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              <Bot className="h-3 w-3" aria-hidden="true" />
              {t('Agent')}
            </span>
          ) : task.actorType === 'human' ? (
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              <User className="h-3 w-3" aria-hidden="true" />
              {t('Human')}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">{t('Actor not specified')}</span>
          )}

          {task.status === 'blocked' && (
            <Badge variant="inactive" className="gap-1 text-xs">
              <Lock className="h-3 w-3" aria-hidden="true" />
              {t('Blocked')}
            </Badge>
          )}
        </div>

        {task.dueDate && (
          <p className="mt-1 text-xs text-muted-foreground">
            {t('Due {date}', {
              date: Number.isNaN(Date.parse(task.dueDate))
                ? task.dueDate
                : new Date(task.dueDate).toLocaleDateString(dateLocale),
            })}
          </p>
        )}
      </div>

      {/* WCAG 2.2 SC 2.5.7 non-drag status move control (portaled Radix DropdownMenu, >= 44x44px touch targets) */}
      {onMoveStatus && allowedTargets.length > 0 && (
        <div className="absolute right-1 top-1">
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-task-move-trigger={task.id}
                aria-label={t('Move {title} to another status', { title: task.title })}
                title={t('Move status')}
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <MoreVertical className="h-4 w-4" aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" aria-label={t('Move status')} className="mn-panel w-52">
              {allowedTargets.map((targetStatus) => (
                <DropdownMenuItem
                  key={targetStatus}
                  onSelect={() => onMoveStatus(task.id, targetStatus)}
                  className="min-h-[44px] cursor-pointer"
                >
                  {t('Move to {status}', { status: t(TASK_STATUS_LABELS[targetStatus]) })}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </div>
  );
}
