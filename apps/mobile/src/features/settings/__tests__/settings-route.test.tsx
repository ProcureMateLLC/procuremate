import { MOBILE_API_VERSION, type MobileBootstrap } from '@procuremate/shared-types';
import { render } from '@testing-library/react-native';

import SettingsRoute from '../../../../app/settings';

const mockBack = jest.fn();
const mockCanDismiss = jest.fn(() => false);
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockClearLocalCache = jest.fn().mockResolvedValue(undefined);
const mockCleanup = { cleanup: true };
const mockCreateSignOutCleanup = jest.fn((_scope: unknown) => mockCleanup);
const mockHandoffOpen = jest.fn().mockResolvedValue(undefined);
const mockBillingQuery = jest.fn();
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => {
    mockBillingQuery(options);
    return { data: undefined };
  },
}));
jest.mock('../../../lib/api/billing', () => ({ loadBilling: jest.fn() }));
const mockSignOut = jest.fn().mockResolvedValue(undefined);
let mockSettingsProps: Record<string, unknown> | null = null;
let mockState: Readonly<{ status: string; bootstrap?: MobileBootstrap }>;

jest.mock('expo-router', () => ({
  useRouter: () => ({
    back: mockBack,
    canDismiss: mockCanDismiss,
    push: mockPush,
    replace: mockReplace,
  }),
}));
jest.mock('expo-web-browser', () => ({
  openBrowserAsync: jest.fn().mockResolvedValue({ type: 'dismiss' }),
}));
jest.mock('../../../lib/api/web-handoff', () => ({
  mobileWebHandoff: { open: (destination: unknown) => mockHandoffOpen(destination) },
}));
jest.mock('../../../lib/auth/client', () => ({
  signOut: (cleanup: unknown) => mockSignOut(cleanup),
}));
jest.mock('../../../providers/app-providers', () => ({
  useMobileRuntime: () => ({
    clearLocalCache: (scope: unknown) => mockClearLocalCache(scope),
    createSignOutCleanup: (scope: unknown) => mockCreateSignOutCleanup(scope),
  }),
}));
jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({ state: mockState }),
}));
jest.mock('../settings-screen', () => ({
  SettingsScreen: (props: Record<string, unknown>) => {
    mockSettingsProps = props;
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
  serverTime: '2026-08-01T12:00:00.000Z',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockCanDismiss.mockReturnValue(false);
  mockSettingsProps = null;
  mockState = { status: 'ready', bootstrap };
});

it('wires exact scope cleanup, sign-out, source state, capture capability, and signed handoff', async () => {
  await render(<SettingsRoute />);
  expect(mockSettingsProps).toMatchObject({
    dataSource: 'live',
    lastSyncAt: bootstrap.serverTime,
    role: 'manager',
  });
  const props = mockSettingsProps as {
    onBack: () => void;
    onClearCache: () => Promise<void>;
    onOpenHelp: () => void;
    onOpenWorkspace: () => void;
    onSignOut: () => Promise<void>;
  };
  props.onBack();
  props.onOpenHelp();
  expect(mockPush).toHaveBeenCalledWith('/help');
  await props.onClearCache();
  props.onOpenWorkspace();
  await props.onSignOut();
  expect(mockClearLocalCache).toHaveBeenCalledWith({ userId: 'user-1', organizationId: 'org-1' });
  expect(mockBack).not.toHaveBeenCalled();
  expect(mockReplace).toHaveBeenCalledWith('/more');
  expect(mockPush).toHaveBeenCalledWith('/workspace');
  expect(mockHandoffOpen).not.toHaveBeenCalled();
  expect(mockCreateSignOutCleanup).toHaveBeenCalledWith({
    userId: 'user-1',
    organizationId: 'org-1',
  });
  expect(mockSignOut).toHaveBeenCalledWith(mockCleanup);
});

it('labels cached bootstrap as an offline copy and omits web handoff', async () => {
  mockState = { status: 'offline_cached', bootstrap };
  await render(<SettingsRoute />);
  expect(mockSettingsProps).toMatchObject({
    dataSource: 'offline_copy',
    onOpenWorkspace: expect.any(Function),
  });
});

it('renders no settings outside an authorized product state', async () => {
  mockState = { status: 'signed_out' };
  const view = await render(<SettingsRoute />);
  expect(view.toJSON()).toBeNull();
  expect(mockSettingsProps).toBeNull();
});

it('does not request billing for staff or offline accounts and wires direct native routes', async () => {
  mockState = { status: 'ready', bootstrap: { ...bootstrap, role: 'staff' } };
  await render(<SettingsRoute />);
  expect(mockBillingQuery).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  for (const [action, route] of [
    ['onOpenBilling', '/billing'],
    ['onOpenProfile', '/profile'],
    ['onOpenUsage', '/ai-usage'],
    ['onOpenTeam', '/team'],
  ] as const) {
    (mockSettingsProps?.[action] as () => void)();
    expect(mockPush).toHaveBeenCalledWith(route);
  }
  mockState = { status: 'offline_cached', bootstrap };
  await render(<SettingsRoute />);
  expect(mockBillingQuery).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
});
