import type { PropsWithChildren } from 'react';
import { StyleSheet, View } from 'react-native';

import { AppScreen } from '../../components/ui/app-screen';
import { StatePanel } from '../../components/ui/state-panel';
import { useOnboarding } from './onboarding-provider';

export function OnboardingRouteState({ children }: PropsWithChildren) {
  const { loadProblem, loading, persistenceProblem, retryLoad, retryPersistence } = useOnboarding();

  if (loading) {
    return (
      <AppScreen>
        <View style={styles.panel}>
          <StatePanel
            description="Restoring your saved progress and loading facility choices."
            title="Loading workspace setup"
          />
        </View>
      </AppScreen>
    );
  }

  const problem = persistenceProblem ?? loadProblem;
  if (problem !== null) {
    const retry =
      persistenceProblem === null
        ? retryLoad
        : async () => {
            await retryPersistence().catch(() => undefined);
          };
    return (
      <AppScreen>
        <View style={styles.panel}>
          <StatePanel
            actionLabel={problem.retryable ? 'Try again' : undefined}
            description={problem.message}
            onAction={problem.retryable ? retry : undefined}
            title="Workspace setup is unavailable"
            tone="error"
          />
        </View>
      </AppScreen>
    );
  }

  return children;
}

const styles = StyleSheet.create({
  panel: {
    flex: 1,
    justifyContent: 'center',
    padding: 24,
  },
});
