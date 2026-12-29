import { Redirect, Stack } from 'expo-router';

import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function AuthLayout() {
  const { passwordResetAuthorized, state } = useSessionBootstrap();
  const signedOut = state.status === 'signed_out';

  // Password/OAuth completion can navigate before bootstrap enables protected
  // routes. Once ready, leave this otherwise-empty auth stack through the root
  // gate, which also preserves pending native intents and onboarding routing.
  if (
    !passwordResetAuthorized &&
    (state.status === 'ready' || state.status === 'offline_cached' || state.status === 'onboarding')
  ) {
    return <Redirect href="/" />;
  }

  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Protected guard={signedOut}>
        <Stack.Screen name="sign-in" />
        <Stack.Screen name="sign-up" />
        <Stack.Screen name="recovery" />
      </Stack.Protected>
      <Stack.Protected guard={passwordResetAuthorized}>
        <Stack.Screen name="reset-password" />
      </Stack.Protected>
    </Stack>
  );
}
