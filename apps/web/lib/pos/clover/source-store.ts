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
import { cloverBindingSchema, CloverReadError, type CloverBinding } from './contracts';
import {
  CloverConnectionError,
  cloverConsentSchema,
  cloverConnectionsSchema,
} from './connection-contracts';
import { cloverReadGrants, type CloverAuthorizationStore } from './oauth';
import type { CloverCredential, CloverTokenLifecycle, CloverTokens } from './auth';

type Client = SupabaseClient<Database>;
export function checkCloverResult(error: { code?: string } | null) {
  if (error)
    throw new CloverConnectionError(
      error.code === '42501' ? 'forbidden' : error.code === '23505' ? 'conflict' : 'unavailable',
    );
}
export async function loadCloverConnections(client: Client) {
  const { data, error } = await client.rpc('clover_connections_v1');
  checkCloverResult(error);
  return cloverConnectionsSchema.parse(data);
}
const storedSchema = z.strictObject({
  version: z.literal('clover-tokens-v1'),
  binding: cloverBindingSchema,
  clientId: z.string(),
  status: z.enum(['active', 'refresh_uncertain']),
  accessToken: z.string().min(1).max(8192),
  refreshToken: z.string().min(1).max(8192),
  accessExpiresAt: z.number().int().positive(),
  refreshExpiresAt: z.number().int().positive(),
});
type Stored = z.infer<typeof storedSchema>;
const aad = (b: CloverBinding) => ({
  organizationId: b.organizationId,
  connectionId: b.connectionId,
  provider: 'clover' as const,
});

export function cloverAuthorizationStore(
  authenticated: Client,
  service: Client,
): CloverAuthorizationStore {
  let receipt: { p_state_hash: string; p_proof: string } | null = null;
  return {
    async create(state, browser, consent) {
      const { error } = await authenticated.rpc('begin_clover_oauth_v1', {
        p_state_hash: state,
        p_browser_hash: browser,
        p_consent: consent,
      });
      checkCloverResult(error);
    },
    async consume(state, browser) {
      const { data, error } = await authenticated.rpc('consume_clover_oauth_v1', {
        p_state_hash: state,
        p_browser_hash: browser,
      });
      if (error) throw new CloverConnectionError('invalid_state');
      const result = z
        .strictObject({ consent: cloverConsentSchema, proof: z.string().regex(/^[a-f0-9]{64}$/) })
        .parse(data);
      receipt = { p_state_hash: state, p_proof: result.proof };
      return result.consent;
    },
    async connect(merchantId, config, tokens) {
      if (!receipt) throw new CloverConnectionError('forbidden');
      const { data, error } = await service.rpc('prepare_clover_source_v1', {
        ...receipt,
        p_merchant: merchantId,
      });
      checkCloverResult(error);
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
        provider: 'clover' as const,
        merchantId,
        environment: config.environment,
        grants: cloverReadGrants,
      };
      const envelope = sealSourceCredential(
        aad(binding),
        storedSchema.parse({
          version: 'clover-tokens-v1',
          binding,
          clientId: config.clientId,
          status: 'active',
          ...tokens,
        }),
      );
      const result = await service.rpc('complete_clover_source_v1', {
        ...receipt,
        p_connection: prepared.connectionId,
        p_generation: prepared.generation,
        p_client_id: config.clientId,
        p_envelope: envelope,
      });
      checkCloverResult(result.error);
      receipt = null;
      return { connectionId: prepared.connectionId };
    },
  };
}

/** The same P14 distributed lease guards capture and token rotation. A crash
 * after the pre-dispatch CAS leaves a durable uncertain token, never replayable. */
export function cloverSourceLifecycle(
  service: Client,
  clientId: string,
  borrowedLease?: SourceLease,
): CloverTokenLifecycle {
  let lease: SourceLease | null = borrowedLease ?? null,
    working = false;
  let loaded: { version: number; value: Stored } | null = null;
  function bound(binding: CloverBinding) {
    if (
      lease?.provider !== 'clover' ||
      lease.status !== 'active' ||
      lease.organizationId !== binding.organizationId ||
      lease.connectionId !== binding.connectionId ||
      lease.accountKey !== `${binding.environment}:${binding.merchantId}`
    )
      throw new CloverReadError('scope_mismatch');
    return lease;
  }
  async function save(binding: CloverBinding, value: Stored) {
    const current = bound(binding);
    if (!loaded) throw new CloverReadError('needs_reauth');
    const { error } = await service.rpc('source_credential_save_v1', {
      p_connection: current.connectionId,
      p_token: current.token,
      p_version: loaded.version,
      p_envelope: sealSourceCredential(aad(binding), value),
    });
    checkCloverResult(error);
    loaded = { version: loaded.version + 1, value };
  }
  return {
    async exclusive(binding, work) {
      if (working) throw new CloverReadError('unavailable');
      if (!borrowedLease) lease = await acquireSourceLease(service, binding.connectionId, 'clover');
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
    async load(binding): Promise<CloverCredential> {
      const current = bound(binding);
      const { data, error } = await service.rpc('source_credential_read_v1', {
        p_connection: current.connectionId,
        p_token: current.token,
      });
      checkCloverResult(error);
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
        JSON.stringify(value.binding) !== JSON.stringify(cloverBindingSchema.parse(binding))
      )
        throw new CloverReadError('scope_mismatch');
      loaded = { version: result.version, value };
      return { ...value.binding, ...value };
    },
    async beginRotation(binding, expected) {
      if (loaded?.value.status !== 'active' || loaded.value.refreshToken !== expected)
        throw new CloverReadError('needs_reauth');
      await save(binding, { ...loaded.value, status: 'refresh_uncertain' });
    },
    async save(binding, expected, tokens: CloverTokens) {
      if (loaded?.value.status !== 'refresh_uncertain' || loaded.value.refreshToken !== expected)
        throw new CloverReadError('needs_reauth');
      await save(binding, { ...loaded.value, ...tokens, status: 'active' });
    },
    async uncertain(binding) {
      // The pre-dispatch fence persists even if this health update loses its lease.
      const current = bound(binding);
      await releaseSourceLease(service, current, 'needs_reauth');
      if (!borrowedLease) lease = null;
    },
  };
}
