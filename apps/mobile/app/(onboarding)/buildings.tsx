import { useEffect } from 'react';
import { useRouter } from 'expo-router';

import { BuildingsScreen } from '../../src/features/onboarding/buildings-screen';
import { useOnboarding } from '../../src/features/onboarding/onboarding-provider';
import { onboardingStepPath } from '../../src/features/onboarding/onboarding-steps';
import { OnboardingRouteState } from '../../src/features/onboarding/onboarding-route-state';

export default function BuildingsRoute() {
  const router = useRouter();
  const { checkpoint, dispatch, draft, loading } = useOnboarding();

  useEffect(() => {
    if (loading || draft.step === 'buildings') return;
    router.replace(onboardingStepPath(draft.step));
  }, [draft.step, loading, router]);

  return (
    <OnboardingRouteState>
      <BuildingsScreen
        draft={draft}
        onBack={async () => {
          try {
            await checkpoint({ type: 'SET_STEP', step: 'facility' });
            router.replace('/(onboarding)/facility');
          } catch {
            // Stay put until the saved checkpoint can be retried.
          }
        }}
        onContinue={async () => {
          try {
            await checkpoint({ type: 'SET_STEP', step: 'rooms' });
            router.replace('/(onboarding)/rooms');
          } catch {
            // Stay put until the saved checkpoint can be retried.
          }
        }}
        onDraftChange={(next) => dispatch({ type: 'REPLACE', draft: next })}
      />
    </OnboardingRouteState>
  );
}
