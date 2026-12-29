import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@procuremate/shared-types/database.types';
import type { PostgrestLikeError } from '@/lib/supabase/transient-retry';
import { loadPendingInferenceCount } from '@/lib/review/count';
import { notifyOrgNeedsReview } from '@/lib/push/dispatch';
import { alertNewReviewCard } from '@/lib/notifications/review-alert';
import { logger } from '@/lib/logger';

type ServiceClient = SupabaseClient<Database>;

/** Re-run the existing idempotent gate, then read its stored outcome and receipt. */
export async function runResultGate(
  sb: ServiceClient,
  resultId: string,
): Promise<
  | { ok: true; status: string | null; summary: Json | null }
  | { ok: false; error: PostgrestLikeError }
> {
  const { error } = await sb.rpc('apply_inference_result', { p_result: resultId });
  if (error) return { ok: false, error };

  const { data: gated, error: readError } = await sb
    .from('inference_results')
    .select('status, summary')
    .eq('id', resultId)
    .maybeSingle();
  if (readError) {
    logger.warn('agent result: post-gate status read failed', {
      result_id: resultId,
      error: readError.message,
    });
    return { ok: true, status: null, summary: null };
  }
  return { ok: true, status: gated?.status ?? null, summary: gated?.summary ?? null };
}

/** One queue count and push per org; the caller schedules each bell/Desktop alert. */
export async function announceNewReviewCards(
  sb: ServiceClient,
  input: { organizationId: string; resultIds: readonly string[] },
  schedule: (task: () => Promise<void>) => void,
): Promise<void> {
  const { organizationId, resultIds } = input;
  let openCount: number | undefined;
  try {
    // Match the queue's filters, and share this count with every card alert.
    openCount = await loadPendingInferenceCount(sb, organizationId);
    if (openCount > 0) await notifyOrgNeedsReview(organizationId, openCount);
  } catch (pushErr) {
    logger.warn('needs-review push dispatch failed', {
      organization_id: organizationId,
      ...(resultIds.length === 1 ? { result_id: resultIds[0] } : {}),
      result_ids: resultIds,
      error: pushErr instanceof Error ? pushErr.message : String(pushErr),
    });
  }
  for (const resultId of resultIds) {
    // If the count read failed, the alert counts for itself. The alert owns its
    // own rate limit and failure handling; ingest schedules it after the response.
    const filed = {
      organizationId,
      resultId,
      ...(openCount === undefined ? {} : { cardCount: openCount }),
    };
    try {
      schedule(() => alertNewReviewCard(sb, filed));
    } catch (alertErr) {
      // The gate has committed; scheduling failure must never trigger a retry.
      logger.warn('needs-review alert not scheduled', {
        organization_id: organizationId,
        result_id: resultId,
        error: alertErr instanceof Error ? alertErr.message : String(alertErr),
      });
    }
  }
}
