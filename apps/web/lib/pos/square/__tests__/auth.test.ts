import { describe, it, expect, vi } from 'vitest';
import {
  getSquareAccess,
  type SquareCredential,
  type SquareTokenLifecycle,
  type SquareTokens,
} from '../auth';
import { binding, requestUrl } from '../__fixtures__/fixture';
const now = Date.parse('2026-10-25T12:00:00Z'),
  client = { id: 'fixture-app', secret: 'fixture-secret-never-sent' };
function fixture() {
  let credential: SquareCredential = {
    ...binding,
    status: 'active',
    flow: 'code',
    accessToken: 'old',
    refreshToken: 'multi-use',
    expiresAt: now - 1,
  };
  let tail = Promise.resolve();
  const save = vi.fn((_b: typeof binding, expected: string, tokens: SquareTokens) => {
    if (credential.status !== 'active' || credential.refreshToken !== expected)
      throw Error('fixture CAS failed');
    credential = { ...credential, ...tokens };
    return Promise.resolve();
  });
  const lifecycle: SquareTokenLifecycle = {
    exclusive: (_b, work) => {
      const next = tail.then(work);
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    load: () => Promise.resolve(credential),
    save,
  };
  return {
    lifecycle,
    save,
    get: () => credential,
    set: (patch: Partial<SquareCredential>) => {
      credential = { ...credential, ...patch };
    },
  };
}
function response(patch: object = {}) {
  return new Response(
    JSON.stringify({
      access_token: 'new',
      refresh_token: 'multi-use',
      token_type: 'bearer',
      merchant_id: 'MERCHANT1',
      expires_at: '2026-11-24T12:00:00Z',
      ...patch,
    }),
  );
}
describe('Square code-flow OAuth integration port', () => {
  it('uses fixture exclusive lease once for concurrent refresh, preserves same refresh token and exact expiry', async () => {
    const f = fixture(),
      transport = vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(response()));
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        getSquareAccess(binding, client, f.lifecycle, { fetch: transport, now: () => now }),
      ),
    );
    expect(transport).toHaveBeenCalledTimes(1);
    expect(f.save).toHaveBeenCalledTimes(1);
    expect(f.get().refreshToken).toBe('multi-use');
    expect(f.get().expiresAt).toBe(Date.parse('2026-11-24T12:00:00Z'));
    expect(results.every((r) => r.accessToken === 'new' && !('refreshToken' in r))).toBe(true);
    expect(requestUrl(transport.mock.calls[0]?.[0])).toBe(
      'https://connect.squareupsandbox.com/oauth2/token',
    );
    expect(JSON.parse(transport.mock.calls[0]?.[1]?.body as string)).toEqual({
      client_id: client.id,
      client_secret: client.secret,
      grant_type: 'refresh_token',
      refresh_token: 'multi-use',
      scopes: binding.scopes,
    });
  });
  it('does not refresh disconnected, wrong-merchant or PKCE credentials', async () => {
    for (const patch of [
      { status: 'disconnected' as const },
      { merchantId: 'OTHER' },
      { flow: 'pkce' as 'code' },
    ]) {
      const f = fixture();
      f.set(patch);
      const transport = vi.fn<typeof fetch>();
      await expect(
        getSquareAccess(binding, client, f.lifecycle, { fetch: transport, now: () => now }),
      ).rejects.toThrow();
      expect(transport).not.toHaveBeenCalled();
    }
  });
  it('does not blindly retry lost refresh responses or expose token body, and refuses changed token semantics', async () => {
    for (const transport of [
      vi.fn<typeof fetch>().mockRejectedValue(Error('fixture secret network error')),
      vi.fn<typeof fetch>().mockResolvedValue(response({ merchant_id: 'OTHER' })),
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          response({ refresh_token: 'rotated', refresh_token_expires_at: '2027-01-01T00:00:00Z' }),
        ),
      vi.fn<typeof fetch>().mockResolvedValue(new Response('fixture secret', { status: 401 })),
    ]) {
      const f = fixture();
      await expect(
        getSquareAccess(binding, client, f.lifecycle, { fetch: transport, now: () => now }),
      ).rejects.toThrow(/^Square read unavailable:/);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(f.save).not.toHaveBeenCalled();
    }
  });
  it('does not return new access when disconnect wins encrypted-store CAS', async () => {
    const f = fixture(),
      transport = vi.fn<typeof fetch>().mockImplementation(() => {
        f.set({ status: 'disconnected' });
        return Promise.resolve(response());
      });
    await expect(
      getSquareAccess(binding, client, f.lifecycle, { fetch: transport, now: () => now }),
    ).rejects.toThrow('unavailable');
    expect(f.get().accessToken).toBe('old');
  });
  it('persists the reduced scopes of a refreshed token instead of advertising old grants', async () => {
    const f = fixture();
    const limited = { ...binding, scopes: ['ORDERS_READ'] as typeof binding.scopes };
    const result = await getSquareAccess(limited, client, f.lifecycle, {
      fetch: vi.fn<typeof fetch>().mockResolvedValue(response()),
      now: () => now,
    });
    expect(result.scopes).toEqual(['ORDERS_READ']);
    expect(f.get().scopes).toEqual(['ORDERS_READ']);
  });
});
