import { describe, expect, it, vi } from 'vitest';
import { GMAIL_SCOPE, type GmailBinding } from '../contracts';
import {
  disconnectGmail,
  getGmailAccess,
  type GmailCredential,
  type GmailLifecycle,
} from '../lifecycle';
import { config, session, now, token, profile, response } from './fixture';

const binding: GmailBinding = {
  organizationId: session.organizationId,
  connectionId: '33333333-3333-4333-8333-333333333333',
  mailbox: 'accounts@example.test',
};
function fixture() {
  let current: GmailCredential = {
    ...binding,
    status: 'active',
    accessToken: 'expired-fixture',
    refreshToken: 'fixture-refresh',
    expiresAt: now - 1,
    refreshExpiresAt: null,
    scope: GMAIL_SCOPE,
  };
  let tail = Promise.resolve();
  let pending = false;
  // Test double only. No production encrypted store or distributed lease is supplied by this packet.
  const lifecycle: GmailLifecycle = {
    exclusive: async (_binding, work) => {
      const prior = tail;
      let release: (() => void) | undefined;
      tail = new Promise<void>((r) => {
        release = r;
      });
      await prior;
      try {
        return await work();
      } finally {
        release?.();
      }
    },
    load: () => Promise.resolve({ ...current }),
    save: (_binding, expected, tokens) => {
      if (current.status !== 'active' || current.refreshToken !== expected)
        return Promise.reject(new Error('disconnected'));
      current = { ...current, ...tokens };
      return Promise.resolve();
    },
    needsReauth: () => {
      current.status = 'needs_reauth';
      return Promise.resolve();
    },
    stop: () => {
      current.status = 'disconnected';
      return Promise.resolve({ ...current });
    },
    disconnected: (_binding, revoked) => {
      pending = !revoked;
      if (revoked) {
        current.refreshToken = '';
        current.accessToken = '';
      }
      return Promise.resolve();
    },
  };
  const fetcher = vi.fn<typeof fetch>().mockImplementation((url) => {
    if (typeof url === 'string' && url.endsWith('/token'))
      return Promise.resolve(response({ ...token(), refresh_token: undefined, scope: undefined }));
    return Promise.resolve(response(profile()));
  });
  return {
    lifecycle,
    fetcher,
    current: () => current,
    pending: () => pending,
    set: (patch: Partial<GmailCredential>) => {
      current = { ...current, ...patch };
    },
    access: () => getGmailAccess(binding, config, lifecycle, { fetch: fetcher, now: () => now }),
  };
}
describe('Gmail protected lifecycle integration', () => {
  it('refreshes once under a lease, preserving the multi-use refresh token and exact expiry', async () => {
    const f = fixture();
    expect(await Promise.all(Array.from({ length: 8 }, () => f.access()))).toEqual(
      Array(8).fill('fixture-access'),
    );
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(f.current()).toMatchObject({
      refreshToken: 'fixture-refresh',
      expiresAt: now + 3600000,
    });
  });
  it('checks tenant, current scope, disconnection and known refresh expiry before requests', async () => {
    for (const patch of [
      { organizationId: 'wrong' },
      { scope: 'unsafe' as typeof GMAIL_SCOPE },
      { status: 'disconnected' as const },
      { refreshExpiresAt: now - 1 },
    ]) {
      const f = fixture();
      f.set(patch);
      await expect(f.access()).rejects.toThrow();
      expect(f.fetcher).not.toHaveBeenCalled();
    }
  });
  it('marks revoked grants reauth and does not blind-retry token POSTs', async () => {
    const f = fixture();
    f.fetcher.mockReset().mockResolvedValue(new Response('private error', { status: 400 }));
    await expect(f.access()).rejects.toMatchObject({ code: 'needs_reauth' });
    expect(f.current().status).toBe('needs_reauth');
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });
  it('keeps transient failure distinct from revoked authorization', async () => {
    const f = fixture();
    f.fetcher.mockReset().mockRejectedValue(new Error('secret transport'));
    await expect(f.access()).rejects.toMatchObject({ code: 'unavailable', message: 'unavailable' });
    expect(f.current().status).toBe('active');
  });
  it('requires reauthorization if authenticated mailbox identity changes', async () => {
    const f = fixture();
    f.fetcher
      .mockReset()
      .mockResolvedValueOnce(response(token()))
      .mockResolvedValueOnce(response({ ...profile(), emailAddress: 'someone@example.test' }));
    await expect(f.access()).rejects.toMatchObject({ code: 'needs_reauth' });
    expect(f.current().status).toBe('needs_reauth');
  });
  it('rejects refresh that races with disconnect instead of returning a usable token', async () => {
    const f = fixture();
    f.fetcher.mockReset().mockImplementation((url) => {
      if (typeof url === 'string' && url.endsWith('/token')) {
        f.set({ status: 'disconnected' });
        return Promise.resolve(response(token()));
      }
      return Promise.resolve(response(profile()));
    });
    await expect(f.access()).rejects.toMatchObject({ code: 'unavailable' });
    expect(f.current().status).toBe('disconnected');
  });
  it('stops work before provider revocation and purges only after success', async () => {
    const f = fixture();
    const revoke = vi.fn<typeof fetch>().mockImplementation((url, init) => {
      expect(f.current().status).toBe('disconnected');
      expect(url).toBe('https://oauth2.googleapis.com/revoke');
      expect((init?.body as URLSearchParams).get('token')).toBe('fixture-refresh');
      return Promise.resolve(new Response('', { status: 200 }));
    });
    expect(await disconnectGmail(session, binding, config, f.lifecycle, { fetch: revoke })).toEqual(
      { status: 'disconnected' },
    );
    expect(f.current().refreshToken).toBe('');
    await expect(f.access()).rejects.toMatchObject({ code: 'needs_reauth' });
  });
  it('exposes pending provider revoke without re-enabling local jobs on failure', async () => {
    const f = fixture();
    expect(
      await disconnectGmail(session, binding, config, f.lifecycle, {
        fetch: vi.fn().mockRejectedValue(new Error('down')),
      }),
    ).toEqual({ status: 'disconnected_revoke_pending' });
    expect(f.pending()).toBe(true);
    expect(f.current().status).toBe('disconnected');
    await expect(f.access()).rejects.toThrow('needs_reauth');
  });
  it('denies staff and other-org disconnect before the stop transaction', async () => {
    const f = fixture();
    await expect(
      disconnectGmail({ ...session, role: 'staff' }, binding, config, f.lifecycle),
    ).rejects.toThrow('forbidden');
    await expect(
      disconnectGmail({ ...session, organizationId: 'wrong' }, binding, config, f.lifecycle),
    ).rejects.toThrow('forbidden');
    expect(f.current().status).toBe('active');
  });
  it('does not expose credential-store exceptions', async () => {
    const f = fixture();
    f.lifecycle.load = () => Promise.reject(new Error('private token store detail'));
    await expect(f.access()).rejects.toMatchObject({ code: 'unavailable', message: 'unavailable' });
    f.lifecycle.stop = () => Promise.reject(new Error('private token store detail'));
    await expect(disconnectGmail(session, binding, config, f.lifecycle)).rejects.toMatchObject({
      code: 'unavailable',
      message: 'unavailable',
    });
  });
});
