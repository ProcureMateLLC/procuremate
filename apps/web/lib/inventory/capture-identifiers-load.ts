import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';

import { logger } from '@/lib/logger';
import { canonicalCodes } from '@/lib/vision/normalize';

import { planIdentifierCaptures } from './capture-identifiers';

/**
 * Silent barcode capture (PM-418) — the IO half.
 *
 * Applies a `planIdentifierCaptures` plan through the caller's org-scoped
 * client. Writes go through the `upsert_item_identifier` RPC — the one
 * authenticated write seam the identifiers table has (direct table writes are
 * revoked; the RPC is security-definer, gated on the `inventory.adjust`
 * capability every role holds). No service-role anywhere.
 *
 * Fire-and-forget by contract: these functions NEVER throw. A failed capture
 * is a missed optimization logged at warn, never a failed scan. That also
 * makes them safe under the handheld's replay queue — the plan is computed
 * against what is already stored, so a replayed commit re-plans to zero
 * inserts, and the table's unique index backstops the race window.
 */

type IdentifierClient = Pick<SupabaseClient<Database>, 'from' | 'rpc'>;

/**
 * Attach the codes read in one scan to the canonical item it resolved to.
 * Append-only; a code already stored (for us or anyone) is never rewritten.
 */
export async function captureScanIdentifiers(
  supabase: IdentifierClient,
  input: Readonly<{ canonicalItemId: string; codes: readonly string[] }>,
): Promise<void> {
  try {
    const codes = canonicalCodes([...input.codes]);
    if (codes.length === 0) return;

    // Every visible same-value row, any type: RLS scopes this to global rows
    // plus this org's, which is exactly the space our (global, org-null) insert
    // could collide with — and the space the catalog reader matches against.
    const { data, error } = await supabase
      .from('item_identifiers')
      .select('canonical_item_id, identifier_value')
      .in('identifier_value', codes);
    if (error) {
      logger.warn('identifier capture: existing-code read failed', { error: error.message });
      return;
    }

    const plan = planIdentifierCaptures({
      canonicalItemId: input.canonicalItemId,
      codes,
      stored: data ?? [],
    });

    for (const conflict of plan.conflicts) {
      // A code two products claim is worse than none — skip it, say so in the
      // server log (never in the UI), and leave the stored mapping alone.
      logger.warn('identifier capture: code already belongs to another item, skipped', {
        canonical_item_id: input.canonicalItemId,
        existing_canonical_item_id: conflict.existingCanonicalItemId,
      });
    }

    for (const insert of plan.inserts) {
      const { error: rpcError } = await supabase.rpc('upsert_item_identifier', {
        p_canonical_item: input.canonicalItemId,
        p_identifier_type: insert.identifierType,
        p_raw_value: insert.value,
        p_source: 'scan',
      });
      if (rpcError) {
        logger.warn('identifier capture: insert failed', {
          canonical_item_id: input.canonicalItemId,
          identifier_type: insert.identifierType,
          error: rpcError.message,
        });
      }
    }
  } catch (error) {
    logger.warn('identifier capture failed', { error });
  }
}

/**
 * Capture for a committed shelf count: resolves each line's inventory item to
 * its canonical product, then captures that line's codes against it. Lines
 * without codes or without a canonical (a room-only row has no product key to
 * attach identity to) are skipped. Never throws.
 */
export async function captureScanCommitIdentifiers(
  supabase: IdentifierClient,
  lines: readonly Readonly<{ inventory_item_id: string; codes?: readonly string[] }>[],
): Promise<void> {
  try {
    const withCodes = lines.filter((line) => (line.codes?.length ?? 0) > 0);
    if (withCodes.length === 0) return;

    const { data, error } = await supabase
      .from('inventory_items')
      .select('id, canonical_item_id')
      .in(
        'id',
        withCodes.map((line) => line.inventory_item_id),
      );
    if (error) {
      logger.warn('identifier capture: item lookup failed', { error: error.message });
      return;
    }

    const canonicalByItem = new Map(
      (data ?? []).map((row) => [row.id, row.canonical_item_id] as const),
    );
    for (const line of withCodes) {
      const canonicalItemId = canonicalByItem.get(line.inventory_item_id);
      if (canonicalItemId == null) continue;
      await captureScanIdentifiers(supabase, {
        canonicalItemId,
        codes: line.codes ?? [],
      });
    }
  } catch (error) {
    logger.warn('identifier capture failed', { error });
  }
}
