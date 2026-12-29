import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccountDeletionScreen } from '../account-deletion-screen';

const none = { enabled: true, status: 'none' as const, requestedAt: null };
const pending = { enabled: true, status: 'pending' as const, requestedAt: '2026-09-05T12:00:00Z' };
function props() {
  return {
    email: 'person@example.com',
    onBack: jest.fn(),
    load: jest.fn().mockResolvedValue(none),
    request: jest.fn().mockResolvedValue(pending),
    cancel: jest.fn().mockResolvedValue({ ...pending, status: 'cancelled' }),
  };
}

it('requires an exact confirmation and reports a request, never a completed deletion', async () => {
  const input = props();
  await render(<AccountDeletionScreen {...input} />);
  const button = await screen.findByRole('button', { name: 'Confirm deletion request' });
  expect(button).toBeDisabled();
  expect(input.request).not.toHaveBeenCalled();
  await fireEvent.changeText(screen.getByLabelText('Type DELETE MY ACCOUNT to confirm'), 'DELETE');
  expect(button).toBeDisabled();
  await fireEvent.changeText(
    screen.getByLabelText('Type DELETE MY ACCOUNT to confirm'),
    'DELETE MY ACCOUNT',
  );
  await fireEvent.press(button);
  await screen.findByText('Deletion requested');
  expect(input.request).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/Your account has not been deleted/)).toBeTruthy();
});

it('allows cancellation of a pending request without requesting another deletion', async () => {
  const input = props();
  input.load.mockResolvedValue(pending);
  await render(<AccountDeletionScreen {...input} />);
  await fireEvent.press(await screen.findByRole('button', { name: 'Cancel deletion request' }));
  await screen.findByText('Deletion cancelled');
  expect(input.cancel).toHaveBeenCalledTimes(1);
  expect(input.request).not.toHaveBeenCalled();
});

it('shows retry after a lost response and never claims success', async () => {
  const input = props();
  input.request.mockRejectedValue(new Error('private server details'));
  await render(<AccountDeletionScreen {...input} />);
  await screen.findByRole('button', { name: 'Confirm deletion request' });
  await fireEvent.changeText(
    screen.getByLabelText('Type DELETE MY ACCOUNT to confirm'),
    'DELETE MY ACCOUNT',
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Confirm deletion request' }));
  await screen.findByText('Could not update your request');
  expect(screen.queryByText('Deletion requested')).toBeNull();
  expect(screen.queryByText('private server details')).toBeNull();
  input.load.mockResolvedValue(pending);
  await fireEvent.press(screen.getByRole('button', { name: 'Check status' }));
  await screen.findByText('Deletion requested');
});

it('keeps requests unavailable until the server enables the reviewed process', async () => {
  const input = props();
  input.load.mockResolvedValue({ ...none, enabled: false });
  await render(<AccountDeletionScreen {...input} />);
  await screen.findByText('Account deletion is not available yet');
  expect(screen.queryByRole('button', { name: 'Confirm deletion request' })).toBeNull();
  expect(input.request).not.toHaveBeenCalled();
});

it('blocks double submissions while the first request is unresolved', async () => {
  const input = props();
  let finish!: (value: typeof pending) => void;
  input.request.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await render(<AccountDeletionScreen {...input} />);
  const button = await screen.findByRole('button', { name: 'Confirm deletion request' });
  await fireEvent.changeText(
    screen.getByLabelText('Type DELETE MY ACCOUNT to confirm'),
    'DELETE MY ACCOUNT',
  );
  await fireEvent.press(button);
  await fireEvent.press(button);
  expect(input.request).toHaveBeenCalledTimes(1);
  finish(pending);
  await waitFor(() => expect(screen.getByText('Deletion requested')).toBeTruthy());
});
