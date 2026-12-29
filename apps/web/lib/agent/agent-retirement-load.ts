import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { AGENT_OFFLINE_AFTER_MS, silentCutoff } from './agent-retirement';

/**
 * Mark linked runtimes silent for 15 minutes `offline`. Compare-and-set on the
 * heartbeat, so a heartbeat landing during the sweep keeps its `online`.
 */
export async function markSilentAgentsOffline(
  sb: SupabaseClient<Database>,
  now: Date,
): Promise<number> {
  const { data, error } = await sb
    .from('agents')
    .update({ status: 'offline' })
    .eq('status', 'online')
    .not('organization_id', 'is', null)
    .lt('last_heartbeat_at', silentCutoff(now, AGENT_OFFLINE_AFTER_MS))
    .select('id');
  if (error) throw new Error('mark silent agents offline: ' + error.message);
  return data?.length ?? 0;
}
