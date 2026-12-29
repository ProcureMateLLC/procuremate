import { Stack, useRouter } from 'expo-router';
import { Button } from '../../src/components/ui/button';

import { AppScreen } from '../../src/components/ui/app-screen';
import { StatePanel } from '../../src/components/ui/state-panel';
import { OnboardingProvider } from '../../src/features/onboarding/onboarding-provider';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function OnboardingLayout() {
  const router = useRouter();
  const { retry, state } = useSessionBootstrap();
  if (state.status !== 'onboarding') {
    return (
      <AppScreen>
        <StatePanel
          description="Checking your account before workspace setup."
          title="Loading workspace setup"
        />
      </AppScreen>
    );
  }

  return (
    <OnboardingProvider reconcileSession={retry} userId={state.bootstrap.user.id}>
      <Stack screenOptions={{ headerShown: false }} />
      <Button
        label="Delete my account"
        variant="quiet"
        onPress={() => router.push('/account-deletion')}
      />
    </OnboardingProvider>
  );
}
