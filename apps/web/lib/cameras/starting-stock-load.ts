import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import {
  inferenceReviewSourceFilter,
  isReviewableInferenceContent,
} from '@/lib/agent/result-routing';
import { evidenceRetentionCutoffIso } from '@/lib/cameras/event-visibility';
import { logger } from '@/lib/logger';
import {
  buildStartingStockPlan,
  startingStockPreflightSchema,
  type StartingStockPlan,
} from './starting-stock';

/** A refusal or fault from `camera_stock_count_preflight`, carrying the database's message. */
export class StartingStockRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartingStockRpcError';
  }
}

/**
 * Reads the count preflight on the person's own session (the RPC checks their
 * role and organization) and works out which waiting readings the review list
 * can show, with the same filters the queue applies (lib/inventory/reads.ts).
 */
export async function loadStartingStockPlan(
  sb: SupabaseClient<Database>,
  organizationId: string,
  cameraId: string,
  now: Date = new Date(),
): Promise<StartingStockPlan> {
  const { data, error } = await sb.rpc('camera_stock_count_preflight', { p_camera: cameraId });
  if (error) throw new StartingStockRpcError(error.message);
  const parsed = startingStockPreflightSchema.safeParse(data);
  // A shape the page does not know is a server fault, never a bad request.
  if (!parsed.success) throw new Error('starting stock preflight off contract');
  const preflight = parsed.data;

  const reviewIds = preflight.waiting
    .filter((row) => row.kind === 'inference_result' && row.status === 'needs_review')
    .map((row) => row.id);
  let visibleIds = new Set<string>();
  if (reviewIds.length > 0) {
    const { data: rows, error: readError } = await sb
      .from('inference_results')
      .select('id, summary, pending_deltas')
      .eq('organization_id', organizationId)
      .in('id', reviewIds)
      .eq('status', 'needs_review')
      .or(inferenceReviewSourceFilter(evidenceRetentionCutoffIso(now.getTime())));
    if (readError) {
      // Without the classification every reading reads as an older one; the
      // page still offers the discard, so this never blocks the count.
      logger.warn('starting stock waiting readings not classified', {
        camera_id: cameraId,
        code: readError.code,
      });
    } else {
      visibleIds = new Set(
        (rows ?? [])
          .filter((row) =>
            isReviewableInferenceContent({
              summary: row.summary,
              pendingDeltas: Array.isArray(row.pending_deltas) ? row.pending_deltas : [],
            }),
          )
          .map((row) => row.id),
      );
    }
  }
  return buildStartingStockPlan(preflight, visibleIds, now);
}

/**
 * The rooms whose starting stock someone has confirmed: a room's capture epoch
 * is set the first time its count is confirmed, and only rotates after that.
 * Best effort for the setup card, so a failed read is null (no step shown),
 * never a failed page.
 */
export async function loadCountedCameraRooms(
  sb: SupabaseClient<Database>,
  organizationId: string,
): Promise<string[] | null> {
  const { data, error } = await sb
    .from('camera_stock_state')
    .select('room_id')
    .eq('organization_id', organizationId)
    .not('capture_epoch', 'is', null);
  if (error) {
    logger.warn('counted camera rooms unavailable', {
      organization_id: organizationId,
      code: error.code,
    });
    return null;
  }
  return (data ?? []).map((row) => row.room_id);
}
