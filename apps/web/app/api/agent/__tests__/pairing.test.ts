import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const { fromMock, checkRateLimitMock, serverPolicyMock } = vi.hoisted(() => ({
  fromMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  serverPolicyMock: {
    pairingEnabled: true,
    minimumVersion: '0.1.0',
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

vi.mock('@/lib/camera/server-availability', () => ({
  cameraAgentServerPolicy: serverPolicyMock,
}));

import { POST as postStart } from '../pair/start/route';
import { POST as postPoll } from '../pair/poll/route';

// ---------------------------------------------------------------------------
// Supabase builder helpers
// ---------------------------------------------------------------------------

/** Builds a chain: .select().eq()...maybySingle() */
function maybeSingleChain(result: { data: unknown; error: unknown }) {
  return {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(),
    not: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue(result),
  };
}

/** Builds a chain: .insert().select().single() */
function insertSelectSingleChain(result: { data: unknown; error: unknown }) {
  const singleMock = vi.fn().mockResolvedValue(result);
  const selectMock = vi.fn().mockReturnValue({ single: singleMock });
  return {
    insert: vi.fn().mockReturnValue({ select: selectMock }),
    _single: singleMock,
    _select: selectMock,
  };
}

/** Builds a chain: .update().eq()...select().maybeSingle() */
function updateSelectMaybeSingleChain(result: { data: unknown; error: unknown }) {
  const maybeSingleMock = vi.fn().mockResolvedValue(result);
  const selectMock = vi.fn().mockReturnValue({ maybeSingle: maybeSingleMock });
  return {
    update: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(),
    select: selectMock,
    _maybeSingle: maybeSingleMock,
  };
}

// ---------------------------------------------------------------------------
// Request factories
// ---------------------------------------------------------------------------

const VALID_HASH = 'a'.repeat(64); // 64 hex chars
const AGENT_ID = 'ag-uuid-1234';
const ORG_ID = 'org-uuid-5678';

function makeStartReq(body: Record<string, unknown> = {}) {
  return new Request('http://test/api/agent/pair/start', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': '1.2.3.4',
    },
    body: JSON.stringify({ token_hash: VALID_HASH, ...body }),
  }) as unknown as NextRequest;
}

function makePollReq(body: Record<string, unknown> = {}) {
  return new Request('http://test/api/agent/pair/poll', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token_hash: VALID_HASH, ...body }),
  }) as unknown as NextRequest;
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  fromMock.mockReset();
  checkRateLimitMock.mockReset();
  checkRateLimitMock.mockResolvedValue(null); // pass by default
  serverPolicyMock.pairingEnabled = true;
  serverPolicyMock.minimumVersion = '0.1.0';
  serverPolicyMock.isVersionSupported.mockReset();
  serverPolicyMock.isVersionSupported.mockReturnValue(true);
});

// ---------------------------------------------------------------------------
// Tests: POST /api/agent/pair/start
// ---------------------------------------------------------------------------

describe('POST /api/agent/pair/start', () => {
  it('rejects an oversized pairing request before reading agent state', async () => {
    const res = await postStart(makeStartReq({ agent_version: 'x'.repeat(5_000) }));

    expect(res.status).toBe(413);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('returns agent_id and expires_at — and no pairing code — on success', async () => {
    const lookup = maybeSingleChain({ data: null, error: null });
    const insertChain = insertSelectSingleChain({
      data: { id: AGENT_ID },
      error: null,
    });
    fromMock.mockReturnValueOnce(lookup).mockReturnValueOnce(insertChain);

    const res = await postStart(makeStartReq());
    const json = (await res.json()) as {
      ok: boolean;
      data: { agent_id: string; expires_at: string };
    };

    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.agent_id).toBe(AGENT_ID);
    expect(json.data.expires_at).toBeTruthy();
    // PM-481: the agent id IS the pairing proof; nothing displayable leaves here.
    expect(json.data).not.toHaveProperty('pairing_code');
  });

  it('inserts with status "unpaired", the correct token_hash, and no pairing code', async () => {
    const lookup = maybeSingleChain({ data: null, error: null });
    const insertChain = insertSelectSingleChain({
      data: { id: AGENT_ID },
      error: null,
    });
    fromMock.mockReturnValueOnce(lookup).mockReturnValueOnce(insertChain);

    await postStart(makeStartReq({ agent_version: '0.1.0' }));

    expect(insertChain.insert).toHaveBeenCalledOnce();
    const [payload] = insertChain.insert.mock.calls[0] as [Record<string, unknown>];
    expect(payload.token_hash).toBe(VALID_HASH);
    expect(payload.status).toBe('unpaired');
    expect(payload.agent_version).toBe('0.1.0');
    expect(payload.pairing_code).toBeNull();
    expect(payload).not.toHaveProperty('public_key');
  });

  it('returns pairing_conflict when a 23505 insert race leaves no reusable row', async () => {
    const lookup = maybeSingleChain({ data: null, error: null });
    const insertConflict = insertSelectSingleChain({
      data: null,
      error: { code: '23505', message: 'unique violation' },
    });
    const competingGone = maybeSingleChain({ data: null, error: null });
    fromMock
      .mockReturnValueOnce(lookup)
      .mockReturnValueOnce(insertConflict)
      .mockReturnValueOnce(competingGone);

    const res = await postStart(makeStartReq());
    const json = (await res.json()) as { ok: boolean; error: { code: string } };

    expect(res.status).toBe(409);
    expect(json.error.code).toBe('pairing_conflict');
    expect(fromMock).toHaveBeenCalledTimes(3);
  });

  it('returns the same unexpired row for a repeated token hash', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    fromMock.mockReturnValue(
      maybeSingleChain({
        data: {
          id: AGENT_ID,
          organization_id: null,
          pairing_expires_at: expiresAt,
          status: 'unpaired',
        },
        error: null,
      }),
    );

    const res = await postStart(makeStartReq({ agent_version: '0.1.2' }));
    const json = (await res.json()) as {
      ok: boolean;
      data: { agent_id: string; expires_at: string };
    };

    expect(res.status).toBe(200);
    expect(json.data).toEqual({
      agent_id: AGENT_ID,
      expires_at: expiresAt,
    });
    expect(fromMock).toHaveBeenCalledTimes(1);
  });

  it('re-arms the expiry on the same unpaired row when refresh is requested', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const lookup = maybeSingleChain({
      data: {
        id: AGENT_ID,
        organization_id: null,
        pairing_expires_at: expiresAt,
        status: 'unpaired',
      },
      error: null,
    });
    const rearm = updateSelectMaybeSingleChain({ data: { id: AGENT_ID }, error: null });
    fromMock.mockReturnValueOnce(lookup).mockReturnValueOnce(rearm);

    const res = await postStart(makeStartReq({ agent_version: '0.1.11', refresh: true }));
    const json = (await res.json()) as {
      ok: boolean;
      data: { agent_id: string; expires_at: string };
    };

    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.agent_id).toBe(AGENT_ID);
    expect(json.data.expires_at).not.toBe(expiresAt);
    expect(rearm.update).toHaveBeenCalledOnce();
    const [payload] = rearm.update.mock.calls[0] as [Record<string, unknown>];
    expect(payload.pairing_code).toBeNull();
    expect(payload.pairing_expires_at).toBe(json.data.expires_at);
    expect(fromMock).toHaveBeenCalledTimes(2);
  });

  it('does not refresh an agent that was already claimed', async () => {
    const lookup = maybeSingleChain({
      data: {
        id: AGENT_ID,
        organization_id: ORG_ID,
        pairing_expires_at: null,
        status: 'online',
      },
      error: null,
    });
    fromMock.mockReturnValueOnce(lookup);

    const res = await postStart(makeStartReq({ agent_version: '0.1.11', refresh: true }));
    const json = (await res.json()) as { ok: boolean; error: { code: string } };

    expect(res.status).toBe(409);
    expect(json.error.code).toBe('already_registered');
    expect(fromMock).toHaveBeenCalledTimes(1);
  });

  it('returns already_registered when a claim wins the refresh compare-and-set', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const lookup = maybeSingleChain({
      data: {
        id: AGENT_ID,
        organization_id: null,
        pairing_expires_at: expiresAt,
        status: 'unpaired',
      },
      error: null,
    });
    const rearm = updateSelectMaybeSingleChain({ data: null, error: null });
    const winner = maybeSingleChain({
      data: {
        id: AGENT_ID,
        organization_id: ORG_ID,
        pairing_expires_at: null,
        status: 'online',
      },
      error: null,
    });
    fromMock.mockReturnValueOnce(lookup).mockReturnValueOnce(rearm).mockReturnValueOnce(winner);

    const res = await postStart(makeStartReq({ agent_version: '0.1.11', refresh: true }));
    const json = (await res.json()) as { ok: boolean; error: { code: string } };

    expect(res.status).toBe(409);
    expect(json.error.code).toBe('already_registered');
    expect(fromMock).toHaveBeenCalledTimes(3);
  });

  it('returns pairing_conflict when the refresh compare-and-set misses on a still-unpaired row', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const lookup = maybeSingleChain({
      data: {
        id: AGENT_ID,
        organization_id: null,
        pairing_expires_at: expiresAt,
        status: 'unpaired',
      },
      error: null,
    });
    const rearm = updateSelectMaybeSingleChain({ data: null, error: null });
    const winner = maybeSingleChain({
      data: {
        id: AGENT_ID,
        organization_id: null,
        pairing_expires_at: new Date(Date.now() + 120_000).toISOString(),
        status: 'unpaired',
      },
      error: null,
    });
    fromMock.mockReturnValueOnce(lookup).mockReturnValueOnce(rearm).mockReturnValueOnce(winner);

    const res = await postStart(makeStartReq({ agent_version: '0.1.11', refresh: true }));
    const json = (await res.json()) as { ok: boolean; error: { code: string } };

    expect(res.status).toBe(409);
    expect(json.error.code).toBe('pairing_conflict');
    expect(rearm.update).toHaveBeenCalledOnce();
    expect(fromMock).toHaveBeenCalledTimes(3);
  });

  it('returns the winning row when simultaneous starts collide on token_hash', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const initialLookup = maybeSingleChain({ data: null, error: null });
    const insertConflict = insertSelectSingleChain({
      data: null,
      error: {
        code: '23505',
        message: 'duplicate key violates agents_token_hash_key',
      },
    });
    const winnerLookup = maybeSingleChain({
      data: {
        id: AGENT_ID,
        organization_id: null,
        pairing_expires_at: expiresAt,
        status: 'unpaired',
      },
      error: null,
    });
    fromMock
      .mockReturnValueOnce(initialLookup)
      .mockReturnValueOnce(insertConflict)
      .mockReturnValueOnce(winnerLookup);

    const res = await postStart(makeStartReq({ agent_version: '0.1.2' }));
    const json = (await res.json()) as {
      ok: boolean;
      data: { agent_id: string; expires_at: string };
    };

    expect(res.status).toBe(200);
    expect(json.data).toEqual({
      agent_id: AGENT_ID,
      expires_at: expiresAt,
    });
  });

  it('makes an expired unclaimed row terminal before creating its replacement', async () => {
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const lookup = maybeSingleChain({
      data: {
        id: 'expired-agent',
        organization_id: null,
        pairing_expires_at: expiredAt,
        status: 'unpaired',
      },
      error: null,
    });
    const expire = updateSelectMaybeSingleChain({
      data: { id: 'expired-agent' },
      error: null,
    });
    const insert = insertSelectSingleChain({ data: { id: AGENT_ID }, error: null });
    fromMock.mockReturnValueOnce(lookup).mockReturnValueOnce(expire).mockReturnValueOnce(insert);

    const res = await postStart(makeStartReq({ agent_version: '0.1.2' }));

    expect(res.status).toBe(200);
    expect(expire.update).toHaveBeenCalledWith({
      status: 'expired',
      token_hash: null,
      pairing_code: null,
      pairing_expires_at: null,
    });
    expect(expire.select).toHaveBeenCalledWith('id');
    expect(insert.insert).toHaveBeenCalledOnce();
  });

  it('returns 503 feature_disabled when server-side pairing is off', async () => {
    serverPolicyMock.pairingEnabled = false;

    const res = await postStart(makeStartReq());
    const json = (await res.json()) as { ok: boolean; error: { code: string } };

    expect(res.status).toBe(503);
    expect(json.error.code).toBe('feature_disabled');
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('returns a stable update_required error for an unsupported helper version', async () => {
    serverPolicyMock.isVersionSupported.mockReturnValue(false);

    const res = await postStart(makeStartReq({ agent_version: '0.0.9' }));
    const json = (await res.json()) as { ok: boolean; error: { code: string } };

    expect(res.status).toBe(426);
    expect(json.error.code).toBe('update_required');
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('returns 422 when token_hash is not a valid sha256 hex digest', async () => {
    const res = await postStart(
      new Request('http://test/api/agent/pair/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '1.2.3.4' },
        body: JSON.stringify({ token_hash: 'not-a-hex-hash' }),
      }) as unknown as NextRequest,
    );

    expect(res.status).toBe(422);
    const json = (await res.json()) as { ok: boolean; error: { code: string } };
    expect(json.ok).toBe(false);
    expect(json.error.code).toBe('validation_error');
  });

  it('returns 429 when rate limited', async () => {
    const limitResponse = new Response(JSON.stringify({ ok: false }), { status: 429 });
    checkRateLimitMock.mockResolvedValue(limitResponse);

    const res = await postStart(makeStartReq());
    expect(res.status).toBe(429);
  });

  it('strips retired public_key input from the new pairing payload', async () => {
    const lookup = maybeSingleChain({ data: null, error: null });
    const insertChain = insertSelectSingleChain({ data: { id: AGENT_ID }, error: null });
    fromMock.mockReturnValueOnce(lookup).mockReturnValueOnce(insertChain);

    await postStart(makeStartReq({ agent_version: '0.1.2', public_key: 'retired-key' }));

    const [payload] = insertChain.insert.mock.calls[0] as [Record<string, unknown>];
    expect(payload).not.toHaveProperty('public_key');
  });
});

// ---------------------------------------------------------------------------
// Tests: POST /api/agent/pair/poll
// ---------------------------------------------------------------------------

describe('POST /api/agent/pair/poll', () => {
  it('rejects an oversized poll before reading agent state', async () => {
    const res = await postPoll(makePollReq({ ignored: 'x'.repeat(5_000) }));

    expect(res.status).toBe(413);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('returns claimed:false when organization_id is null', async () => {
    fromMock.mockReturnValue(maybeSingleChain({ data: { organization_id: null }, error: null }));

    const res = await postPoll(makePollReq());
    const json = (await res.json()) as {
      ok: boolean;
      data: { claimed: boolean; organization_id: string | null };
    };

    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.claimed).toBe(false);
    expect(json.data.organization_id).toBeNull();
  });

  it('returns claimed:true with organization_id when bound', async () => {
    fromMock.mockReturnValue(maybeSingleChain({ data: { organization_id: ORG_ID }, error: null }));

    const res = await postPoll(makePollReq());
    const json = (await res.json()) as {
      ok: boolean;
      data: { claimed: boolean; organization_id: string };
    };

    expect(res.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.data.claimed).toBe(true);
    expect(json.data.organization_id).toBe(ORG_ID);
  });

  it('returns 404 for an unknown agent (data is null)', async () => {
    fromMock.mockReturnValue(maybeSingleChain({ data: null, error: null }));

    const res = await postPoll(makePollReq());
    expect(res.status).toBe(404);
    const json = (await res.json()) as { ok: boolean };
    expect(json.ok).toBe(false);
  });

  it('returns a retryable server failure when the pairing lookup fails', async () => {
    fromMock.mockReturnValue(
      maybeSingleChain({ data: null, error: { message: 'database unavailable' } }),
    );

    const res = await postPoll(makePollReq());

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });

  it('returns 422 when token_hash is not 64 hex chars', async () => {
    const res = await postPoll(
      new Request('http://test/api/agent/pair/poll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token_hash: 'tooshort' }),
      }) as unknown as NextRequest,
    );

    expect(res.status).toBe(422);
  });
});
