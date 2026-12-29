import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBridgeAssertion, createEvidenceAssertion } from '@/lib/camera/bridge-session';

const { authenticateAgentMock, from, userSelect, userEq, userIs, userRead } = vi.hoisted(() => ({
  authenticateAgentMock: vi.fn(),
  from: vi.fn(),
  userSelect: vi.fn(),
  userEq: vi.fn(),
  userIs: vi.fn(),
  userRead: vi.fn(),
}));

vi.mock('@/lib/agent/auth', () => ({ authenticateAgent: authenticateAgentMock }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({ SUPABASE_SERVICE_ROLE_KEY: 'test-bridge-secret-with-enough-entropy' }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({ from }) }));

import { POST } from '../route';

const SECRET = 'test-bridge-secret-with-enough-entropy';
const AGENT_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';

function request(
  assertion = createBridgeAssertion(
    { agent_id: AGENT_ID, organization_id: ORG_ID, user_id: USER_ID },
    SECRET,
  ).assertion,
) {
  return new Request('https://www.procuremateai.com/api/agent/bridge/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer agent-token' },
    body: JSON.stringify({ assertion }),
  }) as never;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-08T12:00:00.000Z'));
  authenticateAgentMock.mockResolvedValue({ agentId: AGENT_ID, organizationId: ORG_ID });
  userRead.mockResolvedValue({ data: { role: 'owner' }, error: null });
  const query = { select: userSelect, eq: userEq, is: userIs, maybeSingle: userRead };
  userSelect.mockReturnValue(query);
  userEq.mockReturnValue(query);
  userIs.mockReturnValue(query);
  from.mockImplementation((table: string) => {
    if (table !== 'users') throw new Error(`Unexpected table: ${table}`);
    return query;
  });
});

afterEach(() => {
  vi.useRealTimers();
});

function expectCurrentActorRead() {
  expect(from).toHaveBeenCalledWith('users');
  expect(userSelect).toHaveBeenCalledWith('role');
  expect(userEq.mock.calls).toEqual([
    ['id', USER_ID],
    ['organization_id', ORG_ID],
  ]);
  expect(userIs).toHaveBeenCalledWith('removed_at', null);
  expect(userRead).toHaveBeenCalledOnce();
}

describe('POST /api/agent/bridge/authorize', () => {
  it('accepts an assertion for the authenticated helper and workspace', async () => {
    const { assertion } = createBridgeAssertion(
      { agent_id: AGENT_ID, organization_id: ORG_ID, user_id: USER_ID },
      SECRET,
    );

    const response = await POST(request(assertion));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      data: { expires_at: expect.any(String) as unknown },
    });
  });

  it.each(['owner', 'manager'])(
    'keeps the %s response unchanged after membership verification',
    async (role) => {
      userRead.mockResolvedValue({ data: { role }, error: null });

      const response = await POST(request());

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        data: { expires_at: '2026-10-08T12:05:00.000Z' },
      });
      expectCurrentActorRead();
    },
  );

  it.each([
    { reason: 'removed membership', data: null },
    { reason: 'membership only in another workspace', data: null },
    { reason: 'staff demotion', data: { role: 'staff' } },
    { reason: 'unknown role', data: { role: 'admin' } },
    { reason: 'null role', data: { role: null } },
  ])('rejects $reason without revoking the Helper', async ({ data }) => {
    // A removed or foreign-workspace row is absent from this scoped lookup.
    userRead.mockResolvedValue({ data, error: null });

    const response = await POST(request());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      ok: false,
      error: {
        code: 'bridge_authorization_rejected',
        message: 'Bridge authorization was rejected.',
      },
    });
    expectCurrentActorRead();
  });

  it('returns a sanitized internal error when membership cannot be read', async () => {
    userRead.mockResolvedValue({
      data: null,
      error: { message: 'membership lookup failed', code: 'XX000', details: '', hint: '' },
    });

    const response = await POST(request());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: 'internal', message: 'Something went wrong on our end. Please try again.' },
    });
    expectCurrentActorRead();
  });

  it('rejects an assertion that expires while membership is being checked', async () => {
    const { assertion } = createBridgeAssertion(
      { agent_id: AGENT_ID, organization_id: ORG_ID, user_id: USER_ID },
      SECRET,
    );
    vi.setSystemTime(new Date('2026-10-08T12:04:59.900Z'));
    userRead.mockImplementationOnce(() => {
      vi.setSystemTime(new Date('2026-10-08T12:05:00.000Z'));
      return Promise.resolve({ data: { role: 'owner' }, error: null });
    });

    const response = await POST(request(assertion));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'bridge_authorization_rejected' },
    });
    expectCurrentActorRead();
  });

  it('rejects a valid assertion issued for another workspace', async () => {
    const { assertion } = createBridgeAssertion(
      {
        agent_id: AGENT_ID,
        organization_id: '44444444-4444-4444-8444-444444444444',
        user_id: USER_ID,
      },
      SECRET,
    );

    const response = await POST(request(assertion));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: 'bridge_authorization_rejected' },
    });
    expect(from).not.toHaveBeenCalled();
  });

  it('rejects a tampered assertion', async () => {
    const response = await POST(request('a'.repeat(64)));

    expect(response.status).toBe(409);
    expect(from).not.toHaveBeenCalled();
  });

  it('rejects an evidence-only grant so older Helpers cannot turn it into setup access', async () => {
    const grant = createEvidenceAssertion(
      {
        agent_id: AGENT_ID,
        organization_id: ORG_ID,
        user_id: USER_ID,
        agent_request_id: 'event-request_123',
      },
      SECRET,
    );
    const response = await POST(request(grant.assertion));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'bridge_authorization_rejected' },
    });
    expect(from).not.toHaveBeenCalled();
  });
});
