import { useEffect } from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { useOnboarding } from '../../src/features/onboarding/onboarding-provider';
import { onboardingStepPath } from '../../src/features/onboarding/onboarding-steps';
import { OnboardingRouteState } from '../../src/features/onboarding/onboarding-route-state';
import { finalizeOnboardingSuccess } from '../../src/features/onboarding/onboarding-success';
import { ItemsScreen } from '../../src/features/onboarding/items-screen';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function ItemsRoute() {
  const router = useRouter();
  const { organizationId } = useLocalSearchParams<{ organizationId?: string }>();
  const { retry: refreshBootstrap, state } = useSessionBootstrap();
  const { clearDraft, draft, loading } = useOnboarding();
  const captureEnabled =
    state.status === 'onboarding' && state.bootstrap.capabilities.onboarding_capture;

  useEffect(() => {
    if (loading || draft.step === 'items') return;
    router.replace(onboardingStepPath(draft.step));
  }, [draft.step, loading, router]);

  useEffect(() => {
    // Defensive: `items` only exists in the flow when onboarding_capture is
    // on (see onboarding-steps.ts). A stale persisted draft, a deep link, or
    // a direct navigation could still land here while it's off -- finish
    // onboarding instead of ever rendering the capture flow.
    if (!loading && !captureEnabled) {
      void finalizeOnboardingSuccess(clearDraft, refreshBootstrap);
    }
  }, [captureEnabled, clearDraft, loading, refreshBootstrap]);

  const userId = state.status === 'onboarding' ? state.bootstrap.user.id : null;
  const scope =
    typeof organizationId === 'string' && userId !== null ? { userId, organizationId } : null;

  return (
    <OnboardingRouteState>
      {captureEnabled ? (
        <ItemsScreen
          onDone={() => void finalizeOnboardingSuccess(clearDraft, refreshBootstrap)}
          scope={scope}
        />
      ) : null}
    </OnboardingRouteState>
  );
}
