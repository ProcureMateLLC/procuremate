import { useEffect } from 'react';
import { useRouter } from 'expo-router';

import { FacilityScreen } from '../../src/features/onboarding/facility-screen';
import { useOnboarding } from '../../src/features/onboarding/onboarding-provider';
import { onboardingStepPath } from '../../src/features/onboarding/onboarding-steps';
import { OnboardingRouteState } from '../../src/features/onboarding/onboarding-route-state';

export default function FacilityRoute() {
  const router = useRouter();
  const { checkpoint, dispatch, draft, facilityTypes, loading } = useOnboarding();

  useEffect(() => {
    if (loading || draft.step === 'facility') return;
    router.replace(onboardingStepPath(draft.step));
  }, [draft.step, loading, router]);

  return (
    <OnboardingRouteState>
      <FacilityScreen
        draft={draft}
        facilityTypes={facilityTypes}
        onContinue={async () => {
          try {
            await checkpoint({ type: 'SET_STEP', step: 'buildings' });
            router.replace('/(onboarding)/buildings');
          } catch {
            // The provider exposes the save failure and retry without navigating.
          }
        }}
        onDraftChange={(next) => dispatch({ type: 'REPLACE', draft: next })}
      />
    </OnboardingRouteState>
  );
}
