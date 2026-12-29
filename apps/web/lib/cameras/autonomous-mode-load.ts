import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { logger } from '@/lib/logger';
import {
  AUTONOMOUS_MODE_SETTING_KEYS,
  readAutonomousMode,
  type AutonomousMode,
} from './autonomous-mode';

/**
 * Whether autonomous mode is on, read through the member's own client (org
 * members can read org_settings). Null when the read failed: each page says so
 * in its own words rather than guessing either way.
 */
export async function loadAutonomousMode(
  sb: SupabaseClient<Database>,
  organizationId: string,
): Promise<AutonomousMode | null> {
  const { data, error } = await sb
    .from('org_settings')
    .select('key, value')
    .eq('organization_id', organizationId)
    .in('key', [...AUTONOMOUS_MODE_SETTING_KEYS]);
  if (error) {
    logger.warn('autonomous mode read failed', { code: error.code });
    return null;
  }
  return readAutonomousMode(data ?? []);
}
