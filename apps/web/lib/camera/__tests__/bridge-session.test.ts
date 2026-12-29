import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  createBridgeAssertion,
  verifyBridgeAssertion,
  createCameraViewAssertion,
  verifyCameraViewAssertion,
  createEvidenceAssertion,
  verifyEvidenceAssertion,
} from '../bridge-session';

const SECRET = 'test-secret-with-enough-entropy';
const INPUT = {
  agent_id: '11111111-1111-4111-8111-111111111111',
  organization_id: '22222222-2222-4222-8222-222222222222',
  user_id: '33333333-3333-4333-8333-333333333333',
};

describe('local evidence assertions', () => {
  const input = { ...INPUT, agent_request_id: 'camera-event_123' };
  const now = new Date('2026-10-05T18:00:00Z');

  it('binds one event, helper, workspace and reviewer for five minutes', () => {
    const grant = createEvidenceAssertion(input, SECRET, now);
    expect(verifyEvidenceAssertion(grant.assertion, SECRET, now)).toMatchObject({
      ...input,
      aud: 'procuremate-camera-evidence',
    });
    expect(grant.expiresAt).toBe('2026-10-05T18:05:00.000Z');
  });

  it('cannot be exchanged for a full setup or camera view grant', () => {
    const grant = createEvidenceAssertion(input, SECRET, now);
    const setup = createBridgeAssertion(INPUT, SECRET, now);
    const view = createCameraViewAssertion(
      {
        ...INPUT,
        camera_id: INPUT.user_id,
        owner_agent_id: INPUT.organization_id,
      },
      SECRET,
      now,
    );
    expect(verifyBridgeAssertion(grant.assertion, SECRET, now)).toBeNull();
    expect(verifyCameraViewAssertion(grant.assertion, SECRET, now)).toBeNull();
    expect(verifyEvidenceAssertion(setup.assertion, SECRET, now)).toBeNull();
    expect(verifyEvidenceAssertion(view.assertion, SECRET, now)).toBeNull();
  });

  it.each(['agent_id', 'organization_id', 'user_id', 'agent_request_id'] as const)(
    'rejects changes to the bound %s',
    (field) => {
      const grant = createEvidenceAssertion(input, SECRET, now);
      const [encoded, signature] = grant.assertion.split('.');
      const payload = JSON.parse(Buffer.from(encoded!, 'base64url').toString()) as typeof input;
      payload[field] =
        field === 'agent_request_id' ? 'another-event' : '44444444-4444-4444-8444-444444444444';
      const tampered = `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${signature}`;
      expect(verifyEvidenceAssertion(tampered, SECRET, now)).toBeNull();
    },
  );

  it('rejects the wrong secret, expiry, unsafe event IDs and undeclared fields', () => {
    const grant = createEvidenceAssertion(input, SECRET, now);
    expect(verifyEvidenceAssertion(grant.assertion, 'wrong-key', now)).toBeNull();
    expect(verifyEvidenceAssertion(grant.assertion, SECRET, new Date(grant.expiresAt))).toBeNull();
    expect(() =>
      createEvidenceAssertion({ ...input, agent_request_id: '../other' }, SECRET, now),
    ).toThrow();
    expect(() =>
      createEvidenceAssertion({ ...input, scope: 'setup' } as typeof input, SECRET, now),
    ).toThrow();
  });

  it('rejects undeclared fields even in a correctly signed evidence payload', () => {
    const grant = createEvidenceAssertion(input, SECRET, now);
    const [original] = grant.assertion.split('.');
    const payload = JSON.parse(Buffer.from(original!, 'base64url').toString()) as Record<
      string,
      unknown
    >;
    const encoded = Buffer.from(JSON.stringify({ ...payload, scope: 'setup' })).toString(
      'base64url',
    );
    const signature = createHmac('sha256', SECRET)
      .update(`procuremate-camera-evidence.${encoded}`)
      .digest('base64url');
    expect(verifyEvidenceAssertion(`${encoded}.${signature}`, SECRET, now)).toBeNull();
  });
});

describe('view-only camera assertions', () => {
  const input = {
    ...INPUT,
    camera_id: '44444444-4444-4444-8444-444444444444',
    owner_agent_id: '55555555-5555-4555-8555-555555555555',
  };
  const now = new Date('2026-09-26T18:00:00Z');

  it('binds view access to one camera, owner, recipient and workspace', () => {
    const view = createCameraViewAssertion(input, SECRET, now);
    expect(verifyCameraViewAssertion(view.assertion, SECRET, now)).toMatchObject(input);
    expect(view.expiresAt).toBe('2026-09-26T18:05:00.000Z');
  });

  it('cannot be used as a full setup grant, including by older Helpers', () => {
    const view = createCameraViewAssertion(input, SECRET, now);
    const setup = createBridgeAssertion(INPUT, SECRET, now);
    expect(verifyBridgeAssertion(view.assertion, SECRET, now)).toBeNull();
    expect(verifyCameraViewAssertion(setup.assertion, SECRET, now)).toBeNull();
  });

  it('rejects changed camera, wrong key, and expired grants', () => {
    const view = createCameraViewAssertion(input, SECRET, now);
    const [encoded, signature] = view.assertion.split('.');
    const changed = JSON.parse(Buffer.from(encoded!, 'base64url').toString()) as typeof input;
    changed.camera_id = INPUT.agent_id;
    const tampered = `${Buffer.from(JSON.stringify(changed)).toString('base64url')}.${signature}`;
    expect(verifyCameraViewAssertion(tampered, SECRET, now)).toBeNull();
    expect(verifyCameraViewAssertion(view.assertion, 'wrong-key', now)).toBeNull();
    expect(
      verifyCameraViewAssertion(view.assertion, SECRET, new Date(now.getTime() + 300_000)),
    ).toBeNull();
  });
});

describe('camera bridge assertions', () => {
  it('round-trips a short-lived workspace-scoped assertion', () => {
    const now = new Date('2026-08-17T12:00:00.000Z');
    const result = createBridgeAssertion(INPUT, SECRET, now);

    expect(verifyBridgeAssertion(result.assertion, SECRET, now)).toMatchObject(INPUT);
    expect(result.expiresAt).toBe('2026-08-17T12:05:00.000Z');
  });

  it('rejects tampering, a different signing key, and expiry', () => {
    const now = new Date('2026-08-17T12:00:00.000Z');
    const { assertion } = createBridgeAssertion(INPUT, SECRET, now);
    const [payload, signature] = assertion.split('.');

    expect(verifyBridgeAssertion(`${payload}x.${signature}`, SECRET, now)).toBeNull();
    expect(verifyBridgeAssertion(assertion, 'different-secret', now)).toBeNull();
    expect(
      verifyBridgeAssertion(assertion, SECRET, new Date('2026-08-17T12:05:01.000Z')),
    ).toBeNull();
  });
});
