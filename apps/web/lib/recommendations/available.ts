import type { SupabaseClient } from '@supabase/supabase-js';
import { listActiveRecs } from '@/lib/recommendations/reads';
import { canonicalActiveRecs } from '@/lib/recommendations/canonical';

interface Sb {
  from: SupabaseClient['from'];
}

/**
 * Total AVAILABLE savings: deduped active savings recs (Σ est_annual_savings where
 * > 0) + their count. The single definition behind BOTH Mate's `savings-summary`
 * tool and the weekly savings snapshot, so the trend's latest point equals the
 * live number. Reads only.
 */
export async function availableSavings(
  sb: Sb,
  organizationId: string,
): Promise<{ totalAnnualSavings: number; recCount: number }> {
  const recs = canonicalActiveRecs(await listActiveRecs(sb, organizationId), 'smart').filter(
    (r) => (r.est_annual_savings ?? 0) > 0,
  );
  return {
    totalAnnualSavings: recs.reduce((s, r) => s + (r.est_annual_savings ?? 0), 0),
    recCount: recs.length,
  };
}
