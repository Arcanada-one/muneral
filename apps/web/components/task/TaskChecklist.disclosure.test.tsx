import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskChecklist } from './TaskChecklist';
import { PreferencesProvider } from '@/components/preferences/PreferencesProvider';
import type { Locale } from '@/lib/preferences/preferences';

const api = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }));
vi.mock('@/lib/api/client', () => ({ default: api }));

const taskId = '10000000-0000-4000-8000-000000000001';
const item = {
  id: '10000000-0000-4000-8000-000000000002',
  taskId,
  text: 'Write acceptance criteria',
  checked: false,
  position: 0,
};

let client: QueryClient;
function wrapper({ children }: PropsWithChildren) {
  return createElement(QueryClientProvider, { client }, children);
}

beforeEach(() => {
  api.get.mockReset().mockResolvedValue({ data: [item] });
  api.patch.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  cleanup();
  client.clear();
});

describe('TaskChecklist disclosure state', () => {
  it('announces the expanded state and updates it on keyboard activation', async () => {
    const user = userEvent.setup();
    render(<TaskChecklist taskId={taskId} />, { wrapper });

    await screen.findByRole('checkbox', { name: item.text });
    const disclosure = screen.getByRole('button', { name: /Checklist/ });
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');

    await user.tab();
    expect(disclosure).toHaveFocus();
    await user.keyboard(' ');

    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('checkbox', { name: item.text })).not.toBeInTheDocument();

    await user.keyboard(' ');
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByRole('checkbox', { name: item.text })).toBeInTheDocument();
  });

  it.each<[Locale, string]>([
    ['en', 'en-US'],
    ['ru', 'ru-RU'],
    ['zh', 'zh-Hans'],
  ])('formats checklist counts and completion percent with Intl.NumberFormat (%s -> %s)', async (locale, expectedDateLocale) => {
    api.get.mockResolvedValueOnce({
      data: [
        { ...item, id: '10000000-0000-4000-8000-000000000010', checked: true, position: 0 },
        { ...item, id: '10000000-0000-4000-8000-000000000011', text: 'Verify localized progress', checked: false, position: 1 },
      ],
    });
    render(
      <PreferencesProvider initialLocale={locale} initialTheme="light">
        <TaskChecklist taskId={taskId} />
      </PreferencesProvider>,
      { wrapper },
    );
    await screen.findByRole('checkbox', { name: item.text });
    const expected = `${new Intl.NumberFormat(expectedDateLocale).format(1)}/${new Intl.NumberFormat(expectedDateLocale).format(2)} (${new Intl.NumberFormat(expectedDateLocale, { style: 'percent' }).format(0.5)})`;
    expect(screen.getByRole('button', { expanded: true }).textContent).toContain(expected);
  });
});
