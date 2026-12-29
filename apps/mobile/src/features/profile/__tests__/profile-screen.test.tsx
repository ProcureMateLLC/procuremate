import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';

import { ProfileScreen } from '../profile-screen';

const bootstrap = {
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
} as const;

it('exposes an explicit full-size Back to More control', async () => {
  const onBack = jest.fn();
  await render(<ProfileScreen bootstrap={bootstrap} onBack={onBack} usage={null} />);

  const back = screen.getByRole('button', { name: 'Back to More' });
  expect(StyleSheet.flatten(back.props.style).minHeight).toBeGreaterThanOrEqual(44);
  await fireEvent.press(back);
  expect(onBack).toHaveBeenCalledTimes(1);
});

it('shows the real operational identity and exact source-backed organization AI usage', async () => {
  await render(
    <ProfileScreen
      bootstrap={bootstrap}
      onBack={jest.fn()}
      usage={{
        included_micros: 10_000_000,
        included_used_micros: 4_300_000,
        available_micros: 5_700_000,
        pct_used: 43,
        blocked: false,
        period_start: '2026-08-01T00:00:00.000Z',
      }}
    />,
  );
  expect(screen.getByText('Alex Stone')).toBeTruthy();
  expect(screen.getByText('Manager · Harbor')).toBeTruthy();
  expect(screen.getByText('Homeless Shelter')).toBeTruthy();
  expect(screen.getByText('430 of 1,000 monthly Argus tokens used')).toBeTruthy();
  expect(screen.getByText('43%')).toBeTruthy();
  expect(screen.getByText('AI usage')).toBeTruthy();
  expect(screen.getByLabelText('43% of monthly AI usage used')).toBeTruthy();
  expect(screen.queryByText('Argus usage')).toBeNull();
});

it('falls back safely for a null-era cached name and hides manager-only controls from staff', async () => {
  await render(
    <ProfileScreen
      bootstrap={{
        ...bootstrap,
        user: { id: 'user-1', email: 'alex.stock@example.com' },
        role: 'staff',
      }}
      onBack={jest.fn()}
      usage={null}
    />,
  );
  expect(screen.getByText('alex.stock')).toBeTruthy();
  expect(screen.queryByText('Manage team')).toBeNull();
});

it('opens native team and billing administration', async () => {
  const open = jest.fn();
  await render(
    <ProfileScreen
      bootstrap={bootstrap}
      onBack={jest.fn()}
      onOpenAdministration={open}
      usage={null}
    />,
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Manage team' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Manage billing' }));
  expect(open.mock.calls).toEqual([['team'], ['billing']]);
});
