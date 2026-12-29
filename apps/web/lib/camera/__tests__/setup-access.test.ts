import { describe, expect, it } from 'vitest';
import {
  NEW_WORKSPACE_ALLOWANCE,
  TRIAL_CAMERA_DESKTOP_VERSION,
  cameraAllowance,
  decideCameraOffer,
  decideCameraSetup,
  decideOnboardingReading,
  trialDesktopStatus,
  type CameraAllowance,
  type CameraSetup,
  type TrialDesktop,
} from '../setup-access';

const trial: CameraAllowance = { allowed: true, capacity: 1, trialOnly: true };
const paid: CameraAllowance = { allowed: true, capacity: 2, trialOnly: false };

describe('decideCameraSetup (the gate /camera/connect obeys)', () => {
  it('asks for a plan when the workspace has no camera allowance', () => {
    // An expired trial, invalid trial dates or Starter after the trial: the
    // switch cannot make up for a missing allowance.
    expect(
      decideCameraSetup({ allowed: false, capacity: 0, trialOnly: false, setupSwitchedOn: true }),
    ).toBe('plan_required');
  });

  it('reports a paused allowance when more cameras are connected than allowed', () => {
    expect(
      decideCameraSetup({ allowed: false, capacity: 1, trialOnly: false, setupSwitchedOn: true }),
    ).toBe('over_allowance');
  });

  it('sends a person outside the setup rollout to support', () => {
    expect(decideCameraSetup({ ...trial, setupSwitchedOn: false })).toBe('ask_support');
    expect(decideCameraSetup({ ...paid, setupSwitchedOn: false })).toBe('ask_support');
  });

  it('opens setup for a listed person with an allowance', () => {
    expect(decideCameraSetup({ ...trial, setupSwitchedOn: true })).toBe('ready');
  });
});

describe('trialDesktopStatus', () => {
  const available = (version: string) =>
    ({
      status: 'available',
      release: {
        tagName: `desktop-v${version}`,
        version,
        downloads: { windowsX64: '', macosArm64: '', macosX64: '' },
      },
    }) as const;

  it('is published only from the first Desktop that bundles the trial Helper', () => {
    expect(trialDesktopStatus(available(TRIAL_CAMERA_DESKTOP_VERSION))).toBe('published');
    expect(trialDesktopStatus(available('1.2.0'))).toBe('published');
    expect(trialDesktopStatus(available('1.1.61'))).toBe('unpublished');
    expect(trialDesktopStatus({ status: 'unpublished' })).toBe('unpublished');
  });

  it('never turns a failed lookup into a version fact', () => {
    expect(trialDesktopStatus({ status: 'unavailable', reason: 'forbidden' })).toBe('unknown');
    expect(trialDesktopStatus({ status: 'unavailable', reason: 'timeout' })).toBe('unknown');
  });
});

describe('decideCameraOffer (what onboarding offers)', () => {
  function offer(setup: CameraSetup, trialOnly: boolean, trialDesktop: TrialDesktop | null) {
    return decideCameraOffer({ setup, trialOnly, trialDesktop });
  }

  it('offers setup only when the gate is open and a published Desktop can run the camera', () => {
    expect(offer('ready', true, 'published')).toBe('connect');
    expect(offer('ready', false, null)).toBe('connect');
  });

  it('holds every trial camera, listed or not, until its Desktop is published', () => {
    // Support cannot connect a trial camera before then either.
    expect(offer('ready', true, 'unpublished')).toBe('desktop_pending');
    expect(offer('ask_support', true, 'unpublished')).toBe('desktop_pending');
    expect(offer('ask_support', true, 'unknown')).toBe('desktop_unknown');
    expect(offer('ready', true, 'unknown')).toBe('desktop_unknown');
  });

  it('sends people to support only when support can connect the camera', () => {
    expect(offer('ask_support', true, 'published')).toBe('ask_support');
    expect(offer('ask_support', false, null)).toBe('ask_support');
  });

  it('puts plan facts before anything else', () => {
    expect(offer('plan_required', false, null)).toBe('plan_required');
    expect(offer('over_allowance', false, null)).toBe('over_allowance');
  });
});

describe('cameraAllowance', () => {
  it('marks a camera as trial-only exactly when the plan access names a trial deadline', () => {
    const deadline = '2026-11-20T15:00:00.000Z';
    expect(cameraAllowance({ allowed: true, capacity: 1, trialEndsAt: deadline })).toEqual(trial);
    expect(cameraAllowance({ allowed: true, capacity: 2, trialEndsAt: null })).toEqual(paid);
  });

  it('treats the workspace onboarding is about to create as a cardless trial', () => {
    expect(NEW_WORKSPACE_ALLOWANCE).toEqual(trial);
  });
});

describe('decideOnboardingReading', () => {
  it('follows an existing workspace’s own answer, as the Cameras page does', () => {
    expect(
      decideOnboardingReading({
        hostedInference: { enabled: true, reason: null },
        recognitionConfigured: true,
      }),
    ).toBe('on');
    expect(
      decideOnboardingReading({
        hostedInference: { enabled: false, reason: 'workspace_not_authorized' },
        recognitionConfigured: true,
      }),
    ).toBe('workspace_not_authorized');
    expect(
      decideOnboardingReading({
        hostedInference: { enabled: false, reason: 'not_configured' },
        recognitionConfigured: false,
      }),
    ).toBe('not_configured');
  });

  it('never calls an unexplained "off" on', () => {
    expect(
      decideOnboardingReading({
        hostedInference: { enabled: false, reason: null },
        recognitionConfigured: true,
      }),
    ).toBe('not_configured');
  });

  it('treats a workspace onboarding has not created yet as not on the allowlist', () => {
    expect(decideOnboardingReading({ hostedInference: null, recognitionConfigured: true })).toBe(
      'workspace_not_authorized',
    );
    expect(decideOnboardingReading({ hostedInference: null, recognitionConfigured: false })).toBe(
      'not_configured',
    );
  });
});
