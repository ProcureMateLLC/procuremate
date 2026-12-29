import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import type { SessionContext } from '@/lib/auth/session';
import {
  openSourceCredential,
  sealSourceCredential,
  credentialEnvelopeSchema,
} from '@/lib/sources/credentials';
import {
  acquireSourceLease,
  controlSource,
  releaseSourceLease,
  type SourceLease,
} from '@/lib/sources/processing';
import {
  GMAIL_SCOPE,
  GmailError,
  gmailConsentSchema,
  gmailConnectionsSchema,
  type GmailBinding,
  type GmailTokens,
} from './contracts';
import { gmailStateStore, oauthDigest, type GmailStateStore } from './state-store';
import type { GmailConnectionSink } from './oauth';
import type { GmailCredential, GmailLifecycle } from './lifecycle';

type Client = SupabaseClient<Database>;
const credentialBinding = (binding: Pick<GmailBinding, 'organizationId' | 'connectionId'>) => ({
  organizationId: binding.organizationId,
  connectionId: binding.connectionId,
  provider: 'gmail' as const,
});
const refreshSchema = z.strictObject({
  version: z.literal('gmail-refresh-v1'),
  mailbox: z.email(),
  refreshToken: z.string().min(1).max(8192),
  refreshExpiresAt: z.number().int().positive().nullable(),
  scope: z.literal(GMAIL_SCOPE),
});
function refreshOnly(mailbox: string, tokens: GmailTokens) {
  return refreshSchema.parse({
    version: 'gmail-refresh-v1',
    mailbox,
    refreshToken: tokens.refreshToken,
    refreshExpiresAt: tokens.refreshExpiresAt,
    scope: tokens.scope,
  });
}
function requireResult(error: { code?: string } | null) {
  if (error) throw new GmailError(error.code === '42501' ? 'forbidden' : 'unavailable');
}

export async function loadGmailConnections(sb: Client) {
  const { data, error } = await sb.rpc('gmail_connections_v1');
  requireResult(error);
  const checked = gmailConnectionsSchema.safeParse(data);
  if (!checked.success) throw new GmailError('unavailable');
  return checked.data;
}

/** The receipt exists only in this callback request; no browser/worker supplies a tenant. */
export function gmailAuthorizationStores(
  sb: Client,
  service: Client,
  session: SessionContext,
): {
  states: GmailStateStore;
  sink: GmailConnectionSink;
} {
  let receipt: { stateHash: string; proof: string } | null = null;
  return {
    states: {
      create: (state, challenge, consent) =>
        gmailStateStore(sb, session).create(state, challenge, consent),
      async consume(state, challenge) {
        const stateHash = oauthDigest(state);
        const { data, error } = await sb.rpc('consume_mailbox_oauth_v2', {
          p_organization: session.organizationId,
          p_state_hash: stateHash,
          p_challenge: challenge,
        });
        if (error) throw new GmailError('invalid_state');
        const parsed = z
          .strictObject({ consent: gmailConsentSchema, proof: z.string().regex(/^[a-f0-9]{64}$/) })
          .safeParse(data);
        if (!parsed.success) throw new GmailError('invalid_state');
        receipt = { stateHash, proof: parsed.data.proof };
        return parsed.data.consent;
      },
    },
    sink: {
      async connect(operator, input) {
        if (
          !receipt ||
          operator.userId !== session.userId ||
          operator.organizationId !== session.organizationId
        )
          throw new GmailError('forbidden');
        const proof = { p_state_hash: receipt.stateHash, p_proof: receipt.proof };
        const { data, error } = await service.rpc('prepare_gmail_source_v1', {
          ...proof,
          p_mailbox: input.mailbox,
        });
        requireResult(error);
        const bound = z
          .strictObject({
            connectionId: z.uuid(),
            organizationId: z.uuid(),
            generation: z.number().int().positive(),
          })
          .safeParse(data);
        if (!bound.success || bound.data.organizationId !== session.organizationId)
          throw new GmailError('forbidden');
        const envelope = sealSourceCredential(
          credentialBinding(bound.data),
          refreshOnly(input.mailbox, input.tokens),
        );
        const result = await service.rpc('complete_gmail_source_v1', {
          ...proof,
          p_connection: bound.data.connectionId,
          p_generation: bound.data.generation,
          p_history_id: input.initialHistoryId,
          p_envelope: envelope,
        });
        requireResult(result.error);
        receipt = null;
        return { connectionId: bound.data.connectionId };
      },
    },
  };
}

/** Distributed lease/CAS store. Access tokens are request-local, never persisted. */
export function gmailSourceLifecycle(
  service: Client,
  authenticated?: Client,
  borrowedLease?: SourceLease,
): GmailLifecycle {
  // The page worker owns this same distributed lease through checkpoint commit.
  // Every access read still checks the actual stored lease, membership and status.
  let lease: SourceLease | null = borrowedLease ?? null;
  let working = false;
  let loaded: { version: number; credential: GmailCredential } | null = null;
  let cachedAccess: { version: number; tokens: GmailTokens } | null = null;
  function bound(binding: GmailBinding) {
    if (
      lease?.provider !== 'gmail' ||
      lease.connectionId !== binding.connectionId ||
      lease.organizationId !== binding.organizationId ||
      lease.accountKey !== binding.mailbox
    )
      throw new GmailError('forbidden');
    return lease;
  }
  async function load(binding: GmailBinding): Promise<GmailCredential> {
    const current = bound(binding);
    const { data, error } = await service.rpc('source_credential_read_v1', {
      p_connection: current.connectionId,
      p_token: current.token,
    });
    requireResult(error);
    const result = z
      .strictObject({
        version: z.number().int().positive(),
        envelope: credentialEnvelopeSchema,
        usage: z.enum(['capture', 'revoke_only']),
      })
      .safeParse(data);
    if (!result.success || (current.status === 'active') !== (result.data.usage === 'capture'))
      throw new GmailError('unavailable');
    const credential = refreshSchema.safeParse(
      openSourceCredential(credentialBinding(binding), result.data.envelope),
    );
    if (!credential.success || credential.data.mailbox !== binding.mailbox)
      throw new GmailError('forbidden');
    const access = cachedAccess?.version === result.data.version ? cachedAccess.tokens : null;
    const value: GmailCredential = {
      ...binding,
      ...credential.data,
      accessToken: access?.accessToken ?? '',
      expiresAt: access?.expiresAt ?? 0,
      status: current.status === 'active' ? 'active' : 'disconnected',
    };
    loaded = { version: result.data.version, credential: value };
    return value;
  }
  return {
    async exclusive(binding, work) {
      if (working) throw new GmailError('unavailable');
      if (!borrowedLease) lease = await acquireSourceLease(service, binding.connectionId, 'gmail');
      if (!lease) throw new GmailError('unavailable');
      working = true;
      try {
        if (bound(binding).status !== 'active') throw new GmailError('needs_reauth');
        return await work();
      } finally {
        working = false;
        if (lease && !borrowedLease) {
          const current = lease;
          lease = null;
          await releaseSourceLease(service, current);
        }
        loaded = null;
      }
    },
    load,
    async save(binding, expectedRefreshToken, tokens) {
      const current = bound(binding);
      if (
        !loaded ||
        current.status !== 'active' ||
        loaded.credential.refreshToken !== expectedRefreshToken
      )
        throw new GmailError('forbidden');
      const envelope = sealSourceCredential(
        credentialBinding(binding),
        refreshOnly(binding.mailbox, tokens),
      );
      const { error } = await service.rpc('source_credential_save_v1', {
        p_connection: current.connectionId,
        p_token: current.token,
        p_version: loaded.version,
        p_envelope: envelope,
      });
      requireResult(error);
      cachedAccess = { version: loaded.version + 1, tokens };
      loaded = {
        version: loaded.version + 1,
        credential: { ...binding, ...tokens, status: 'active' },
      };
    },
    async needsReauth(binding) {
      const current = bound(binding);
      await releaseSourceLease(service, current, 'needs_reauth');
      lease = null;
      cachedAccess = null;
    },
    async stop(session, binding) {
      if (!authenticated || session.organizationId !== binding.organizationId)
        throw new GmailError('forbidden');
      const view = (await loadGmailConnections(authenticated)).find(
        (c) => c.connectionId === binding.connectionId,
      );
      if (view?.organizationId !== binding.organizationId || view.mailbox !== binding.mailbox)
        throw new GmailError('forbidden');
      await controlSource(authenticated, binding.connectionId, { action: 'disconnect' });
      cachedAccess = null;
      const stopped = (await loadGmailConnections(authenticated)).find(
        (c) => c.connectionId === binding.connectionId,
      );
      if (stopped?.status === 'disconnected') return null;
      lease = await acquireSourceLease(service, binding.connectionId, 'gmail');
      if (!lease || bound(binding).status !== 'revocation_pending')
        throw new GmailError('unavailable');
      return load(binding);
    },
    async disconnected(binding, providerRevoked) {
      if (!lease && providerRevoked) return;
      const current = bound(binding);
      if (providerRevoked) {
        const { error } = await service.rpc('source_revoked_v1', {
          p_connection: current.connectionId,
          p_token: current.token,
        });
        requireResult(error);
      } else await releaseSourceLease(service, current, 'revocation_failed');
      lease = null;
      loaded = null;
      cachedAccess = null;
    },
  };
}
