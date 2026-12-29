import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { AuthScreen } from '../auth-screen';
import { AuthCallbackScreen } from '../auth-callback-screen';
import { RecoveryForm } from '../recovery-form';
import { ResetPasswordForm } from '../reset-password-form';
import { SignInForm } from '../sign-in-form';
import { SignUpForm } from '../sign-up-form';

jest.mock('../../../lib/auth/client', () => ({
  sendRecovery: jest.fn(),
  signIn: jest.fn(),
  signUp: jest.fn(),
  startGoogleSignIn: jest.fn(),
  updatePassword: jest.fn(),
}));

jest.mock('../../../lib/auth/callback', () => ({
  AuthCallbackRestartError: class AuthCallbackRestartError extends Error {
    restartTarget: 'sign_in' | 'sign_up' | 'recovery';

    constructor(message: string, target: 'sign_in' | 'sign_up' | 'recovery') {
      super(message);
      this.restartTarget = target;
    }
  },
  completeAuthCallback: jest.fn(),
}));

it('starts Google sign-in without asking returning users to accept again', async () => {
  const googleAction = jest.fn();
  await render(
    <SignInForm
      googleAction={googleAction}
      onCreateAccount={jest.fn()}
      onForgotPassword={jest.fn()}
    />,
  );
  expect(screen.queryByRole('checkbox')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Continue with Google' }));
  expect(googleAction).toHaveBeenCalledTimes(1);
});

it('authenticates a new account before the shared account consent gate', async () => {
  const create = jest.fn().mockResolvedValue('signed_in');
  await render(<SignUpForm onBack={jest.fn()} signUpAction={create} />);
  await fireEvent.changeText(screen.getByLabelText('Full name'), 'Alex Stone');
  await fireEvent.changeText(screen.getByLabelText('Email'), 'alex@example.com');
  await fireEvent.changeText(screen.getByLabelText('Password'), 'long-enough-password');
  expect(screen.queryByRole('checkbox')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Create account' }));
  expect(create).toHaveBeenCalledWith({
    fullName: 'Alex Stone',
    email: 'alex@example.com',
    password: 'long-enough-password',
  });
});

it('shows neutral confirmation copy after account creation needs email confirmation', async () => {
  await render(
    <SignUpForm
      googleAction={jest.fn()}
      onBack={jest.fn()}
      signUpAction={jest.fn().mockResolvedValue('confirm_email')}
    />,
  );
  await fireEvent.changeText(screen.getByLabelText('Full name'), 'Alex Stone');
  await fireEvent.changeText(screen.getByLabelText('Email'), 'alex@example.com');
  await fireEvent.changeText(screen.getByLabelText('Password'), 'long-enough-password');

  await act(async () => {
    screen.getByRole('button', { name: 'Create account' }).props.onClick();
    await Promise.resolve();
  });

  expect(
    screen.getByText('Check your inbox to confirm your account, then return here to sign in.'),
  ).toBeTruthy();
});

it('opens the recovery screen from forgot password', async () => {
  const onNavigate = jest.fn();
  await render(<AuthScreen mode="sign_in" onNavigate={onNavigate} />);

  await fireEvent.press(screen.getByRole('button', { name: 'Forgot password?' }));

  expect(onNavigate).toHaveBeenCalledWith('recovery');
});

it('toggles password visibility without changing the entered password', async () => {
  await render(
    <SignInForm
      googleAction={jest.fn()}
      onCreateAccount={jest.fn()}
      onForgotPassword={jest.fn()}
      signInAction={jest.fn()}
    />,
  );
  const password = screen.getByLabelText('Password');
  await fireEvent.changeText(password, 'still-secret');

  expect(password.props.secureTextEntry).toBe(true);
  await fireEvent.press(screen.getByRole('button', { name: 'Show password' }));
  expect(screen.getByLabelText('Password').props.secureTextEntry).toBe(false);
  expect(screen.getByDisplayValue('still-secret')).toBeTruthy();
});

it('accepts only one sign-in submission while the request is loading', async () => {
  let finish: (() => void) | undefined;
  const signInAction = jest.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  await render(
    <SignInForm
      googleAction={jest.fn()}
      onCreateAccount={jest.fn()}
      onForgotPassword={jest.fn()}
      signInAction={signInAction}
    />,
  );
  await fireEvent.changeText(screen.getByLabelText('Email'), 'alex@example.com');
  await fireEvent.changeText(screen.getByLabelText('Password'), 'password');
  const submit = screen.getByRole('button', { name: 'Sign in' });

  await act(async () => {
    submit.props.onClick();
    submit.props.onClick();
  });

  expect(signInAction).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Signing in', busy: true })).toBeTruthy();

  await act(async () => {
    finish?.();
    await Promise.resolve();
  });
});

it('shows a friendly error without clearing the entered email', async () => {
  const signInAction = jest.fn(() => Promise.reject(new Error('Invalid login credentials')));
  await render(
    <SignInForm
      googleAction={jest.fn()}
      onCreateAccount={jest.fn()}
      onForgotPassword={jest.fn()}
      signInAction={signInAction}
    />,
  );
  await fireEvent.changeText(screen.getByLabelText('Email'), 'alex@example.com');
  await fireEvent.changeText(screen.getByLabelText('Password'), 'wrong-password');

  await act(async () => {
    screen.getByRole('button', { name: 'Sign in' }).props.onClick();
    await Promise.resolve();
  });

  expect(screen.getByDisplayValue('alex@example.com')).toBeTruthy();
  expect(screen.getByRole('alert')).toHaveTextContent('Wrong email or password.');
});

it('offers one clear recovery retry and then confirms without account disclosure', async () => {
  const sendRecoveryAction = jest
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(undefined);
  await render(<RecoveryForm onBack={jest.fn()} sendRecoveryAction={sendRecoveryAction} />);
  await fireEvent.changeText(screen.getByLabelText('Email'), 'alex@example.com');

  await act(async () => {
    screen.getByRole('button', { name: 'Send reset link' }).props.onClick();
    await Promise.resolve();
  });
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Could not send a reset link. Check your connection and try again.',
  );
  expect(screen.getByDisplayValue('alex@example.com')).toBeTruthy();

  await act(async () => {
    screen.getByRole('button', { name: 'Try again' }).props.onClick();
    await Promise.resolve();
  });
  const confirmation = screen.getByText(
    'If an account exists for that email, a reset link is on its way.',
  );
  expect(confirmation.props.accessibilityLiveRegion).toBe('polite');
  expect(sendRecoveryAction).toHaveBeenCalledTimes(2);
});

it('requires matching reset passwords and completes the recovery session', async () => {
  const updatePasswordAction = jest.fn().mockResolvedValue(undefined);
  const onComplete = jest.fn();
  await render(
    <ResetPasswordForm onComplete={onComplete} updatePasswordAction={updatePasswordAction} />,
  );
  await fireEvent.changeText(screen.getByLabelText('New password'), 'new-password');
  await fireEvent.changeText(screen.getByLabelText('Confirm new password'), 'different-password');

  expect(screen.getByRole('button', { name: 'Update password' }).props.accessibilityState).toEqual(
    expect.objectContaining({ disabled: true }),
  );

  await fireEvent.changeText(screen.getByLabelText('Confirm new password'), 'new-password');
  await act(async () => {
    screen.getByRole('button', { name: 'Update password' }).props.onClick();
    await Promise.resolve();
  });

  expect(updatePasswordAction).toHaveBeenCalledWith('new-password');
  expect(onComplete).toHaveBeenCalledTimes(1);
});

it('routes only the validated result returned by callback completion', async () => {
  const onNavigate = jest.fn();
  const completeAction = jest.fn().mockResolvedValue({ destination: 'reset_password' });

  await render(
    <AuthCallbackScreen
      completeAction={completeAction}
      onNavigate={onNavigate}
      onRestart={jest.fn()}
      url="procuremate://auth/callback?code=one-time&sb_flow_id=11111111111111111111111111111111"
    />,
  );

  await act(async () => {
    await Promise.resolve();
  });

  expect(onNavigate).toHaveBeenCalledWith('reset_password');
  expect(completeAction).toHaveBeenCalledTimes(1);
});

it('consumes a failed callback once and restarts the originating auth surface', async () => {
  const callbackModule = jest.requireMock('../../../lib/auth/callback') as {
    AuthCallbackRestartError: new (message: string, target: 'sign_up') => Error;
  };
  const onNavigate = jest.fn();
  const onRestart = jest.fn();
  const completeAction = jest
    .fn()
    .mockRejectedValue(new callbackModule.AuthCallbackRestartError('exchange failed', 'sign_up'));
  const callbackUrl =
    'procuremate://auth/callback?code=retry-once&sb_flow_id=11111111111111111111111111111111';

  await render(
    <AuthCallbackScreen
      completeAction={completeAction}
      onNavigate={onNavigate}
      onRestart={onRestart}
      url={callbackUrl}
    />,
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Could not finish authentication. Start again to continue.',
  );

  await fireEvent.press(screen.getByRole('button', { name: 'Start over' }));

  expect(completeAction).toHaveBeenCalledTimes(1);
  expect(completeAction).toHaveBeenCalledWith(callbackUrl);
  expect(onRestart).toHaveBeenCalledWith('sign_up');
  expect(onNavigate).not.toHaveBeenCalled();
});
