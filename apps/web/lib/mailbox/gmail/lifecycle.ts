import 'server-only';
import type { SessionContext } from '@/lib/auth/session';
import {
  GMAIL_SCOPE,
  GmailError,
  type GmailBinding,
  type GmailConfig,
  type GmailTokens,
} from './contracts';
import {
  gmailRequest,
  parseGmailTokens,
  readGmailIdentity,
  validateGmailConfig,
  type GmailHttp,
} from './oauth';
import { requireMailboxOperator } from './state-store';

export interface GmailCredential extends GmailBinding, GmailTokens {
  status: 'active' | 'needs_reauth' | 'disconnected';
}
export interface GmailLifecycle {
  /** P14 distributed connection lease and protected credential store, never an in-process mutex. */
  exclusive<T>(binding: GmailBinding, work: () => Promise<T>): Promise<T>;
  load(binding: GmailBinding): Promise<GmailCredential>;
  save(binding: GmailBinding, expectedRefreshToken: string, tokens: GmailTokens): Promise<void>;
  needsReauth(binding: GmailBinding): Promise<void>;
  /** Atomically disable connection/jobs first; current operator/tenant checked in that transaction.
   * Returned credential is only for revocation. Concurrent refresh CAS must now fail. */
  stop(session: SessionContext, binding: GmailBinding): Promise<GmailCredential | null>;
  /** Purge secrets only on successful revoke; otherwise quarantine solely for revoke retry.
   * Never erase verified business facts. Retain consent/audit record. */
  disconnected(binding: GmailBinding, providerRevoked: boolean): Promise<void>;
}

function checkBinding(binding: GmailBinding, credential: GmailCredential) {
  if (
    credential.organizationId !== binding.organizationId ||
    credential.connectionId !== binding.connectionId ||
    credential.mailbox !== binding.mailbox
  )
    throw new GmailError('forbidden');
}

/** Server-only token provider for P32. Invoke before each provider request, not once per batch. */
export async function getGmailAccess(
  binding: GmailBinding,
  config: GmailConfig,
  lifecycle: GmailLifecycle,
  http: GmailHttp = {},
) {
  validateGmailConfig(config);
  try {
    return await lifecycle.exclusive(binding, async () => {
      const current = await lifecycle.load(binding);
      checkBinding(binding, current);
      const now = (http.now ?? Date.now)();
      if (
        current.status !== 'active' ||
        current.scope !== GMAIL_SCOPE ||
        !current.refreshToken ||
        !Number.isFinite(current.expiresAt) ||
        (current.refreshExpiresAt !== null &&
          (!Number.isFinite(current.refreshExpiresAt) || current.refreshExpiresAt <= now))
      )
        throw new GmailError('needs_reauth');
      if (current.expiresAt > now + 60000) return current.accessToken;
      try {
        const raw = await gmailRequest(
          'https://oauth2.googleapis.com/token',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_id: config.clientId,
              client_secret: config.clientSecret,
              refresh_token: current.refreshToken,
              grant_type: 'refresh_token',
            }),
          },
          http,
        );
        const tokens = parseGmailTokens(raw, now, current);
        const identity = await readGmailIdentity(tokens.accessToken, http);
        if (identity.mailbox !== binding.mailbox) throw new GmailError('needs_reauth');
        await lifecycle.save(binding, current.refreshToken, tokens);
        return tokens.accessToken;
      } catch (error) {
        if (
          error instanceof GmailError &&
          ['needs_reauth', 'scope_mismatch'].includes(error.code)
        ) {
          await lifecycle.needsReauth(binding);
          throw error;
        }
        throw new GmailError('unavailable');
      }
    });
  } catch (error) {
    if (error instanceof GmailError) throw error;
    throw new GmailError('unavailable');
  }
}

export async function disconnectGmail(
  session: SessionContext,
  binding: GmailBinding,
  config: GmailConfig,
  lifecycle: GmailLifecycle,
  http: GmailHttp = {},
) {
  requireMailboxOperator(session);
  validateGmailConfig(config);
  if (session.organizationId !== binding.organizationId) throw new GmailError('forbidden');
  // Stop is outside the refresh lease: disconnect must not wait for a failing provider.
  let current: GmailCredential | null;
  try {
    current = await lifecycle.stop(session, binding);
  } catch {
    throw new GmailError('unavailable');
  }
  let revoked = current === null;
  if (current) {
    checkBinding(binding, current);
    try {
      const response = await (http.fetch ?? fetch)('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: current.refreshToken }),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      revoked = response.status === 200;
      await response.body?.cancel();
    } catch {
      /* Local stop still holds; P14 retains a quarantined revoke retry. */
    }
  }
  try {
    await lifecycle.disconnected(binding, revoked);
  } catch {
    throw new GmailError('unavailable');
  }
  return { status: revoked ? ('disconnected' as const) : ('disconnected_revoke_pending' as const) };
}
