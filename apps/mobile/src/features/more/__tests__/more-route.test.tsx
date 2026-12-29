import { MOBILE_API_VERSION, type MobileBootstrap } from '@procuremate/shared-types';
import { fireEvent, render, screen } from '@testing-library/react-native';

import MoreRoute from '../../../../app/(tabs)/more';

const mockPush = jest.fn();

jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush }),
}));

jest.mock('../live-more-screen', () => {
  const { Text } = jest.requireActual('react-native');
  return {
    LiveMoreScreen: ({
      onHelpPress,
      onNotificationsPress,
    }: {
      onHelpPress: () => void;
      onNotificationsPress: () => void;
    }) => (
      <>
        <Text onPress={onHelpPress}>Open Help route</Text>
        <Text onPress={onNotificationsPress}>Open Notifications route</Text>
      </>
    ),
  };
});

// `mock`-prefixed on purpose: a jest.mock() factory below reads this fixture,
// and without the prefix jest hoists the whole declaration above the import
// that `MOBILE_API_VERSION` comes from.
const mockBootstrap: MobileBootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor', vertical: 'homeless_shelter' },
  role: 'staff',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: false,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-08-01T12:00:00.000Z',
};

jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({ state: { status: 'ready', bootstrap: mockBootstrap } }),
}));

jest.mock('../../../lib/api/web-handoff', () => ({
  mobileWebHandoff: { open: jest.fn() },
}));

it('wires the More Help and Notifications rows to exact landed routes', async () => {
  await render(<MoreRoute />);
  await fireEvent.press(screen.getByText('Open Help route'));
  await fireEvent.press(screen.getByText('Open Notifications route'));

  expect(mockPush).toHaveBeenCalledWith('/help');
  expect(mockPush).toHaveBeenCalledWith('/notifications');
});
