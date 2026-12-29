import 'server-only';
import { z } from 'zod';
import {
  SQUARE_API_VERSION,
  squareOrigins,
  SquareReadError,
  type SquareBinding,
} from './contracts';
import { checkSquareAccess, readSquareJson, type SquareReadAccess } from './read';

export interface SquareTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: SquareBinding['scopes'];
}
export interface SquareCredential extends SquareReadAccess, SquareTokens {
  flow: 'code';
}
export interface SquareTokenLifecycle {
  /** P14 distributed connection lease, encrypted storage and active-connection CAS. */
  exclusive<T>(binding: SquareBinding, work: () => Promise<T>): Promise<T>;
  load(binding: SquareBinding): Promise<SquareCredential>;
  save(binding: SquareBinding, expectedRefreshToken: string, tokens: SquareTokens): Promise<void>;
}
function accessView(c: SquareCredential): SquareReadAccess {
  return {
    organizationId: c.organizationId,
    connectionId: c.connectionId,
    merchantId: c.merchantId,
    environment: c.environment,
    locationIds: c.locationIds,
    scopes: c.scopes,
    status: c.status,
    accessToken: c.accessToken,
  };
}
/** Server code-flow only: refresh token is multi-use and does not rotate/expire.
 * PKCE uses a different, single-use lifecycle and must never enter this seam. */
export function getSquareAccess(
  binding: SquareBinding,
  client: { id: string; secret: string },
  lifecycle: SquareTokenLifecycle,
  options: { fetch?: typeof fetch; now?: () => number } = {},
) {
  return lifecycle.exclusive(binding, async () => {
    const current = await lifecycle.load(binding);
    checkSquareAccess(binding, current);
    if (current.flow !== 'code') throw new SquareReadError('unsupported');
    const now = (options.now ?? Date.now)();
    if (!Number.isFinite(current.expiresAt)) throw new SquareReadError('needs_reauth');
    if (current.expiresAt > now + 60000) return accessView(current);
    if (!client.id || !client.secret || !current.refreshToken)
      throw new SquareReadError('needs_reauth');
    let response: Response;
    try {
      response = await (options.fetch ?? fetch)(
        `${squareOrigins[binding.environment]}/oauth2/token`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Square-Version': SQUARE_API_VERSION },
          body: JSON.stringify({
            client_id: client.id,
            client_secret: client.secret,
            grant_type: 'refresh_token',
            refresh_token: current.refreshToken,
            scopes: binding.scopes.filter((s) => current.scopes.includes(s)),
          }),
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
        },
      );
    } catch {
      throw new SquareReadError('unavailable');
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new SquareReadError(
        response.status >= 500 || response.status === 429 ? 'unavailable' : 'needs_reauth',
      );
    }
    const result = z
      .object({
        access_token: z.string().min(1),
        refresh_token: z.string().min(1),
        token_type: z.literal('bearer'),
        merchant_id: z.literal(binding.merchantId),
        expires_at: z.iso.datetime({ offset: true }),
        refresh_token_expires_at: z.never().optional(),
        errors: z.array(z.unknown()).max(0).optional(),
      })
      .safeParse(await readSquareJson(response));
    if (!result.success || result.data.refresh_token !== current.refreshToken)
      throw new SquareReadError('needs_reauth');
    const tokens = {
      accessToken: result.data.access_token,
      refreshToken: result.data.refresh_token,
      expiresAt: Date.parse(result.data.expires_at),
      scopes: binding.scopes.filter((s) => current.scopes.includes(s)),
    };
    if (tokens.expiresAt <= now) throw new SquareReadError('needs_reauth');
    try {
      await lifecycle.save(binding, current.refreshToken, tokens);
    } catch {
      throw new SquareReadError('unavailable');
    }
    return accessView({ ...current, ...tokens });
  });
}
