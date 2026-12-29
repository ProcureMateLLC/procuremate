import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { AppSidebar, isPrimaryNavActive, type AppSidebarProps } from '@/components/design/sidebar';
import { RestockAccessProvider } from '@/components/buy/restock-access';
import { TourProvider } from '@/components/tour/tour-provider';
import { signOutCurrentDevice } from '@/components/auth/sign-out-button';

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('next/link', () => ({
  __esModule: true,
  default: ({
    children,
    href,
    className,
    'data-tour': dataTour,
    'aria-current': ariaCurrent,
    'aria-label': ariaLabel,
    onClick,
    role,
    prefetch,
  }: {
    children: React.ReactNode;
    href: string;
    className?: string;
    'data-tour'?: string;
    'aria-current'?: 'page';
    'aria-label'?: string;
    onClick?: () => void;
    role?: string;
    prefetch?: boolean;
  }) => (
    <a
      href={href}
      data-prefetch={String(prefetch)}
      className={className}
      data-tour={dataTour}
      aria-current={ariaCurrent}
      aria-label={ariaLabel}
      onClick={onClick}
      role={role}
    >
      {children}
    </a>
  ),
  useLinkStatus: () => ({ pending: false }),
}));

vi.mock('@/components/auth/sign-out-button', () => ({
  signOutCurrentDevice: vi.fn(),
}));

const props: AppSidebarProps = {
  orgName: 'Acme Shelter',
  userName: 'Sam Smith',
  userEmail: 'sam@acme.org',
  userInitials: 'SS',
  homeAttention: 7,
};

beforeEach(() => window.localStorage.removeItem('pm-side-collapsed'));

function renderSidebar(restockEnabled: boolean, showPlanUpgrade = false) {
  return render(
    <RestockAccessProvider enabled={restockEnabled}>
      <TourProvider initialSeen>
        <AppSidebar {...props} showPlanUpgrade={showPlanUpgrade} />
      </TourProvider>
    </RestockAccessProvider>,
  );
}

describe('AppSidebar — primary navigation', () => {
  it('shows a failed sign-out and lets the user retry', async () => {
    vi.mocked(signOutCurrentDevice).mockRejectedValueOnce(new Error('Network unavailable'));
    renderSidebar(true);
    fireEvent.click(screen.getByRole('button', { name: /Open account menu/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Log out' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Check your connection and try again',
    );
    expect(screen.getByRole('menuitem', { name: 'Log out' })).toBeEnabled();
  });

  it('offers the eligible plan upgrade outside the primary destinations, including when collapsed', () => {
    renderSidebar(true, true);
    const upgrade = screen.getByRole('link', { name: 'Upgrade to Pro' });
    expect(upgrade).toHaveAttribute('href', '/settings?tab=billing&plan=pro');
    expect(within(screen.getByRole('navigation')).queryByText('Upgrade to Pro')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
    expect(screen.getByRole('link', { name: 'Upgrade to Pro' })).toBeVisible();
  });

  it('hides the upgrade when the server does not offer it', () => {
    renderSidebar(true);
    expect(screen.queryByRole('link', { name: 'Upgrade to Pro' })).toBeNull();
  });

  it('shows Home, Inventory, Restock and Activity with no separate Cameras destination', () => {
    renderSidebar(true);
    const nav = screen.getByRole('navigation', { name: /primary/i });
    const links = within(nav).getAllByRole('link');

    expect(links.map((link) => link.textContent)).toEqual([
      expect.stringContaining('Home'),
      'Inventory',
      'Restock',
      'Activity',
    ]);
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/dashboard',
      '/inventory',
      '/buy',
      '/timeline',
    ]);
    for (const removed of [
      'Cameras',
      'Track',
      'Act',
      'Review',
      'Locations',
      'Requests',
      'Receiving',
      'Invoices',
      'Reports',
    ]) {
      expect(within(nav).queryByText(removed)).toBeNull();
    }
  });

  it('puts the authoritative attention count on Home and nowhere else', () => {
    renderSidebar(true);

    expect(screen.getByLabelText('7 items need attention')).toHaveTextContent('7');
    expect(screen.getAllByText('7')).toHaveLength(1);
  });

  it('marks the active link for assistive technology', () => {
    renderSidebar(true);
    expect(screen.getByRole('link', { name: 'Home, 7 items need attention' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByRole('link', { name: 'Inventory' })).not.toHaveAttribute('aria-current');
  });

  it('keeps every destination and the account control named when the rail is collapsed', () => {
    renderSidebar(true);

    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }));

    expect(screen.getByRole('complementary')).toHaveClass('is-collapsed');
    expect(screen.getByRole('link', { name: /Home, 7 items need attention/i })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Inventory' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Cameras' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Restock' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Activity' })).toBeVisible();
    expect(
      screen.getByRole('button', { name: 'Open account menu for Sam Smith, Acme Shelter' }),
    ).toBeVisible();
  });

  it('keeps every removed workflow oriented under its own primary destination', () => {
    expect(isPrimaryNavActive('/requests', '/dashboard')).toBe(true);
    expect(isPrimaryNavActive('/locations/room-1', '/inventory')).toBe(true);
    expect(isPrimaryNavActive('/camera/connect', '/inventory')).toBe(false);
    expect(isPrimaryNavActive('/camera/connect', '/dashboard')).toBe(true);
    expect(isPrimaryNavActive('/camera', '/dashboard')).toBe(true);
    expect(isPrimaryNavActive('/locations/room-1', '/dashboard')).toBe(false);
    expect(isPrimaryNavActive('/receiving', '/buy')).toBe(true);
    expect(isPrimaryNavActive('/reports/savings', '/timeline')).toBe(true);
    expect(isPrimaryNavActive('/history', '/timeline')).toBe(true);
    expect(isPrimaryNavActive('/settings', '/dashboard')).toBe(false);
  });

  it('greys the row out for a session outside the preview allowlist', () => {
    renderSidebar(false);
    expect(screen.queryByRole('link', { name: /restock/i })).toBeNull();
    const row = screen.getByText('Restock').closest('.pm-nav-item');
    expect(row?.getAttribute('aria-disabled')).toBe('true');
    // The user-visible marker, not just the a11y state.
    expect(screen.getByText('Soon')).toBeTruthy();
  });

  it('links to the board for an allowlisted session', () => {
    renderSidebar(true);
    const link = screen.getByRole('link', { name: /restock/i });
    expect(link.getAttribute('href')).toBe('/buy');
    // Must be the live row, not the greyed one wearing a link.
    expect(screen.queryByText('Soon')).toBeNull();
  });

  it('opens shopping by default when there is no rollout override', () => {
    render(
      <TourProvider initialSeen>
        <AppSidebar {...props} />
      </TourProvider>,
    );
    expect(screen.getByRole('link', { name: /restock/i })).toHaveAttribute('href', '/buy');
    expect(screen.queryByText('Soon')).toBeNull();
  });

  it('shows the organization at the bottom and keeps secondary destinations in the account menu', () => {
    renderSidebar(true);
    expect(screen.getByText('Sam Smith')).toBeInTheDocument();
    expect(screen.getByText('Acme Shelter')).toBeInTheDocument();
    expect(screen.queryByText('Owner workspace')).toBeNull();
    expect(screen.queryByText('AI credit')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Acme Shelter/i }));
    const menu = screen.getByRole('menu');

    expect(within(menu).getByText('sam@acme.org')).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Settings' })).toHaveAttribute(
      'href',
      '/settings',
    );
    expect(within(menu).getByRole('menuitem', { name: 'Billing & plan' })).toHaveAttribute(
      'href',
      '/settings?tab=billing',
    );
    expect(within(menu).getByRole('menuitem', { name: 'AI credit' })).toHaveAttribute(
      'href',
      '/settings/ai-usage',
    );
    expect(within(menu).getByRole('menuitem', { name: 'Help' })).toHaveAttribute('href', '/readme');
    expect(within(menu).getByRole('menuitem', { name: 'Replay hints' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Log out' })).toBeInTheDocument();
  });

  it('replays the hints from the account menu, closing the phone drawer and keeping focus on the menu', () => {
    const onCloseNav = vi.fn();
    render(
      <RestockAccessProvider enabled>
        <TourProvider initialSeen>
          <AppSidebar {...props} onCloseNav={onCloseNav} />
        </TourProvider>
      </RestockAccessProvider>,
    );
    const button = screen.getByRole('button', { name: /Open account menu/ });
    fireEvent.click(button);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Replay hints' }));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onCloseNav).toHaveBeenCalledOnce();
    // The menu item is gone; focus waits on its button for the hints to return it.
    expect(button).toHaveFocus();
  });
});

it('does not retain a fully prefetched Restock snapshot across purchase permission changes', () => {
  renderSidebar(true);
  expect(screen.getByRole('link', { name: 'Restock' })).toHaveAttribute('data-prefetch', 'false');
  expect(screen.getByRole('link', { name: 'Inventory' })).toHaveAttribute('data-prefetch', 'true');
});
