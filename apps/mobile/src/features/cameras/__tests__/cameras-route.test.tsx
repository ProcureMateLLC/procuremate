import { MOBILE_API_VERSION, type MobileBootstrap } from '@procuremate/shared-types';
import { render } from '@testing-library/react-native';

import CamerasRoute from '../../../../app/cameras';

const mockBack = jest.fn();
const mockCanDismiss = jest.fn(() => false);
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockHandoffOpen = jest.fn().mockResolvedValue(undefined);
let mockCamerasProps: Record<string, unknown> | null = null;
let mockState: Readonly<{ status: string; bootstrap?: MobileBootstrap }>;

jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual<{
    useEffect: (effect: () => undefined | (() => void), deps: unknown[]) => void;
  }>('react');
  return {
    // The route is in front for the whole test: run the focus effect on mount
    // and its cleanup on unmount, exactly as the navigator would.
    useFocusEffect: (effect: () => undefined | (() => void)) => {
      useEffect(effect, [effect]);
    },
    useRouter: () => ({
      back: mockBack,
      canDismiss: mockCanDismiss,
      push: mockPush,
      replace: mockReplace,
    }),
  };
});
jest.mock('../../../lib/api/web-handoff', () => ({
  mobileWebHandoff: { open: (destination: unknown) => mockHandoffOpen(destination) },
}));
jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({ state: mockState }),
}));
jest.mock('../cameras-screen', () => ({
  CamerasScreen: (props: Record<string, unknown>) => {
    mockCamerasProps = props;
    return null;
  },
}));

const bootstrap: MobileBootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Maple Park', vertical: 'nursing_home' },
  role: 'manager',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: true,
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
  serverTime: '2026-09-02T12:00:00.000Z',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockCanDismiss.mockReturnValue(false);
  mockCamerasProps = null;
  mockState = { status: 'ready', bootstrap };
});

it('wires the live bootstrap, focus-gated polling, the review queue, the hand-off and back', async () => {
  const view = await render(<CamerasRoute />);

  expect(mockCamerasProps).toMatchObject({
    bootstrap,
    canUseWebHandoff: true,
    focused: true,
  });
  const props = mockCamerasProps as {
    onBack: () => void;
    onOpenWebHandoff: (destination: 'camera') => Promise<void>;
    onReviewPress: () => void;
  };
  props.onReviewPress();
  expect(mockPush).toHaveBeenCalledWith('/track/review');
  await props.onOpenWebHandoff('camera');
  expect(mockHandoffOpen).toHaveBeenCalledWith('camera');
  props.onBack();
  expect(mockBack).not.toHaveBeenCalled();
  expect(mockReplace).toHaveBeenCalledWith('/home');

  // Leaving the screen stops the polling.
  await view.unmount();
});

it('pops instead of replacing when a screen sits underneath', async () => {
  mockCanDismiss.mockReturnValue(true);
  await render(<CamerasRoute />);
  (mockCamerasProps as { onBack: () => void }).onBack();
  expect(mockBack).toHaveBeenCalledTimes(1);
  expect(mockReplace).not.toHaveBeenCalled();
});

it('withholds the web hand-off from an offline copy of the workspace', async () => {
  mockState = { status: 'offline_cached', bootstrap };
  await render(<CamerasRoute />);
  expect(mockCamerasProps).toMatchObject({ canUseWebHandoff: false });
});

it('renders nothing outside an authorized product state', async () => {
  mockState = { status: 'signed_out' };
  const view = await render(<CamerasRoute />);
  expect(view.toJSON()).toBeNull();
  expect(mockCamerasProps).toBeNull();
});
