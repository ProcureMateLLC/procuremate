import * as Linking from 'expo-linking';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';

import { AuthCallbackScreen } from '../../src/features/auth/auth-callback-screen';
import type { AuthCallbackDestination } from '../../src/lib/auth/callback';
import type { AuthRestartTarget } from '../../src/lib/auth/auth-intent';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function AuthCallbackRoute() {
  const liveUrl = Linking.useURL();
  const router = useRouter();
  const { authorizePasswordReset } = useSessionBootstrap();
  const [initialUrl, setInitialUrl] = useState<string | null>(null);

  useEffect(() => {
    if (liveUrl !== null) return;
    let active = true;
    void Linking.getInitialURL().then((url) => {
      if (active) setInitialUrl(url);
    });
    return () => {
      active = false;
    };
  }, [liveUrl]);

  const navigate = (destination: AuthCallbackDestination): void => {
    switch (destination) {
      case 'reset_password':
        authorizePasswordReset();
        router.replace('/(auth)/reset-password');
        return;
      case 'onboarding':
        router.replace('/(onboarding)/facility');
        return;
      case 'home':
        router.replace('/(tabs)/home');
    }
  };

  const restart = (target: AuthRestartTarget): void => {
    switch (target) {
      case 'sign_up':
        router.replace('/(auth)/sign-up');
        return;
      case 'recovery':
        router.replace('/(auth)/recovery');
        return;
      case 'sign_in':
        router.replace('/(auth)/sign-in');
    }
  };

  return (
    <AuthCallbackScreen onNavigate={navigate} onRestart={restart} url={liveUrl ?? initialUrl} />
  );
}
