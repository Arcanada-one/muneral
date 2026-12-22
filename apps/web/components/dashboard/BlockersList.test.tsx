import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlockersList } from './BlockersList';
import { TaskReadiness } from '@/components/task/TaskReadiness';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api/client', () => ({ default: api }));

beforeEach(() => {
  api.get.mockReset().mockResolvedValue({
    data: {
      items: [
        {
          id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          title: 'Blocked on external Jira token',
          status: 'blocked',
          priority: 'high',
          projectId: '11111111-1111-4111-8111-111111111111',
          actorType: 'agent',
          createdAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:00.000Z',
        },
      ],
      total: 1,
      limit: 50,
      offset: 0,
    },
  });
});

afterEach(() => {
  cleanup();
});

describe('BlockersList inactive semantics (MUN-0006 D-04)', () => {
  it('renders blocked items with inactive token styling and never destructive red', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <BlockersList
          projectId="11111111-1111-4111-8111-111111111111"
          wsSlug="arcanada"
          projSlug="munera"
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('link', { name: 'Blocked on external Jira token' })).toBeInTheDocument();
    expect(container.innerHTML).toContain('--arcanada-status-inactive-fg');
    expect(container.innerHTML).not.toContain('text-destructive');
    expect(container.innerHTML).not.toContain('bg-destructive');
  });

  it('renders TaskReadiness blocked badge with inactive styling and never destructive red', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        taskId: '11111111-1111-4111-8111-111111111111',
        dependencyCount: 1,
        ready: false,
        blockedBy: [
          {
            id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
            type: 'depends_on',
            direction: 'outgoing',
            fromTaskId: '11111111-1111-4111-8111-111111111111',
            toTaskId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
            otherTaskId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
            otherTaskTitle: 'Upstream spec',
            otherTaskStatus: 'in_progress',
          },
        ],
      },
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <TaskReadiness taskId="11111111-1111-4111-8111-111111111111" />
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Upstream spec')).toBeInTheDocument();
    expect(container.innerHTML).toContain('--arcanada-status-inactive-bg');
    expect(container.innerHTML).toContain('lucide-lock');
    expect(container.innerHTML).not.toContain('bg-destructive');
  });
});
