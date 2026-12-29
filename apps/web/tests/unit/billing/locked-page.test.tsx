import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import BillingLockedPage from '@/app/billing/locked/page';

const mocks = vi.hoisted(() => ({ session: vi.fn(), plan: vi.fn(), org: vi.fn(), fetch: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireSession: mocks.session }));
vi.mock('@/lib/billing/plans-load', () => ({ loadBillingPlan: mocks.plan }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn().mockResolvedValue({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: mocks.org }) }) }),
  }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/components/billing/embedded-checkout-panel', () => ({
  EmbeddedCheckoutPanel: () => <div data-testid="payment-form" />,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({
    organizationId: 'org-1',
    organizationName: 'Test org',
    role: 'owner',
  });
  mocks.plan.mockResolvedValue({ plan: 'starter', extraCameras: 0, monthlyUsd: 250 });
  mocks.org.mockResolvedValue({
    data: { billing_status: 'locked', has_payment_method: false, stripe_customer_id: null },
    error: null,
  });
  vi.stubGlobal('fetch', mocks.fetch);
});
afterEach(() => vi.unstubAllGlobals());

function expectNoPayment() {
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(screen.queryByTestId('payment-form')).not.toBeInTheDocument();
}

describe('locked billing page plan intent', () => {
  it('preselects requested Pro and shows the same $500 total outside and inside checkout', async () => {
    render(await BillingLockedPage({ searchParams: Promise.resolve({ plan: 'pro' }) }));
    expect(screen.getByRole('combobox', { name: 'Plan' })).toHaveValue('pro');
    expect(screen.getAllByText('$500/month')).toHaveLength(2);
    expect(screen.getByRole('spinbutton', { name: 'Additional cameras' })).toHaveValue(0);
    expect(screen.getByRole('checkbox', { name: /renews automatically/ })).not.toBeChecked();
    expectNoPayment();
  });

  it.each([undefined, 'unknown', ['pro', 'starter']])(
    'ignores invalid or absent plan intent (%j)',
    async (plan) => {
      render(await BillingLockedPage({ searchParams: Promise.resolve({ plan }) }));
      expect(screen.getByRole('combobox', { name: 'Plan' })).toHaveValue('starter');
      expect(screen.getAllByText('$250/month')).toHaveLength(2);
      expectNoPayment();
    },
  );

  it('preserves extra cameras for the same Pro plan', async () => {
    mocks.plan.mockResolvedValue({ plan: 'pro', extraCameras: 2, monthlyUsd: 700 });
    render(await BillingLockedPage({ searchParams: Promise.resolve({ plan: 'pro' }) }));
    expect(screen.getByRole('spinbutton', { name: 'Additional cameras' })).toHaveValue(2);
    expect(screen.getAllByText('$700/month')).toHaveLength(2);
    expectNoPayment();
  });

  it('removes extra cameras from the checkout selection when switching to Starter', async () => {
    mocks.plan.mockResolvedValue({ plan: 'pro', extraCameras: 2, monthlyUsd: 700 });
    render(await BillingLockedPage({ searchParams: Promise.resolve({ plan: 'starter' }) }));
    expect(screen.getByRole('combobox', { name: 'Plan' })).toHaveValue('starter');
    expect(
      screen.queryByRole('spinbutton', { name: 'Additional cameras' }),
    ).not.toBeInTheDocument();
    expect(screen.getAllByText('$250/month')).toHaveLength(2);
    expectNoPayment();
  });

  it.each(['past_due', 'active', 'trialing'])(
    'keeps %s portal recovery on the current plan despite requested Pro',
    async (status) => {
      mocks.org.mockResolvedValue({
        data: { billing_status: status, has_payment_method: true, stripe_customer_id: 'cus_1' },
        error: null,
      });
      render(await BillingLockedPage({ searchParams: Promise.resolve({ plan: 'pro' }) }));
      expect(
        screen.getByRole('button', {
          name: /Update payment & reactivate|Manage subscription|Manage billing/,
        }),
      ).toBeInTheDocument();
      expect(screen.queryByRole('combobox', { name: 'Plan' })).not.toBeInTheDocument();
      expect(screen.getByText('$250/month')).toBeInTheDocument();
      expect(screen.queryByText('$500/month')).not.toBeInTheDocument();
      expectNoPayment();
    },
  );

  it('offers staff recovery instructions without payment controls', async () => {
    mocks.session.mockResolvedValue({
      organizationId: 'org-1',
      organizationName: 'Test org',
      role: 'staff',
    });
    render(await BillingLockedPage({ searchParams: Promise.resolve({ plan: 'pro' }) }));
    expect(screen.getByText(/please ask them to open Settings/)).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Plan' })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expectNoPayment();
  });
});
