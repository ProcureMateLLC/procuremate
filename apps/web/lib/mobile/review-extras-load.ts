/**
 * IO shell for the handheld's camera card extras
 * (`GET /api/mobile/review/inference_result/[id]/extras`); the shaping is
 * `review-extras.ts`.
 *
 * Two reads, both the web review page's own: the waiting record through
 * `loadPendingInferenceReview` with its room check (every other reading still
 * waiting in the room, so the one-tap add stands only where the web card's
 * would), then every live item of the reading's room (`listLiveInventoryRows`,
 * never cut off at a response cap) through the page's row mapper.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { MobileReviewExtras } from '@procuremate/shared-types';
import { listLiveInventoryRows, reviewCardItemOf } from '@/lib/inventory/reads';
import { buildMobileReviewExtras } from '@/lib/mobile/review-extras';
import { loadPendingInferenceReview } from '@/lib/review/load';

interface Sb {
  from: SupabaseClient['from'];
  storage: Pick<SupabaseClient['storage'], 'from'>;
}

/** The extras for one waiting reading, or null when it is no longer waiting. */
export async function loadMobileReviewExtras(
  sb: Sb,
  organizationId: string,
  id: string,
): Promise<MobileReviewExtras | null> {
  // No picture travels in the extras, and each one needs the camera's product
  // reading (semantic-v1), which a photo-backed record never has: such a record
  // has no extras, so its evidence is never signed here.
  const review = await loadPendingInferenceReview(sb, organizationId, id, {
    sameProductCheck: true,
    textContractOnly: true,
  });
  if (!review) return null;
  const rows = review.roomId
    ? await listLiveInventoryRows(sb, organizationId, { roomIds: [review.roomId] })
    : [];
  return buildMobileReviewExtras(review, rows.map(reviewCardItemOf));
}
