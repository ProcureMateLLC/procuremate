import type { MobileScanCommitReceipt } from '@procuremate/shared-types';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

const INT4_MAX = 2_147_483_647;

// A shelf photo yields a handful of products; the vision reader already caps its
// fan-out at 40. Bounding the commit too keeps one runaway payload from holding
// row locks across an unbounded number of items.
const MAX_LINES = 100;

export const scanCommitBodySchema = z
  .object({
    room_id: z.string().uuid(),
    lines: z
      .array(
        z
          .object({
            inventory_item_id: z.string().uuid(),
            // Zero is a real count — the shelf is empty. Negative never is.
            counted_quantity: z.number().int().nonnegative().max(INT4_MAX),
            // Codes the analysis read off this line's label (PM-418). Optional
            // and inert to the count: they feed the silent identifier capture
            // AFTER the commit and are stripped before the RPC sees the lines.
            // `.catch(undefined)` makes malformed codes drop rather than 422 —
            // a bad code must never fail the count it rides on.
            codes: z.array(z.string().trim().min(1).max(64)).max(24).optional().catch(undefined),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_LINES)
      // One line per row: two lines naming the same item are contradictory
      // instructions, and the RPC would apply whichever it saw last.
      .refine(
        (lines) => new Set(lines.map((line) => line.inventory_item_id)).size === lines.length,
        { message: 'Each item may only be counted once' },
      ),
  })
  .strict();

export type ScanCommitBody = z.infer<typeof scanCommitBodySchema>;

type CommitClient = Pick<SupabaseClient<Database>, 'rpc'>;

export class ScanCommitError extends Error {
  override readonly name = 'ScanCommitError';
}

/**
 * Commits a human-confirmed shelf count through the single `commit_scan_count`
 * seam.
 *
 * Everything that makes this safe lives in the RPC, deliberately: tenancy, the
 * `inventory.adjust` capability, the room membership of every line, whole-number
 * enforcement, replay on a spent request id, and the all-or-nothing transaction.
 * Re-checking any of it here would be a second opinion that could drift from the
 * one the database actually enforces.
 */
export async function commitScanCount(
  client: CommitClient,
  input: Readonly<{
    roomId: string;
    lines: ScanCommitBody['lines'];
    requestId: string;
  }>,
): Promise<MobileScanCommitReceipt> {
  const { data, error } = await client.rpc('commit_scan_count', {
    p_room: input.roomId,
    p_request_id: input.requestId,
    // The RPC's contract is exactly (item, count) per line; the optional codes
    // are the identifier capture's business, not the count's.
    p_lines: input.lines.map(({ inventory_item_id, counted_quantity }) => ({
      inventory_item_id,
      counted_quantity,
    })),
  });
  if (error) throw new ScanCommitError(error.message);

  const result = (data ?? {}) as {
    commit_id?: string;
    room_id?: string;
    line_count?: number;
    applied?: MobileScanCommitReceipt['applied'];
    replayed?: boolean;
  };
  return {
    // A replayed receipt is stored before the commit id is known, so it carries
    // no commit_id. That is a faithful "already done", not a missing field.
    commit_id: result.commit_id ?? null,
    room_id: result.room_id ?? input.roomId,
    line_count: result.line_count ?? input.lines.length,
    applied: result.applied ?? [],
    replayed: result.replayed ?? false,
  };
}
