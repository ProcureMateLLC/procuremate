import type { SupabaseClient } from '@supabase/supabase-js';
import { MONITORING_NOTICE_VERSION } from '@/lib/signage/notice';

/** Minimal structural client — matches the IO-helper pattern in lib/recommendations. */
interface Sb {
  from: SupabaseClient['from'];
}

/** org_settings key under which the monitoring-notice acknowledgment timestamp lives. */
export const SIGNAGE_ACK_KEY = 'signage.acknowledged_at';

/** org_settings key holding which notice version was acknowledged (PM-641). */
export const SIGNAGE_ACK_VERSION_KEY = 'signage.acknowledged_version';

export interface SignageAcknowledgment {
  /** Someone in this workspace promised to post a monitoring notice. */
  acknowledged: boolean;
  /** …and it was this notice (`MONITORING_NOTICE_VERSION`). */
  current: boolean;
}

/**
 * Has this workspace acknowledged posting the monitoring notice, and was it the
 * current one? Stored as data in the generic `org_settings` key/value table (no
 * schema change): the timestamp under `SIGNAGE_ACK_KEY` and, since PM-641, the
 * version under `SIGNAGE_ACK_VERSION_KEY`. A timestamp with no version predates
 * versioning, so it was the withdrawn copy: acknowledged, but not current. A
 * failed read answers neither, as an unread setting did before.
 */
export async function readSignageAcknowledgment(
  supabase: Sb,
  organizationId: string,
): Promise<SignageAcknowledgment> {
  const { data } = await supabase
    .from('org_settings')
    .select('key, value')
    .eq('organization_id', organizationId)
    .in('key', [SIGNAGE_ACK_KEY, SIGNAGE_ACK_VERSION_KEY]);
  const rows = (data ?? []) as { key: string; value: unknown }[];
  const acknowledged = Boolean(rows.find((row) => row.key === SIGNAGE_ACK_KEY)?.value);
  const version = rows.find((row) => row.key === SIGNAGE_ACK_VERSION_KEY)?.value;
  return { acknowledged, current: acknowledged && version === MONITORING_NOTICE_VERSION };
}
