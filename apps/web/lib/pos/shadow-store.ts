import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { posSnapshotSchema, posSourceContextSchema, type PosSourceContext } from './contracts';

/** Existing POS capture seam, now bound to an actual P14 hint and exclusive worker lease. */
export async function recordPosSource(
  sb: SupabaseClient<Database>,
  source: PosSourceContext,
  snapshot: unknown,
  leaseToken: string,
) {
  const context = posSourceContextSchema.parse(source);
  const parsed = posSnapshotSchema.parse(snapshot);
  const { data, error } = await sb.rpc('commit_pos_snapshot_v1', {
    p_connection: context.connectionId,
    p_hint: context.sourceReceiptId,
    p_token: z.uuid().parse(leaseToken),
    p_snapshot: parsed,
  });
  if (error) throw error;
  const result = z
    .object({
      version: z.literal('stock-source-v1'),
      observationId: z.uuid(),
      effects: z.array(z.object({ itemId: z.uuid(), delta: z.number().int() })),
      reviewReason: z.string().nullable(),
    })
    .parse(data);
  return {
    observationId: result.observationId,
    mode: result.reviewReason
      ? ('review' as const)
      : result.effects.some((e) => e.delta !== 0)
        ? ('live' as const)
        : ('shadow' as const),
    reason: result.reviewReason,
  };
}
