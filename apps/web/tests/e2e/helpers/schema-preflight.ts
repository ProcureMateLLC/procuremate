import type { SupabaseClient } from '@supabase/supabase-js';

/** Read schema only, before QA users or rows are created. Missing schema is never empty usage. */
export async function assertQaSchema(sb: SupabaseClient): Promise<void> {
  const consumption = await sb
    .from('inventory_changes')
    .select(
      'source_effective_at,source_business_date,is_historical,consumption_subtype,consumption_eligible,consumption_context',
    )
    .limit(0);
  if (consumption.error) {
    throw new Error(
      `QA schema preflight: consumption history unavailable (${consumption.error.code}). ` +
        'Use the disposable E2E runner with this checkout; requires 20261026010000_consumption_effective_history.sql. No QA data was seeded.',
    );
  }
  // An unscoped service-role caller MUST be refused by this authenticated-only read.
  // 42501 proves the function resolves and keeps its permission boundary; PGRST202 does not.
  const spend = await sb.rpc('load_spend_metrics_v1', {
    p_org: '00000000-0000-0000-0000-000000000000',
    p_request: {},
  });
  if (spend.error?.code !== '42501') {
    throw new Error(
      `QA schema preflight: spend RPC/permission boundary unavailable (${spend.error?.code ?? 'unexpected success'}). ` +
        "Requires 20261025235000_spend_metrics.sql and this checkout's later migrations. No QA data was seeded.",
    );
  }
}
