import { MOBILE_API_VERSION, type MobileBootstrap } from '@procuremate/shared-types';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { AccessibilityInfo } from 'react-native';

import RootLayout from '../../../app/_layout';
import AuthLayout from '../../../app/(auth)/_layout';
import ResetPasswordRoute from '../../../app/(auth)/reset-password';
import AuthCallbackRoute from '../../../app/auth/callback';

const mockReplace = jest.fn();
const mockAuthorizePasswordReset = jest.fn();
const mockRevokePasswordReset = jest.fn();
const mockScreenMount = jest.fn();
const mockScreenUnmount = jest.fn();
let mockNativeSplashHidden: (() => void) | undefined;
let mockRouteState: {
  passwordResetAuthorized: boolean;
  status: 'checking' | 'signed_out' | 'onboarding' | 'ready' | 'retry' | 'consent_required';
} = { passwordResetAuthorized: false, status: 'signed_out' };
// `mock`-prefixed on purpose: a jest.mock() factory below reads this fixture,
// and without the prefix jest hoists the whole declaration above the import
// that `MOBILE_API_VERSION` comes from.
const mockReadyBootstrap: MobileBootstrap = {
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
    web_handoff: false,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-08-01T12:00:00.000Z',
};

jest.mock('expo-linking', () => ({
  getInitialURL: jest.fn().mockResolvedValue(null),
  useURL: jest.fn(() => 'procuremate://auth/callback?code=code&sb_flow_id=flow-id-1'),
}));

jest.mock('expo-router', () => {
  const { Text, View } = jest.requireActual('react-native');
  const { useEffect } = jest.requireActual('react');
  function Stack({ children }: { children?: ReactNode }) {
    return <View>{children}</View>;
  }
  Stack.Screen = function MockScreen({ name }: { name: string }) {
    useEffect(() => {
      mockScreenMount(name);
      return () => mockScreenUnmount(name);
    }, [name]);
    return <Text>{`route:${name}`}</Text>;
  };
  Stack.Protected = function MockProtected({
    children,
    guard,
  }: {
    children?: ReactNode;
    guard: boolean;
  }) {
    return guard ? <>{children}</> : null;
  };

  return {
    Redirect: ({ href }: { href: string }) => <Text>{`redirect:${href}`}</Text>,
    Stack,
    useRouter: () => ({ replace: mockReplace }),
  };
});

jest.mock('../session-bootstrap-provider', () => ({
  SessionBootstrapProvider: ({ children }: { children: ReactNode }) => children,
  useSessionBootstrap: () => ({
    authorizePasswordReset: mockAuthorizePasswordReset,
    passwordResetAuthorized: mockRouteState.passwordResetAuthorized,
    retry: jest.fn(),
    revokePasswordReset: mockRevokePasswordReset,
    state:
      mockRouteState.status === 'ready' || mockRouteState.status === 'consent_required'
        ? { status: mockRouteState.status, bootstrap: mockReadyBootstrap, version: 'current' }
        : { status: mockRouteState.status },
  }),
}));

jest.mock('../../features/auth/legal-consent-gate', () => {
  const { Text } = jest.requireActual('react-native');
  return { LegalConsentGate: () => <Text>Review our terms</Text> };
});

jest.mock('../native-intent-provider', () => ({
  NativeIntentProvider: ({ children }: { children: ReactNode }) => children,
  useNativeIntentState: () => 'idle',
}));

jest.mock('../../features/auth/auth-callback-screen', () => {
  const { Text } = jest.requireActual('react-native');
  return {
    AuthCallbackScreen: function MockAuthCallbackScreen({
      onNavigate,
    }: {
      onNavigate: (destination: 'reset_password') => void;
    }) {
      return <Text onPress={() => onNavigate('reset_password')}>Complete recovery</Text>;
    },
  };
});

jest.mock('../../features/auth/auth-route', () => {
  const { Text } = jest.requireActual('react-native');
  return {
    AuthRoute: function MockAuthRoute() {
      return <Text>Functional reset form</Text>;
    },
  };
});

jest.mock('../../components/ui/state-panel', () => {
  const { Text } = jest.requireActual('react-native');
  return {
    StatePanel: function MockStatePanel({ title }: { title: string }) {
      return <Text>{title}</Text>;
    },
  };
});

jest.mock('../app-providers', () => ({
  AppProviders: ({
    children,
    onNativeSplashHidden,
  }: {
    children: ReactNode;
    onNativeSplashHidden: () => void;
  }) => {
    mockNativeSplashHidden = onNativeSplashHidden;
    return children;
  },
}));

jest.mock('../../config/native-runtime', () => ({
  readNativeRuntimeConfig: jest.fn(),
}));

beforeEach(() => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  mockReplace.mockClear();
  mockAuthorizePasswordReset.mockClear();
  mockRevokePasswordReset.mockClear();
  mockScreenMount.mockClear();
  mockScreenUnmount.mockClear();
  mockNativeSplashHidden = undefined;
  mockRouteState = { passwordResetAuthorized: false, status: 'signed_out' };
});

afterEach(() => jest.restoreAllMocks());

it('shows account consent before mounting workspace routes', async () => {
  jest.useFakeTimers();
  try {
    mockRouteState = { passwordResetAuthorized: false, status: 'consent_required' };
    const root = await render(<RootLayout />);
    await act(async () => mockNativeSplashHidden?.());
    await act(async () => jest.advanceTimersByTime(1_500));
    expect(screen.getByText('Review our terms')).toBeTruthy();
    expect(screen.queryByText('route:(tabs)')).toBeNull();
    await root.unmount();
  } finally {
    jest.useRealTimers();
  }
});

it.each(['signed_out', 'ready'] as const)(
  'shows the cold launch for 1.5 visible seconds when already %s',
  async (status) => {
    jest.useFakeTimers();
    try {
      mockRouteState = { passwordResetAuthorized: false, status };
      const root = await render(<RootLayout />);
      const nativeReady = mockNativeSplashHidden;
      const shelfLabel = 'Supply boxes, wipes and soap on a shelf';
      expect(screen.getByLabelText(shelfLabel)).toBeTruthy();
      await act(async () => jest.advanceTimersByTime(10_000));
      expect(screen.getByLabelText(shelfLabel)).toBeTruthy();

      await act(async () => mockNativeSplashHidden?.());
      await act(async () => jest.advanceTimersByTime(1_499));
      expect(screen.getByLabelText(shelfLabel)).toBeTruthy();
      expect(screen.queryByTestId('launch-sweep')).toBeNull();
      await root.rerender(<RootLayout />);
      expect(mockNativeSplashHidden).toBe(nativeReady);
      await act(async () => jest.advanceTimersByTime(1));
      expect(screen.queryByLabelText(shelfLabel)).toBeNull();
      expect(mockScreenMount.mock.calls.filter(([name]) => name === 'auth/callback')).toHaveLength(
        1,
      );
      expect(mockScreenUnmount).not.toHaveBeenCalled();

      for (const nextStatus of ['checking', 'retry', 'ready', 'signed_out'] as const) {
        mockRouteState = { passwordResetAuthorized: false, status: nextStatus };
        await root.rerender(<RootLayout />);
        expect(screen.queryByLabelText(shelfLabel)).toBeNull();
      }
      expect(mockScreenMount.mock.calls.filter(([name]) => name === 'auth/callback')).toHaveLength(
        1,
      );
      expect(
        mockScreenUnmount.mock.calls.filter(([name]) => name === 'auth/callback'),
      ).toHaveLength(0);
      await root.unmount();
    } finally {
      jest.useRealTimers();
    }
  },
);

it('finishes the one-shot launch while a slower bootstrap keeps its loading state', async () => {
  jest.useFakeTimers();
  try {
    mockRouteState = { passwordResetAuthorized: false, status: 'checking' };
    const root = await render(<RootLayout />);
    await act(async () => mockNativeSplashHidden?.());
    await act(async () => jest.advanceTimersByTime(1_500));
    expect(screen.queryByLabelText('Supply boxes, wipes and soap on a shelf')).toBeNull();
    expect(screen.getByText('Getting your workspace ready…')).toBeTruthy();
    expect(screen.getByText('route:auth/callback')).toBeTruthy();
    await root.unmount();
  } finally {
    jest.useRealTimers();
  }
});

it('keeps callback and reset routes mounted across recovery session transitions', async () => {
  const root = await render(<RootLayout />);
  expect(screen.getByText('route:auth/callback')).toBeTruthy();

  mockRouteState = { passwordResetAuthorized: false, status: 'checking' };
  await root.rerender(<RootLayout />);
  expect(screen.getByText('route:auth/callback')).toBeTruthy();

  mockRouteState = { passwordResetAuthorized: false, status: 'ready' };
  await root.rerender(<RootLayout />);
  expect(screen.getByText('route:auth/callback')).toBeTruthy();
  expect(screen.getByText('route:(auth)')).toBeTruthy();

  await root.unmount();
  await render(<AuthCallbackRoute />);
  await fireEvent.press(screen.getByText('Complete recovery'));
  expect(mockAuthorizePasswordReset).toHaveBeenCalledTimes(1);
  expect(mockReplace).toHaveBeenCalledWith('/(auth)/reset-password');

  mockRouteState = { passwordResetAuthorized: true, status: 'ready' };
  await render(<AuthLayout />);
  expect(screen.getByText('route:reset-password')).toBeTruthy();
  await render(<ResetPasswordRoute />);
  expect(screen.getByText('Functional reset form')).toBeTruthy();
});

it('rejects a direct unauthenticated reset route before rendering the form', async () => {
  mockRouteState = { passwordResetAuthorized: false, status: 'signed_out' };

  await render(<ResetPasswordRoute />);

  expect(screen.queryByText('Functional reset form')).toBeNull();
  expect(screen.getByText('redirect:/(auth)/sign-in')).toBeTruthy();
});

it.each(['signed_out', 'onboarding'] as const)('hides product roots while %s', async (status) => {
  mockRouteState = { passwordResetAuthorized: false, status };

  await render(<RootLayout />);

  expect(screen.queryByText('route:timeline')).toBeNull();
  expect(screen.queryByText('route:reports')).toBeNull();
  expect(screen.queryByText('route:reports/[reportKey]')).toBeNull();
  expect(screen.queryByText('route:argus')).toBeNull();
  expect(screen.queryByText('route:notifications')).toBeNull();
  expect(screen.queryByText('route:notifications/[notificationId]')).toBeNull();
});

it('mounts operational roots only for a ready workspace', async () => {
  mockRouteState = { passwordResetAuthorized: false, status: 'ready' };

  await render(<RootLayout />);

  expect(screen.getByText('route:timeline')).toBeTruthy();
  expect(screen.getByText('route:reports')).toBeTruthy();
  expect(screen.getByText('route:reports/[reportKey]')).toBeTruthy();
  expect(screen.getByText('route:argus')).toBeTruthy();
  expect(screen.getByText('route:notifications')).toBeTruthy();
  expect(screen.getByText('route:notifications/[notificationId]')).toBeTruthy();
});

it.each(['ready', 'onboarding'] as const)(
  'hands off an existing sign-in stack when delayed bootstrap becomes %s',
  async (status) => {
    const layout = await render(<AuthLayout />);
    expect(screen.getByText('route:sign-in')).toBeTruthy();

    // The password response can finish before workspace loading. A premature
    // push to a protected Home route cannot be the only way out of this stack.
    mockRouteState = { passwordResetAuthorized: false, status };
    await layout.rerender(<AuthLayout />);

    expect(screen.getByText('redirect:/')).toBeTruthy();
    expect(screen.queryByText('route:sign-in')).toBeNull();
  },
);

it('does not interrupt an authorized password reset when bootstrap is ready', async () => {
  mockRouteState = { passwordResetAuthorized: true, status: 'ready' };
  await render(<AuthLayout />);
  expect(screen.getByText('route:reset-password')).toBeTruthy();
  expect(screen.queryByText('redirect:/')).toBeNull();
});
