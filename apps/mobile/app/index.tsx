import { Redirect } from 'expo-router';

import { useNativeIntentState } from '../src/providers/native-intent-provider';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function BootstrapGate() {
  const { state } = useSessionBootstrap();
  const nativeIntentState = useNativeIntentState();

  if (state.status === 'signed_out') return <Redirect href="/(auth)/sign-in" />;
  if (state.status === 'onboarding') return <Redirect href="/(onboarding)" />;
  if (nativeIntentState !== 'idle') return null;
  if (state.status === 'ready' || state.status === 'offline_cached') {
    return <Redirect href="/(tabs)/home" />;
  }
  return null;
}
