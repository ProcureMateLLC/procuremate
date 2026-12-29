import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: vi.fn().mockResolvedValue(null),
}));

const getSession = vi.fn();
vi.mock('@/lib/auth/session', () => ({ getSession: () => getSession() }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { ai: {} },
}));

let missingEnv: string | null = null;
vi.mock('@/lib/ordering/config', () => ({
  missingOrderingEnv: () => missingEnv,
  zincApiKey: () => 'zn_test_key',
}));

const zincRequest = vi.fn();
vi.mock('@/lib/ordering/providers/zinc/client', () => ({
  zincRequest: (...a: unknown[]) => zincRequest(...a),
}));

const exclusive = vi.fn().mockResolvedValue(true);
vi.mock('@/lib/ordering/connections-load', () => ({
  loadConnections: () => Promise.resolve([]),
  connectionHandleIsExclusive: (...args: unknown[]) => exclusive(...args),
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let previousConnection: { external_ref: string } | null = null;
const rpc = vi.fn().mockResolvedValue({ data: 'conn-1', error: null });
vi.mock('@/lib/supabase/server', () => ({
  createClient: () =>
    Promise.resolve({
      rpc: (...a: unknown[]) => rpc(...a),
      from: () => {
        const chain: Record<string, unknown> = {};
        chain.select = () => chain;
        chain.eq = () => chain;
        chain.maybeSingle = () => Promise.resolve({ data: previousConnection, error: null });
        return chain;
      },
    }),
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    rpc: (...a: unknown[]) => rpc(...a),
    from: () => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: () => Promise.resolve({ data: previousConnection, error: null }),
      };
      return chain;
    },
  }),
}));

import { POST } from '../connections/route';

const ADMIN = { userId: 'u-1', organizationId: 'o-1', role: 'owner' as const, email: 'a@b.co' };

function req(body: unknown) {
  return { json: () => Promise.resolve(body), headers: new Headers() } as never;
}

const validBody = {
  retailer: 'amazon',
  email: 'store@acct.com',
  password: 'super-secret-pw',
};

beforeEach(() => {
  vi.clearAllMocks();
  missingEnv = null;
  exclusive.mockResolvedValue(true);
  previousConnection = null;
  getSession.mockResolvedValue(ADMIN);
  zincRequest.mockResolvedValue({ id: 'uuid-1', short_id: 'zn_acct_abc' });
  rpc.mockResolvedValue({ data: 'conn-1', error: null });
});

afterEach(() => vi.restoreAllMocks());

describe('POST /api/ordering/connections', () => {
  it('does not transmit retailer credentials when the rollout gate denies procurement', async () => {
    vi.mocked(requireRestockAccess).mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect((await POST(req(validBody))).status).toBe(403);
    expect(zincRequest).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });
  it('rejects unauthenticated / staff / unconfigured / invalid', async () => {
    getSession.mockResolvedValueOnce(null);
    expect((await POST(req(validBody))).status).toBe(401);

    getSession.mockResolvedValueOnce({ ...ADMIN, role: 'staff' });
    expect((await POST(req(validBody))).status).toBe(403);

    missingEnv = 'ZINC_API_KEY';
    expect((await POST(req(validBody))).status).toBe(503);
    missingEnv = null;

    expect((await POST(req({ retailer: 'nope' }))).status).toBe(422);
  });

  // THE security invariant: the retailer password goes to Zinc and NOTHING but
  // the opaque handle is persisted. It must never appear in the DB RPC payload.
  it('persists only the opaque handle — never the password or email', async () => {
    const res = await POST(req({ ...validBody, totpSecret: 'test-totp-secret' }));
    expect(res.status).toBe(200);

    // Zinc got the credentials...
    const [, zincInit] = zincRequest.mock.calls[0]!;
    expect((zincInit as { body: Record<string, unknown> }).body).toEqual({
      retailer: 'amazon',
      email: 'store@acct.com',
      password: 'super-secret-pw',
      totp_secret: 'test-totp-secret',
    });

    // ...but the DB RPC got only the short_id handle.
    const [rpcName, rpcArgs] = rpc.mock.calls[0]!;
    expect(rpcName).toBe('retailer_connection_upsert_for_org');
    const serialized = JSON.stringify(rpcArgs);
    expect(serialized).not.toContain('super-secret-pw');
    expect(serialized).not.toContain('store@acct.com');
    expect(serialized).not.toContain('test-totp-secret');
    expect(rpcArgs).toEqual({
      p_organization_id: ADMIN.organizationId,
      p_connected_by: ADMIN.userId,
      p_provider: 'zinc',
      p_retailer: 'amazon',
      p_external_ref: 'zn_acct_abc',
    });
  });

  it('prefers short_id over id for the stored handle', async () => {
    zincRequest.mockResolvedValueOnce({ id: 'uuid-only' });
    await POST(req(validBody));
    expect(rpc.mock.calls[0]![1]).toMatchObject({ p_external_ref: 'uuid-only' });
  });

  it('refuses a one-time code where the authenticator setup key goes, sending nothing', async () => {
    const res = await POST(req({ ...validBody, totpSecret: '123 456' }));
    expect(res.status).toBe(422);
    expect(zincRequest).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('revokes the replaced sign-in at the provider when a connected store signs in again', async () => {
    previousConnection = { external_ref: 'zn_acct_old' };
    const res = await POST(req(validBody));
    expect(res.status).toBe(200);
    expect(rpc.mock.calls[0]![1]).toMatchObject({ p_external_ref: 'zn_acct_abc' });
    // Only after the new handle is saved, so a failed connect never strands the store.
    expect(zincRequest).toHaveBeenLastCalledWith('/managed-accounts/zn_acct_old', {
      method: 'DELETE',
      apiKey: expect.any(String),
    });
  });

  it('keeps the new connection when revoking the old sign-in fails', async () => {
    previousConnection = { external_ref: 'zn_acct_old' };
    zincRequest
      .mockResolvedValueOnce({ id: 'uuid-1', short_id: 'zn_acct_abc' })
      .mockRejectedValueOnce(new Error('provider down'));
    const res = await POST(req(validBody));
    expect(res.status).toBe(200);
  });
});

it('does not revoke a legacy account handle also bound to another workspace', async () => {
  previousConnection = { external_ref: 'shared-old' };
  exclusive.mockResolvedValue(false);
  expect((await POST(req(validBody))).status).toBe(200);
  expect(zincRequest).toHaveBeenCalledTimes(1);
});
