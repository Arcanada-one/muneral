import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '@/lib/api/tasks';
import { KanbanBoard } from './KanbanBoard';

const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }));
const dnd = vi.hoisted(() => ({
  onDragStart: null as null | ((event: unknown) => void),
  onDragEnd: null as null | ((event: unknown) => void),
  onDragCancel: null as null | (() => void),
}));

vi.mock('@/lib/api/client', () => ({ default: api }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: null }) }));
vi.mock('@/lib/ws/kanban', () => ({
  createKanbanWsClient: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
}));
vi.mock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    DndContext: ({
      children,
      onDragStart,
      onDragEnd,
      onDragCancel,
    }: {
      children: React.ReactNode;
      onDragStart?: (event: unknown) => void;
      onDragEnd?: (event: unknown) => void;
      onDragCancel?: () => void;
    }) => {
      dnd.onDragStart = onDragStart ?? null;
      dnd.onDragEnd = onDragEnd ?? null;
      dnd.onDragCancel = onDragCancel ?? null;
      return <>{children}</>;
    },
  };
});

const projectId = '11111111-1111-4111-8111-111111111111';
const todoTask: Task = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  title: 'Ship keyboard move menu',
  status: 'todo',
  priority: 'high',
  projectId,
  actorType: 'agent',
  createdAt: '2026-12-22T00:00:00.000Z',
  updatedAt: '2026-12-22T00:00:00.000Z',
};
const blockedTask: Task = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  title: 'Waiting on Vault credentials',
  status: 'blocked',
  priority: 'medium',
  projectId,
  actorType: 'human',
  createdAt: '2026-12-22T00:00:00.000Z',
  updatedAt: '2026-12-22T00:00:00.000Z',
};

function renderBoard() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <KanbanBoard projectId={projectId} wsSlug="arcanada" projSlug="munera" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  dnd.onDragStart = null;
  dnd.onDragEnd = null;
  dnd.onDragCancel = null;
  api.get.mockReset().mockResolvedValue({
    data: { items: [todoTask, blockedTask], total: 2, limit: 50, offset: 0 },
  });
  api.patch.mockReset().mockResolvedValue({ data: { ...todoTask, status: 'in_progress' } });
});

afterEach(() => {
  cleanup();
});

describe('KanbanBoard Wave 2 a11y, blocked lane, cancel and transition guards (MUN-0006 D-02/D-03/D-04)', () => {
  it('renders the 5th Blocked lane with inactive styling (never destructive red) and a keyboard-focusable scroll region', async () => {
    renderBoard();
    expect(await screen.findByRole('link', { name: blockedTask.title })).toBeInTheDocument();
    const region = screen.getByRole('region', { name: 'Kanban board columns' });
    expect(region).toHaveAttribute('tabindex', '0');
    const blockedCol = region.querySelector('[data-status="blocked"]');
    expect(blockedCol).not.toBeNull();
    expect(blockedCol?.className).toContain('--arcanada-status-inactive-bg');
    expect(blockedCol?.className).not.toContain('red-');
  });

  it('exposes a portaled 44x44px Move status menu listing only valid TASK_TRANSITIONS and submits status changes without dragging', async () => {
    const user = userEvent.setup();
    renderBoard();
    await screen.findByRole('link', { name: todoTask.title });

    const moveBtn = screen.getByRole('button', {
      name: `Move ${todoTask.title} to another status`,
    });
    expect(moveBtn).toHaveAttribute('aria-haspopup', 'menu');
    expect(moveBtn.className).toContain('min-h-[44px]');
    expect(moveBtn.className).toContain('min-w-[44px]');

    await user.click(moveBtn);
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((el) => el.textContent)).toEqual([
      'Move to In Progress',
      'Move to Cancelled',
    ]);
    for (const item of items) {
      expect(item.className).toContain('min-h-[44px]');
    }

    await user.click(screen.getByRole('menuitem', { name: 'Move to In Progress' }));
    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(`/tasks/${todoTask.id}/status`, {
        status: 'in_progress',
      });
    });
  });

  it('clears active drag cues on onDragCancel (Escape) and ignores invalid transition drops', async () => {
    renderBoard();
    await screen.findByRole('link', { name: todoTask.title });
    const region = screen.getByRole('region', { name: 'Kanban board columns' });

    act(() => {
      dnd.onDragStart?.({ active: { id: todoTask.id } });
    });
    expect(region.querySelector('[data-status="in_progress"]')).toHaveAttribute('data-dnd-state', 'valid');
    expect(region.querySelector('[data-status="done"]')).toHaveAttribute('data-dnd-state', 'invalid');

    // Escape / cancel clears activeTask and removes column drag states
    act(() => {
      dnd.onDragCancel?.();
    });
    expect(region.querySelector('[data-status="in_progress"]')).not.toHaveAttribute('data-dnd-state');
    expect(region.querySelector('[data-status="done"]')).not.toHaveAttribute('data-dnd-state');

    // Dropping todo directly on done (invalid transition) must not fire PATCH
    act(() => {
      dnd.onDragEnd?.({ active: { id: todoTask.id }, over: { id: 'done' } });
    });
    expect(api.patch).not.toHaveBeenCalled();
  });
});
