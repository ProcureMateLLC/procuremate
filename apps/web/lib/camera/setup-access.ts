import type { DesktopReleaseState } from '@/lib/desktop-release';
import { compareDottedVersions } from './availability';
import type { HostedInferenceAnswer } from './hosted-inference';

/**
 * The first Helper that stops a trial-only camera at the trial deadline while
 * offline (Release B). `/api/agent/cameras` sends trial-only cameras only to it,
 * and `guard_camera_plan_capacity` refuses to activate one below it
 * (`array[0,3,19]`, latest body in migration 20261019233000). Change all three
 * together, the guard through a new forward migration.
 */
export const TRIAL_CAMERA_HELPER_VERSION = '0.3.19';

/** The first ProcureMate Desktop release that bundles that Helper (Release B, #1029). */
export const TRIAL_CAMERA_DESKTOP_VERSION = '1.1.62';

/**
 * A workspace's camera allowance, as `loadCameraPlanAccess` reports it.
 * `trialOnly` means only the trial allows its camera (`trialEndsAt` is set).
 */
export interface CameraAllowance {
  allowed: boolean;
  capacity: number;
  trialOnly: boolean;
}

/** Read `loadCameraPlanAccess` (or `cameraEntitlement`) as an allowance. */
export function cameraAllowance(access: {
  allowed: boolean;
  capacity: number;
  trialEndsAt: string | null;
}): CameraAllowance {
  return {
    allowed: access.allowed,
    capacity: access.capacity,
    trialOnly: Boolean(access.trialEndsAt),
  };
}

/**
 * Onboarding before its commit step: the workspace it creates starts the default
 * 30-day trial (organizations defaults, migration 0063) with no card and no
 * cameras, so the trial alone allows its one camera.
 */
export const NEW_WORKSPACE_ALLOWANCE: CameraAllowance = {
  allowed: true,
  capacity: 1,
  trialOnly: true,
};

/**
 * The camera-setup gate (PM-640), shared by /camera/connect and onboarding:
 * - `ready`: this person may open camera setup.
 * - `ask_support`: setup is not switched on for this person (WS13-D13 rollout).
 * - `plan_required`: no camera allowance (Starter after the trial, or invalid trial dates).
 * - `over_allowance`: more cameras are connected than the plan allows.
 */
export type CameraSetup = 'ready' | 'ask_support' | 'plan_required' | 'over_allowance';

export function decideCameraSetup(
  input: CameraAllowance & { setupSwitchedOn: boolean },
): CameraSetup {
  if (!input.allowed) return input.capacity > 0 ? 'over_allowance' : 'plan_required';
  return input.setupSwitchedOn ? 'ready' : 'ask_support';
}

/** Whether a published Desktop can run a trial-only camera. */
export type TrialDesktop = 'published' | 'unpublished' | 'unknown';

/** A failed lookup is `unknown`, never a version fact. */
export function trialDesktopStatus(release: DesktopReleaseState): TrialDesktop {
  if (release.status === 'unpublished') return 'unpublished';
  if (release.status !== 'available') return 'unknown';
  const comparison = compareDottedVersions(release.release.version, TRIAL_CAMERA_DESKTOP_VERSION);
  if (comparison === null) return 'unknown';
  return comparison < 0 ? 'unpublished' : 'published';
}

/**
 * What onboarding's completion step offers. A trial-only camera is held until a
 * published Desktop can run it, whoever asks: until then support cannot connect
 * it either. `ask_support` is offered only when support can.
 */
export type CameraOffer =
  | 'connect'
  | 'ask_support'
  | 'desktop_pending'
  | 'desktop_unknown'
  | 'plan_required'
  | 'over_allowance';

export function decideCameraOffer(input: {
  setup: CameraSetup;
  trialOnly: boolean;
  /** Null when no lookup was needed (no allowance, or not trial-only). */
  trialDesktop: TrialDesktop | null;
}): CameraOffer {
  if (input.setup === 'plan_required' || input.setup === 'over_allowance') return input.setup;
  if (input.trialOnly && input.trialDesktop !== 'published') {
    return input.trialDesktop === 'unknown' ? 'desktop_unknown' : 'desktop_pending';
  }
  return input.setup === 'ready' ? 'connect' : 'ask_support';
}

/**
 * Whether a camera connected from onboarding would be read, for the setup card's
 * Reading line. It must agree with what the Cameras page says for the workspace:
 * - `on`: clip reading is configured and this workspace is on the facility allowlist.
 * - `workspace_not_authorized`: not on `CAMERA_CLIP_EGRESS_ORGANIZATION_IDS` yet.
 * - `not_configured`: clip reading is not configured for this deployment.
 * In both off states the Helper skips every frame: nothing is read, no card is made.
 */
export type OnboardingReading = 'on' | 'workspace_not_authorized' | 'not_configured';

export function decideOnboardingReading(input: {
  /** The workspace's own answer (`hostedInferenceFor`); null before onboarding creates it. */
  hostedInference: HostedInferenceAnswer | null;
  /** Whether clip reading is configured for this deployment (`cloudRecognitionReady`). */
  recognitionConfigured: boolean;
}): OnboardingReading {
  if (input.hostedInference) {
    return input.hostedInference.enabled
      ? 'on'
      : (input.hostedInference.reason ?? 'not_configured');
  }
  // The commit step creates the workspace, so it cannot already be on the allowlist.
  return input.recognitionConfigured ? 'workspace_not_authorized' : 'not_configured';
}
