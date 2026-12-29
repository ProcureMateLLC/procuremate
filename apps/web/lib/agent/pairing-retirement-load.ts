import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { abandonedPairingCutoff, RETIRED_PAIRING_UPDATE } from './pairing-retirement';

/** Compare-and-set prevents a concurrent claim or refresh from being retired. */
export async function retireAbandonedPairingAttempts(
  sb: SupabaseClient<Database>,
  now: Date,
): Promise<number> {
  const cutoff = abandonedPairingCutoff(now);
  const past = await sb
    .from('agents')
    .update(RETIRED_PAIRING_UPDATE)
    .eq('status', 'unpaired')
    .is('organization_id', null)
    .lt('pairing_expires_at', cutoff)
    .select('id');
  if (past.error) throw new Error('retire abandoned pairings: ' + past.error.message);

  const undated = await sb
    .from('agents')
    .update(RETIRED_PAIRING_UPDATE)
    .eq('status', 'unpaired')
    .is('organization_id', null)
    .is('pairing_expires_at', null)
    .lt('created_at', cutoff)
    .select('id');
  if (undated.error) throw new Error('retire abandoned pairings: ' + undated.error.message);
  return (past.data?.length ?? 0) + (undated.data?.length ?? 0);
}
