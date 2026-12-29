import type { SupabaseClient } from '@supabase/supabase-js';
import {
  inferenceReviewSourceFilter,
  isReviewableInferenceContent,
  PENDING_INFERENCE_READ_LIMIT,
} from '@/lib/agent/result-routing';
import { evidenceRetentionCutoffIso } from '@/lib/cameras/event-visibility';

/**
 * Everything the review queue page asks a person about: the camera cards
 * (`loadPendingInferenceCount`) plus legacy camera photos still waiting
 * (photo-backed `camera_events`, inside the snapshot retention window — the same
 * filters as the page's "Camera photos to review" and the daily digest).
 *
 * `cards` is the camera-card count when the caller has just read it with
 * `loadPendingInferenceCount` (the ingest's push does), so it is not read twice.
 */
export async function loadReviewQueueCount(
  sb: Pick<SupabaseClient, 'from'>,
  organizationId: string,
  cards?: number,
): Promise<number> {
  const [cardCount, photos] = await Promise.all([
    cards ?? loadPendingInferenceCount(sb, organizationId),
    sb
      .from('camera_events')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', organizationId)
      .eq('status', 'needs_review')
      .not('snapshot_url', 'is', null)
      .gte('created_at', evidenceRetentionCutoffIso()),
  ]);
  if (photos.error) throw new Error(photos.error.message);
  return cardCount + (photos.count ?? 0);
}

/** Matches the queue's bounded content count, including unresolved text of any age. */
export async function loadPendingInferenceCount(
  sb: Pick<SupabaseClient, 'from'>,
  organizationId: string,
): Promise<number> {
  const { data, error } = await sb
    .from('inference_results')
    .select('summary, pending_deltas')
    .eq('organization_id', organizationId)
    .eq('status', 'needs_review')
    .or(inferenceReviewSourceFilter(evidenceRetentionCutoffIso()))
    .order('captured_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(PENDING_INFERENCE_READ_LIMIT);
  if (error) throw new Error(error.message);
  return (data ?? []).filter((row: { summary: unknown; pending_deltas: unknown }) =>
    isReviewableInferenceContent({
      summary: row.summary,
      pendingDeltas: Array.isArray(row.pending_deltas) ? row.pending_deltas : [],
    }),
  ).length;
}
