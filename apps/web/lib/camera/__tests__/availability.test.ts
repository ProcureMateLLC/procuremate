import { afterEach, describe, expect, it, vi } from 'vitest';

const { envMock } = vi.hoisted(() => ({
  envMock: {
    CAMERA_AGENT_PAIRING_ENABLED: undefined as string | undefined,
    CAMERA_AGENT_MIN_VERSION: undefined as string | undefined,
    CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: undefined as string | undefined,
    GEMINI_API_KEY: undefined as string | undefined,
    GEMINI_PRICE_INPUT_MICROS_PER_MTOK: undefined as number | undefined,
    GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: undefined as number | undefined,
  },
}));

vi.mock('@/lib/env', () => ({
  getEnv: () => envMock,
}));

import {
  CAMERA_CONNECT_READY,
  compareDottedVersions,
  isAgentVersionSupported,
  isCameraPreviewer,
} from '@/lib/camera/availability';
import { cameraAgentServerPolicy } from '@/lib/camera/server-availability';
import { cloudRecognitionReady } from '@/lib/vision/clip-recognition';

describe('numeric dotted camera-helper versions', () => {
  it('supports an installed version equal to the minimum', () => {
    expect(compareDottedVersions('1.2.3', '1.2.3')).toBe(0);
    expect(isAgentVersionSupported('1.2.3', '1.2.3')).toBe(true);
  });

  it('requires an update when the installed version is older', () => {
    expect(compareDottedVersions('1.2.2', '1.2.3')).toBe(-1);
    expect(isAgentVersionSupported('1.2.2', '1.2.3')).toBe(false);
  });

  it('supports an installed version newer than the minimum', () => {
    expect(compareDottedVersions('1.10.0', '1.2.9')).toBe(1);
    expect(isAgentVersionSupported('1.10.0', '1.2.9')).toBe(true);
  });

  it.each([
    ['', '1.2.3'],
    ['1.2.beta', '1.2.3'],
    ['v1.2.3', '1.2.3'],
    ['1..3', '1.2.3'],
    ['1.2.3', 'latest'],
    ['9007199254740992.0', '1.0'],
  ])('fails closed for malformed versions (%s, %s)', (installed, minimum) => {
    expect(compareDottedVersions(installed, minimum)).toBeNull();
    expect(isAgentVersionSupported(installed, minimum)).toBe(false);
  });
});

describe('camera-agent server rollout defaults', () => {
  it('keeps pairing disabled and reports analysis off when recognition is not configured', () => {
    expect(cameraAgentServerPolicy.pairingEnabled).toBe(false);
    expect(
      cameraAgentServerPolicy.hostedInferenceFor('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa').enabled,
    ).toBe(false);
    expect(cameraAgentServerPolicy.minimumVersion).toBeNull();
  });
});

/**
 * "Camera analysis is on" is said by the Camera page, Home, Argus and the phone.
 * It must be true exactly when the clip routes would read a clip, so the policy
 * takes the same `cloudRecognitionReady` answer `/api/agent/models` and
 * `/api/agent/recognize` gate on, never a separate switch that can disagree.
 */
describe('hosted analysis follows the cloud recognition configuration', () => {
  const configured = {
    GEMINI_API_KEY: 'AQ.test-key-1234567890',
    GEMINI_PRICE_INPUT_MICROS_PER_MTOK: 750_000,
    GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: 3_750_000,
  };

  afterEach(() => {
    envMock.CAMERA_CLIP_EGRESS_ORGANIZATION_IDS = undefined;
    envMock.GEMINI_API_KEY = undefined;
    envMock.GEMINI_PRICE_INPUT_MICROS_PER_MTOK = undefined;
    envMock.GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK = undefined;
    vi.resetModules();
  });

  // The policy is read once at module load, exactly as in production.
  async function policyWith(recognition: Partial<typeof configured>) {
    Object.assign(envMock, {
      ...configured,
      ...recognition,
      CAMERA_CLIP_EGRESS_ORGANIZATION_IDS: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    vi.resetModules();
    const { cameraAgentServerPolicy: policy } = await import('@/lib/camera/server-availability');
    return policy;
  }

  it('distinguishes missing configuration from missing facility authorization', async () => {
    const policy = await policyWith({});
    expect(policy.hostedInferenceFor('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')).toEqual({
      enabled: false,
      reason: 'workspace_not_authorized',
    });
    expect(policy.hostedInferenceFor('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')).toEqual({
      enabled: true,
      reason: null,
    });
    const unconfigured = await policyWith({ GEMINI_API_KEY: undefined });
    expect(unconfigured.hostedInferenceFor('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')).toEqual({
      enabled: false,
      reason: 'not_configured',
    });
  });

  it('answers facility authorization alone, whatever the configuration', async () => {
    // The health cron's question: a deployment outage must not make a listed
    // workspace read as switched off, nor an unlisted one as approved.
    for (const policy of [await policyWith({}), await policyWith({ GEMINI_API_KEY: undefined })]) {
      expect(policy.clipEgressAuthorizedFor('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')).toBe(true);
      expect(policy.clipEgressAuthorizedFor('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')).toBe(false);
    }
  });

  it('says analysis is on when the key and both prices are configured', async () => {
    const policy = await policyWith({});
    expect(policy.hostedInferenceFor('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa').enabled).toBe(true);
    expect(policy.hostedInferenceFor('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa').enabled).toBe(
      cloudRecognitionReady(envMock),
    );
  });

  it.each([
    [0, 0],
    [0, 3_750_000],
    [750_000, 0],
  ])('says analysis is off at prices %s/%s, as the clip routes do', async (input, output) => {
    const policy = await policyWith({
      GEMINI_PRICE_INPUT_MICROS_PER_MTOK: input,
      GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK: output,
    });
    expect(policy.hostedInferenceFor('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')).toEqual({
      enabled: false,
      reason: 'not_configured',
    });
  });

  it('says analysis is off without a Gemini key', async () => {
    const policy = await policyWith({ GEMINI_API_KEY: undefined });
    expect(policy.hostedInferenceFor('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa').enabled).toBe(false);
    expect(policy.hostedInferenceFor('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa').enabled).toBe(
      cloudRecognitionReady(envMock),
    );
  });

  it.each(['GEMINI_PRICE_INPUT_MICROS_PER_MTOK', 'GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK'] as const)(
    'says analysis is off without %s',
    async (price) => {
      const policy = await policyWith({ [price]: undefined });
      expect(policy.hostedInferenceFor('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa').enabled).toBe(false);
      expect(policy.hostedInferenceFor('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa').enabled).toBe(
        cloudRecognitionReady(envMock),
      );
    },
  );
});

describe('isCameraPreviewer (PM-284 preview allowlist)', () => {
  it('lets nobody in when the allowlist is unset', () => {
    expect(isCameraPreviewer('riley@example.com', undefined)).toBe(false);
    expect(isCameraPreviewer('riley@example.com', '')).toBe(false);
    expect(isCameraPreviewer('riley@example.com', '  ,  ')).toBe(false);
  });

  it('lets an allowlisted email in and keeps everyone else out', () => {
    const list = 'riley@example.com';
    expect(isCameraPreviewer('riley@example.com', list)).toBe(true);
    expect(isCameraPreviewer('someone@else.com', list)).toBe(false);
  });

  it('matches case-insensitively and tolerates spacing in the list', () => {
    const list = ' Riley@Example.com , second@example.com ';
    expect(isCameraPreviewer('riley@example.com', list)).toBe(true);
    expect(isCameraPreviewer(' SECOND@EXAMPLE.COM ', list)).toBe(true);
  });

  it('never matches a missing or blank session email', () => {
    const list = 'riley@example.com,,';
    expect(isCameraPreviewer(null, list)).toBe(false);
    expect(isCameraPreviewer(undefined, list)).toBe(false);
    expect(isCameraPreviewer('', list)).toBe(false);
    expect(isCameraPreviewer('   ', list)).toBe(false);
  });

  // The reason matching is `===` and not `includes`/`endsWith`. Anyone can
  // register `notriley@…` or a lookalike domain, so a "more forgiving" match
  // would hand the preview to strangers. These pin that shut.
  it('refuses an address that merely contains or extends a listed one', () => {
    const list = 'riley@example.com';
    expect(isCameraPreviewer('notriley@example.com', list)).toBe(false);
    expect(isCameraPreviewer('riley@example.com.attacker.test', list)).toBe(false);
    expect(isCameraPreviewer('riley@example.co', list)).toBe(false);
    expect(isCameraPreviewer('riley@example.com riley@example.com', list)).toBe(false);
    // …and the listed address must not match a longer entry either.
    expect(isCameraPreviewer('riley@example.com', 'notriley@example.com')).toBe(false);
  });

  it('opens every surface once the master switch is on, allowlist or not', () => {
    // The switch is a parameter precisely so this branch is reachable — it is
    // the launch-day teardown, and it must not depend on any identity.
    expect(isCameraPreviewer('anyone@example.com', undefined, true)).toBe(true);
    expect(isCameraPreviewer(null, null, true)).toBe(true);
    expect(isCameraPreviewer('', '', true)).toBe(true);
  });

  it('defaults the switch to the build-time constant, which is off here', () => {
    expect(CAMERA_CONNECT_READY).toBe(false);
    expect(isCameraPreviewer('anyone@example.com', undefined)).toBe(false);
  });
});
