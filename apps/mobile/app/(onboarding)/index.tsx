import { Redirect } from 'expo-router';

import { useOnboarding } from '../../src/features/onboarding/onboarding-provider';
import { onboardingStepPath } from '../../src/features/onboarding/onboarding-steps';
import { OnboardingRouteState } from '../../src/features/onboarding/onboarding-route-state';

export default function OnboardingIndexRoute() {
  const { draft, loading } = useOnboarding();

  if (loading) return <OnboardingRouteState />;

  return <Redirect href={onboardingStepPath(draft.step)} />;
}
