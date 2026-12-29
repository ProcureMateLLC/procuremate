/**
 * Merging one duplicate product into another — the one seam behind
 * POST /api/inventory/merge and Argus's merge-duplicate-items action.
 *
 * The asymmetry this module exists to hold in one place: callers pick two
 * STOCK ROWS (a product in a room), but `merge_inventory_skus` merges the two
 * PRODUCTS those rows belong to, org-wide. `resolveMergePair` is the
 * translation — row ids in, canonical ids out — and it is also what a caller
 * uses to describe the merge before committing to it, so the description and
 * the write can never disagree about which products are involved.
 *
 * The RPC carries its own gate (`inventory.merge_skus`, owner/manager) and
 * raises the `forbidden:` / `invalid:` prefixed refusals our routes translate;
 * those pass through untouched. The pair refusals are this module's, and are
 * the sentences the merge dialog has always shown.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SessionContext } from '@/lib/auth/session';
import { audit } from '@/lib/audit/log';
import { validateMergePair } from './merge-pair';
import { mergeInventorySkus, type MergeSkusSummary } from './writes';

type Sb = Pick<SupabaseClient<Database>, 'from' | 'rpc'>;

/** The sentence a row the read didn't return gets — the one pair refusal that is a missing thing rather than a bad pick. */
const ITEM_NOT_FOUND = 'Item not found.';

/**
 * A pair that cannot be merged, carrying the sentence the 422 has always shown.
 * `notFound` separates "that row isn't here" (re-ground and try again) from the
 * three refusals about the pick itself, which the HTTP route does not need —
 * all four are a 422 — but a chat receipt does, to say what to do next.
 */
export class MergeCommandError extends Error {
  override readonly name = 'MergeCommandError';
  constructor(
    message: string,
    readonly notFound: boolean,
  ) {
    super(message);
  }
}

/**
 * The pair read itself failed — a fault, not a refusal. It carries the raw
 * PostgREST error so the route can hand THAT to `failInternal`: a PostgREST
 * error is a plain object, and wrapping it in an `Error` costs Sentry the
 * pg code it groups on (PM-510).
 */
export class MergePairLoadError extends Error {
  override readonly name = 'MergePairLoadError';
  constructor(
    message: string,
    readonly pgError: unknown,
  ) {
    super(message);
  }
}

export interface MergePairIds {
  loserItemId: string;
  survivorItemId: string;
}

/** One of the two picked stock rows, as it was at the moment of the read. */
export interface MergePairRow {
  id: string;
  canonicalItemId: string;
  displayName: string;
}

export interface ResolvedMergePair {
  loser: MergePairRow;
  survivor: MergePairRow;
  /** The product ids the engine actually merges. */
  loserCanonicalId: string;
  survivorCanonicalId: string;
}

export interface MergeCommandResult {
  summary: MergeSkusSummary;
  /** The rows as they read immediately before the merge — the loser is gone afterwards. */
  loser: MergePairRow;
  survivor: MergePairRow;
}

/**
 * Read the two picked rows and derive the products to merge. RLS scopes the
 * read, so a row from another org simply doesn't come back and lands in the
 * same refusal as a deleted one. Read-only — a caller staging a confirmation
 * card runs this and writes nothing.
 */
export async function resolveMergePair(sb: Sb, ids: MergePairIds): Promise<ResolvedMergePair> {
  const { data, error } = await sb
    .from('inventory_items')
    .select('id, canonical_item_id, display_name')
    .in('id', [ids.loserItemId, ids.survivorItemId])
    .is('removed_at', null);
  if (error) throw new MergePairLoadError(error.message, error);

  const byId = new Map((data ?? []).map((r) => [r.id, r]));
  const loser = byId.get(ids.loserItemId) ?? null;
  const survivor = byId.get(ids.survivorItemId) ?? null;
  const pair = validateMergePair(
    loser && { id: loser.id, canonicalItemId: loser.canonical_item_id },
    survivor && { id: survivor.id, canonicalItemId: survivor.canonical_item_id },
  );
  if (!pair.ok) throw new MergeCommandError(pair.reason, pair.reason === ITEM_NOT_FOUND);

  // validateMergePair returning ok is what proves both rows are here with a
  // canonical each; the non-null assertions below say only that.
  return {
    loser: {
      id: loser!.id,
      canonicalItemId: pair.loserCanonicalId,
      displayName: loser!.display_name,
    },
    survivor: {
      id: survivor!.id,
      canonicalItemId: pair.survivorCanonicalId,
      displayName: survivor!.display_name,
    },
    loserCanonicalId: pair.loserCanonicalId,
    survivorCanonicalId: pair.survivorCanonicalId,
  };
}

/**
 * Merge the loser row's product into the survivor row's, everywhere in the org.
 * Destructive and irreversible: every live row of the loser product is combined
 * into or repointed at the survivor, and its history, prices, recommendations
 * and identifiers move with it.
 */
export async function mergeDuplicateProducts(
  sb: Sb,
  session: SessionContext,
  ids: MergePairIds,
): Promise<MergeCommandResult> {
  const pair = await resolveMergePair(sb, ids);
  const summary = await mergeInventorySkus(sb, {
    loserCanonicalId: pair.loserCanonicalId,
    survivorCanonicalId: pair.survivorCanonicalId,
  });
  // No dedicated audit_action_t enum value exists for a SKU merge; reuse
  // 'bulk_inventory_action' (the catch-all for inventory-wide mutations) with
  // a metadata.action discriminator, same as the bulk route's delete/set_*
  // branches — adding a new DB enum value is out of scope here.
  await audit(session, 'bulk_inventory_action', {
    target_type: 'inventory_items',
    target_id: ids.survivorItemId,
    metadata: {
      action: 'merge_skus',
      loser_item_id: ids.loserItemId,
      survivor_item_id: ids.survivorItemId,
      loser_canonical_id: pair.loserCanonicalId,
      survivor_canonical_id: pair.survivorCanonicalId,
      ...summary,
    },
  });
  return { summary, loser: pair.loser, survivor: pair.survivor };
}
