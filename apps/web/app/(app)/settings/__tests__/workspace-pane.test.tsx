import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SettingsClient, type SettingsBootstrap } from '../settings-client';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('tab=workspace'),
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/components/billing/embedded-checkout-panel', () => ({
  EmbeddedCheckoutPanel: () => null,
}));
// Its Sentry feedback widget does not exist under test; it is not what this covers.
vi.mock('@/components/settings/report-bug-button', () => ({ ReportBugButton: () => null }));

function bootstrap(canManageOrg: boolean): SettingsBootstrap {
  return {
    orgName: 'Test workspace',
    orgRow: { name: 'Test workspace', address: '1 Main St', tax_id: '', capacity: 40 },
    members: [],
    pendingInvites: [],
    currentUserId: 'user-1',
    canManageTeam: canManageOrg,
    canManageOrg,
    canRemoveMembers: canManageOrg,
    buildings: [
      { id: 'b1', name: 'Main' },
      { id: 'b2', name: 'Annex' },
    ] as SettingsBootstrap['buildings'],
    hubLocationId: null,
    aiUsage: { includedUsedMicros: 0, includedMicros: 10_000_000, pctUsed: 0 },
    optimizationMode: 'smart',
    aiBehavior: { minSavingsPct: 5, notifyDailySummary: false },
    billing: {
      plan: 'starter',
      extraCameras: 0,
      status: 'trialing',
      trialEndsAt: '2030-01-01T00:00:00.000Z',
      canManage: canManageOrg,
      hasPaymentMethod: false,
      card: null,
    },
  };
}

describe('Settings › Workspace', () => {
  it('shows staff the details read-only, with no Save the server would refuse', () => {
    render(<SettingsClient bootstrap={bootstrap(false)} />);

    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    expect(screen.getByText('An owner or manager changes these details.')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Test workspace')).toHaveAttribute('readonly');
    expect(screen.getByDisplayValue('1 Main St')).toHaveAttribute('readonly');
    // The hub picker saves through the same refused route.
    expect(screen.getByRole('combobox')).toBeDisabled();
  });

  it('lets an owner or manager edit and save', () => {
    render(<SettingsClient bootstrap={bootstrap(true)} />);

    expect(screen.getByRole('button', { name: 'Save changes' })).toBeInTheDocument();
    expect(screen.queryByText('An owner or manager changes these details.')).toBeNull();
    expect(screen.getByDisplayValue('Test workspace')).not.toHaveAttribute('readonly');
    expect(screen.getByRole('combobox')).toBeEnabled();
  });
});
