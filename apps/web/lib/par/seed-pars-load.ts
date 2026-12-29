/**
 * IO shell for PM-432 target seeding. Reads the organization's par-engine
 * inputs (facility type via vertical_subtype + daily_volume, persisted by
 * onboarding), the stocked item rows, runs the pure planner, and applies the
 * writes through the org-guarded update_inventory_metadata RPC with
 * provenance 'recommended'. Reads and RPC calls only — RLS and the RPC's
 * capability gate stay in charge.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { FACILITY_TYPES } from '@/lib/onboarding/facility-types';
import { parConfigFor } from './coefficients';
import { recommendOrgPars } from './org-pars';
import { planParSeeding, type SeedableItemRow } from './seed-pars';

/** One planned write, joined back to what the operator can recognize — so the
 * review UI can show exactly what we picked before anything is written. */
export interface ParSeedReviewLine {
  /** inventory_items.id — the row the write targets. */
  itemRowId: string;
  productName: string;
  roomName: string | null;
  currentQuantity: number;
  currentReorderPoint: number | null;
  proposedReorderPoint: number;
}

export interface ParSeedSummary {
  /** True when the org has no daily_volume — ask for that one number first. */
  needsVolume: boolean;
  /** The facility type's one-number question ("How many residents…?"). */
  activityPrompt: string;
  /** Rows written (0 on a dry run — see `planned`). */
  applied: number;
  /** Rows the plan would write. */
  planned: number;
  skippedOperatorRows: number;
  unmatchedLines: string[];
  unmatchedItems: number;
  /** Dry run only: one reviewable line per planned write (empty on apply). */
  lines: ParSeedReviewLine[];
}

/** The org's facility-type config id, recovered from the stored subtype label. */
export function facilityTypeIdFor(subtypeLabel: string | null, vertical: string | null): string {
  const byLabel = FACILITY_TYPES.find((t) => t.label === subtypeLabel);
  if (byLabel) return byLabel.id;
  // Older orgs stored no subtype; map the platform vertical to its closest
  // config so seeding still tailors rather than falling flat to generic.
  if (vertical === 'nursing_home') return 'nursing_home_ltc';
  return 'other';
}

export async function seedRecommendedPars(
  sb: SupabaseClient<Database>,
  orgId: string,
  opts: { dryRun?: boolean } = {},
): Promise<ParSeedSummary> {
  const { data: org, error: orgErr } = await sb
    .from('organizations')
    .select('vertical, vertical_subtype, daily_volume')
    .eq('id', orgId)
    .maybeSingle();
  if (orgErr) throw new Error(orgErr.message);
  const facilityTypeId = facilityTypeIdFor(org?.vertical_subtype ?? null, org?.vertical ?? null);
  const activityPrompt = (parConfigFor(facilityTypeId) ?? parConfigFor('other')!).activityPrompt;
  const dailyVolume = org?.daily_volume ?? null;
  if (dailyVolume == null || dailyVolume <= 0) {
    return {
      needsVolume: true,
      activityPrompt,
      applied: 0,
      planned: 0,
      skippedOperatorRows: 0,
      unmatchedLines: [],
      unmatchedItems: 0,
      lines: [],
    };
  }

  const lines = recommendOrgPars({ facilityTypeId, dailyActivity: dailyVolume });

  const { data: rows, error: itemsErr } = await sb
    .from('inventory_items')
    .select(
      'id, display_name, canonical_item_id, room_id, quantity_on_hand, reorder_point, reorder_point_source',
    )
    .eq('organization_id', orgId)
    .is('removed_at', null);
  if (itemsErr) throw new Error(itemsErr.message);

  const items: SeedableItemRow[] = (rows ?? []).map((r) => ({
    id: r.id,
    displayName: r.display_name,
    canonicalItemId: r.canonical_item_id,
    roomId: r.room_id,
    quantityOnHand: Number(r.quantity_on_hand ?? 0),
    reorderPoint: r.reorder_point,
    reorderPointSource: (r.reorder_point_source ?? null) as SeedableItemRow['reorderPointSource'],
  }));

  const plan = planParSeeding({ lines, items });

  // Dry run = the review UI's preview: join each planned write back to the
  // item row it targets plus the room's name, so the operator sees "what ·
  // where · now · proposed" instead of raw ids. Derived from the rows already
  // fetched — the pure planner stays untouched.
  let reviewLines: ParSeedReviewLine[] = [];
  if (opts.dryRun && plan.writes.length > 0) {
    const { data: roomRows, error: roomsErr } = await sb
      .from('rooms')
      .select('id, name')
      .eq('organization_id', orgId);
    if (roomsErr) throw new Error(roomsErr.message);
    const roomNames = new Map((roomRows ?? []).map((r) => [r.id, r.name] as const));
    const itemById = new Map(items.map((i) => [i.id, i] as const));
    reviewLines = plan.writes.flatMap((write) => {
      const item = itemById.get(write.itemRowId);
      if (!item) return [];
      return [
        {
          itemRowId: write.itemRowId,
          productName: item.displayName,
          roomName: item.roomId ? (roomNames.get(item.roomId) ?? null) : null,
          currentQuantity: item.quantityOnHand,
          currentReorderPoint: item.reorderPoint,
          proposedReorderPoint: write.reorderPoint,
        },
      ];
    });
  }

  let applied = 0;
  if (!opts.dryRun) {
    for (const write of plan.writes) {
      const { error } = await sb.rpc('update_inventory_metadata', {
        p_item: write.itemRowId,
        p_reorder_point: write.reorderPoint,
        p_reorder_source: 'recommended',
      });
      if (error) throw new Error(error.message);
      applied += 1;
    }
  }

  return {
    needsVolume: false,
    activityPrompt,
    applied,
    planned: plan.writes.length,
    skippedOperatorRows: plan.skippedOperatorRows,
    unmatchedLines: plan.unmatchedLines,
    unmatchedItems: plan.unmatchedItems,
    lines: reviewLines,
  };
}
