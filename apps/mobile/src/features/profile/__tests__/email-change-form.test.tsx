import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { EmailChangeForm } from '../email-change-form';

jest.mock('../../../lib/auth/client', () => ({ updateEmail: jest.fn() }));

it('keeps the current identity until email confirmation and submits only a changed valid address', async () => {
  const save = jest.fn().mockResolvedValue(undefined);
  await render(<EmailChangeForm currentEmail="alex@example.com" save={save} />);
  expect(screen.getByRole('button', { name: 'Change email' })).toBeDisabled();
  await fireEvent.changeText(screen.getByLabelText('Email'), 'invalid');
  expect(screen.getByRole('button', { name: 'Change email' })).toBeDisabled();
  await fireEvent.changeText(screen.getByLabelText('Email'), 'alex.new@example.com');
  await fireEvent.press(screen.getByRole('button', { name: 'Change email' }));
  expect(save).toHaveBeenCalledWith('alex.new@example.com');
  expect(
    screen.getByText('Check your current and new email inboxes for confirmation links.'),
  ).toBeTruthy();
});

it('prevents repeat confirmation requests while a change is pending and allows retry after failure', async () => {
  let rejectChange: (error: Error) => void = () => undefined;
  const save = jest
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectChange = reject;
        }),
    )
    .mockResolvedValueOnce(undefined);
  await render(<EmailChangeForm currentEmail="alex@example.com" save={save} />);
  await fireEvent.changeText(screen.getByLabelText('Email'), 'alex.new@example.com');
  const submit = screen.getByRole('button', { name: 'Change email' });
  await act(async () => {
    submit.props.onClick();
    submit.props.onClick();
  });
  expect(screen.getByRole('button', { name: 'Sending confirmation' })).toBeDisabled();
  expect(screen.getByLabelText('Email')).toHaveProp('editable', false);
  await fireEvent.press(screen.getByRole('button', { name: 'Sending confirmation' }));
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => rejectChange(new Error('Offline')));
  expect(
    screen.getByText('Could not start the email change. Check your connection and try again.'),
  ).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Change email' }));
  expect(save).toHaveBeenCalledTimes(2);
  expect(
    screen.getByText('Check your current and new email inboxes for confirmation links.'),
  ).toBeTruthy();
});
