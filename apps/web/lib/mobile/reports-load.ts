import type { SupabaseClient } from '@supabase/supabase-js';
import { loadHubInput } from '@/lib/reports/hub-load';
import { buildMobileReports } from './reports';
import type { SpendMetricsClient } from '@/lib/reports/spend-metrics-load';

type MobileReportsClient = Pick<SupabaseClient, 'from'> & SpendMetricsClient;

export async function loadMobileReports(sb: MobileReportsClient, organizationId: string) {
  return buildMobileReports(await loadHubInput(sb, organizationId));
}
