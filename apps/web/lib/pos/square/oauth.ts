import 'server-only';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { SQUARE_API_VERSION, squareId, squareOrigins } from './contracts';
import { readSquareJson } from './read';
import type { SquareTokens } from './auth';
import {
  SQUARE_CALLBACK_PATH,
  SquareConnectionError,
  squareConsentSchema,
  squareReadScopes,
  type SquareConfig,
  type SquareConsent,
} from './connection-contracts';

export interface SquareAuthorizationStore {
  create(stateHash: string, browserHash: string, consent: SquareConsent): Promise<void>;
  consume(stateHash: string, browserHash: string): Promise<SquareConsent>;
  connect(
    merchantId: string,
    config: SquareConfig,
    consent: SquareConsent,
    tokens: SquareTokens,
  ): Promise<{ connectionId: string }>;
}
export const squareDigest = (value: string) => createHash('sha256').update(value).digest('hex');
export function validateSquareConfig(config: SquareConfig) {
  const origin = new URL(config.appOrigin);
  if (
    origin.origin !== config.appOrigin ||
    origin.username ||
    origin.password ||
    (origin.protocol !== 'https:' &&
      !(
        config.environment === 'sandbox' &&
        origin.protocol === 'http:' &&
        ['localhost', '127.0.0.1'].includes(origin.hostname)
      )) ||
    !squareId.safeParse(config.clientId).success ||
    !config.clientSecret ||
    !Object.hasOwn(squareOrigins, config.environment)
  )
    throw new SquareConnectionError('not_configured');
}
export async function beginSquareAuthorization(
  config: SquareConfig,
  input: unknown,
  store: SquareAuthorizationStore,
) {
  validateSquareConfig(config);
  const consent = squareConsentSchema.parse(input);
  if (consent.environment !== config.environment) throw new SquareConnectionError('forbidden');
  const state = randomBytes(32).toString('base64url'),
    browser = randomBytes(32).toString('base64url');
  await store.create(squareDigest(state), squareDigest(browser), consent);
  const url = new URL('/oauth2/authorize', squareOrigins[config.environment]);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    scope: squareReadScopes.join(' '),
    session: 'false',
    state,
    redirect_uri: new URL(SQUARE_CALLBACK_PATH, config.appOrigin).href,
  }).toString();
  return {
    authorizationUrl: url.href,
    cookie: {
      name: `pm-square-${state}`,
      value: `${state}.${browser}`,
      httpOnly: true,
      secure: config.appOrigin.startsWith('https:'),
      sameSite: 'lax' as const,
      path: SQUARE_CALLBACK_PATH,
      maxAge: 600,
    },
  };
}
export async function finishSquareAuthorization(
  config: SquareConfig,
  input: { state: string; code?: string; error?: string },
  cookie: string,
  store: SquareAuthorizationStore,
  http: { fetch?: typeof fetch; now?: () => number } = {},
) {
  validateSquareConfig(config);
  const [original, browser, extra] = cookie.split('.');
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(input.state) ||
    original?.length !== input.state.length ||
    !timingSafeEqual(Buffer.from(original), Buffer.from(input.state)) ||
    !browser ||
    !/^[A-Za-z0-9_-]{43}$/.test(browser) ||
    extra !== undefined
  )
    throw new SquareConnectionError('invalid_state');
  const consent = await store.consume(squareDigest(input.state), squareDigest(browser));
  if (consent.environment !== config.environment) throw new SquareConnectionError('forbidden');
  if (input.error) throw new SquareConnectionError('denied');
  if (!input.code || input.code.length > 4096) throw new SquareConnectionError('invalid_state');
  const transport = http.fetch ?? fetch;
  async function post(path: string, body?: object, access?: string, method = 'POST') {
    const response = await transport(new URL(path, squareOrigins[config.environment]), {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Square-Version': SQUARE_API_VERSION,
        ...(access ? { Authorization: `Bearer ${access}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new SquareConnectionError(
        response.status === 401 || response.status === 403 ? 'forbidden' : 'unavailable',
      );
    }
    return readSquareJson(response);
  }
  // Single exchange. No retry of a consumed authorization code after an uncertain response.
  const token = z
    .object({
      access_token: z.string().min(1).max(8192),
      refresh_token: z.string().min(1).max(8192),
      token_type: z.literal('bearer'),
      merchant_id: squareId,
      expires_at: z.iso.datetime({ offset: true }),
      refresh_token_expires_at: z.never().optional(),
      errors: z.array(z.unknown()).max(0).optional(),
    })
    .parse(
      await post('/oauth2/token', {
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code: input.code,
        grant_type: 'authorization_code',
        redirect_uri: new URL(SQUARE_CALLBACK_PATH, config.appOrigin).href,
      }),
    );
  const status = z
    .object({
      client_id: z.literal(config.clientId),
      merchant_id: z.literal(token.merchant_id),
      scopes: z.array(z.string()),
      expires_at: z.iso.datetime({ offset: true }),
      errors: z.array(z.unknown()).max(0).optional(),
    })
    .parse(await post('/oauth2/token/status', undefined, token.access_token));
  const expiresAt = Math.min(Date.parse(token.expires_at), Date.parse(status.expires_at));
  if (
    expiresAt <= (http.now ?? Date.now)() ||
    squareReadScopes.some((s) => !status.scopes.includes(s))
  )
    throw new SquareConnectionError('forbidden');
  const locations = z
    .object({
      locations: z
        .array(z.object({ id: squareId, merchant_id: squareId, status: z.string() }))
        .max(1000),
      errors: z.array(z.unknown()).max(0).optional(),
    })
    .parse(await post('/v2/locations', undefined, token.access_token, 'GET')).locations;
  if (
    locations.some((l) => l.merchant_id !== token.merchant_id) ||
    consent.locationIds.some((id) => !locations.some((l) => l.id === id && l.status === 'ACTIVE'))
  )
    throw new SquareConnectionError('forbidden');
  return store.connect(token.merchant_id, config, consent, {
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expiresAt,
    scopes: [...squareReadScopes],
  });
}
