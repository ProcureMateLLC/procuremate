import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as AppleAuthentication from 'expo-apple-authentication';
import type * as ReactModule from 'react';
import type * as NativeModule from 'react-native';
import { AppleAuthButton } from '../apple-auth-button';
import { SignInForm } from '../sign-in-form';
import { SignUpForm } from '../sign-up-form';

jest.mock('expo-apple-authentication', () => ({
  isAvailableAsync: jest.fn(async () => true),
  AppleAuthenticationButtonStyle: { WHITE: 0, BLACK: 1 },
  AppleAuthenticationButtonType: { CONTINUE: 2 },
  AppleAuthenticationButton: (props: Record<string, unknown>) => {
    const React = jest.requireActual<typeof ReactModule>('react');
    const { Pressable } = jest.requireActual<typeof NativeModule>('react-native');
    return React.createElement(Pressable, { ...props, accessibilityRole: 'button' });
  },
}));
jest.mock('../../../lib/auth/apple', () => ({ signInWithApple: jest.fn() }));
jest.mock('../../../lib/auth/client', () => ({
  signIn: jest.fn(),
  signUp: jest.fn(),
  startGoogleSignIn: jest.fn(),
}));
jest.mock('../../../lib/auth/callback', () => ({ completeAuthCallback: jest.fn() }));

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(AppleAuthentication.isAvailableAsync).mockResolvedValue(true);
});

it.each(['sign-in', 'sign-up'])(
  'starts Apple %s without repeating consent and routes the session through bootstrap',
  async (mode) => {
    const action = jest.fn(async () => 'signed_in' as const);
    const navigate = jest.fn();
    await render(
      mode === 'sign-in' ? (
        <SignInForm
          appleAction={action}
          onAuthenticated={navigate}
          onCreateAccount={jest.fn()}
          onForgotPassword={jest.fn()}
        />
      ) : (
        <SignUpForm appleAction={action} onAuthenticated={navigate} onBack={jest.fn()} />
      ),
    );
    const button = await screen.findByRole('button', { name: 'Continue with Apple' });
    expect(screen.queryByRole('checkbox')).toBeNull();
    await fireEvent.press(button);
    expect(action).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith(mode === 'sign-in' ? 'home' : 'onboarding');
  },
);
it('keeps a cancelled Apple attempt on the form without an error', async () => {
  const navigate = jest.fn();
  await render(
    <SignInForm
      appleAction={async () => 'cancelled'}
      onAuthenticated={navigate}
      onCreateAccount={jest.fn()}
      onForgotPassword={jest.fn()}
    />,
  );
  await screen.findByRole('button', { name: 'Continue with Apple' });
  await fireEvent.press(screen.getByRole('button', { name: 'Continue with Apple' }));
  expect(navigate).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
});
it('offers email after an Apple service error without exposing native error contents', async () => {
  await render(
    <SignInForm
      appleAction={async () => {
        throw new Error('private token');
      }}
      onCreateAccount={jest.fn()}
      onForgotPassword={jest.fn()}
    />,
  );
  await screen.findByRole('button', { name: 'Continue with Apple' });
  await fireEvent.press(screen.getByRole('button', { name: 'Continue with Apple' }));
  expect(
    screen.getByText('Could not sign in with Apple. Please try again or use email.'),
  ).toBeTruthy();
  expect(screen.queryByText('private token')).toBeNull();
  expect(screen.getByLabelText('Email')).toBeTruthy();
});
it('hides Apple when the native service is unavailable', async () => {
  jest.mocked(AppleAuthentication.isAvailableAsync).mockResolvedValue(false);
  await render(<AppleAuthButton disabled={false} loading={false} onPress={jest.fn()} />);
  await waitFor(() => expect(AppleAuthentication.isAvailableAsync).toHaveBeenCalled());
  expect(screen.queryByRole('button')).toBeNull();
});
