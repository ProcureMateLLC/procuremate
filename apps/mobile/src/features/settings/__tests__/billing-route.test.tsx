import type { MobileBootstrap } from '@procuremate/shared-types';
import { render, screen } from '@testing-library/react-native';

import BillingRoute from '../../../../app/billing';
import type { BillingScreen } from '../billing-screen';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mockRefetch = jest.fn().mockResolvedValue({ isError: false });
const mockHandoffOpen = jest.fn().mockResolvedValue(undefined);
const mockCreateBillingSession = jest.fn();
const mockQueryOptions = jest.fn();
let mockBillingProps: React.ComponentProps<typeof BillingScreen> | undefined;
let mockState: { status: string; bootstrap: MobileBootstrap };

jest.mock('expo-router', () => ({ useRouter: () => ({}) }));
jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn() }));
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => {
    mockQueryOptions(options);
    return {
      data: {
        status: 'active',
        monthlyUsd: 250,
        locationCount: 2,
        hasPaymentMethod: true,
        trialEndsAt: '',
        action: { kind: 'portal', label: 'Manage billing' },
        terms: [],
      },
      refetch: mockRefetch,
    };
  },
}));
jest.mock('../../../lib/api/billing', () => ({
  loadBilling: jest.fn(),
  createBillingSession: (kind: unknown) => mockCreateBillingSession(kind),
}));
jest.mock('../../../lib/api/web-handoff', () => ({
  mobileWebHandoff: { open: (destination: unknown) => mockHandoffOpen(destination) },
}));
jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({ state: mockState }),
}));
jest.mock('../billing-screen', () => ({
  BillingScreen: (props: React.ComponentProps<typeof BillingScreen>) => {
    mockBillingProps = props;
    return null;
  },
}));

const bootstrap: MobileBootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com', displayName: 'Alex Stone' },
  organization: { id: 'org-1', name: 'Harbor', vertical: 'homeless_shelter' },
  role: 'manager',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: true,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-09-13T12:00:00.000Z',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockBillingProps = undefined;
  mockState = { status: 'ready', bootstrap };
});

it('opens signed plan settings and refreshes after returning without a payment mutation', async () => {
  await render(<BillingRoute />);
  expect(await mockBillingProps?.onReviewPlan?.()).toBe(
    'Plan settings opened. Return here after reviewing your plan.',
  );
  expect(mockHandoffOpen).toHaveBeenCalledWith('settings-billing');
  expect(mockRefetch).toHaveBeenCalledTimes(1);
  expect(mockCreateBillingSession).not.toHaveBeenCalled();
  expect(mockQueryOptions).toHaveBeenCalledWith(
    expect.objectContaining({ refetchOnWindowFocus: 'always' }),
  );
});

it('shows a recoverable handoff error without claiming a refreshed plan', async () => {
  mockHandoffOpen.mockRejectedValueOnce(new Error('Offline'));
  await render(<BillingRoute />);
  expect(await mockBillingProps?.onReviewPlan?.()).toBe('Could not open plan settings. Try again.');
  expect(mockRefetch).not.toHaveBeenCalled();
  expect(mockCreateBillingSession).not.toHaveBeenCalled();
});

it('omits the upgrade handoff when its existing server capability is off', async () => {
  mockState.bootstrap = {
    ...bootstrap,
    capabilities: { ...bootstrap.capabilities, web_handoff: false },
  };
  await render(<BillingRoute />);
  expect(mockBillingProps?.onReviewPlan).toBeUndefined();
});

it('blocks staff from accessing plan controls', async () => {
  mockState.bootstrap = { ...bootstrap, role: 'staff' };
  await render(<BillingRoute />);
  expect(screen.getByText('Manager access required')).toBeTruthy();
  expect(mockBillingProps).toBeUndefined();
});
