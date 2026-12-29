import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { fail } from '@/lib/api/respond';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { loadCreditState } from './balance-load';
import { AI_CREDIT_EXHAUSTED_CODE, AI_CREDIT_EXHAUSTED_MESSAGE } from './exhausted';

type AnyClient = SupabaseClient<Database>;

/**
 * Refuse an AI operation when the org has nothing left to spend.
 *
 * Returns a ready-to-return 402 when blocked, or `null` to proceed.
 *
 * 402 Payment Required rather than 403: the caller is authenticated and
 * authorized — the account simply has no credit. The client shows "add credit"
 * for 402 and "you don't have access" for 403, so the distinction is load-bearing.
 *
 * Defaults to a service-role client so the same call works from guest room-QR
 * routes (no auth.uid(), so an RLS client cannot read the org's balance) as from
 * authed ones. The underlying RPC still enforces the org tenant guard.
 *
 * The check is "is anything left", not "will this specific call fit" — a call's
 * cost is unknowable until it returns, so the last call of a month can overshoot
 * by one call. That is inherent to metered LLM billing, and bounded.
 */
export async function assertAiCredit(orgId: string, sb?: AnyClient): Promise<Response | null> {
  const state = await loadCreditState(sb ?? createServiceRoleClient(), orgId);
  if (!state.blocked) return null;
  return fail(AI_CREDIT_EXHAUSTED_MESSAGE, 402, AI_CREDIT_EXHAUSTED_CODE);
}

/** Boolean form for non-route callers (cron sweeps, the buy agent) that need to
 *  skip work rather than return an HTTP response. */
export async function hasAiCredit(orgId: string, sb?: AnyClient): Promise<boolean> {
  const state = await loadCreditState(sb ?? createServiceRoleClient(), orgId);
  return !state.blocked;
}
