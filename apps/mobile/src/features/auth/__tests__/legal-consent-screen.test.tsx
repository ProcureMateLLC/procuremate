import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { LegalConsentScreen } from '../legal-consent-screen';

jest.mock('../../../lib/auth/legal-consent', () => ({ acceptLegalConsent: jest.fn() }));

it('saves only after explicit acceptance and continues after persistence succeeds', async () => {
  const save = jest.fn().mockResolvedValue(undefined);
  const onAccepted = jest.fn();
  await render(
    <LegalConsentScreen
      userId="user-1"
      version="current-policy"
      save={save}
      onAccepted={onAccepted}
      onSignOut={jest.fn()}
    />,
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Agree and continue' }));
  expect(save).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('checkbox', { name: 'Accept Terms and Privacy Policy' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Agree and continue' }));
  await waitFor(() => expect(onAccepted).toHaveBeenCalledTimes(1));
  expect(save).toHaveBeenCalledWith('user-1', 'current-policy');
});

it('keeps the user on consent with a retry action when persistence fails', async () => {
  const save = jest.fn().mockRejectedValue(new Error('private auth error'));
  const onAccepted = jest.fn();
  await render(
    <LegalConsentScreen
      userId="user-1"
      version="current-policy"
      save={save}
      onAccepted={onAccepted}
      onSignOut={jest.fn()}
    />,
  );
  await fireEvent.press(screen.getByRole('checkbox', { name: 'Accept Terms and Privacy Policy' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Agree and continue' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(onAccepted).not.toHaveBeenCalled();
  expect(screen.queryByText('private auth error')).toBeNull();
});

it('lets a user decline and sign out without accepting', async () => {
  const onSignOut = jest.fn().mockResolvedValue(undefined);
  const save = jest.fn();
  await render(
    <LegalConsentScreen
      userId="user-1"
      version="current"
      save={save}
      onAccepted={jest.fn()}
      onSignOut={onSignOut}
    />,
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
  expect(onSignOut).toHaveBeenCalledTimes(1);
  expect(save).not.toHaveBeenCalled();
});
