import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { SettingsClient, type SettingsBootstrap } from '../settings-client';

const mocks = vi.hoisted(() => ({
  search: 'tab=billing&plan=pro',
  fetch: vi.fn(),
  refresh: vi.fn(),
  replace: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(mocks.search),
  useRouter: () => ({ refresh: mocks.refresh, replace: mocks.replace }),
}));

// Only Stripe's external payment surface is replaced. Settings, its dynamic
// consent component, plan selection and the recovery button are real.
vi.mock('@/components/billing/embedded-checkout-panel', () => ({
  EmbeddedCheckoutPanel: () => <div data-testid="payment-form" />,
}));

function bootstrap(billing: Partial<SettingsBootstrap['billing']> = {}): SettingsBootstrap {
  return {
    orgName: 'Test workspace',
    orgRow: { name: 'Test workspace', address: '', tax_id: '', capacity: 0 },
    members: [],
    pendingInvites: [],
    currentUserId: 'user-1',
    canManageTeam: true,
    canManageOrg: true,
    canRemoveMembers: true,
    buildings: [],
    hubLocationId: null,
    aiUsage: { includedUsedMicros: 0, includedMicros: 10_000_000, pctUsed: 0 },
    optimizationMode: 'smart',
    aiBehavior: { minSavingsPct: 5, notifyDailySummary: false },
    billing: {
      plan: 'starter',
      extraCameras: 0,
      status: 'trialing',
      trialEndsAt: '2030-01-01T00:00:00.000Z',
      canManage: true,
      hasPaymentMethod: false,
      card: null,
      ...billing,
    },
  };
}

const consent = () => screen.getByRole('checkbox', { name: /renews automatically each month/ });
function expectNoPayment() {
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(screen.queryByTestId('payment-form')).not.toBeInTheDocument();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.search = 'tab=billing&plan=pro';
  vi.stubGlobal('fetch', mocks.fetch);
});
afterEach(() => vi.unstubAllGlobals());

describe('Settings billing plan intent', () => {
  it('opens Billing when an upgrade link is followed from another Settings tab', async () => {
    mocks.search = 'tab=thresholds';
    const data = bootstrap();
    const view = render(<SettingsClient bootstrap={data} />);
    expect(screen.getByRole('tab', { name: 'Stock rules' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    mocks.search = 'tab=billing&plan=pro';
    view.rerender(<SettingsClient bootstrap={data} />);
    expect(screen.getByRole('tab', { name: 'Billing' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('combobox', { name: 'Plan' })).toHaveValue('pro');
    expectNoPayment();
  });

  it.each([false, true])(
    'offers an in-app Pro upgrade without a pricing-page visit (card on file: %s)',
    async (hasPaymentMethod) => {
      mocks.search = 'tab=billing';
      render(
        <SettingsClient
          bootstrap={bootstrap({
            status: hasPaymentMethod ? 'active' : 'trialing',
            hasPaymentMethod,
          })}
        />,
      );
      expect(screen.queryByRole('combobox', { name: 'Plan' })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Upgrade to Pro' }));
      expect(await screen.findByRole('combobox', { name: 'Plan' })).toHaveValue('pro');
      expect(screen.getByText('$500/month')).toBeInTheDocument();
      expect(consent()).not.toBeChecked();
      expectNoPayment();
    },
  );

  it('opens a Pro checkout review from a cardless Starter trial without accepting consent or starting payment', async () => {
    render(<SettingsClient bootstrap={bootstrap()} />);
    const dialog = within(screen.getByRole('dialog', { name: 'Add payment method' }));
    expect(await dialog.findByRole('combobox', { name: 'Plan' })).toHaveValue('pro');
    expect(dialog.getByText('$500/month')).toBeInTheDocument();
    expect(dialog.getByRole('spinbutton', { name: 'Additional cameras' })).toHaveValue(0);
    expect(consent()).not.toBeChecked();
    expectNoPayment();
  });

  it('ignores an unknown plan instead of opening checkout', () => {
    mocks.search = 'tab=billing&plan=enterprise';
    render(<SettingsClient bootstrap={bootstrap()} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Plan' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add payment method' })).toBeInTheDocument();
    expectNoPayment();
  });

  it('does not open plan or payment controls for staff', () => {
    render(<SettingsClient bootstrap={bootstrap({ canManage: false })} />);
    expect(screen.getByText(/Ask an owner or manager/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Plan' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add payment method' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Upgrade to Pro' })).not.toBeInTheDocument();
    expectNoPayment();
  });

  it('opens existing-plan review for an active Starter subscription, without creating another checkout', async () => {
    render(<SettingsClient bootstrap={bootstrap({ status: 'active', hasPaymentMethod: true })} />);
    expect(await screen.findByRole('combobox', { name: 'Plan' })).toHaveValue('pro');
    expect(screen.getByText('$500/month')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(consent()).not.toBeChecked();
    expect(screen.getByText(/new monthly price starts at your next renewal/)).toBeInTheDocument();
    expectNoPayment();
    fireEvent.click(consent());
    expect(screen.getByRole('button', { name: 'Confirm plan change' })).toBeInTheDocument();
    expectNoPayment();
  });

  it.each(['trialing', 'active'] as const)(
    'preserves existing extra cameras when reviewing the same Pro plan (%s)',
    async (status) => {
      render(
        <SettingsClient
          bootstrap={bootstrap({
            plan: 'pro',
            extraCameras: 2,
            status,
            hasPaymentMethod: status === 'active',
          })}
        />,
      );
      if (status === 'active') {
        expect(screen.queryByRole('combobox', { name: 'Plan' })).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Change plan or cameras' }));
      }
      expect(await screen.findByRole('combobox', { name: 'Plan' })).toHaveValue('pro');
      expect(screen.getByRole('spinbutton', { name: 'Additional cameras' })).toHaveValue(2);
      expect(screen.getAllByText('$700/month').length).toBeGreaterThan(0);
      expect(consent()).not.toBeChecked();
      expectNoPayment();
    },
  );

  it('keeps a past-due account on portal recovery instead of opening a plan editor', () => {
    render(
      <SettingsClient bootstrap={bootstrap({ status: 'past_due', hasPaymentMethod: true })} />,
    );
    expect(screen.getByRole('button', { name: 'Update payment & reactivate' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Change plan or cameras' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Plan' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Upgrade to Pro' })).not.toBeInTheDocument();
    expectNoPayment();
  });
});
