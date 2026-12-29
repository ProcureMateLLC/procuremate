import 'server-only';
import { after } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { loadCameraPlanAccess } from '@/lib/billing/camera-access';
import { logger } from '@/lib/logger';
import { refreshReviewNoticeAfterDecision } from '@/lib/notifications/review-alert';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { itemsTiedToReading } from './held-readings';

type ServiceClient = SupabaseClient<Database>;

/**
 * Re-run the camera gate on the readings held behind each item (PM-497 A2), and
 * answer how many were applied. Nothing is released for a workspace whose plan no
 * longer covers cameras: the same check the results sweep applies before it re-runs
 * the gate, made here so every caller gets it. `release_held_camera_readings` does
 * nothing while the workspace's automatic writes are off or halted, keeps the
 * camera's order, and leaves a reading in review whenever its gate fails. A failed
 * call is logged and skipped: the readings simply keep waiting. `until` (epoch ms)
 * stops before the next item once a caller's time budget is spent.
 */
export async function releaseHeldReadings(
  service: ServiceClient,
  organizationId: string,
  itemIds: readonly string[],
  options: { until?: number } = {},
): Promise<number> {
  const items = [...new Set(itemIds)];
  if (items.length === 0) return 0;
  let allowed: boolean;
  try {
    allowed = (await loadCameraPlanAccess(service, organizationId)).allowed;
  } catch {
    logger.warn('held camera readings not released: plan check failed', {
      organization_id: organizationId,
    });
    return 0;
  }
  if (!allowed) return 0;
  let released = 0;
  for (const itemId of items) {
    if (options.until !== undefined && Date.now() >= options.until) break;
    // Untyped RPC: not in the generated types, which would ship a phone build.
    const { data, error } = await (service.rpc(
      'release_held_camera_readings' as never,
      { p_org: organizationId, p_item: itemId } as never,
    ) as unknown as PromiseLike<{ data: unknown; error: { code?: string } | null }>);
    if (error) {
      logger.warn('held camera readings not released', {
        organization_id: organizationId,
        inventory_item_id: itemId,
        code: error.code,
      });
      continue;
    }
    if (typeof data === 'number') released += data;
  }
  return released;
}

/** Release, then rewrite the review notice when anything left the queue. */
export async function releaseAfterDecision(
  service: ServiceClient,
  organizationId: string,
  resultId: string | null,
  itemIds: readonly string[],
): Promise<number> {
  const ids = new Set(itemIds.map((id) => id.toLowerCase()));
  if (resultId) {
    const { data, error } = await service
      .from('inference_results')
      .select('summary, pending_deltas, deltas')
      .eq('id', resultId)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (error) {
      logger.warn('held camera readings not released', {
        organization_id: organizationId,
        result_id: resultId,
        code: error.code,
      });
    } else if (data) {
      for (const id of itemsTiedToReading(data)) ids.add(id);
    }
  }
  if (ids.size === 0) return 0;
  const released = await releaseHeldReadings(service, organizationId, [...ids]);
  if (released > 0) await refreshReviewNoticeAfterDecision(service, organizationId);
  return released;
}

/**
 * After a person answers a reading: release the readings the camera saw after it,
 * for every item it was tied to. Runs after the response; never throws, because
 * the decision it follows is already saved.
 */
export function scheduleReleaseHeld(
  organizationId: string,
  resultId: string | null,
  itemIds: readonly string[] = [],
): void {
  try {
    after(async () => {
      try {
        await releaseAfterDecision(createServiceRoleClient(), organizationId, resultId, itemIds);
      } catch (err) {
        logger.warn('held camera readings not released', {
          organization_id: organizationId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  } catch (err) {
    logger.warn('held camera release not scheduled', {
      organization_id: organizationId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
