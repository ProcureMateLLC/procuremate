/**
 * IO shell for the review alert: when the camera files a new card, refresh the
 * organization's one review-queue notice so the Desktop app (which turns new bell
 * rows into system notifications) tells the person at the computer within a minute;
 * when someone answers a card, correct it so it never claims more than is waiting.
 *
 * `POST /api/agent/results` schedules `alertNewReviewCard` with `after()` only when
 * the gate moved the reading from `pending` to `needs_review`, so a redelivered
 * reading never reaches it twice and the ingest response is never held for it.
 * Every decision surface calls `scheduleReviewNoticeRefresh` once it succeeded.
 */
import { after } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { buildPendingInferenceReviews } from '@/lib/inventory/pending-inference';
import { logger } from '@/lib/logger';
import { describeReviewCard } from '@/lib/notifications/review-notice';
import { refreshLowStockNotice, refreshReviewQueueNotice } from '@/lib/notifications/write';
import { loadReviewQueueCount } from '@/lib/review/count';
import { createServiceRoleClient } from '@/lib/supabase/service';

type Sb = Pick<SupabaseClient<Database>, 'from'>;

/**
 * Never throws. Silent unless the reading is still a card the queue would show
 * (not decided, discarded, auto-applied, routine or rearranged) and the
 * organization has not turned review notices off.
 *
 * `cardCount` is the camera-card count the ingest's push already read
 * (`loadPendingInferenceCount`), so the queue is not read a second time; without
 * it (that read failed) the alert counts for itself.
 */
export async function alertNewReviewCard(
  sb: Sb,
  input: { organizationId: string; resultId: string; cardCount?: number },
): Promise<void> {
  const { organizationId, resultId, cardCount } = input;
  try {
    const [org, reading] = await Promise.all([
      sb
        .from('organizations')
        .select('notify_review_queue, deleted_at')
        .eq('id', organizationId)
        .maybeSingle(),
      sb
        .from('inference_results')
        .select(
          'id, status, camera_id, source_room_id, captured_at, created_at, thumbnail_url, thumbnail_path, summary, pending_deltas',
        )
        .eq('id', resultId)
        .eq('organization_id', organizationId)
        .maybeSingle(),
    ]);
    if (org.error) throw new Error(org.error.message);
    if (reading.error) throw new Error(reading.error.message);
    // The same default the daily digest applies: unset means on.
    if (!org.data || org.data.deleted_at || org.data.notify_review_queue === false) return;
    const row = reading.data;
    if (row?.status !== 'needs_review') return;

    let roomName: string | null = null;
    if (row.source_room_id) {
      const room = await sb
        .from('rooms')
        .select('name')
        .eq('id', row.source_room_id)
        .eq('organization_id', organizationId)
        .maybeSingle();
      if (room.error) throw new Error(room.error.message);
      roomName = room.data?.name ?? null;
    }

    // The queue's own shaping: no card here means no card in the queue either.
    const [card] = buildPendingInferenceReviews([
      {
        id: row.id,
        camera_id: row.camera_id,
        captured_at: row.captured_at,
        created_at: row.created_at,
        thumbnail_url: row.thumbnail_url,
        thumbnail_path: row.thumbnail_path,
        pending_deltas: Array.isArray(row.pending_deltas) ? row.pending_deltas : [],
        camera_label: null,
        room_id: roomName === null ? null : row.source_room_id,
        room_name: roomName,
        summary: row.summary,
      },
    ]);
    if (!card) return;

    // This card is committed and counted; a count that has not caught up with it
    // must not describe the queue as empty.
    const count = Math.max(await loadReviewQueueCount(sb, organizationId, cardCount), 1);
    await refreshReviewQueueNotice(sb, organizationId, {
      count,
      card: { resultId: row.id, title: describeReviewCard(card) },
    });
  } catch (err) {
    logger.warn('camera review alert failed', {
      organization_id: organizationId,
      result_id: resultId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * After someone answered a card: rewrite the notice to the queue as it is now
 * (`decided` mode: same row, read state kept, no banner), or clear it once nothing
 * waits. Never throws: the decision it follows is already saved.
 */
export async function refreshReviewNoticeAfterDecision(
  sb: Sb,
  organizationId: string,
): Promise<void> {
  try {
    const org = await sb
      .from('organizations')
      .select('notify_review_queue, deleted_at')
      .eq('id', organizationId)
      .maybeSingle();
    if (org.error) throw new Error(org.error.message);
    if (!org.data || org.data.deleted_at) return;
    // The same default the daily digest applies: unset means on; off clears it.
    const notify = org.data.notify_review_queue !== false;
    const count = notify ? await loadReviewQueueCount(sb, organizationId) : 0;
    await refreshReviewQueueNotice(sb, organizationId, { count, mode: 'decided' });
    if (!notify || count > 0) return;
    // A card filed while the empty queue was counted has its own alert, which may
    // have written its row before the clear above removed it. Count once more and
    // tell the person again as a new card would: the rows are gone, so this writes a
    // fresh id and the card gets its banner. Any card filed after this count alerts
    // after the clear by itself.
    const again = await loadReviewQueueCount(sb, organizationId);
    if (again > 0) {
      await refreshReviewQueueNotice(sb, organizationId, { count: again, mode: 'new_card' });
    }
  } catch (err) {
    logger.warn('review notice refresh failed', {
      organization_id: organizationId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Called by every decision surface once the decision succeeded, never on a refusal.
 * The refresh runs after the response (`after()`), so a decision is never held for
 * it. `after()` throws outside a request scope; that is logged, never raised.
 *
 * A decision can move a count below its target (or back above it), so the low-stock
 * alert is refreshed in the same pass, ahead of the per-minute sweep.
 *
 * The service role is used only inside this notification writer, keyed by the
 * session's organization, and only after the RLS-bound decision succeeded: other
 * people's bell rows are not writable by the person deciding. It is the same writer
 * the camera ingest and the daily cron already run with the service role.
 */
export function scheduleReviewNoticeRefresh(organizationId: string): void {
  try {
    after(async () => {
      const service = createServiceRoleClient();
      await refreshReviewNoticeAfterDecision(service, organizationId);
      await refreshLowStockNotice(service, organizationId);
    });
  } catch (err) {
    logger.warn('review notice refresh not scheduled', {
      organization_id: organizationId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
