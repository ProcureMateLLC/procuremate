import type { MobileToday } from '@procuremate/shared-types';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { SessionContext } from '@/lib/auth/session';
import { evidenceRetentionCutoffIso } from '@/lib/cameras/event-visibility';
import { loadPendingInferenceCount } from '@/lib/review/count';
import { loadReorderBoard } from '@/lib/buy/reorder-board-load';
import { summarizeReorderBoard } from '@/lib/buy/reorder-board';
import { loadRoomCountFreshness } from '@/lib/inventory/count-freshness-load';
import { loadMobileLocations } from '@/lib/mobile/locations-load';
import { loadMobileReceivingCount } from '@/lib/mobile/receiving-load';
import { loadMobileRequestViewer } from '@/lib/mobile/requests-load';
import { loadWaitingRequestCount } from '@/lib/requests/waiting-count-load';
import { countSuggestedRecountRooms, recountRoomsFromLocations } from './recount';
import { buildMobileToday } from './today';

export async function loadMobileToday(
  sb: SupabaseClient,
  session: SessionContext,
  now: string,
): Promise<MobileToday> {
  const requestViewer = await loadMobileRequestViewer(sb, session.organizationId, session.userId);
  // Review counts carry the PM-457 evidence filters (photo-backed, inside the
  // snapshot retention window) so the Today card can never promise decisions
  // the web queue will refuse to show. These are head counts, so the
  // content-level filter (routine checks, unrecognized changes) cannot apply
  // here — the count is a slight ceiling for orgs with legacy routine rows.
  const [board, cameraReview, inferenceReview, locations, requests, receiving, freshness] =
    await Promise.all([
      loadReorderBoard(sb, session.organizationId),
      sb
        .from('camera_events')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', session.organizationId)
        .eq('status', 'needs_review')
        .not('snapshot_url', 'is', null)
        .gte('created_at', evidenceRetentionCutoffIso()),
      loadPendingInferenceCount(sb, session.organizationId),
      loadMobileLocations(sb, session.organizationId),
      loadWaitingRequestCount(sb, session.organizationId, requestViewer),
      loadMobileReceivingCount(sb, session.organizationId),
      loadRoomCountFreshness(sb, session.organizationId, now),
    ]);

  for (const result of [cameraReview]) {
    if (result.error) throw new Error(result.error.message);
  }

  const summary = summarizeReorderBoard(board);

  return buildMobileToday({
    review: (cameraReview.count ?? 0) + inferenceReview,
    move: board.rebalances.length,
    request: requests,
    receiving,
    buy: summary.buy,
    // The same rooms, freshness, and rule the recount plan itself is built
    // from, so the card's count can never disagree with the plan it opens.
    recount: countSuggestedRecountRooms({
      rooms: recountRoomsFromLocations(locations),
      freshness,
      generatedAt: now,
    }),
    rooms: locations.buildings.flatMap((building) =>
      building.rooms.map((room) => ({
        id: room.id,
        name: room.name,
        buildingName: building.name,
        criticalCount: room.criticalCount,
        attentionCount: room.attentionCount,
      })),
    ),
    generatedAt: now,
  });
}
