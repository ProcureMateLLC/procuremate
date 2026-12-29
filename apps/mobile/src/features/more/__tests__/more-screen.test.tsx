import { fireEvent, render, screen } from '@testing-library/react-native';

import { MoreScreen } from '../more-screen';

it('opens Activity from the approved More shortcut', async () => {
  const onActivityPress = jest.fn();
  await render(<MoreScreen onNotificationsPress={jest.fn()} onActivityPress={onActivityPress} />);
  await fireEvent.press(screen.getByRole('button', { name: /Activity/ }));
  expect(onActivityPress).toHaveBeenCalledTimes(1);
});

it('keeps operational tools on Home and account preferences in More', async () => {
  const onNotificationsPress = jest.fn();
  await render(<MoreScreen onNotificationsPress={onNotificationsPress} />);
  await fireEvent.press(screen.getByRole('button', { name: /Notifications/ }));
  expect(onNotificationsPress).toHaveBeenCalledTimes(1);
  for (const title of [
    'Ask Argus',
    'Requests',
    'Receiving',
    'Invoices',
    'Timeline',
    'Reports',
    'Cameras',
  ]) {
    expect(screen.queryByText(title)).toBeNull();
  }
});

it('adds Profile and Settings only when their native routes are wired', async () => {
  const onProfilePress = jest.fn();
  const onSettingsPress = jest.fn();
  await render(
    <MoreScreen
      onNotificationsPress={jest.fn()}
      onProfilePress={onProfilePress}
      onSettingsPress={onSettingsPress}
    />,
  );
  await fireEvent.press(screen.getByRole('button', { name: /Profile/ }));
  await fireEvent.press(screen.getByRole('button', { name: /Settings/ }));
  expect(onProfilePress).toHaveBeenCalledTimes(1);
  expect(onSettingsPress).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Your account and workspace.')).toBeTruthy();
  expect(screen.queryByText(/Argus usage/)).toBeNull();
});

it('offers Help & privacy only when their native routes are wired', async () => {
  const onHelpPress = jest.fn();
  await render(<MoreScreen onHelpPress={onHelpPress} onNotificationsPress={jest.fn()} />);
  await fireEvent.press(screen.getByRole('button', { name: /Help & privacy/ }));
  expect(onHelpPress).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/on the web/)).toBeNull();
});
