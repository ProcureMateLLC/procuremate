import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import {
  credentialEnvelopeSchema,
  openSourceCredential,
  sealSourceCredential,
} from '@/lib/sources/credentials';
import { acquireSourceLease, releaseSourceLease, type SourceLease } from '@/lib/sources/processing';
import {
  squareBindingSchema,
  SquareReadError,
  squareOrigins,
  SQUARE_API_VERSION,
  type SquareBinding,
} from './contracts';
import {
  SquareConnectionError,
  squareConsentSchema,
  squareConnectionsSchema,
  squareReadScopes,
  type SquareConfig,
} from './connection-contracts';
import { type SquareAuthorizationStore } from './oauth';
import type { SquareCredential, SquareTokenLifecycle, SquareTokens } from './auth';

import { readSquareJson } from './read';

type Client = SupabaseClient<Database>;
export function checkSquareResult(error: { code?: string } | null) {
  if (error)
    throw new SquareConnectionError(
      error.code === '42501' ? 'forbidden' : error.code === '23505' ? 'conflict' : 'unavailable',
    );
}
export async function loadSquareConnections(client: Client) {
  const { data, error } = await client.rpc('square_connections_v1');
  checkSquareResult(error);
  return squareConnectionsSchema.parse(data);
}
const storedSchema = z.strictObject({
  version: z.literal('square-tokens-v1'),
  binding: squareBindingSchema,
  clientId: z.string(),
  status: z.literal('active'),
  flow: z.literal('code'),
  accessToken: z.string().min(1).max(8192),
  refreshToken: z.string().min(1).max(8192),
  expiresAt: z.number().int().positive(),
  scopes: squareBindingSchema.shape.scopes,
});
type Stored = z.infer<typeof storedSchema>;
const aad = (b: SquareBinding) => ({
  organizationId: b.organizationId,
  connectionId: b.connectionId,
  provider: 'square' as const,
});

export function squareAuthorizationStore(
  authenticated: Client,
  service: Client,
): SquareAuthorizationStore {
  let receipt: { p_state_hash: string; p_proof: string } | null = null;
  return {
    async create(state, browser, consent) {
      const { error } = await authenticated.rpc('begin_square_oauth_v1', {
        p_state_hash: state,
        p_browser_hash: browser,
        p_consent: consent,
      });
      checkSquareResult(error);
    },
    async consume(state, browser) {
      const { data, error } = await authenticated.rpc('consume_square_oauth_v1', {
        p_state_hash: state,
        p_browser_hash: browser,
      });
      if (error) throw new SquareConnectionError('invalid_state');
      const result = z
        .strictObject({ consent: squareConsentSchema, proof: z.string().regex(/^[a-f0-9]{64}$/) })
        .parse(data);
      receipt = { p_state_hash: state, p_proof: result.proof };
      return result.consent;
    },
    async connect(merchantId, config, consent, tokens) {
      if (!receipt) throw new SquareConnectionError('forbidden');
      const { data, error } = await service.rpc('prepare_square_source_v1', {
        ...receipt,
        p_merchant: merchantId,
      });
      checkSquareResult(error);
      const prepared = z
        .strictObject({
          connectionId: z.uuid(),
          organizationId: z.uuid(),
          generation: z.number().int().positive(),
        })
        .parse(data);
      const binding = {
        connectionId: prepared.connectionId,
        organizationId: prepared.organizationId,
        provider: 'square' as const,
        merchantId,
        environment: config.environment,
        locationIds: consent.locationIds,
        scopes: [...squareReadScopes],
      };
      const envelope = sealSourceCredential(
        aad(binding),
        storedSchema.parse({
          version: 'square-tokens-v1',
          binding,
          clientId: config.clientId,
          status: 'active',
          flow: 'code',
          ...tokens,
        }),
      );
      const result = await service.rpc('complete_square_source_v1', {
        ...receipt,
        p_connection: prepared.connectionId,
        p_generation: prepared.generation,
        p_client_id: config.clientId,
        p_envelope: envelope,
      });
      checkSquareResult(result.error);
      receipt = null;
      return { connectionId: prepared.connectionId };
    },
  };
}

/** P14 distributed lease and CAS protect reusable confidential-flow tokens. */
export function squareSourceLifecycle(
  service: Client,
  clientId: string,
  borrowedLease?: SourceLease,
): SquareTokenLifecycle {
  let lease: SourceLease | null = borrowedLease ?? null,
    working = false;
  let loaded: { version: number; value: Stored } | null = null;
  function bound(binding: SquareBinding) {
    if (
      lease?.provider !== 'square' ||
      lease.status !== 'active' ||
      lease.organizationId !== binding.organizationId ||
      lease.connectionId !== binding.connectionId ||
      lease.accountKey !== `${binding.environment}:${binding.merchantId}`
    )
      throw new SquareReadError('scope_mismatch');
    return lease;
  }
  async function save(binding: SquareBinding, value: Stored) {
    const current = bound(binding);
    if (!loaded) throw new SquareReadError('needs_reauth');
    const { error } = await service.rpc('source_credential_save_v1', {
      p_connection: current.connectionId,
      p_token: current.token,
      p_version: loaded.version,
      p_envelope: sealSourceCredential(aad(binding), value),
    });
    checkSquareResult(error);
    loaded = { version: loaded.version + 1, value };
  }
  return {
    async exclusive(binding, work) {
      if (working) throw new SquareReadError('unavailable');
      if (!borrowedLease) lease = await acquireSourceLease(service, binding.connectionId, 'square');
      working = true;
      try {
        bound(binding);
        return await work();
      } finally {
        working = false;
        loaded = null;
        if (lease && !borrowedLease) {
          const current = lease;
          lease = null;
          await releaseSourceLease(service, current);
        }
      }
    },
    async load(binding): Promise<SquareCredential> {
      const current = bound(binding);
      const { data, error } = await service.rpc('source_credential_read_v1', {
        p_connection: current.connectionId,
        p_token: current.token,
      });
      checkSquareResult(error);
      const result = z
        .strictObject({
          version: z.number().int().positive(),
          envelope: credentialEnvelopeSchema,
          usage: z.literal('capture'),
        })
        .parse(data);
      const value = storedSchema.parse(openSourceCredential(aad(binding), result.envelope));
      if (
        value.clientId !== clientId ||
        JSON.stringify(value.binding) !== JSON.stringify(squareBindingSchema.parse(binding))
      )
        throw new SquareReadError('scope_mismatch');
      loaded = { version: result.version, value };
      return { ...value.binding, ...value };
    },
    async save(binding, expected, tokens: SquareTokens) {
      if (loaded?.value.status !== 'active' || loaded.value.refreshToken !== expected)
        throw new SquareReadError('needs_reauth');
      await save(binding, { ...loaded.value, ...tokens, status: 'active' });
    },
  };
}

/** Stop is an authenticated transaction before this revoke-only worker acquires
 * credentials. Lost responses stay quarantined; retries never resume capture. */
export async function revokeSquareSource(
  service: Client,
  id: string,
  config: SquareConfig,
  http: { fetch?: typeof fetch } = {},
) {
  const lease = await acquireSourceLease(service, id, 'square');
  if (!lease) return { state: 'busy' as const };
  let revoked = false;
  try {
    if (
      lease.status !== 'revocation_pending' ||
      !lease.accountKey.startsWith(`${config.environment}:`)
    )
      throw new SquareConnectionError('forbidden');
    const { data, error } = await service.rpc('source_credential_read_v1', {
      p_connection: id,
      p_token: lease.token,
    });
    checkSquareResult(error);
    const read = z
      .strictObject({
        version: z.number().int().positive(),
        envelope: credentialEnvelopeSchema,
        usage: z.literal('revoke_only'),
      })
      .parse(data);
    const binding = {
      organizationId: lease.organizationId,
      connectionId: id,
      provider: 'square' as const,
    };
    const value = storedSchema.parse(openSourceCredential(binding, read.envelope));
    if (
      value.clientId !== config.clientId ||
      value.binding.organizationId !== lease.organizationId ||
      value.binding.connectionId !== id ||
      `${value.binding.environment}:${value.binding.merchantId}` !== lease.accountKey
    )
      throw new SquareConnectionError('forbidden');
    const response = await (http.fetch ?? fetch)(
      new URL('/oauth2/revoke', squareOrigins[config.environment]),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Square-Version': SQUARE_API_VERSION,
          Authorization: `Client ${config.clientSecret}`,
        },
        body: JSON.stringify({
          client_id: config.clientId,
          access_token: value.accessToken,
          revoke_only_access_token: false,
        }),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new SquareConnectionError('unavailable');
    }
    z.object({ success: z.literal(true), errors: z.array(z.unknown()).max(0).optional() }).parse(
      await readSquareJson(response),
    );
    const result = await service.rpc('source_revoked_v1', {
      p_connection: id,
      p_token: lease.token,
    });
    checkSquareResult(result.error);
    revoked = true;
    return { state: 'disconnected' as const };
  } finally {
    if (!revoked) {
      try {
        await releaseSourceLease(service, lease, 'revocation_failed');
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'forbidden') throw error;
      }
    }
  }
}
