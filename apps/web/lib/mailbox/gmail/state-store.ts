import 'server-only';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import type { SessionContext } from '@/lib/auth/session';
import { GmailError, gmailConsentSchema, type GmailConsent } from './contracts';

export const oauthDigest = (value: string) => createHash('sha256').update(value).digest('hex');
export const pkceChallenge = (value: string) =>
  createHash('sha256').update(value).digest('base64url');

export function requireMailboxOperator(session: SessionContext) {
  if (!['owner', 'manager'].includes(session.role)) throw new GmailError('forbidden');
}

/** Authenticated client only. SQL independently rechecks current DB membership and role. */
export function gmailStateStore(sb: SupabaseClient<Database>, session: SessionContext) {
  return {
    async create(state: string, challenge: string, consent: GmailConsent) {
      requireMailboxOperator(session);
      const { error } = await sb.rpc('begin_mailbox_oauth_v1', {
        p_organization: session.organizationId,
        p_state_hash: oauthDigest(state),
        p_challenge: challenge,
        p_consent: consent,
      });
      if (error) throw new GmailError('unavailable');
    },
    async consume(state: string, challenge: string): Promise<GmailConsent> {
      requireMailboxOperator(session);
      const { data, error } = await sb.rpc('consume_mailbox_oauth_v1', {
        p_organization: session.organizationId,
        p_state_hash: oauthDigest(state),
        p_challenge: challenge,
      });
      if (error) throw new GmailError('invalid_state');
      const parsed = gmailConsentSchema.safeParse(data);
      if (!parsed.success) throw new GmailError('invalid_state');
      return parsed.data;
    },
  };
}
export type GmailStateStore = ReturnType<typeof gmailStateStore>;
