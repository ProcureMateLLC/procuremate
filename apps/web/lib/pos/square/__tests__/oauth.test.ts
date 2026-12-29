import { describe, expect, it, vi } from 'vitest';
import {
  beginSquareAuthorization,
  finishSquareAuthorization,
  type SquareAuthorizationStore,
} from '../oauth';
import { squareReadScopes, type SquareConfig, type SquareConsent } from '../connection-contracts';

const config: SquareConfig = {
  clientId: 'local-square-app',
  clientSecret: 'synthetic-secret',
  environment: 'sandbox',
  appOrigin: 'https://app.example.test',
};
const consent: SquareConsent = {
  version: 'square-consent-v1',
  environment: 'sandbox',
  historyDays: 30,
  locationIds: ['LOCATION'],
  ownAnalytics: true,
  sourceRights: true,
  acknowledged: true,
};
const now = Date.parse('2026-10-27T18:00:00Z');
async function fixture() {
  let saved: { state: string; browser: string; consent: SquareConsent } | undefined;
  const connect = vi.fn().mockResolvedValue({ connectionId: 'fixture' });
  const store: SquareAuthorizationStore = {
    create(state, browser, value) {
      saved = { state, browser, consent: value };
      return Promise.resolve();
    },
    consume(state, browser) {
      if (state !== saved?.state || browser !== saved.browser)
        return Promise.reject(Error('invalid_state'));
      const value = saved.consent;
      saved = undefined;
      return Promise.resolve(value);
    },
    connect,
  };
  const started = await beginSquareAuthorization(config, consent, store);
  const fetcher = vi.fn<typeof fetch>((input) => {
    const u = new URL(input instanceof Request ? input.url : String(input));
    if (u.pathname === '/oauth2/token')
      return Promise.resolve(
        Response.json({
          access_token: 'synthetic-access',
          refresh_token: 'synthetic-refresh',
          merchant_id: 'MERCHANT',
          token_type: 'bearer',
          expires_at: new Date(now + 3600000).toISOString(),
        }),
      );
    if (u.pathname === '/oauth2/token/status')
      return Promise.resolve(
        Response.json({
          client_id: config.clientId,
          merchant_id: 'MERCHANT',
          scopes: squareReadScopes,
          expires_at: new Date(now + 3600000).toISOString(),
        }),
      );
    if (u.pathname === '/v2/locations')
      return Promise.resolve(
        Response.json({
          locations: [{ id: 'LOCATION', merchant_id: 'MERCHANT', status: 'ACTIVE' }],
        }),
      );
    throw Error('Unexpected provider call');
  });
  const state = new URL(started.authorizationUrl).searchParams.get('state')!;
  return {
    started,
    store,
    connect,
    fetcher,
    state,
    finish: () =>
      finishSquareAuthorization(
        config,
        { state, code: 'one-use-code' },
        started.cookie.value,
        store,
        { fetch: fetcher, now: () => now },
      ),
  };
}
describe('native confidential Square authorization', () => {
  it('does not permit a production redirect over local HTTP', async () => {
    const f = await fixture();
    await expect(
      beginSquareAuthorization(
        { ...config, environment: 'production', appOrigin: 'http://localhost:3000' },
        { ...consent, environment: 'production' },
        f.store,
      ),
    ).rejects.toThrow('not_configured');
  });
  it('requests only selected read scopes and verifies token owner plus selected active locations before binding', async () => {
    const f = await fixture(),
      url = new URL(f.started.authorizationUrl);
    expect(url.origin).toBe('https://connect.squareupsandbox.com');
    expect(url.pathname).toBe('/oauth2/authorize');
    expect(url.searchParams.get('scope')).toBe(squareReadScopes.join(' '));
    expect(url.searchParams.get('session')).toBe('false');
    expect(url.href).not.toContain(config.clientSecret);
    await f.finish();
    expect(f.connect).toHaveBeenCalledOnce();
    expect(f.fetcher).toHaveBeenCalledTimes(3);
    await expect(f.finish()).rejects.toThrow();
    expect(f.fetcher).toHaveBeenCalledTimes(3);
  });
  it('rejects browser substitution and consumes a denial without provider access', async () => {
    const f = await fixture();
    await expect(
      finishSquareAuthorization(config, { state: f.state, code: 'x' }, '', f.store, {
        fetch: f.fetcher,
      }),
    ).rejects.toThrow();
    expect(f.fetcher).not.toHaveBeenCalled();
    await expect(
      finishSquareAuthorization(
        config,
        { state: f.state, error: 'access_denied' },
        f.started.cookie.value,
        f.store,
        { fetch: f.fetcher },
      ),
    ).rejects.toThrow('denied');
    await expect(f.finish()).rejects.toThrow();
  });
  it.each(['scope', 'merchant', 'client', 'location'])(
    'refuses a %s mismatch before credential persistence',
    async (fault) => {
      const f = await fixture();
      const base = f.fetcher.getMockImplementation()!;
      f.fetcher.mockImplementation(async (input, init) => {
        const response = await base(input, init);
        const body = (await response.json()) as Record<string, unknown>;
        const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
        if (path === '/oauth2/token/status') {
          if (fault === 'scope') body.scopes = ['ORDERS_READ'];
          if (fault === 'merchant') body.merchant_id = 'OTHER';
          if (fault === 'client') body.client_id = 'OTHER';
        }
        if (path === '/v2/locations' && fault === 'location')
          body.locations = [{ id: 'OTHER', merchant_id: 'MERCHANT', status: 'ACTIVE' }];
        return Response.json(body);
      });
      await expect(f.finish()).rejects.toThrow();
      expect(f.connect).not.toHaveBeenCalled();
    },
  );
});
