/**
 * Verdict layer — sweep orchestration (spec 04 §4, §9 Phase A).
 *
 * For each active recommendation: compute the price context (pure math from
 * vendor_prices history), resolve the verdict (pure rule table), render the
 * reason (cheap model call, cached), and persist via the service-role
 * engine_set_verdict RPC. Recommendations RLS blocks direct writes, so the
 * write seam is the RPC — mirroring the rest of the engine.
 *
 * The data-mapping core (buildVerdictPlan) is pure; only the
 * load + persist edges touch Supabase / Claude.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, PriceContext, SubstituteTier, Verdict } from '@procuremate/shared-types';
import { getEnv } from '@/lib/env';
import { logger } from '@/lib/logger';
import { computePriceContext, type PriceContextConfig, type PricePoint } from './price-context';
import { defaultSubstituteTier, resolveVerdict, type VerdictInput } from './verdict';
import { generateVerdictReason, type VerdictReasonInput } from './verdict-reason';
import { readingItemIds } from '@/lib/inventory/pending-inference';

type ServiceClient = SupabaseClient<Database>;

const WINDOW_DAYS = 90;

export interface VerdictSweepResult {
  evaluated: number;
  written: number;
  reasonsGenerated: number;
}

/** A live/historical price row mapped to landed unit cost + vendor lead time. */
interface VerdictPriceRow extends PricePoint {
  isCurrent: boolean;
  leadDays: number | null;
}

interface RecForVerdict {
  id: string;
  inventoryItemId: string;
  kind: 'exact_match' | 'equivalent' | 'pack_size';
  estAnnualSavings: number | null;
  daysUntilStockout: number | null;
  itemName: string;
  suggestedVendor: string | null;
  /** Currently stored values — used to skip re-rendering an unchanged reason. */
  storedVerdict: Verdict | null;
  storedReason: string | null;
  storedPriceLabel: PriceContext['label'] | null;
}

interface ItemForVerdict {
  urgencyFrozen: boolean;
  quantityOnHand: number;
  reorderPoint: number | null;
}

interface VerdictPlanEntry {
  recId: string;
  verdict: Verdict;
  substituteTier: SubstituteTier | null;
  priceContext: PriceContext | null;
  isOpportunistic: boolean;
  reasonInput: VerdictReasonInput;
  /** True when the reason must be (re)rendered; false reuses the stored one. */
  needsReason: boolean;
  reusableReason: string | null;
}

/**
 * Pure mapping from loaded engine state to a per-rec verdict plan. No I/O — this
 * is the heart of the sweep.
 */
function buildVerdictPlan(args: {
  recs: RecForVerdict[];
  itemsById: Map<string, ItemForVerdict>;
  visionFlaggedItemIds: Set<string>;
  pricesByItem: Map<string, VerdictPriceRow[]>;
  config: PriceContextConfig;
  safetyBufferDays: number;
  opportunisticEnabled: boolean;
}): VerdictPlanEntry[] {
  const plan: VerdictPlanEntry[] = [];

  for (const rec of args.recs) {
    const item = args.itemsById.get(rec.inventoryItemId);
    const priceRows = args.pricesByItem.get(rec.inventoryItemId) ?? [];

    const liveRows = priceRows.filter((p) => p.isCurrent);
    const liveLanded = liveRows.map((p) => p.unitLandedCost).filter((v) => v > 0);
    const currentLanded = liveLanded.length > 0 ? Math.min(...liveLanded) : null;
    // Everything except the single cheapest live offer is a "peer" for spread.
    const otherLiveOffers = currentLanded != null ? removeOnce(liveLanded, currentLanded) : [];

    const priceContext = computePriceContext(
      { history: priceRows, currentLanded, otherLiveOffers },
      args.config,
    );

    const fastestVendorLeadDays =
      liveRows.length > 0
        ? minOrNull(liveRows.map((p) => p.leadDays).filter((v): v is number => v != null))
        : null;

    const substituteTier = defaultSubstituteTier(rec.kind);

    const verdictInput: VerdictInput = {
      conflictFrozen: item?.urgencyFrozen ?? false,
      hasUnresolvedVisionFlag: args.visionFlaggedItemIds.has(rec.inventoryItemId),
      hasValidPricing: currentLanded != null,
      daysUntilStockout: rec.daysUntilStockout,
      fastestVendorLeadDays,
      safetyBufferDays: args.safetyBufferDays,
      kind: rec.kind,
      substituteTier,
      estAnnualSavings: rec.estAnnualSavings,
      atOrBelowThreshold: item?.reorderPoint != null && item.quantityOnHand <= item.reorderPoint,
      priceLabel: priceContext?.label ?? null,
      opportunisticEnabled: args.opportunisticEnabled,
    };

    const resolved = resolveVerdict(verdictInput);

    const reasonInput: VerdictReasonInput = {
      verdict: resolved.verdict,
      rule: resolved.rule,
      itemName: rec.itemName,
      daysUntilStockout: rec.daysUntilStockout,
      fastestVendorLeadDays,
      estAnnualSavings: rec.estAnnualSavings,
      priceContext,
      suggestedVendor: rec.suggestedVendor,
    };

    // Reuse the cached reason only when verdict AND price label are unchanged and
    // a reason already exists — otherwise re-render (spec: recompose on material change).
    const labelUnchanged = (priceContext?.label ?? null) === rec.storedPriceLabel;
    const verdictUnchanged = resolved.verdict === rec.storedVerdict;
    const canReuse = verdictUnchanged && labelUnchanged && !!rec.storedReason;

    plan.push({
      recId: rec.id,
      verdict: resolved.verdict,
      substituteTier: resolved.substituteTier,
      priceContext,
      isOpportunistic: resolved.isOpportunistic,
      reasonInput,
      needsReason: !canReuse,
      reusableReason: canReuse ? rec.storedReason : null,
    });
  }

  return plan;
}

function removeOnce(values: number[], target: number): number[] {
  const out = [...values];
  const i = out.indexOf(target);
  if (i >= 0) out.splice(i, 1);
  return out;
}

function minOrNull(values: number[]): number | null {
  return values.length > 0 ? Math.min(...values) : null;
}

/** Resolve the price-context config from env (org-setting overrides could layer
 *  on later; env defaults match spec §10). */
function loadConfig(): { config: PriceContextConfig; safetyBufferDays: number } {
  const env = getEnv();
  return {
    config: {
      goodThreshold: env.VERDICT_GOOD_THRESHOLD,
      badThreshold: env.VERDICT_BAD_THRESHOLD,
      minSamples: env.VERDICT_MIN_SAMPLES,
    },
    safetyBufferDays: env.VERDICT_SAFETY_BUFFER_DAYS,
  };
}

/**
 * Run the verdict sweep for one org: load active recs + the engine state each
 * verdict depends on, build the plan, render any changed reasons, and persist.
 * Best-effort per rec — one failure never aborts the sweep.
 */
export async function runVerdictSweep(
  sb: ServiceClient,
  orgId: string,
): Promise<VerdictSweepResult> {
  const result: VerdictSweepResult = { evaluated: 0, written: 0, reasonsGenerated: 0 };

  const { data: recRows, error: recErr } = await sb
    .from('recommendations')
    .select(
      'id, inventory_item_id, kind, est_annual_savings, days_until_stockout, verdict, verdict_reason, price_context, ' +
        'inventory_items(display_name, quantity_on_hand, reorder_point, urgency_frozen), ' +
        'suggested_vendor:vendors!recommendations_suggested_vendor_id_fkey(name)',
    )
    .eq('organization_id', orgId)
    .eq('status', 'active');
  if (recErr) throw new Error(recErr.message);
  if (!recRows || recRows.length === 0) return result;

  interface RawRec {
    id: string;
    inventory_item_id: string;
    kind: 'exact_match' | 'equivalent' | 'pack_size';
    est_annual_savings: number | null;
    days_until_stockout: number | null;
    verdict: Verdict | null;
    verdict_reason: string | null;
    price_context: PriceContext | null;
    inventory_items: {
      display_name: string | null;
      quantity_on_hand: number | null;
      reorder_point: number | null;
      urgency_frozen: boolean | null;
    } | null;
    suggested_vendor: { name: string } | null;
  }
  const raw = recRows as unknown as RawRec[];
  const itemIds = [...new Set(raw.map((r) => r.inventory_item_id))];

  const itemsById = new Map<string, ItemForVerdict>();
  const recs: RecForVerdict[] = raw.map((r) => {
    const it = r.inventory_items;
    itemsById.set(r.inventory_item_id, {
      urgencyFrozen: it?.urgency_frozen ?? false,
      quantityOnHand: it?.quantity_on_hand ?? 0,
      reorderPoint: it?.reorder_point ?? null,
    });
    return {
      id: r.id,
      inventoryItemId: r.inventory_item_id,
      kind: r.kind,
      estAnnualSavings: r.est_annual_savings,
      daysUntilStockout: r.days_until_stockout,
      itemName: it?.display_name ?? 'item',
      suggestedVendor: r.suggested_vendor?.name ?? null,
      storedVerdict: r.verdict,
      storedReason: r.verdict_reason,
      storedPriceLabel: r.price_context?.label ?? null,
    };
  });

  const [visionFlaggedItemIds, pricesByItem] = await Promise.all([
    loadVisionFlaggedItems(sb, orgId),
    loadPricesByItem(sb, orgId, itemIds),
  ]);

  const { config, safetyBufferDays } = loadConfig();
  const opportunisticEnabled = getEnv().OPPORTUNISTIC_BUY_ENABLED === 'true';

  const plan = buildVerdictPlan({
    recs,
    itemsById,
    visionFlaggedItemIds,
    pricesByItem,
    config,
    safetyBufferDays,
    opportunisticEnabled,
  });

  for (const entry of plan) {
    result.evaluated++;
    try {
      let reason = entry.reusableReason;
      if (entry.needsReason) {
        reason = await generateVerdictReason(entry.reasonInput, { orgId, sb });
        result.reasonsGenerated++;
      }
      const { error } = await sb.rpc('engine_set_verdict', {
        p_org: orgId,
        p_rec: entry.recId,
        p_verdict: entry.verdict,
        p_substitute_tier: entry.substituteTier,
        p_price_context: entry.priceContext ?? null,
        p_verdict_reason: reason ?? '',
      } as never);
      if (error) {
        logger.warn('engine_set_verdict failed', { recId: entry.recId, error: error.message });
        continue;
      }
      result.written++;
    } catch (err) {
      logger.warn('verdict sweep entry failed', {
        recId: entry.recId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}

/**
 * Item ids with a camera reading still waiting for a person (`inference_results`
 * in `needs_review`): its count may be about to change, so the verdict holds.
 * The item a reading is about is `readingItemIds`, the rule Review uses. This
 * read `camera_events` before, which nothing has written since the browser
 * webcam was retired, so a waiting reading never held a buy.
 */
async function loadVisionFlaggedItems(sb: ServiceClient, orgId: string): Promise<Set<string>> {
  const { data } = await sb
    .from('inference_results')
    .select('summary, pending_deltas')
    .eq('organization_id', orgId)
    .eq('status', 'needs_review');
  const flagged = new Set<string>();
  for (const row of data ?? []) {
    for (const id of readingItemIds(row)) flagged.add(id);
  }
  return flagged;
}

/** Trailing-90-day price rows per item, mapped to landed unit cost + lead time. */
async function loadPricesByItem(
  sb: ServiceClient,
  orgId: string,
  itemIds: string[],
): Promise<Map<string, VerdictPriceRow[]>> {
  const byItem = new Map<string, VerdictPriceRow[]>();
  if (itemIds.length === 0) return byItem;

  const since = new Date(Date.now() - WINDOW_DAYS * 86400 * 1000).toISOString();
  const { data } = await sb
    .from('vendor_prices')
    .select(
      'inventory_item_id, unit_price, shipping, pack_size, source, quoted_at, is_current, vendors(default_lead_days)',
    )
    .eq('organization_id', orgId)
    .in('inventory_item_id', itemIds)
    .is('comparison_evidence', null)
    .gte('quoted_at', since);

  for (const p of data ?? []) {
    const iid = (p as { inventory_item_id: string | null }).inventory_item_id;
    if (!iid) continue;
    const row = p as {
      unit_price: number;
      shipping: number;
      pack_size: number;
      source: string | null;
      quoted_at: string;
      is_current: boolean;
      vendors: { default_lead_days: number } | { default_lead_days: number }[] | null;
    };
    const pack = Math.max(row.pack_size ?? 1, 1);
    const vendor = Array.isArray(row.vendors) ? row.vendors[0] : row.vendors;
    const list = byItem.get(iid) ?? [];
    list.push({
      unitLandedCost: (row.unit_price ?? 0) + (row.shipping ?? 0) / pack,
      packSize: pack,
      source: row.source,
      observedAt: row.quoted_at,
      isCurrent: row.is_current,
      leadDays: vendor?.default_lead_days ?? null,
    });
    byItem.set(iid, list);
  }
  return byItem;
}
