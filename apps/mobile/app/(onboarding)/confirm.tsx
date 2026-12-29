import { useEffect } from 'react';
import { useRouter } from 'expo-router';

import { ConfirmationScreen } from '../../src/features/onboarding/confirmation-screen';
import { useOnboarding } from '../../src/features/onboarding/onboarding-provider';
import {
  onboardingStepOrder,
  onboardingStepPath,
} from '../../src/features/onboarding/onboarding-steps';
import { OnboardingRouteState } from '../../src/features/onboarding/onboarding-route-state';
import { finalizeOnboardingSuccess } from '../../src/features/onboarding/onboarding-success';
import { canConfirmOnboarding } from '../../src/features/onboarding/state';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function ConfirmRoute() {
  const router = useRouter();
  const { retry: refreshBootstrap, state } = useSessionBootstrap();
  const { checkpoint, clearDraft, draft, facilityTypes, loading } = useOnboarding();
  const facilityType = facilityTypes.find((option) => option.id === draft.facilityTypeId);
  const valid = facilityType !== undefined && canConfirmOnboarding(draft);
  // The org isn't created yet, so bootstrap is still the pre-org
  // `onboarding` snapshot -- capabilities are global, not org-scoped, so
  // this is the same value the ready bootstrap would carry after refresh.
  const captureEnabled =
    state.status === 'onboarding' && state.bootstrap.capabilities.onboarding_capture;
  const stepOrder = onboardingStepOrder(captureEnabled);
  const stepAfterConfirm = stepOrder[stepOrder.indexOf('confirm') + 1] ?? null;

  useEffect(() => {
    if (loading) return;
    if (!valid) {
      router.replace('/(onboarding)/facility');
    } else if (draft.step !== 'confirm') {
      router.replace(onboardingStepPath(draft.step));
    }
  }, [draft.step, loading, router, valid]);

  return (
    <OnboardingRouteState>
      {facilityType === undefined || !valid ? null : (
        <ConfirmationScreen
          draft={draft}
          facilityType={facilityType}
          onBack={async () => {
            try {
              await checkpoint({ type: 'SET_STEP', step: 'volume' });
              router.replace('/(onboarding)/volume');
            } catch {
              // Stay put until the saved checkpoint can be retried.
            }
          }}
          onReconcileSession={refreshBootstrap}
          onSuccess={async (confirmation) => {
            // The org now exists. When onboarding_capture is on, items still
            // need capturing, so step advances to `items` -- the organization
            // id rides as a route param, and items.tsx falls back to a
            // no-rooms finish if it's ever missing (e.g. a cold restart
            // mid-flow). When the capability is off, `items` isn't in the
            // step order at all (see onboardingStepOrder) -- onboarding is
            // just done once the org exists.
            if (stepAfterConfirm === null) {
              await finalizeOnboardingSuccess(clearDraft, refreshBootstrap);
              return;
            }
            await checkpoint({ type: 'SET_STEP', step: stepAfterConfirm }).catch(() => undefined);
            router.replace({
              pathname: onboardingStepPath(stepAfterConfirm),
              params: { organizationId: confirmation.organizationId },
            });
          }}
        />
      )}
    </OnboardingRouteState>
  );
}
