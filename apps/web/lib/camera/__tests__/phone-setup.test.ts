import { describe, expect, it } from 'vitest';
import {
  createBridgeAssertion,
  createCameraViewAssertion,
  createPhoneSetupAssertion,
  verifyPhoneSetupAssertion,
} from '../bridge-session';
import {
  isPhoneSetupAvailable,
  phoneSetupEndpointSchema,
  phoneSetupAgentCommandSchema,
} from '../phone-setup';

const actor = {
  agent_id: 'a5460003-0000-4000-8000-000000000001',
  organization_id: 'a5460001-0000-4000-8000-000000000001',
  user_id: 'a5460002-0000-4000-8000-000000000001',
};
const now = new Date('2026-09-26T21:00:00Z');
const secret = 'test-only-signing-secret-never-a-live-key';
const input = {
  ...actor,
  session_id: 'a5460007-0000-4000-8000-000000000001',
  nonce: 'a'.repeat(64),
  expires_at: '2026-09-26T21:05:00Z',
};

describe('phone setup organization selection', () => {
  it('requires a nonempty exact organization match when general access is off', () => {
    const config = { CAMERA_PHONE_SETUP_ENABLED: 'false', CAMERA_PHONE_SETUP_ORGANIZATION_IDS: '' };
    expect(isPhoneSetupAvailable('', config)).toBe(false);
    config.CAMERA_PHONE_SETUP_ORGANIZATION_IDS = `a5460001-0000-4000-8000-000000000002, ${actor.organization_id}`;
    expect(isPhoneSetupAvailable(actor.organization_id, config)).toBe(true);
    expect(isPhoneSetupAvailable(actor.organization_id.slice(0, -1), config)).toBe(false);
    expect(isPhoneSetupAvailable('a5460001-0000-4000-8000-000000000003', config)).toBe(false);
  });
});

describe('phone setup assertion', () => {
  it('binds one exact actor, Helper, tenant, session, nonce and expiry', () => {
    const assertion = createPhoneSetupAssertion(input, secret);
    expect(verifyPhoneSetupAssertion(assertion, secret, now)).toMatchObject({
      ...actor,
      session_id: input.session_id,
      nonce: input.nonce,
      aud: 'procuremate-phone-camera-setup',
    });
    expect(verifyPhoneSetupAssertion(assertion, secret, new Date(input.expires_at))).toBeNull();
    expect(verifyPhoneSetupAssertion(`${assertion}x`, secret, now)).toBeNull();
    expect(verifyPhoneSetupAssertion(assertion, 'different-secret', now)).toBeNull();
  });
  it('rejects Desktop and view-only assertions even from the same actor', () => {
    const desktop = createBridgeAssertion(actor, secret, now);
    const view = createCameraViewAssertion(
      { ...actor, camera_id: input.session_id, owner_agent_id: actor.agent_id },
      secret,
      now,
    );
    expect(verifyPhoneSetupAssertion(desktop.assertion, secret, now)).toBeNull();
    expect(verifyPhoneSetupAssertion(view.assertion, secret, now)).toBeNull();
  });
});

describe('phone setup endpoint', () => {
  it.each([
    '127.0.0.1',
    '169.254.1.2',
    '8.8.8.8',
    '0.0.0.0',
    '224.0.0.1',
    'localhost',
    '192.168.1.2/24',
    '192.168.1.2@example.com',
    '192.168.01.2',
    '::1',
  ])('refuses non-private-unicast literal %s', (address) => {
    expect(
      phoneSetupEndpointSchema.safeParse({
        address,
        port: 50000,
        certificate_sha256: 'a'.repeat(64),
      }).success,
    ).toBe(false);
  });
  it.each(['10.2.3.4', '172.16.1.2', '172.31.4.5', '192.168.1.2'])(
    'accepts a pinned private IPv4 endpoint %s',
    (address) => {
      expect(
        phoneSetupEndpointSchema.safeParse({
          address,
          port: 50000,
          certificate_sha256: 'a'.repeat(64),
        }).success,
      ).toBe(true);
    },
  );
  it('refuses arbitrary payload fields rather than relaying credentials or images', () => {
    expect(
      phoneSetupAgentCommandSchema.safeParse({
        session_id: input.session_id,
        action: 'endpoint',
        endpoint: { address: '192.168.1.2', port: 50000, certificate_sha256: 'a'.repeat(64) },
        password: 'must-never-be-relayed',
        image: 'base64',
      }).success,
    ).toBe(false);
  });
});
