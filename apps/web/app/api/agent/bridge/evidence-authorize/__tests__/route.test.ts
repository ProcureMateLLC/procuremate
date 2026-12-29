import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBridgeAssertion, createEvidenceAssertion } from '@/lib/camera/bridge-session';

const { auth, capability, from, limited } = vi.hoisted(() => ({
  auth: vi.fn(),
  capability: vi.fn(),
  from: vi.fn(),
  limited: vi.fn(),
}));
vi.mock('@/lib/agent/auth', () => ({ authenticateAgent: auth }));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: capability }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: limited, rateLimiters: { standard: {} } }));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({ SUPABASE_SERVICE_ROLE_KEY: 'evidence-test-secret' }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({ from }) }));
import { POST } from '../route';

const agent = '11111111-1111-4111-8111-111111111111';
const org = '22222222-2222-4222-8222-222222222222';
const user = '33333333-3333-4333-8333-333333333333';
const other = '44444444-4444-4444-8444-444444444444';
const requestId = 'event-request_123';
const input = { agent_id: agent, organization_id: org, user_id: user, agent_request_id: requestId };
let reviewer: { id: string; organization_id: string; removed_at: string | null } | null;
let filters: Map<string, unknown>;

function request(
  assertion = createEvidenceAssertion(input, 'evidence-test-secret').assertion,
  eventId = requestId,
) {
  return new Request('https://www.procuremateai.com/api/agent/bridge/evidence-authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ assertion, agent_request_id: eventId }),
  }) as never;
}

beforeEach(() => {
  vi.resetAllMocks();
  auth.mockResolvedValue({ agentId: agent, organizationId: org });
  limited.mockResolvedValue(null);
  capability.mockResolvedValue(true);
  reviewer = { id: user, organization_id: org, removed_at: null };
  filters = new Map();
  const filter = (key: string, value: unknown) => {
    filters.set(key, value);
    return query;
  };
  const query = {
    select: () => query,
    eq: filter,
    is: filter,
    maybeSingle: () =>
      Promise.resolve({
        data:
          reviewer &&
          [...filters].every(([key, value]) => reviewer?.[key as keyof typeof reviewer] === value)
            ? { id: user }
            : null,
        error: null,
      }),
  };
  from.mockReturnValue(query);
});

describe('POST /api/agent/bridge/evidence-authorize', () => {
  it('verifies the exact event and rechecks the reviewer before returning only expiry', async () => {
    const grant = createEvidenceAssertion(input, 'evidence-test-secret');
    const response = await POST(request(grant.assertion));
    expect(response.status).toBe(200);
    const expectedExpiry = new Date(
      Math.floor(Date.parse(grant.expiresAt) / 1000) * 1000,
    ).toISOString();
    expect(await response.json()).toEqual({ ok: true, data: { expires_at: expectedExpiry } });
    expect(from).toHaveBeenCalledWith('users');
    expect(filters).toEqual(
      new Map([
        ['id', user],
        ['organization_id', org],
        ['removed_at', null],
      ]),
    );
    expect(capability).toHaveBeenCalledWith(expect.anything(), user, 'vision.accept');
  });

  it.each([{ agent_id: other }, { organization_id: other }, { agent_request_id: 'other-event' }])(
    'refuses another helper, organization or event without revoking agent identity: %j',
    async (changes) => {
      const grant = createEvidenceAssertion({ ...input, ...changes }, 'evidence-test-secret');
      const response = await POST(request(grant.assertion));
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: { code: 'evidence_authorization_rejected' },
      });
      expect(from).not.toHaveBeenCalled();
    },
  );

  it('does not authorize another URL with the same valid event grant', async () => {
    expect((await POST(request(undefined, 'other-request'))).status).toBe(409);
    expect(from).not.toHaveBeenCalled();
  });

  it('rejects expired, tampered and setup assertions without user lookups', async () => {
    const expired = createEvidenceAssertion(input, 'evidence-test-secret', new Date(0));
    const setup = createBridgeAssertion(input, 'evidence-test-secret');
    for (const assertion of [expired.assertion, setup.assertion, 'x'.repeat(64)]) {
      expect((await POST(request(assertion))).status).toBe(409);
    }
    expect(from).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { id: user, organization_id: other, removed_at: null },
    { id: user, organization_id: org, removed_at: '2026-10-05' },
  ])('refuses a reviewer who has left the workspace: %j', async (row) => {
    reviewer = row;
    expect((await POST(request())).status).toBe(409);
    expect(capability).not.toHaveBeenCalled();
  });

  it('refuses a revoked review capability without revoking the helper identity', async () => {
    capability.mockResolvedValue(false);
    expect((await POST(request())).status).toBe(409);
  });

  it('distinguishes agent authentication failure from a rejected browser grant', async () => {
    auth.mockResolvedValueOnce(null);
    expect((await POST(request())).status).toBe(401);
    auth.mockRejectedValueOnce(new Error('lookup unavailable'));
    expect((await POST(request())).status).toBe(503);
    expect(from).not.toHaveBeenCalled();
  });

  it('honors the agent limiter before reading reviewer membership', async () => {
    limited.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await POST(request())).status).toBe(429);
    expect(from).not.toHaveBeenCalled();
  });

  it.each([{ agent_request_id: '../event' }, { scope: 'setup' }])(
    'rejects malformed evidence-exchange data: %j',
    async (extra) => {
      const assertion = createEvidenceAssertion(input, 'evidence-test-secret').assertion;
      const req = new Request('https://www.procuremateai.com/api/agent/bridge/evidence-authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assertion, agent_request_id: requestId, ...extra }),
      }) as never;
      expect((await POST(req)).status).toBe(422);
      expect(from).not.toHaveBeenCalled();
    },
  );
});
