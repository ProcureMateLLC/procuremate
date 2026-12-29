import { useEffect } from 'react';
import { useRouter } from 'expo-router';

import { RoomsScreen } from '../../src/features/onboarding/locations-screen';
import { useOnboarding } from '../../src/features/onboarding/onboarding-provider';
import { onboardingStepPath } from '../../src/features/onboarding/onboarding-steps';
import { OnboardingRouteState } from '../../src/features/onboarding/onboarding-route-state';

export default function RoomsRoute() {
  const router = useRouter();
  const { checkpoint, dispatch, draft, facilityTypes, loading } = useOnboarding();
  const facilityType = facilityTypes.find((option) => option.id === draft.facilityTypeId);

  useEffect(() => {
    if (loading) return;
    if (facilityType === undefined) {
      router.replace('/(onboarding)/facility');
    } else if (draft.step !== 'rooms') {
      router.replace(onboardingStepPath(draft.step));
    }
  }, [draft.step, facilityType, loading, router]);

  return (
    <OnboardingRouteState>
      {facilityType === undefined ? null : (
        <RoomsScreen
          draft={draft}
          facilityType={facilityType}
          onBack={async () => {
            try {
              await checkpoint({ type: 'SET_STEP', step: 'buildings' });
              router.replace('/(onboarding)/buildings');
            } catch {
              // Stay put until the saved checkpoint can be retried.
            }
          }}
          onContinue={async () => {
            try {
              await checkpoint({ type: 'SET_STEP', step: 'volume' });
              router.replace('/(onboarding)/volume');
            } catch {
              // Stay put until the saved checkpoint can be retried.
            }
          }}
          onDraftChange={(next) => dispatch({ type: 'REPLACE', draft: next })}
        />
      )}
    </OnboardingRouteState>
  );
}
