import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileNotificationAction,
} from '@procuremate/shared-types';
import { fireEvent, render, screen } from '@testing-library/react-native';

import NotificationResolverRoute from '../../../../app/notifications/[notificationId]';
import NotificationsRoute from '../../../../app/notifications';
import { mobileWebHandoff } from '../../../lib/api/web-handoff';

const mockBack = jest.fn();
const mockCanGoBack = jest.fn();
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockNotificationId = '11111111-1111-4111-8111-111111111111';
const mockNativeAction: MobileNotificationAction = {
  kind: 'native',
  destination: { screen: 'track', filter: 'needs_review' },
};
const mockWebAction: MobileNotificationAction = { kind: 'web_handoff', destination: 'camera' };
let mockSessionStatus: 'ready' | 'offline_cached' = 'ready';
let mockWebHandoffCapability = true;
const mockBootstrap: MobileBootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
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
  unreadNotifications: 1,
  serverTime: '2026-08-01T12:00:00.000Z',
};

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ notificationId: mockNotificationId }),
  useRouter: () => ({
    back: mockBack,
    canGoBack: mockCanGoBack,
    push: mockPush,
    replace: mockReplace,
  }),
}));

jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({
    state: {
      status: mockSessionStatus,
      bootstrap: {
        ...mockBootstrap,
        capabilities: {
          ...mockBootstrap.capabilities,
          web_handoff: mockWebHandoffCapability,
        },
      },
    },
  }),
}));

jest.mock('../notifications-screen', () => {
  const { Text } = jest.requireActual('react-native');
  return {
    NotificationsScreen: ({
      mutationsEnabled,
      onAction,
      onBack,
      webHandoffAvailable,
    }: {
      mutationsEnabled: boolean;
      onAction: (action: MobileNotificationAction) => void | Promise<void>;
      onBack: () => void;
      webHandoffAvailable: boolean;
    }) => (
      <>
        <Text>
          {mutationsEnabled ? 'Notification writes enabled' : 'Notification writes disabled'}
        </Text>
        <Text>{webHandoffAvailable ? 'Web handoff available' : 'Web handoff unavailable'}</Text>
        <Text onPress={() => onAction(mockNativeAction)}>Open native action</Text>
        <Text onPress={() => onAction(mockWebAction)}>Open web action</Text>
        <Text onPress={onBack}>Back</Text>
      </>
    ),
  };
});

jest.mock('../notification-resolver-screen', () => {
  const { Text } = jest.requireActual('react-native');
  return {
    NotificationResolverScreen: ({
      mutationsEnabled,
      onBack,
      onResolve,
      webHandoffAvailable,
    }: {
      mutationsEnabled: boolean;
      onBack: () => void;
      onResolve: (action: MobileNotificationAction) => void | Promise<void>;
      webHandoffAvailable: boolean;
    }) => (
      <>
        <Text>{mutationsEnabled ? 'Resolver writes enabled' : 'Resolver writes disabled'}</Text>
        <Text>
          {webHandoffAvailable ? 'Resolver handoff available' : 'Resolver handoff unavailable'}
        </Text>
        <Text onPress={() => onResolve(mockNativeAction)}>Resolve native action</Text>
        <Text onPress={() => onResolve(mockWebAction)}>Resolve web action</Text>
        <Text onPress={onBack}>Resolver back</Text>
      </>
    ),
  };
});

jest.mock('../../../lib/api/web-handoff', () => ({
  mobileWebHandoff: { open: jest.fn().mockResolvedValue(undefined) },
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockCanGoBack.mockReturnValue(false);
  mockSessionStatus = 'ready';
  mockWebHandoffCapability = true;
});

it('opens native and signed web actions from the list without trusting raw hrefs', async () => {
  await render(<NotificationsRoute />);

  expect(screen.getByText('Notification writes enabled')).toBeTruthy();
  await fireEvent.press(screen.getByText('Open native action'));
  await fireEvent.press(screen.getByText('Open web action'));
  await fireEvent.press(screen.getByText('Back'));

  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/track',
    params: { tab: 'needs_review' },
  });
  expect(mobileWebHandoff.open).toHaveBeenCalledWith('camera');
  expect(mockReplace).toHaveBeenCalledWith('/home');
});

it('replaces resolver routes with exact native actions and returns after a web handoff', async () => {
  await render(<NotificationResolverRoute />);

  expect(screen.getByText('Resolver writes enabled')).toBeTruthy();
  await fireEvent.press(screen.getByText('Resolve native action'));
  expect(mockReplace).toHaveBeenCalledWith({
    pathname: '/track',
    params: { tab: 'needs_review' },
  });

  await fireEvent.press(screen.getByText('Resolve web action'));
  expect(mobileWebHandoff.open).toHaveBeenCalledWith('camera');
  expect(mockReplace).toHaveBeenCalledWith('/notifications');

  await fireEvent.press(screen.getByText('Resolver back'));
  expect(mockReplace).toHaveBeenCalledWith('/notifications');
});

it('keeps native list actions available offline while suppressing web handoffs', async () => {
  mockSessionStatus = 'offline_cached';
  await render(<NotificationsRoute />);

  expect(screen.getByText('Web handoff unavailable')).toBeTruthy();
  expect(screen.getByText('Notification writes disabled')).toBeTruthy();
  await fireEvent.press(screen.getByText('Open native action'));
  await fireEvent.press(screen.getByText('Open web action'));

  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/track',
    params: { tab: 'needs_review' },
  });
  expect(mobileWebHandoff.open).not.toHaveBeenCalled();
});

it('suppresses resolver web handoffs when the server capability is unavailable', async () => {
  mockWebHandoffCapability = false;
  await render(<NotificationResolverRoute />);

  expect(screen.getByText('Resolver handoff unavailable')).toBeTruthy();
  await fireEvent.press(screen.getByText('Resolve web action'));

  expect(mobileWebHandoff.open).not.toHaveBeenCalled();
  expect(mockReplace).not.toHaveBeenCalledWith('/notifications');
});
