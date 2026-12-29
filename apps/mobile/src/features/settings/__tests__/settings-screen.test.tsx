import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';

import { PreferencesProvider } from '../../../lib/preferences/preferences-provider';
import { createPreferencesStore } from '../../../lib/preferences/store';
import { PRIVACY_URL, SettingsScreen, TERMS_URL } from '../settings-screen';

const scope = { userId: 'user-1', organizationId: 'org-1' } as const;
async function wrapper(ui: React.ReactElement) {
  const values = new Map<string, string>();
  const store = createPreferencesStore({
    getItem: (key) => Promise.resolve(values.get(key) ?? null),
    removeItem: (key) => {
      values.delete(key);
      return Promise.resolve();
    },
    setItem: (key, value) => {
      values.set(key, value);
      return Promise.resolve();
    },
  });
  return render(
    <PreferencesProvider scope={scope} store={store}>
      {ui}
    </PreferencesProvider>,
  );
}
function props() {
  return {
    lastSyncAt: '2026-08-01T12:00:00.000Z',
    dataSource: 'live' as const,
    onBack: jest.fn(),
    onClearCache: jest.fn().mockResolvedValue(undefined),
    onOpenLegal: jest.fn().mockResolvedValue(undefined),
    onOpenWorkspace: jest.fn(),
    onSignOut: jest.fn().mockResolvedValue(undefined),
    role: 'manager' as const,
  };
}

it('shows identity and direct account actions while retaining staff usage access', async () => {
  const onOpenBilling = jest.fn();
  const onOpenProfile = jest.fn();
  const onOpenUsage = jest.fn();
  const onOpenTeam = jest.fn();
  const input = {
    ...props(),
    onOpenBilling,
    onOpenProfile,
    onOpenUsage,
    onOpenTeam,
    identity: {
      user: { id: 'user-1', displayName: 'Alex Stone', email: 'alex@example.com' },
      organization: { id: 'org-1', name: 'Harbor', vertical: 'homeless_shelter' as const },
      role: 'manager' as const,
    },
  };
  const view = await wrapper(<SettingsScreen {...input} />);
  expect(screen.getByText('Alex Stone')).toBeTruthy();
  expect(screen.getByText('Harbor · Manager')).toBeTruthy();
  for (const name of ['Billing & plan', 'Profile', 'AI usage', 'Team'])
    await fireEvent.press(screen.getByRole('button', { name: new RegExp(`^${name}`) }));
  for (const action of [onOpenBilling, onOpenProfile, onOpenUsage, onOpenTeam])
    expect(action).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: /^Locations|^Cameras/ })).toBeNull();
  await view.unmount();
  await wrapper(<SettingsScreen {...input} role="staff" />);
  expect(screen.queryByRole('button', { name: /^Billing|^Team|^Suppliers/ })).toBeNull();
  expect(screen.getByRole('button', { name: /^AI usage/ })).toBeTruthy();
});

it('exposes an explicit full-size Back to More control', async () => {
  const input = props();
  await wrapper(<SettingsScreen {...input} />);

  const back = screen.getByRole('button', { name: 'Back to More' });
  expect(StyleSheet.flatten(back.props.style).minHeight).toBeGreaterThanOrEqual(44);
  await fireEvent.press(back);
  expect(input.onBack).toHaveBeenCalledTimes(1);
});

it('applies theme, text, and reduced-motion preferences and reports truthful local status', async () => {
  await wrapper(<SettingsScreen {...props()} />);
  await fireEvent.press(screen.getByRole('button', { name: /^Appearance\./ }));
  await fireEvent.press(screen.getByRole('radio', { name: 'Dark' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('DoneSetting applied');
  await fireEvent.press(screen.getByRole('radio', { name: 'Large' }));
  await fireEvent.press(screen.getByRole('switch'));
  await waitFor(() =>
    expect(screen.getByRole('radio', { name: 'Dark' }).props.accessibilityState).toEqual({
      checked: true,
    }),
  );
  await fireEvent.press(screen.getByRole('button', { name: /^Downloaded data\./ }));
  expect(screen.getAllByText('Live workspace data').length).toBeGreaterThan(0);
  expect(
    screen.getByText('Kept on this device until they upload; removed at sign-out'),
  ).toBeTruthy();
  expect(screen.queryByText('Network')).toBeNull();
  expect(screen.queryByText('Pending captures')).toBeNull();
});

it('offers Help & privacy next to the legal links when its native route is wired', async () => {
  const onOpenHelp = jest.fn();
  await wrapper(<SettingsScreen {...props()} onOpenHelp={onOpenHelp} />);
  await fireEvent.press(screen.getByRole('button', { name: /^Privacy and legal\./ }));
  await fireEvent.press(screen.getByRole('button', { name: /^Help & privacy\./ }));
  expect(onOpenHelp).toHaveBeenCalledTimes(1);
});

it('leaves the Help & privacy row out when no native route is wired', async () => {
  await wrapper(<SettingsScreen {...props()} />);
  await fireEvent.press(screen.getByRole('button', { name: /^Privacy and legal\./ }));
  expect(screen.queryByText('Help & privacy')).toBeNull();
});

it('opens the wired workspace, notification rules and account deletion routes', async () => {
  const input = props();
  const onOpenNotificationRules = jest.fn();
  const onDeleteAccount = jest.fn();
  await wrapper(
    <SettingsScreen
      {...input}
      onOpenNotificationRules={onOpenNotificationRules}
      onDeleteAccount={onDeleteAccount}
    />,
  );
  await fireEvent.press(screen.getByRole('button', { name: /^Suppliers & stock limits\./ }));
  await fireEvent.press(screen.getByRole('button', { name: /^Notification rules\./ }));
  await fireEvent.press(screen.getByRole('button', { name: /^Account deletion\./ }));
  expect(input.onOpenWorkspace).toHaveBeenCalledTimes(1);
  expect(onOpenNotificationRules).toHaveBeenCalledTimes(1);
  expect(onDeleteAccount).toHaveBeenCalledTimes(1);
});

it('uses the exact legal URLs and real cache/sign-out actions', async () => {
  const input = props();
  await wrapper(<SettingsScreen {...input} />);
  await fireEvent.press(screen.getByRole('button', { name: /^Privacy and legal\./ }));
  await fireEvent.press(screen.getByRole('link', { name: 'Privacy Policy' }));
  await fireEvent.press(screen.getByRole('link', { name: 'Terms of Service' }));
  await fireEvent.press(screen.getByRole('button', { name: /^Downloaded data\./ }));
  await fireEvent.press(screen.getByRole('button', { name: 'Clear downloaded data' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
  expect(input.onOpenLegal.mock.calls).toEqual([[PRIVACY_URL], [TERMS_URL]]);
  expect(input.onClearCache).toHaveBeenCalledTimes(1);
  expect(input.onSignOut).toHaveBeenCalledTimes(1);
});

it('hides admin handoffs from staff and labels capture persistence truthfully', async () => {
  const input = { ...props(), dataSource: 'offline_copy' as const, role: 'staff' as const };
  await wrapper(<SettingsScreen {...input} onOpenNotificationRules={jest.fn()} />);
  expect(screen.queryByRole('button', { name: /^Suppliers & stock limits\./ })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Notification rules\./ })).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: /^Downloaded data\./ }));
  expect(screen.getAllByText('Offline copy').length).toBeGreaterThan(0);
  expect(
    screen.getByText('Kept on this device until they upload; removed at sign-out'),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Sign out' }).props.accessibilityState).toMatchObject({
    disabled: false,
  });
});
