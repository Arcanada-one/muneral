import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isExecutionEpochConflictError, type Task } from '@/lib/api/tasks';
import { KanbanBoard } from '@/components/kanban/KanbanBoard';
import { TaskDetail } from '@/components/task/TaskDetail';
import { ReviewDoneConfirmDialog } from '@/components/task/ReviewDoneConfirmDialog';

const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }));
vi.mock('@/lib/api/client', () => ({ default: api }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: null }) }));
vi.mock('@/lib/ws/kanban', () => ({
  createKanbanWsClient: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
}));

const projectId = '11111111-1111-4111-8111-111111111111';
const reviewTask: Task & { executionEpoch: number } = {
  id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  title: 'Verify AEV-R08 review gate',
  status: 'review',
  priority: 'high',
  projectId,
  actorType: 'agent',
  executionEpoch: 3,
  createdAt: '2026-12-22T00:00:00.000Z',
  updatedAt: '2026-12-22T00:00:00.000Z',
};

function renderBoard(pid = projectId) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <KanbanBoard projectId={pid} wsSlug="arcanada" projSlug="munera" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  api.get.mockReset().mockResolvedValue({
    data: { items: [reviewTask], total: 1, limit: 50, offset: 0 },
  });
  api.patch.mockReset().mockResolvedValue({ data: { ...reviewTask, status: 'done' } });
});

afterEach(() => {
  cleanup();
});

describe('AEV-R08 review -> done acceptance confirmation modal (MUN-0006 Wave 3 r4)', () => {
  it('opens on Radix Dialog with initial focus on Cancel, traps Tab inside modal, restores focus to connected trigger on Escape, guards double-submit, and sends expectedExecutionEpoch', async () => {
    const user = userEvent.setup();
    let resolvePatch!: (value: { data: Task }) => void;
    api.patch.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve;
        }),
    );

    renderBoard();
    await screen.findByRole('link', { name: reviewTask.title });

    const moveBtn = screen.getByRole('button', {
      name: `Move ${reviewTask.title} to another status`,
    });
    await user.click(moveBtn);
    await user.click(await screen.findByRole('menuitem', { name: 'Move to Done' }));

    const dialog = await screen.findByRole('dialog', { name: 'Confirm review acceptance' });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveAttribute('tabindex', '0');
    expect(dialog.textContent).toContain('dddddddd');
    expect(dialog.textContent).toContain('Epoch #3');
    expect(dialog.textContent).toContain(
      'Confirm that someone other than the author has checked this work. The server does not check this.',
    );
    expect(api.patch).not.toHaveBeenCalled();

    const cancelBtn = screen.getByRole('button', { name: 'Cancel' });
    const approveBtn = screen.getByRole('button', { name: 'Approve & mark Done' });
    expect(document.activeElement).toBe(cancelBtn);

    await user.tab();
    expect(document.activeElement).toBe(approveBtn);
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Confirm review acceptance' })).not.toBeInTheDocument();
    });
    expect(document.activeElement).toBe(moveBtn);
    expect(api.patch).not.toHaveBeenCalled();

    await user.click(moveBtn);
    await user.click(await screen.findByRole('menuitem', { name: 'Move to Done' }));
    const approveAgain = await screen.findByRole('button', { name: 'Approve & mark Done' });
    const cancelAgain = screen.getByRole('button', { name: 'Cancel' });
    await user.click(approveAgain);

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledTimes(1);
      expect(approveAgain).toBeDisabled();
      expect(cancelAgain).toBeDisabled();
    });

    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'Confirm review acceptance' })).toBeInTheDocument();

    resolvePatch({ data: { ...reviewTask, status: 'done' } });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Confirm review acceptance' })).not.toBeInTheDocument();
    });
    expect(api.patch).toHaveBeenCalledWith(`/tasks/${reviewTask.id}/status`, {
      status: 'done',
      expectedExecutionEpoch: 3,
    });
  });

  it('closes, reloads the board, and reports a conflict when KanbanBoard receives 409 EXECUTION_EPOCH_CONFLICT', async () => {
    const user = userEvent.setup();
    api.patch.mockRejectedValueOnce({
      response: { status: 409, data: { code: 'EXECUTION_EPOCH_CONFLICT' } },
    });

    renderBoard();
    await screen.findByRole('link', { name: reviewTask.title });
    const initialGets = api.get.mock.calls.length;

    const moveBtn = screen.getByRole('button', {
      name: `Move ${reviewTask.title} to another status`,
    });
    await user.click(moveBtn);
    await user.click(await screen.findByRole('menuitem', { name: 'Move to Done' }));
    await user.click(await screen.findByRole('button', { name: 'Approve & mark Done' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Confirm review acceptance' })).not.toBeInTheDocument();
    });
    expect(api.patch).toHaveBeenCalledWith(`/tasks/${reviewTask.id}/status`, {
      status: 'done',
      expectedExecutionEpoch: 3,
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This work item changed while the dialog was open. The list has been reloaded — review the updated item before approving.',
    );
    await waitFor(() => {
      expect(api.get.mock.calls.length).toBeGreaterThan(initialGets);
    });
  });

  it('omits expectedExecutionEpoch when epoch is absent or below 1 (DTO @Min(1))', async () => {
    const user = userEvent.setup();
    const zeroEpochTask: Task = { ...reviewTask, executionEpoch: 0 };
    api.get.mockResolvedValue({
      data: { items: [zeroEpochTask], total: 1, limit: 50, offset: 0 },
    });

    renderBoard();
    await screen.findByRole('link', { name: reviewTask.title });
    const moveBtn = screen.getByRole('button', {
      name: `Move ${reviewTask.title} to another status`,
    });
    await user.click(moveBtn);
    await user.click(await screen.findByRole('menuitem', { name: 'Move to Done' }));
    await user.click(await screen.findByRole('button', { name: 'Approve & mark Done' }));

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(`/tasks/${reviewTask.id}/status`, { status: 'done' });
    });
  });

  it('does not yank focus off Approve when parent re-renders and handles executionEpoch=0 & non-finite values', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ReviewDoneConfirmDialog
        open
        taskId={reviewTask.id}
        taskTitle={reviewTask.title}
        executionEpoch={0}
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Confirm review acceptance' });
    expect(dialog.textContent).toContain('Epoch #0');

    const approveBtn = screen.getByRole('button', { name: 'Approve & mark Done' });
    await user.tab();
    expect(document.activeElement).toBe(approveBtn);

    rerender(
      <ReviewDoneConfirmDialog
        open
        taskId={reviewTask.id}
        taskTitle={reviewTask.title}
        executionEpoch={Number.NaN}
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    expect(document.activeElement).toBe(approveBtn);
    expect(dialog.textContent).not.toContain('Epoch #');
  });

  it('in TaskDetail binds approval to the epoch shown at opening, reloads and announces conflict on 409 when task changes underneath, and succeeds cleanly when unchanged', async () => {
    const user = userEvent.setup();
    const onReloadCurrentTask = vi.fn();
    api.patch.mockRejectedValueOnce({
      response: { status: 409, data: { code: 'EXECUTION_EPOCH_CONFLICT' } },
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TaskDetail task={reviewTask} onReloadCurrentTask={onReloadCurrentTask} />
      </QueryClientProvider>,
    );

    const select = screen.getByLabelText('Change task status') as HTMLSelectElement;
    expect(select.value).toBe('review');

    await user.selectOptions(select, 'done');
    expect(await screen.findByRole('dialog', { name: 'Confirm review acceptance' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Confirm review acceptance' })).not.toBeInTheDocument();
    });
    expect(select.value).toBe('review');
    expect(document.activeElement).toBe(select);

    // Open dialog at Epoch #3, then mutate task prop to Epoch #4 while dialog is still open
    await user.selectOptions(select, 'done');
    const dialog = await screen.findByRole('dialog', { name: 'Confirm review acceptance' });
    expect(dialog.textContent).toContain('Epoch #3');

    rerender(
      <QueryClientProvider client={queryClient}>
        <TaskDetail
          task={{ ...reviewTask, title: 'Edited concurrently', executionEpoch: 4 }}
          onReloadCurrentTask={onReloadCurrentTask}
        />
      </QueryClientProvider>,
    );
    expect(dialog.textContent).toContain('Epoch #3');

    await user.click(screen.getByRole('button', { name: 'Approve & mark Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Confirm review acceptance' })).not.toBeInTheDocument();
    });
    expect(api.patch).toHaveBeenCalledWith(`/tasks/${reviewTask.id}/status`, {
      status: 'done',
      expectedExecutionEpoch: 3,
    });
    // Do not auto-unmount via onReloadCurrentTask before the conflict alert paints; user clicks Reload task.
    expect(onReloadCurrentTask).not.toHaveBeenCalled();
    expect(select.value).toBe('review');
    expect(document.activeElement).toBe(select);
    const conflictAlert = await screen.findByText(
      'This work item changed while the dialog was open. Reload and review the updated item before approving.',
    );
    expect(conflictAlert).toHaveAttribute('role', 'alert');
    const reloadBtn = screen.getByRole('button', { name: 'Reload task' });
    expect(reloadBtn).toHaveClass('min-h-[44px]');
    await user.click(reloadBtn);
    expect(onReloadCurrentTask).toHaveBeenCalledTimes(1);

    // Now re-open on refreshed Epoch #4 and succeed
    api.patch.mockResolvedValueOnce({ data: { ...reviewTask, executionEpoch: 5, status: 'done' } });
    await user.selectOptions(select, 'done');
    await user.click(await screen.findByRole('button', { name: 'Approve & mark Done' }));
    await waitFor(() => {
      expect(api.patch).toHaveBeenLastCalledWith(`/tasks/${reviewTask.id}/status`, {
        status: 'done',
        expectedExecutionEpoch: 4,
      });
    });
  });

  it('matches only EXECUTION_EPOCH_CONFLICT and does not misclassify 409 RESULT_ALREADY_COMMITTED or bare 409', async () => {
    expect(
      isExecutionEpochConflictError({
        response: { status: 409, data: { code: 'EXECUTION_EPOCH_CONFLICT' } },
      }),
    ).toBe(true);
    expect(
      isExecutionEpochConflictError({
        response: { status: 409, data: { code: 'RESULT_ALREADY_COMMITTED' } },
      }),
    ).toBe(false);
    expect(isExecutionEpochConflictError({ response: { status: 409, data: {} } })).toBe(false);
    expect(isExecutionEpochConflictError({ status: 409 })).toBe(false);

    const user = userEvent.setup();
    api.patch.mockRejectedValueOnce({
      response: { status: 409, data: { code: 'RESULT_ALREADY_COMMITTED' } },
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <TaskDetail task={{ ...reviewTask, status: 'in_progress' }} />
      </QueryClientProvider>,
    );

    const select = screen.getByLabelText('Change task status') as HTMLSelectElement;
    await user.selectOptions(select, 'cancelled');
    const genericAlert = await screen.findByText(
      'Could not update status. Reload the task to confirm its current status before trying again.',
    );
    expect(genericAlert).toHaveAttribute('role', 'alert');
    expect(
      screen.queryByText(
        'This work item changed while the dialog was open. Reload and review the updated item before approving.',
      ),
    ).not.toBeInTheDocument();
  });
});
