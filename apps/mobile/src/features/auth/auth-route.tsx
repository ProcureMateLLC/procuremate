import { useRouter } from 'expo-router';

import { AuthScreen, type AuthNavigationTarget, type AuthScreenMode } from './auth-screen';

type AuthRouteProps = Readonly<{
  mode: AuthScreenMode;
}>;

export function AuthRoute({ mode }: AuthRouteProps) {
  const router = useRouter();

  const navigate = (target: AuthNavigationTarget): void => {
    switch (target) {
      case 'sign_in':
        router.replace('/(auth)/sign-in');
        return;
      case 'sign_up':
        router.replace('/(auth)/sign-up');
        return;
      case 'recovery':
        router.replace('/(auth)/recovery');
        return;
      case 'onboarding':
        router.replace('/(onboarding)/facility');
        return;
      case 'home':
        router.replace('/(tabs)/home');
    }
  };

  return <AuthScreen mode={mode} onNavigate={navigate} />;
}
