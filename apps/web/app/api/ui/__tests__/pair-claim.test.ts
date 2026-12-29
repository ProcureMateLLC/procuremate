import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const { fromMock, checkRateLimitMock, getSessionMock, serverPolicyMock } = vi.hoisted(() => ({
  fromMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  getSessionMock: vi.fn(),
  serverPolicyMock: {
    pairingEnabled: true,
    isVersionSupported: vi.fn(),
  },
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ from: fromMock }),
}));

vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { auth: {}, standard: {}, webhook: {} },
  checkRateLimit: checkRateLimitMock,
  getClientIp: () => '1.2.3.4',
}));

vi.mock('@/lib/auth/session', () => ({
  getSession: getSessionMock,
}));

vi.mock('@/lib/camera/server-availability', () => ({
  cameraAgentServerPolicy: serverPolicyMock,
}));

import { POST as postClaim } from '../cameras/pair/claim/route';

// ---------------------------------------------------------------------------
// Supabase builder helpers
// ---------------------------------------------------------------------------

interface ChainResult {
  data: unknown;
  error: unknown;
}

/** Builds .select().eq().is().maybySingle() */
function selectChain(result: ChainResult) {
  return {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue(result),
  };
}

/** Builds a conditional update ending in .select().maybeSingle(). */
function conditionalUpdateChain(
  result: ChainResult = { data: { id: AGENT_ID, name: null }, error: null },
) {
  const maybeSingleMock = vi.fn().mockResolvedValue(result);
  const selectMock = vi.fn().mockReturnValue({ maybeSingle: maybeSingleMock });
  const chain = {
    eq: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(),
    gte: vi.fn().mockReturnThis(),
    select: selectMock,
  };
  const updateMock = vi.fn().mockReturnValue(chain);
  return {
    update: updateMock,
    _chain: chain,
    _maybeSingle: maybeSingleMock,
  };
}

// ---------------------------------------------------------------------------
// Constants + fixtures
// ---------------------------------------------------------------------------

const USER_ID = 'user-uuid-claim';
const ORG_ID = 'org-uuid-claim';
// A pending agent id alone must not authorize linking from a visited URL.
const AGENT_ID = '6f2f9d0e-4a1b-4c3d-9e8f-1234567890ab';

const SESSION = {
  userId: USER_ID,
  organizationId: ORG_ID,
  email: 'test@example.com',
  organizationName: 'Test Org',
  vertical: 'other',
  role: 'owner',
} as const;

function makeReq(body: Record<string, unknown> = {}, origin?: string) {
  return new Request('http://test/api/ui/cameras/pair/claim', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      host: 'test',
      ...(origin ? { origin } : {}),
    },
    body: JSON.stringify({ agent_id: AGENT_ID, confirmed: true, ...body }),
  }) as unknown as NextRequest;
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  fromMock.mockReset();
  checkRateLimitMock.mockReset();
  getSessionMock.mockReset();
  checkRateLimitMock.mockResolvedValue(null);
  getSessionMock.mockResolvedValue(SESSION);
  serverPolicyMock.pairingEnabled = true;
  serverPolicyMock.isVersionSupported.mockReset();
  serverPolicyMock.isVersionSupported.mockReturnValue(true);
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('POST /api/ui/cameras/pair/claim', () => {
  it.each([false, undefined])('requires explicit confirmation (%s)', async (confirmed) => {
    const response = await postClaim(makeReq({ confirmed }));
    expect(response.status).toBe(422);
    expect(fromMock).not.toHaveBeenCalled();
  });
  it('rejects a cross-origin pairing claim before reading the agent id', async () => {
    const res = await postClaim(makeReq({}, 'https://evil.example'));
    expect(res.status).toBe(403);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('returns 401 when no session', async () => {
    getSessionMock.mockResolvedValue(null);

    const res = await postClaim(makeReq());
    expect(res.status).toBe(401);
    const json = (await res.json()) as { ok: boolean };
    expect(json.ok).toBe(false);
  });

  it('binds the agent to the org via update with .is("organization_id", null) guard', async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const lookup = selectChain({
      data: { id: AGENT_ID, pairing_expires_at: future, agent_version: '0.1.2' },
      error: null,
    });
    const upd = conditionalUpdateChain({
      data: { id: AGENT_ID, name: 'Shelf Cam 1' },
      error: null,
    });

    let callCount = 0;
    fromMock.mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) return lookup; // select for the agent by its id
      return upd; // update to bind org
    });

    const res = await postClaim(makeReq({ name: 'Shelf Cam 1' }));
    const json = (await res.json()) as {
      ok: boolean;
      data: { agent_id: string; name: string | null };
    };

    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.agent_id).toBe(AGENT_ID);
    expect(json.data.name).toBe('Shelf Cam 1');

    // Verify the update payload bound the org and cleared the pairing fields
    expect(upd.update).toHaveBeenCalledOnce();
    const [updatePayload] = upd.update.mock.calls[0] as [Record<string, unknown>];
    expect(updatePayload.organization_id).toBe(ORG_ID);
    expect(updatePayload.status).toBe('offline');
    expect(updatePayload.pairing_code).toBeNull();
    expect(updatePayload.pairing_expires_at).toBeNull();

    // Verify the .is('organization_id', null) race guard was used
    expect(upd._chain.is).toHaveBeenCalledWith('organization_id', null);
    expect(upd._chain.select).toHaveBeenCalledWith('id, name');

    // Both the lookup and the claim are keyed strictly by the agent id
    expect(lookup.eq).toHaveBeenCalledWith('id', AGENT_ID);
    expect(lookup.eq).toHaveBeenCalledWith('status', 'unpaired');
    expect(upd._chain.eq).toHaveBeenCalledWith('id', AGENT_ID);
    expect(upd._chain.eq).toHaveBeenCalledWith('status', 'unpaired');
  });

  it.each(['owner', 'manager'] as const)('allows a %s to claim an agent', async (role) => {
    getSessionMock.mockResolvedValue({ ...SESSION, role });
    const future = new Date(Date.now() + 60_000).toISOString();
    fromMock
      .mockReturnValueOnce(
        selectChain({ data: { id: AGENT_ID, pairing_expires_at: future }, error: null }),
      )
      .mockReturnValueOnce(conditionalUpdateChain());

    const res = await postClaim(makeReq());

    expect(res.status).toBe(200);
  });

  it('returns 403 forbidden for staff before reading the agent id', async () => {
    getSessionMock.mockResolvedValue({ ...SESSION, role: 'staff' });

    const res = await postClaim(makeReq());
    const json = (await res.json()) as { ok: boolean; error: { code: string } };

    expect(res.status).toBe(403);
    expect(json.error.code).toBe('forbidden');
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('returns 503 feature_disabled when server-side pairing is off', async () => {
    serverPolicyMock.pairingEnabled = false;

    const res = await postClaim(makeReq());
    const json = (await res.json()) as { ok: boolean; error: { code: string } };

    expect(res.status).toBe(503);
    expect(json.error.code).toBe('feature_disabled');
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('returns update_required when a pending helper is below the server minimum', async () => {
    serverPolicyMock.isVersionSupported.mockReturnValue(false);
    const future = new Date(Date.now() + 60_000).toISOString();
    fromMock.mockReturnValue(
      selectChain({
        data: { id: AGENT_ID, pairing_expires_at: future, agent_version: '0.0.9' },
        error: null,
      }),
    );

    const res = await postClaim(makeReq());
    const json = (await res.json()) as { ok: boolean; error: { code: string } };

    expect(res.status).toBe(426);
    expect(json.error.code).toBe('update_required');
  });

  it('returns 404 on an unknown / already-claimed agent id', async () => {
    // maybySingle returns null (no matching unclaimed agent)
    fromMock.mockReturnValue(selectChain({ data: null, error: null }));

    const res = await postClaim(makeReq());
    expect(res.status).toBe(404);
    const json = (await res.json()) as { ok: boolean; error: { code: string } };
    expect(json.ok).toBe(false);
    expect(json.error.code).toBe('invalid_pairing');
  });

  it('returns 404 when the setup link has expired', async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    fromMock.mockReturnValue(
      selectChain({ data: { id: AGENT_ID, pairing_expires_at: past }, error: null }),
    );

    const res = await postClaim(makeReq());
    expect(res.status).toBe(404);
    const json = (await res.json()) as { ok: boolean; error: { code: string } };
    expect(json.error.code).toBe('invalid_pairing');
  });

  it('returns a stable conflict when another claimer wins the conditional update', async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    fromMock
      .mockReturnValueOnce(
        selectChain({ data: { id: AGENT_ID, pairing_expires_at: future }, error: null }),
      )
      .mockReturnValueOnce(conditionalUpdateChain({ data: null, error: null }));

    const res = await postClaim(makeReq());
    const json = (await res.json()) as { ok: boolean; error: { code: string } };

    expect(res.status).toBe(409);
    expect(json.error.code).toBe('pairing_conflict');
  });

  it('allows only one success when two claimers read the same unclaimed row', async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const staleLookupResult = {
      data: { id: AGENT_ID, pairing_expires_at: future, agent_version: '0.1.2' },
      error: null,
    };
    fromMock
      .mockReturnValueOnce(selectChain(staleLookupResult))
      .mockReturnValueOnce(
        conditionalUpdateChain({ data: { id: AGENT_ID, name: null }, error: null }),
      )
      .mockReturnValueOnce(selectChain(staleLookupResult))
      .mockReturnValueOnce(conditionalUpdateChain({ data: null, error: null }));

    const winner = await postClaim(makeReq());
    const loser = await postClaim(makeReq());
    const loserJson = (await loser.json()) as { ok: boolean; error: { code: string } };

    expect(winner.status).toBe(200);
    expect(loser.status).toBe(409);
    expect(loserJson.error.code).toBe('pairing_conflict');
  });

  it('returns 422 on invalid body (agent_id is not a uuid)', async () => {
    const res = await postClaim(
      new Request('http://test/api/ui/cameras/pair/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', host: 'test' },
        body: JSON.stringify({ agent_id: 'not-a-uuid' }),
      }) as unknown as NextRequest,
    );
    expect(res.status).toBe(422);
  });

  it('rejects oversized claims before querying pairing data', async () => {
    const res = await postClaim(makeReq({ name: 'x'.repeat(5_000) }));

    expect(res.status).toBe(413);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('returns 429 when rate limited', async () => {
    const limitResponse = new Response(JSON.stringify({ ok: false }), { status: 429 });
    checkRateLimitMock.mockResolvedValue(limitResponse);

    const res = await postClaim(makeReq());
    expect(res.status).toBe(429);
  });
});
