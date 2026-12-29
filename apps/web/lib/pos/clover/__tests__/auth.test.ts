import { describe, it, expect, vi } from 'vitest';
import { getCloverAccess, type CloverCredential, type CloverTokenLifecycle } from '../auth';
import { binding, requestUrl } from '../__fixtures__/fixture';

const now = 1792411200000;
function lifecycleFixture() {
  let state: CloverCredential = {
    ...binding,
    status: 'active',
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
    accessExpiresAt: now - 1,
    refreshExpiresAt: now + 86400000,
  };
  let tail = Promise.resolve();
  // Explicit test double. This is NOT a production distributed lease or token store.
  const lifecycle: CloverTokenLifecycle = {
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
    load: () => Promise.resolve({ ...state }),
    beginRotation: (_binding, expected) => {
      expect(state.refreshToken).toBe(expected);
      state = { ...state, status: 'refresh_uncertain' };
      return Promise.resolve();
    },
    save: (_binding, expected, tokens) => {
      expect(state.refreshToken).toBe(expected);
      state = { ...state, ...tokens, status: 'active' };
      return Promise.resolve();
    },
    uncertain: () => {
      state = { ...state, status: 'refresh_uncertain' };
      return Promise.resolve();
    },
  };
  return {
    lifecycle,
    state: () => state,
    setState: (value: CloverCredential) => {
      state = value;
    },
  };
}
const tokenResponse = () =>
  new Response(
    JSON.stringify({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      access_token_expiration: now / 1000 + 1800,
      refresh_token_expiration: now / 1000 + 86400,
    }),
  );
describe('Clover OAuth v2 rotation', () => {
  it('uses one refresh under the required lease and persists returned absolute expiry before sharing access', async () => {
    const f = lifecycleFixture(),
      transport = vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(tokenResponse()));
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        getCloverAccess(binding, 'APP', f.lifecycle, { fetch: transport, now: () => now }),
      ),
    );
    expect(transport).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r.accessToken === 'new-access')).toBe(true);
    expect(results[0]).not.toHaveProperty('refreshToken');
    expect(f.state().accessExpiresAt).toBe(now + 1800000);
    expect(requestUrl(transport.mock.calls[0]?.[0])).toBe(
      'https://apisandbox.dev.clover.com/oauth/v2/refresh',
    );
    expect(transport.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({ client_id: 'APP', refresh_token: 'old-refresh' }),
    );
  });
  it('does not blindly retry a refresh whose response was lost', async () => {
    const f = lifecycleFixture(),
      transport = vi.fn<typeof fetch>().mockRejectedValue(Error('secret network detail'));
    await expect(
      getCloverAccess(binding, 'APP', f.lifecycle, { fetch: transport, now: () => now }),
    ).rejects.toThrow('needs_reauth');
    await expect(
      getCloverAccess(binding, 'APP', f.lifecycle, { fetch: transport, now: () => now }),
    ).rejects.toThrow('needs_reauth');
    expect(transport).toHaveBeenCalledTimes(1);
    expect(f.state().status).toBe('refresh_uncertain');
  });
  it('fences before dispatch, including failed token persistence and failed repair marking', async () => {
    const f = lifecycleFixture(),
      transport = vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(tokenResponse()));
    f.lifecycle.save = () => Promise.reject(Error('storage down'));
    f.lifecycle.uncertain = () => Promise.reject(Error('storage down'));
    await expect(
      getCloverAccess(binding, 'APP', f.lifecycle, { fetch: transport, now: () => now }),
    ).rejects.toThrow('needs_reauth');
    expect(f.state().status).toBe('refresh_uncertain');
    await expect(
      getCloverAccess(binding, 'APP', f.lifecycle, { fetch: transport, now: () => now }),
    ).rejects.toThrow('needs_reauth');
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('never dispatches after disconnect or failed pre-dispatch persistence', async () => {
    const f = lifecycleFixture(),
      transport = vi.fn<typeof fetch>();
    f.setState({ ...f.state(), status: 'disconnected' });
    await expect(
      getCloverAccess(binding, 'APP', f.lifecycle, { fetch: transport, now: () => now }),
    ).rejects.toThrow('disconnected');
    f.setState({ ...f.state(), status: 'active' });
    f.lifecycle.beginRotation = () => Promise.reject(Error('storage down'));
    await expect(
      getCloverAccess(binding, 'APP', f.lifecycle, { fetch: transport, now: () => now }),
    ).rejects.toThrow('unavailable');
    expect(transport).not.toHaveBeenCalled();
  });
});
