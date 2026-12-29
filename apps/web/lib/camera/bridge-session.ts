import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const ASSERTION_VERSION = 1 as const;
const ASSERTION_AUDIENCE = 'procuremate-camera-bridge';
const VIEW_AUDIENCE = 'procuremate-camera-view-only';
const EVIDENCE_AUDIENCE = 'procuremate-camera-evidence';
const PHONE_SETUP_AUDIENCE = 'procuremate-phone-camera-setup';
const BRIDGE_ASSERTION_TTL_SECONDS = 5 * 60;

const payloadSchema = z.object({
  v: z.literal(ASSERTION_VERSION),
  aud: z.literal(ASSERTION_AUDIENCE),
  agent_id: z.string().uuid(),
  organization_id: z.string().uuid(),
  user_id: z.string().uuid(),
  exp: z.number().int().positive(),
  nonce: z.string().uuid(),
});

export type BridgeAssertionPayload = z.infer<typeof payloadSchema>;

/** Matches the local EvidenceStore's path-safe request IDs. */
export const evidenceRequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const evidencePayloadSchema = payloadSchema
  .extend({
    aud: z.literal(EVIDENCE_AUDIENCE),
    agent_request_id: evidenceRequestIdSchema,
  })
  .strict();
export type EvidenceAssertionPayload = z.infer<typeof evidencePayloadSchema>;

const viewPayloadSchema = payloadSchema
  .extend({
    aud: z.literal(VIEW_AUDIENCE),
    camera_id: z.string().uuid(),
    owner_agent_id: z.string().uuid(),
  })
  .strict();
export type CameraViewAssertionPayload = z.infer<typeof viewPayloadSchema>;

const phoneSetupPayloadSchema = payloadSchema
  .extend({
    aud: z.literal(PHONE_SETUP_AUDIENCE),
    session_id: z.string().uuid(),
    nonce: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type PhoneSetupAssertionPayload = z.infer<typeof phoneSetupPayloadSchema>;

/** The database owns expiry and the nonce hash; the phone retains the raw nonce. */
export function createPhoneSetupAssertion(
  input: Pick<
    PhoneSetupAssertionPayload,
    'agent_id' | 'organization_id' | 'user_id' | 'session_id' | 'nonce'
  > & { expires_at: string },
  secret: string,
): string {
  if (!secret) throw new Error('Camera setup assertion secret is unavailable');
  const { expires_at, ...actor } = input;
  const payload = phoneSetupPayloadSchema.parse({
    ...actor,
    v: ASSERTION_VERSION,
    aud: PHONE_SETUP_AUDIENCE,
    exp: Math.floor(Date.parse(expires_at) / 1000),
  });
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encoded}.${signature(encoded, secret, PHONE_SETUP_AUDIENCE).toString('base64url')}`;
}

export function verifyPhoneSetupAssertion(
  assertion: string,
  secret: string,
  now = new Date(),
): PhoneSetupAssertionPayload | null {
  const payload = phoneSetupPayloadSchema.safeParse(
    readSignedPayload(assertion, secret, PHONE_SETUP_AUDIENCE),
  );
  if (!payload.success || payload.data.exp <= Math.floor(now.getTime() / 1000)) return null;
  return payload.data;
}

function signature(encodedPayload: string, secret: string, audience: string): Buffer {
  return createHmac('sha256', secret).update(`${audience}.${encodedPayload}`).digest();
}

export function createBridgeAssertion(
  input: Pick<BridgeAssertionPayload, 'agent_id' | 'organization_id' | 'user_id'>,
  secret: string,
  now = new Date(),
): { assertion: string; expiresAt: string } {
  if (!secret) throw new Error('Camera bridge assertion secret is unavailable');
  const expiresAt = new Date(now.getTime() + BRIDGE_ASSERTION_TTL_SECONDS * 1000);
  const payload: BridgeAssertionPayload = {
    v: ASSERTION_VERSION,
    aud: ASSERTION_AUDIENCE,
    ...input,
    exp: Math.floor(expiresAt.getTime() / 1000),
    nonce: randomUUID(),
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const encodedSignature = signature(encodedPayload, secret, ASSERTION_AUDIENCE).toString(
    'base64url',
  );
  return { assertion: `${encodedPayload}.${encodedSignature}`, expiresAt: expiresAt.toISOString() };
}

export function verifyBridgeAssertion(
  assertion: string,
  secret: string,
  now = new Date(),
): BridgeAssertionPayload | null {
  const payload = payloadSchema.safeParse(readSignedPayload(assertion, secret, ASSERTION_AUDIENCE));
  if (!payload.success || payload.data.exp <= Math.floor(now.getTime() / 1000)) return null;
  return payload.data;
}

/** A separate audience keeps this event grant unusable by older setup Helpers. */
export function createEvidenceAssertion(
  input: Pick<
    EvidenceAssertionPayload,
    'agent_id' | 'organization_id' | 'user_id' | 'agent_request_id'
  >,
  secret: string,
  now = new Date(),
): { assertion: string; expiresAt: string } {
  if (!secret) throw new Error('Camera evidence assertion secret is unavailable');
  const expiresAt = new Date(now.getTime() + BRIDGE_ASSERTION_TTL_SECONDS * 1000);
  const payload = evidencePayloadSchema.parse({
    ...input,
    v: ASSERTION_VERSION,
    aud: EVIDENCE_AUDIENCE,
    exp: Math.floor(expiresAt.getTime() / 1000),
    nonce: randomUUID(),
  });
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return {
    assertion: `${encoded}.${signature(encoded, secret, EVIDENCE_AUDIENCE).toString('base64url')}`,
    expiresAt: expiresAt.toISOString(),
  };
}

export function verifyEvidenceAssertion(
  assertion: string,
  secret: string,
  now = new Date(),
): EvidenceAssertionPayload | null {
  const payload = evidencePayloadSchema.safeParse(
    readSignedPayload(assertion, secret, EVIDENCE_AUDIENCE),
  );
  if (!payload.success || payload.data.exp <= Math.floor(now.getTime() / 1000)) return null;
  return payload.data;
}

export function createCameraViewAssertion(
  input: Pick<
    CameraViewAssertionPayload,
    'agent_id' | 'organization_id' | 'user_id' | 'camera_id' | 'owner_agent_id'
  >,
  secret: string,
  now = new Date(),
): { assertion: string; expiresAt: string } {
  if (!secret) throw new Error('Camera view assertion secret is unavailable');
  const expiresAt = new Date(now.getTime() + BRIDGE_ASSERTION_TTL_SECONDS * 1000);
  const payload: CameraViewAssertionPayload = {
    ...input,
    v: ASSERTION_VERSION,
    aud: VIEW_AUDIENCE,
    exp: Math.floor(expiresAt.getTime() / 1000),
    nonce: randomUUID(),
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return {
    assertion: `${encoded}.${signature(encoded, secret, VIEW_AUDIENCE).toString('base64url')}`,
    expiresAt: expiresAt.toISOString(),
  };
}

export function verifyCameraViewAssertion(
  assertion: string,
  secret: string,
  now = new Date(),
): CameraViewAssertionPayload | null {
  const payload = viewPayloadSchema.safeParse(readSignedPayload(assertion, secret, VIEW_AUDIENCE));
  if (!payload.success || payload.data.exp <= Math.floor(now.getTime() / 1000)) return null;
  return payload.data;
}

function readSignedPayload(assertion: string, secret: string, audience: string): unknown {
  if (!secret) return null;
  const [encodedPayload, encodedSignature, extra] = assertion.split('.');
  if (!encodedPayload || !encodedSignature || extra !== undefined) return null;

  let suppliedSignature: Buffer;
  let parsed: unknown;
  try {
    suppliedSignature = Buffer.from(encodedSignature, 'base64url');
    parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as unknown;
  } catch {
    return null;
  }
  const expectedSignature = signature(encodedPayload, secret, audience);
  if (
    suppliedSignature.length !== expectedSignature.length ||
    !timingSafeEqual(suppliedSignature, expectedSignature)
  ) {
    return null;
  }
  return parsed;
}
