import 'server-only';
import { z } from 'zod';
import { cloverOrigins, CloverReadError, type CloverBinding } from './contracts';
import { readCloverJson, type CloverReadAccess } from './read';

export interface CloverTokens {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
  refreshExpiresAt: number;
}
export interface CloverCredential extends CloverReadAccess, CloverTokens {}
export interface CloverTokenLifecycle {
  /** P14: distributed exclusive connection lease, not an in-process mutex. */
  exclusive<T>(binding: CloverBinding, work: () => Promise<T>): Promise<T>;
  load(binding: CloverBinding): Promise<CloverCredential>;
  /** P14 durably fences the single-use token BEFORE dispatch; crash => uncertain. */
  beginRotation(binding: CloverBinding, expectedRefreshToken: string): Promise<void>;
  /** P14: encrypted CAS of active connection + old refresh token; no browser access. */
  save(binding: CloverBinding, expectedRefreshToken: string, tokens: CloverTokens): Promise<void>;
  /** P14 must durably prevent replay of a possibly consumed single-use token. */
  uncertain(binding: CloverBinding): Promise<void>;
}
const expirySeconds = z
  .string()
  .regex(/^\d{1,12}$/)
  .transform(Number);
const refreshResponse = z.object({
  access_token: z.string().min(1).max(8192),
  refresh_token: z.string().min(1).max(8192),
  access_token_expiration: expirySeconds,
  refresh_token_expiration: expirySeconds,
});
export function parseCloverTokens(input: unknown, now: number): CloverTokens {
  const value = refreshResponse.parse(input);
  const tokens = {
    accessToken: value.access_token,
    refreshToken: value.refresh_token,
    accessExpiresAt: value.access_token_expiration * 1000,
    refreshExpiresAt: value.refresh_token_expiration * 1000,
  };
  if (!Number.isFinite(now) || tokens.accessExpiresAt <= now || tokens.refreshExpiresAt <= now)
    throw new CloverReadError('needs_reauth');
  return tokens;
}
function accessView(current: CloverCredential): CloverReadAccess {
  return {
    organizationId: current.organizationId,
    connectionId: current.connectionId,
    merchantId: current.merchantId,
    environment: current.environment,
    status: current.status,
    accessToken: current.accessToken,
    grants: current.grants,
  };
}

/** No default credential store. Caller must supply the real P14 lease/CAS facility. */
export function getCloverAccess(
  binding: CloverBinding,
  clientId: string,
  lifecycle: CloverTokenLifecycle,
  options: { fetch?: typeof fetch; now?: () => number } = {},
): Promise<CloverReadAccess> {
  return lifecycle.exclusive(binding, async () => {
    const current = await lifecycle.load(binding);
    if (
      current.organizationId !== binding.organizationId ||
      current.connectionId !== binding.connectionId ||
      current.merchantId !== binding.merchantId ||
      current.environment !== binding.environment
    )
      throw new CloverReadError('scope_mismatch');
    if (current.status !== 'active')
      throw new CloverReadError(
        current.status === 'disconnected' ? 'disconnected' : 'needs_reauth',
      );
    const now = (options.now ?? Date.now)();
    if (!Number.isFinite(current.accessExpiresAt) || !Number.isFinite(current.refreshExpiresAt))
      throw new CloverReadError('needs_reauth');
    if (current.accessToken && current.accessExpiresAt > now + 60000) return accessView(current);
    if (!clientId || !current.refreshToken || current.refreshExpiresAt <= now)
      throw new CloverReadError('needs_reauth');
    try {
      await lifecycle.beginRotation(binding, current.refreshToken);
    } catch {
      throw new CloverReadError('unavailable');
    }
    try {
      // Single-use refresh must NEVER use a generic network retry wrapper.
      const response = await (options.fetch ?? fetch)(
        `${cloverOrigins[binding.environment]}/oauth/v2/refresh`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'ProcureMate/1.0 (POS shadow)',
          },
          body: JSON.stringify({ client_id: clientId, refresh_token: current.refreshToken }),
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(15000),
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw new CloverReadError('needs_reauth');
      }
      const tokens = parseCloverTokens(await readCloverJson(response), now);
      if (
        tokens.accessExpiresAt <= now ||
        tokens.refreshExpiresAt <= now ||
        tokens.refreshToken === current.refreshToken
      )
        throw new CloverReadError('needs_reauth');
      await lifecycle.save(binding, current.refreshToken, tokens);
      return accessView({ ...current, ...tokens });
    } catch {
      // Includes lost response or failed persistence after provider rotation. No
      // automatic recovery-token flow without its separate high-trust grant.
      try {
        await lifecycle.uncertain(binding);
      } catch {
        /* The pre-dispatch fence remains. */
      }
      throw new CloverReadError('needs_reauth');
    }
  });
}
