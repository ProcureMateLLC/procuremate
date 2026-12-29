import 'server-only';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { cloverId, cloverOrigins, type CloverBinding } from './contracts';
import { readCloverJson } from './read';
import { parseCloverTokens, type CloverTokens } from './auth';
import {
  CLOVER_CALLBACK_PATH,
  CloverConnectionError,
  cloverConsentSchema,
  cloverAuthorizationOrigins,
  type CloverConfig,
  type CloverConsent,
} from './connection-contracts';

export interface CloverAuthorizationStore {
  create(stateHash: string, browserHash: string, consent: CloverConsent): Promise<void>;
  consume(stateHash: string, browserHash: string): Promise<CloverConsent>;
  connect(
    merchantId: string,
    config: CloverConfig,
    tokens: CloverTokens,
  ): Promise<{ connectionId: string }>;
}
export const cloverDigest = (value: string) => createHash('sha256').update(value).digest('hex');
export function validateCloverConfig(config: CloverConfig) {
  const origin = new URL(config.appOrigin);
  if (
    origin.origin !== config.appOrigin ||
    origin.username ||
    origin.password ||
    (origin.protocol !== 'https:' &&
      !(origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname))) ||
    !cloverId.safeParse(config.clientId).success ||
    !config.clientSecret ||
    !Object.hasOwn(cloverOrigins, config.environment)
  )
    throw new CloverConnectionError('not_configured');
}
export async function beginCloverAuthorization(
  config: CloverConfig,
  input: unknown,
  store: CloverAuthorizationStore,
) {
  validateCloverConfig(config);
  const consent = cloverConsentSchema.parse(input);
  if (consent.environment !== config.environment) throw new CloverConnectionError('forbidden');
  const state = randomBytes(32).toString('base64url'),
    browser = randomBytes(32).toString('base64url');
  await store.create(cloverDigest(state), cloverDigest(browser), consent);
  const url = new URL('/oauth/v2/authorize', cloverAuthorizationOrigins[config.environment]);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: new URL(CLOVER_CALLBACK_PATH, config.appOrigin).href,
    response_type: 'code',
    state,
  }).toString();
  return {
    authorizationUrl: url.href,
    cookie: {
      name: `pm-clover-${state}`,
      value: `${state}.${browser}`,
      httpOnly: true,
      secure: config.appOrigin.startsWith('https:'),
      sameSite: 'lax' as const,
      path: CLOVER_CALLBACK_PATH,
      maxAge: 600,
    },
  };
}
export async function finishCloverAuthorization(
  config: CloverConfig,
  input: { state: string; code?: string; merchantId?: string; clientId?: string; error?: string },
  cookie: string,
  store: CloverAuthorizationStore,
  http: { fetch?: typeof fetch; now?: () => number } = {},
) {
  validateCloverConfig(config);
  const [original, browser, extra] = cookie.split('.');
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(input.state) ||
    original?.length !== input.state.length ||
    !timingSafeEqual(Buffer.from(original), Buffer.from(input.state)) ||
    !browser ||
    !/^[A-Za-z0-9_-]{43}$/.test(browser) ||
    extra !== undefined
  )
    throw new CloverConnectionError('invalid_state');
  const consent = await store.consume(cloverDigest(input.state), cloverDigest(browser));
  if (
    consent.environment !== config.environment ||
    (input.clientId && input.clientId !== config.clientId)
  )
    throw new CloverConnectionError('forbidden');
  if (input.error) throw new CloverConnectionError('denied');
  if (!input.code || input.code.length > 4096 || !cloverId.safeParse(input.merchantId).success)
    throw new CloverConnectionError('invalid_state');
  const transport = http.fetch ?? fetch;
  async function request(path: string, init: RequestInit) {
    const response = await transport(new URL(path, cloverOrigins[config.environment]), {
      ...init,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new CloverConnectionError(
        response.status === 401 || response.status === 403 ? 'forbidden' : 'unavailable',
      );
    }
    return readCloverJson(response);
  }
  // One exchange only. Lost responses require a new authorization, never code replay.
  const tokens = parseCloverTokens(
    await request('/oauth/v2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'ProcureMate/1.0 (POS shadow)' },
      body: JSON.stringify({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code: input.code,
      }),
    }),
    (http.now ?? Date.now)(),
  );
  const merchantId = input.merchantId!;
  const headers = {
    Authorization: `Bearer ${tokens.accessToken}`,
    Accept: 'application/json',
    'User-Agent': 'ProcureMate/1.0 (POS shadow)',
  };
  const merchant = z
    .object({ id: cloverId })
    .parse(await request(`/v3/merchants/${merchantId}`, { method: 'GET', headers }));
  if (merchant.id !== merchantId) throw new CloverConnectionError('forbidden');
  // Probe the documented read permissions; no payment, catalog or inventory write.
  // Discard response records; credentials cannot assert capabilities on their own.
  for (const resource of ['orders', 'payments', 'items']) {
    z.object({ elements: z.array(z.unknown()).max(1) }).parse(
      await request(`/v3/merchants/${merchantId}/${resource}?limit=1`, { method: 'GET', headers }),
    );
  }
  return store.connect(merchantId, config, tokens);
}
export const cloverReadGrants: CloverBinding['grants'] = {
  orders: true,
  payments: true,
  inventory: true,
};
