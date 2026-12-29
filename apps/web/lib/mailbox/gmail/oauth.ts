import 'server-only';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { SessionContext } from '@/lib/auth/session';
import { readProviderJson } from '@/lib/pos/provider-json';
import {
  GMAIL_CALLBACK_PATH,
  GMAIL_SCOPE,
  GmailError,
  gmailConsentSchema,
  type GmailConfig,
  type GmailConnectionView,
  type GmailConsent,
  type GmailTokens,
} from './contracts';
import { pkceChallenge, requireMailboxOperator, type GmailStateStore } from './state-store';

export interface GmailHttp {
  fetch?: typeof fetch;
  now?: () => number;
}

export function validateGmailConfig(config: GmailConfig) {
  try {
    const origin = new URL(config.appOrigin);
    const callback = new URL(config.redirectUri);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
    if (
      !config.clientId ||
      !config.clientSecret ||
      !config.isolatedMailboxProject ||
      origin.origin !== config.appOrigin ||
      origin.username ||
      origin.password ||
      (origin.protocol !== 'https:' && !(loopback && origin.protocol === 'http:')) ||
      callback.origin !== origin.origin ||
      callback.pathname !== GMAIL_CALLBACK_PATH ||
      callback.search ||
      callback.hash ||
      callback.username ||
      callback.password
    )
      throw new Error();
  } catch {
    throw new GmailError('not_configured');
  }
}

/** Bounded, no redirects, no logging of provider content or credentials; no blind POST retries. */
export async function gmailRequest(url: string, init: RequestInit, http: GmailHttp = {}) {
  let response: Response;
  try {
    response = await (http.fetch ?? fetch)(url, {
      ...init,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new GmailError('unavailable');
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new GmailError(
      response.status === 429 || response.status >= 500 ? 'unavailable' : 'needs_reauth',
    );
  }
  try {
    return await readProviderJson(response);
  } catch {
    throw new GmailError('invalid_response');
  }
}

const tokenSchema = z.object({
  access_token: z.string().min(1).max(8192),
  refresh_token: z.string().min(1).max(8192).optional(),
  token_type: z.string().regex(/^bearer$/i),
  expires_in: z.coerce.number().int().positive().max(86400),
  refresh_token_expires_in: z.coerce.number().int().positive().max(315360000).optional(),
  scope: z.string().optional(),
});
export function parseGmailTokens(raw: unknown, now: number, previous?: GmailTokens): GmailTokens {
  const parsed = tokenSchema.safeParse(raw);
  if (!parsed.success || !Number.isFinite(now)) throw new GmailError('invalid_response');
  const token = parsed.data;
  const scopes = token.scope?.trim().split(/\s+/) ?? (previous ? [previous.scope] : []);
  if (scopes.length !== 1 || scopes[0] !== GMAIL_SCOPE) throw new GmailError('scope_mismatch');
  const refreshToken = token.refresh_token ?? previous?.refreshToken;
  if (!refreshToken) throw new GmailError('needs_reauth');
  return {
    accessToken: token.access_token,
    refreshToken,
    expiresAt: now + token.expires_in * 1000,
    refreshExpiresAt:
      token.refresh_token_expires_in === undefined
        ? (previous?.refreshExpiresAt ?? null)
        : now + token.refresh_token_expires_in * 1000,
    scope: GMAIL_SCOPE,
  };
}

export async function readGmailIdentity(accessToken: string, http: GmailHttp = {}) {
  const parsed = z
    .object({ emailAddress: z.email(), historyId: z.string().regex(/^\d{1,40}$/) })
    .safeParse(
      await gmailRequest(
        'https://gmail.googleapis.com/gmail/v1/users/me/profile',
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        },
        http,
      ),
    );
  if (!parsed.success) throw new GmailError('invalid_response');
  return { mailbox: parsed.data.emailAddress.toLowerCase(), historyId: parsed.data.historyId };
}

/** Only the route may set this HttpOnly cookie. Never put verifier in a JSON/browser prop. */
export async function beginGmailAuthorization(
  session: SessionContext,
  config: GmailConfig,
  input: unknown,
  states: GmailStateStore,
) {
  requireMailboxOperator(session);
  validateGmailConfig(config);
  const consent = gmailConsentSchema.safeParse(input);
  if (!consent.success) throw new GmailError('invalid_consent');
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = pkceChallenge(verifier);
  try {
    await states.create(state, challenge, consent.data);
  } catch {
    throw new GmailError('unavailable');
  }
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: GMAIL_SCOPE,
    access_type: 'offline',
    prompt: 'select_account consent',
    include_granted_scopes: 'false',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return {
    authorizationUrl: url.toString(),
    cookie: {
      name: `pm-gmail-${state}`,
      value: verifier,
      httpOnly: true as const,
      secure: config.appOrigin.startsWith('https:'),
      sameSite: 'lax' as const,
      path: GMAIL_CALLBACK_PATH,
      maxAge: 600,
    },
  };
}

export interface GmailConnectionSink {
  /** P14 encrypted credential + source connection transaction. Recheck current operator,
   * prevent cross-org reuse of the same Google project/mailbox grant, persist consent,
   * and never activate fetching before the transaction commits. Implemented in source-store.ts. */
  connect(
    session: SessionContext,
    input: {
      provider: 'gmail';
      mailbox: string;
      initialHistoryId: string;
      tokens: GmailTokens;
      consent: GmailConsent;
    },
  ): Promise<{ connectionId: string }>;
}

export async function finishGmailAuthorization(
  session: SessionContext,
  config: GmailConfig,
  callback: { state: string; code?: string; error?: string; iss?: string },
  verifier: string,
  states: GmailStateStore,
  sink: GmailConnectionSink,
  http: GmailHttp = {},
): Promise<GmailConnectionView> {
  requireMailboxOperator(session);
  validateGmailConfig(config);
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(callback.state) ||
    !/^[A-Za-z0-9_-]{43}$/.test(verifier) ||
    (callback.iss !== undefined && callback.iss !== 'https://accounts.google.com')
  )
    throw new GmailError('invalid_state');
  // Consume before any network request, including denial. Replays and concurrent callbacks lose.
  let consent: GmailConsent;
  try {
    consent = await states.consume(callback.state, pkceChallenge(verifier));
  } catch {
    throw new GmailError('invalid_state');
  }
  if (callback.error)
    throw new GmailError(callback.error === 'access_denied' ? 'denied' : 'needs_reauth');
  if (!callback.code || callback.code.length > 8192) throw new GmailError('invalid_state');
  const raw = await gmailRequest(
    'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: callback.code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.redirectUri,
        code_verifier: verifier,
        grant_type: 'authorization_code',
      }),
    },
    http,
  );
  const tokens = parseGmailTokens(raw, (http.now ?? Date.now)());
  const identity = await readGmailIdentity(tokens.accessToken, http);
  let connectionId: string;
  try {
    const result = await sink.connect(session, {
      provider: 'gmail',
      mailbox: identity.mailbox,
      initialHistoryId: identity.historyId,
      tokens,
      consent,
    });
    connectionId = z.uuid().parse(result.connectionId);
  } catch {
    throw new GmailError('unavailable');
  }
  return {
    organizationId: session.organizationId,
    connectionId,
    mailbox: identity.mailbox,
    consent,
    status: 'connected',
  };
}
