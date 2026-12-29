import type { SupabaseClient } from '@supabase/supabase-js';
import { loadTimelineActivity } from '@/lib/history/activity-load';
import { buildMobileTimeline, type MobileTimelineQuery } from './timeline';

type MobileTimelineClient = Pick<SupabaseClient, 'from'>;

export async function loadMobileTimeline(
  sb: MobileTimelineClient,
  organizationId: string,
  query: MobileTimelineQuery,
) {
  const details = query.details === '1';
  return buildMobileTimeline(
    await loadTimelineActivity(sb, organizationId, query, {
      details,
      includeCameraInfo: details,
    }),
    details,
  );
}
