import { after } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { logger } from '@/lib/logger';
import { createServiceRoleClient } from '@/lib/supabase/service';
import type { ClipReadRecord } from '@/lib/vision/clip-read-record';

/**
 * The IO half of `clip-read-record.ts`. `camera_clip_reads` is service-role
 * only (RLS on, no policies), and the only writer is the agent-authenticated
 * recognize route, after it has answered the Helper. A row that cannot be
 * written is one `camera clip read not recorded` line with a code; it never
 * throws, never delays the answer and never changes it.
 */

function notRecorded(row: ClipReadRecord, code: string): void {
  logger.error('camera clip read not recorded', {
    subsystem: 'web:vision',
    organization_id: row.organization_id,
    camera_id: row.camera_id,
    code,
  });
}

export async function recordClipRead(
  sb: SupabaseClient<Database>,
  row: ClipReadRecord,
): Promise<void> {
  try {
    const { error } = await sb.from('camera_clip_reads').insert(row);
    // The code only: a PostgREST message or detail can quote the failing row.
    if (error) notRecorded(row, error.code || 'insert_failed');
  } catch {
    notRecorded(row, 'insert_failed');
  }
}

/**
 * Write the row once the response has gone (`after()`), with a service-role
 * client made then. `after()` throws outside a request scope; that is logged,
 * never raised. A read that left no row (null) schedules nothing.
 */
export function scheduleClipReadRecord(row: ClipReadRecord | null): void {
  if (!row) return;
  try {
    after(async () => {
      let sb: SupabaseClient<Database>;
      try {
        sb = createServiceRoleClient();
      } catch {
        notRecorded(row, 'client_unavailable');
        return;
      }
      await recordClipRead(sb, row);
    });
  } catch {
    notRecorded(row, 'not_scheduled');
  }
}
