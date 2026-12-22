import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Sidebar } from './Sidebar';
import { PreferencesProvider } from '@/components/preferences/PreferencesProvider';
import { useUiStore } from '@/store/ui';

let mockPathname = '/workspaces/demo/dashboard';

vi.mock('next/navigation', () => ({
  useParams: () => ({ wsSlug: 'demo' }),
  usePathname: () => mockPathname,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

vi.mock('./WorkspaceSelector', () => ({
  WorkspaceSelector: () => <div data-testid="ws-selector" />,
}));

function renderSidebar(pathname: string) {
  mockPathname = pathname;
  return render(
    <PreferencesProvider initialLocale="en" initialTheme="light">
      <Sidebar />
    </PreferencesProvider>,
  );
}

describe('Sidebar active-route matching, landmarks and aria-current (MUN-0006 D-07)', () => {
  beforeEach(() => {
    useUiStore.setState({ sidebarCollapsed: false });
  });

  it('marks only Dashboard active on /workspaces/demo/dashboard with non-color bar and nav label', () => {
    renderSidebar('/workspaces/demo/dashboard');
    expect(screen.getByRole('navigation', { name: 'Workspace navigation' })).toBeTruthy();
    const dashboardLink = screen.getByRole('link', { name: 'Dashboard' });
    const projectsLink = screen.getByRole('link', { name: 'Projects' });
    expect(dashboardLink.getAttribute('aria-current')).toBe('page');
    expect(dashboardLink.className).toContain('border-l-[3px]');
    expect(dashboardLink.className).toContain('border-l-current');
    expect(projectsLink.getAttribute('aria-current')).toBeNull();
  });

  it('marks Projects active on /workspaces/demo, trailing slashes, and /workspaces/demo/projects/munera', () => {
    const first = renderSidebar('/workspaces/demo/');
    expect(screen.getByRole('link', { name: 'Projects' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'Settings' }).getAttribute('aria-current')).toBeNull();
    first.unmount();

    const second = renderSidebar('/workspaces/demo/dashboard/');
    expect(screen.getByRole('link', { name: 'Dashboard' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'Projects' }).getAttribute('aria-current')).toBeNull();
    second.unmount();

    renderSidebar('/workspaces/demo/projects/munera');
    expect(screen.getByRole('link', { name: 'Projects' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'Dashboard' }).getAttribute('aria-current')).toBeNull();
  });

  it('exposes aria-label on collapsed icon-only nav links', () => {
    useUiStore.setState({ sidebarCollapsed: true });
    renderSidebar('/workspaces/demo/sprints');
    const sprintsLink = screen.getByRole('link', { name: 'Sprints' });
    expect(sprintsLink.getAttribute('aria-label')).toBe('Sprints');
    expect(sprintsLink.getAttribute('aria-current')).toBe('page');
  });
});
