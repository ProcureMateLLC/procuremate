import { describe, expect, it, vi } from 'vitest';
import {
  beginCloverAuthorization,
  finishCloverAuthorization,
  cloverDigest,
  type CloverAuthorizationStore,
} from '../oauth';
import type { CloverConsent, CloverConfig } from '../connection-contracts';
import { requestUrl } from '../__fixtures__/fixture';

const config: CloverConfig = {
  clientId: 'LOCALAPP',
  clientSecret: 'synthetic-secret',
  environment: 'sandbox',
  appOrigin: 'https://app.example.test',
};
const consent: CloverConsent = {
  version: 'clover-consent-v1',
  environment: 'sandbox',
  historyDays: 30,
  ownAnalytics: true,
  sourceRights: true,
  acknowledged: true,
};
const now = Date.parse('2026-10-27T00:00:00Z');
async function fixture() {
  // Unit-only substitute. Real single-use state and tenant/CAS behavior have separate SQL/Auth tests.
  const states = new Map<string, { browser: string; consent: CloverConsent }>();
  const connect = vi.fn().mockResolvedValue({ connectionId: 'fixture' });
  const store: CloverAuthorizationStore = {
    create(state, browser, value) {
      states.set(state, { browser, consent: value });
      return Promise.resolve();
    },
    consume(state, browser) {
      const v = states.get(state);
      if (v?.browser !== browser) return Promise.reject(Error('invalid_state'));
      states.delete(state);
      return Promise.resolve(v.consent);
    },
    connect,
  };
  const started = await beginCloverAuthorization(config, consent, store),
    state = new URL(started.authorizationUrl).searchParams.get('state')!;
  const fetcher = vi.fn<typeof fetch>((input) => {
    const u = new URL(requestUrl(input));
    if (u.pathname === '/oauth/v2/token')
      return Promise.resolve(
        Response.json({
          access_token: 'synthetic-access',
          refresh_token: 'synthetic-refresh',
          access_token_expiration: now / 1000 + 600,
          refresh_token_expiration: now / 1000 + 3600,
        }),
      );
    if (u.pathname === '/v3/merchants/MERCHANT')
      return Promise.resolve(Response.json({ id: 'MERCHANT' }));
    return Promise.resolve(Response.json({ elements: [] }));
  });
  const callback = {
    state,
    code: 'synthetic-code',
    merchantId: 'MERCHANT',
    clientId: config.clientId,
  };
  return {
    started,
    state,
    fetcher,
    connect,
    store,
    callback,
    finish: () =>
      finishCloverAuthorization(config, callback, started.cookie.value, store, {
        fetch: fetcher,
        now: () => now,
      }),
  };
}
describe('Clover v2 confidential native authorization', () => {
  it('uses documented regional v2 and one-use browser-bound state without sending secrets', async () => {
    const f = await fixture(),
      u = new URL(f.started.authorizationUrl);
    expect(u.origin).toBe('https://sandbox.dev.clover.com');
    expect(u.pathname).toBe('/oauth/v2/authorize');
    expect(u.searchParams.get('redirect_uri')).toBe(
      'https://app.example.test/api/pos/clover/callback',
    );
    expect(f.started.cookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: 600,
    });
    expect(f.started.authorizationUrl).not.toContain('synthetic-secret');
    expect(f.started.authorizationUrl).not.toContain(f.started.cookie.value);
    await f.finish();
    expect(f.connect).toHaveBeenCalledTimes(1);
    expect(f.fetcher).toHaveBeenCalledTimes(5);
    expect(f.fetcher.mock.calls.map((c) => c[1]?.method)).toEqual([
      'POST',
      'GET',
      'GET',
      'GET',
      'GET',
    ]);
    await expect(f.finish()).rejects.toThrow();
    expect(f.fetcher).toHaveBeenCalledTimes(5);
  });
  it('rejects cookie/session substitution before exchange and consumes provider denial once', async () => {
    const f = await fixture(),
      other = await fixture();
    await expect(
      finishCloverAuthorization(config, f.callback, other.started.cookie.value, f.store, {
        fetch: f.fetcher,
      }),
    ).rejects.toThrow('invalid_state');
    await expect(
      finishCloverAuthorization(
        config,
        { ...f.callback, error: 'access_denied' },
        f.started.cookie.value,
        f.store,
        { fetch: f.fetcher },
      ),
    ).rejects.toThrow('denied');
    expect(f.fetcher).not.toHaveBeenCalled();
    await expect(f.finish()).rejects.toThrow();
  });
  it('rejects wrong client, merchant identity and absent read permission without binding', async () => {
    const wrongClient = await fixture();
    wrongClient.callback.clientId = 'OTHER';
    await expect(wrongClient.finish()).rejects.toThrow('forbidden');
    expect(wrongClient.fetcher).not.toHaveBeenCalled();
    const wrongMerchant = await fixture();
    wrongMerchant.fetcher
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'a',
          refresh_token: 'r',
          access_token_expiration: now / 1000 + 600,
          refresh_token_expiration: now / 1000 + 3600,
        }),
      )
      .mockResolvedValueOnce(Response.json({ id: 'OTHER' }));
    await expect(wrongMerchant.finish()).rejects.toThrow('forbidden');
    expect(wrongMerchant.connect).not.toHaveBeenCalled();
    const missingGrant = await fixture();
    const original = missingGrant.fetcher.getMockImplementation()!;
    missingGrant.fetcher.mockImplementation((url, init) =>
      requestUrl(url).endsWith('/payments?limit=1')
        ? Promise.resolve(new Response(null, { status: 401 }))
        : original(url, init),
    );
    await expect(missingGrant.finish()).rejects.toThrow('forbidden');
    expect(missingGrant.connect).not.toHaveBeenCalled();
  });
  it('does not replay an ambiguous code exchange or follow redirects', async () => {
    const f = await fixture();
    f.fetcher.mockRejectedValueOnce(Error('lost response'));
    await expect(f.finish()).rejects.toThrow();
    await expect(f.finish()).rejects.toThrow();
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    expect(f.fetcher.mock.calls[0]![1]).toMatchObject({ redirect: 'error', cache: 'no-store' });
    expect(cloverDigest(f.state)).toMatch(/^[a-f0-9]{64}$/);
  });
  it('requires explicit source rights and exact configured environment', async () => {
    const f = await fixture();
    await expect(
      beginCloverAuthorization(config, { ...consent, sourceRights: false }, f.store),
    ).rejects.toThrow();
    await expect(
      beginCloverAuthorization(config, { ...consent, environment: 'europe' }, f.store),
    ).rejects.toThrow('forbidden');
    await expect(
      beginCloverAuthorization(
        { ...config, appOrigin: 'http://external.example' },
        consent,
        f.store,
      ),
    ).rejects.toThrow('not_configured');
  });
});
