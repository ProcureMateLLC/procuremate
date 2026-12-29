import 'server-only';

import { getEnv } from '@/lib/env';
import { loadDesktopRelease } from '@/lib/desktop-release';
import { cloudRecognitionReady } from '@/lib/vision/clip-recognition';
import { cameraAccessForEmail } from './preview-access';
import { cameraAgentServerPolicy } from './server-availability';
import {
  decideCameraOffer,
  decideCameraSetup,
  decideOnboardingReading,
  trialDesktopStatus,
  type CameraAllowance,
  type CameraOffer,
  type CameraSetup,
  type OnboardingReading,
} from './setup-access';

/** The camera-setup gate for one person, as /camera/connect obeys it. */
export function resolveCameraSetup(
  allowance: CameraAllowance,
  email: string | null | undefined,
): CameraSetup {
  return decideCameraSetup({ ...allowance, setupSwitchedOn: cameraAccessForEmail(email) });
}

/**
 * What onboarding offers one person: the same gate, plus for a trial-only camera
 * whether a published Desktop can run it. The release is read (through the cached
 * lookup the /desktop page uses) only for a trial-only camera the plan allows.
 */
export async function resolveCameraOffer(
  allowance: CameraAllowance,
  email: string | null | undefined,
): Promise<CameraOffer> {
  const setup = resolveCameraSetup(allowance, email);
  const trialDesktop =
    allowance.trialOnly && allowance.allowed
      ? trialDesktopStatus(await loadDesktopRelease())
      : null;
  return decideCameraOffer({ setup, trialOnly: allowance.trialOnly, trialDesktop });
}

/**
 * Whether onboarding's camera would be read, from the same answer the Cameras
 * page gives an existing workspace (`hostedInferenceFor`). A user with no
 * workspace yet passes null.
 */
export function resolveOnboardingReading(organizationId: string | null): OnboardingReading {
  return decideOnboardingReading({
    hostedInference: organizationId
      ? cameraAgentServerPolicy.hostedInferenceFor(organizationId)
      : null,
    recognitionConfigured: cloudRecognitionReady(getEnv()),
  });
}
