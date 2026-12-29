import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  env: { CAMERA_PREVIEW_EMAILS: 'owner@example.test' },
  loadDesktopRelease: vi.fn(),
}));

vi.mock('@/lib/env', () => ({ getEnv: () => mocks.env }));
vi.mock('@/lib/auth/session', () => ({ requireSession: vi.fn() }));
vi.mock('@/lib/desktop-release', () => ({ loadDesktopRelease: mocks.loadDesktopRelease }));

import {
  resolveCameraOffer,
  resolveCameraSetup,
  resolveOnboardingReading,
} from '../setup-access-load';

/** The env that makes clip reading configured (`cloudRecognitionReady`). */
const RECOGNITION = {
  GEMINI_API_KEY: 'test-key',
  GEMINI_PRICE_INPUT_MICROS_PER_MTOK: 300_000,
  GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: 2_500_000,
};

const trial = { allowed: true, capacity: 1, trialOnly: true };
const paid = { allowed: true, capacity: 1, trialOnly: false };

function published(version: string) {
  return { status: 'available', release: { tagName: `desktop-v${version}`, version } };
}

beforeEach(() => {
  mocks.loadDesktopRelease.mockReset();
  // The policy module keeps this object, so reset it in place.
  for (const key of Object.keys(mocks.env)) Reflect.deleteProperty(mocks.env, key);
  mocks.env.CAMERA_PREVIEW_EMAILS = 'owner@example.test';
});

describe('resolveOnboardingReading', () => {
  it('gives a new signup, with no workspace yet, "not on the allowlist" when reading is configured', () => {
    Object.assign(mocks.env, RECOGNITION, { CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: 'org-listed' });
    expect(resolveOnboardingReading(null)).toBe('workspace_not_authorized');
  });

  it('gives an existing workspace the Cameras page’s answer', () => {
    Object.assign(mocks.env, RECOGNITION, { CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: 'org-listed' });
    expect(resolveOnboardingReading('org-listed')).toBe('on');
    expect(resolveOnboardingReading('org-unlisted')).toBe('workspace_not_authorized');
  });

  it('says reading is not configured, listed or not, when the deployment has no reader', () => {
    Object.assign(mocks.env, { CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: 'org-listed' });
    expect(resolveOnboardingReading('org-listed')).toBe('not_configured');
    expect(resolveOnboardingReading(null)).toBe('not_configured');
  });
});

describe('resolveCameraSetup', () => {
  it('decides the gate without reading the Desktop release', () => {
    expect(resolveCameraSetup(trial, 'owner@example.test')).toBe('ready');
    expect(resolveCameraSetup(trial, 'someone@else.test')).toBe('ask_support');
    expect(mocks.loadDesktopRelease).not.toHaveBeenCalled();
  });
});

describe('resolveCameraOffer', () => {
  it('checks the published Desktop for every trial camera, listed or not', async () => {
    mocks.loadDesktopRelease.mockResolvedValue(published('1.1.61'));
    await expect(resolveCameraOffer(trial, 'owner@example.test')).resolves.toBe('desktop_pending');
    await expect(resolveCameraOffer(trial, 'someone@else.test')).resolves.toBe('desktop_pending');
    mocks.loadDesktopRelease.mockResolvedValue(published('1.1.62'));
    await expect(resolveCameraOffer(trial, 'owner@example.test')).resolves.toBe('connect');
    await expect(resolveCameraOffer(trial, 'someone@else.test')).resolves.toBe('ask_support');
  });

  it('says it could not check when the release cannot be read', async () => {
    mocks.loadDesktopRelease.mockResolvedValue({ status: 'unavailable', reason: 'forbidden' });
    await expect(resolveCameraOffer(trial, 'owner@example.test')).resolves.toBe('desktop_unknown');
  });

  it('skips the release lookup when it cannot change the answer', async () => {
    await expect(resolveCameraOffer(paid, 'owner@example.test')).resolves.toBe('connect');
    await expect(
      resolveCameraOffer({ allowed: false, capacity: 0, trialOnly: false }, 'owner@example.test'),
    ).resolves.toBe('plan_required');
    expect(mocks.loadDesktopRelease).not.toHaveBeenCalled();
  });
});
