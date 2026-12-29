import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { restockAccessMock, requireSessionMock, createClientMock, loadPlanMock, fromMock } =
  vi.hoisted(() => ({
    restockAccessMock: vi.fn(),
    requireSessionMock: vi.fn(),
    createClientMock: vi.fn(),
    loadPlanMock: vi.fn(),
    fromMock: vi.fn(),
  }));

vi.mock('@/lib/buy/restock-preview-access', () => ({
  restockAccessForSession: restockAccessMock,
}));
vi.mock('@/lib/auth/session', () => ({ requireSession: requireSessionMock }));
vi.mock('@/lib/supabase/server', () => ({ createClient: createClientMock }));
vi.mock('@/lib/billing/plans-load', () => ({ loadBillingPlan: loadPlanMock }));

import BuyPage from '../page';

const searchParams = Promise.resolve({});

describe('BuyPage access (restock preview allowlist)', () => {
  beforeEach(() => {
    restockAccessMock.mockReset();
    requireSessionMock.mockReset();
    createClientMock.mockReset();
    fromMock.mockReset();
    createClientMock.mockResolvedValue({ from: fromMock });
    requireSessionMock.mockResolvedValue({ organizationId: 'org-1', role: 'owner' });
    loadPlanMock.mockReset();
    loadPlanMock.mockResolvedValue({ plan: 'pro' });
  });

  it('shows the coming-soon panel to a session outside the allowlist', async () => {
    restockAccessMock.mockResolvedValue(false);

    render(await BuyPage({ searchParams }));

    expect(screen.getByText(/restock is coming soon/i)).toBeInTheDocument();
    // The board's tab strip is the thing that must NOT be reachable.
    expect(screen.queryByRole('navigation', { name: 'Restock views' })).toBeNull();
  });

  it('renders a closed rollout without loading billing or the purchasing board', async () => {
    restockAccessMock.mockResolvedValue(false);

    await BuyPage({ searchParams });

    expect(loadPlanMock).not.toHaveBeenCalled();
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('does not advertise a Pro upgrade as a workaround for a closed rollout', async () => {
    restockAccessMock.mockResolvedValue(false);
    loadPlanMock.mockResolvedValue({ plan: 'starter' });
    render(await BuyPage({ searchParams }));
    expect(screen.queryByRole('link', { name: 'View Pro plan' })).toBeNull();
    expect(screen.getByRole('link', { name: 'View inventory' })).toHaveAttribute(
      'href',
      '/inventory',
    );
  });
});
