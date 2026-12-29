/**
 * Buy Agent v0 — orchestration. Selects which inventory items to research
 * (eligibility + priority + cap) and runs research → savings decision → write
 * through the service-role engine_upsert_savings_rec RPC.
 *
 * researchSavingsForItems is the writer seam the chat confirm path uses. It is
 * NOT the only one — runResearchSweep also calls engine_upsert_savings_rec
 * directly (both the exact-match and equivalent-product branches), as does
 * lib/buy-agent/opportunistic.ts. Every one of them has the same requirement
 * below; an earlier version of this header said "single", which was wrong.
 *
 * Callers MUST hand it a service-role client: the RPC is
 * granted to service_role only, and this function records a failed write as a
 * `skipped` entry rather than throwing, so an RLS-client caller silently
 * researches (spending real API budget) and persists nothing.
 * Savings engine entry point.
 *.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { buildSavingsRec, ITEM_CAP, type ItemToResearch, type ResearchedOffer } from './compute';
import { pickBaselineUnitPrice, selectCoverage, type VendorUnitPrice } from './coverage';
import { researchOfferWithClaude, type ResearchFn } from './research';
import { computeBurnRate } from './burn-rate';
import { loadEligibleConsumption } from './consumption-load';
import { hasAiCredit } from '@/lib/ai-credit/gate';
import {
  computeUrgency,
  defaultLeadDays,
  proposeReorderThreshold,
  type UrgencyResult,
} from './urgency';
import {
  applyMode,
  buildSearchHint,
  type OptimizationMode,
  type ModeContext,
  type OrgVendor,
} from './modes';
import { researchEquivalentWithClaude } from './equivalent-research';
import { classifyVendors } from '@/lib/vendor-universe/classify';
import type { AiMeter } from '@/lib/ai-credit/record';
import type { Vertical } from '@procuremate/shared-types';
import { asUpstreamQuotaError, isUpstreamQuotaError } from '@/lib/api/upstream-quota';
import { mapWithConcurrency } from '@/lib/utils/map-with-concurrency';

type ServiceClient = SupabaseClient<Database>;

export interface ResearchRunResult {
  researched: number;
  created: number;
  skipped: { item: string; reason: string }[];
}

const BURN_WINDOW_DAYS = 60;

/** Default per-sweep research concurrency (overridable via BUY_RESEARCH_CONCURRENCY). */
const DEFAULT_RESEARCH_CONCURRENCY = 4;

/** Items researched in parallel per sweep. Within one item the Tavily calls stay
 * sequential, so peak in-flight Tavily requests ≈ this limit; tavily.ts adds a
 * bounded 429 backoff-retry so concurrency doesn't reduce coverage. */
function researchConcurrency(): number {
  const raw = Number(process.env.BUY_RESEARCH_CONCURRENCY);
  if (!Number.isFinite(raw)) return DEFAULT_RESEARCH_CONCURRENCY;
  return Math.min(Math.max(Math.trunc(raw), 1), 16);
}

/** Never-researched items researched per sweep (bounds a huge first batch, not a skip). */
const UNCOVERED_BUDGET = 50;
/** Stale covered items refreshed per sweep. */
const REFRESH_CAP = ITEM_CAP;
/** Refresh a covered item's price only once it's older than this. */
const REFRESH_WINDOW_DAYS = 7;

/** Skip reason recorded when a sweep stops for lack of AI credit. Surfaced in
 *  the sweep result so a batch that shrinks mid-run is explained, not mysterious. */
const CREDIT_EXHAUSTED_REASON = 'ai credit exhausted';

/**
 * Cache a researched offer into vendor_prices WITHOUT a recommendation. Called
 * when research found a valid priced offer that didn't beat the baseline, so the
 * Buy board can still show "price found, no cheaper option yet" and the item page
 * can chart it. Best-effort — a cache failure never aborts the sweep.
 */
async function cacheOfferPrice(
  sb: ServiceClient,
  orgId: string,
  itemId: string,
  offer: {
    vendorName: string;
    vendorWebsite?: string | null;
    unitPrice: number;
    packSize?: number | null;
    shipping?: number | null;
    sourceUrl?: string | null;
  },
): Promise<void> {
  if (!offer.vendorName?.trim() || !(offer.unitPrice > 0)) return;
  try {
    await sb.rpc('engine_cache_vendor_price', {
      p_org: orgId,
      p_inventory_item: itemId,
      p_vendor_name: offer.vendorName.trim(),
      p_vendor_website: offer.vendorWebsite?.trim() ?? '',
      p_unit_price: offer.unitPrice,
      p_pack_size: Math.max(Math.trunc(offer.packSize ?? 1), 1),
      p_shipping: offer.shipping ?? 0,
      p_source: offer.sourceUrl ?? 'engine v1 cache',
    } as never);
  } catch {
    // best-effort cache; don't fail the sweep
  }
}

export interface UrgencySweepResult {
  updated: number;
  thresholdProposals: number;
  byItem: Map<string, UrgencyResult>;
}

/**
 * Stage 1: No-AI urgency sweep. Loads active inventory, computes burn rates
 * over the trailing 60 days, updates urgency for items with active recs,
 * and proposes reorder thresholds for items with burn rate but no reorder_point.
 */
export async function runUrgencySweep(
  sb: ServiceClient,
  orgId: string,
): Promise<UrgencySweepResult> {
  const result: UrgencySweepResult = { updated: 0, thresholdProposals: 0, byItem: new Map() };

  const { data: items, error: itemsErr } = await sb
    .from('inventory_items')
    .select('id, quantity_on_hand, category, primary_vendor, urgency_frozen, reorder_point')
    .eq('organization_id', orgId)
    .is('removed_at', null);
  if (itemsErr) throw new Error(itemsErr.message);
  if (!items || items.length === 0) return result;

  const since = new Date(Date.now() - BURN_WINDOW_DAYS * 86400 * 1000).toISOString();
  // The whole org's usage, paged past PostgREST's row cap, under the one
  // consumption definition (no moves between rooms, no undone takes).
  const changesByItem = await loadEligibleConsumption(sb, orgId, { since });

  const vendorNames = [
    ...new Set(
      items.map((it) => it.primary_vendor).filter((name): name is string => Boolean(name)),
    ),
  ];
  const leadDaysByVendor = new Map<string, number>();
  if (vendorNames.length > 0) {
    const { data: vendors } = await sb
      .from('vendors')
      .select('name, default_lead_days')
      .eq('organization_id', orgId)
      .in('name', vendorNames);
    for (const v of vendors ?? []) {
      leadDaysByVendor.set(v.name, v.default_lead_days);
    }
  }

  const { data: activeRecs } = await sb
    .from('recommendations')
    .select('inventory_item_id')
    .eq('organization_id', orgId)
    .eq('status', 'active');
  const itemsWithRec = new Set((activeRecs ?? []).map((r) => r.inventory_item_id));

  const { data: pendingProposals } = await sb
    .from('reorder_threshold_proposals')
    .select('inventory_item_id')
    .eq('organization_id', orgId)
    .eq('status', 'pending');
  const itemsWithPendingProposal = new Set(
    (pendingProposals ?? []).map((p) => p.inventory_item_id),
  );

  const urgencyUpdates: Promise<{ error: unknown }>[] = [];
  const thresholdCalls: Promise<{ error: unknown }>[] = [];

  for (const item of items) {
    const changes = changesByItem.get(item.id) ?? [];
    const burnRateResult = computeBurnRate(changes, BURN_WINDOW_DAYS);
    const leadDays = item.primary_vendor
      ? (leadDaysByVendor.get(item.primary_vendor) ?? defaultLeadDays(item.category))
      : defaultLeadDays(item.category);
    const urgency = computeUrgency(burnRateResult.unitsPerDay, item.quantity_on_hand, leadDays);

    result.byItem.set(item.id, { ...urgency, unitsPerDay: burnRateResult.unitsPerDay });

    if (itemsWithRec.has(item.id)) {
      urgencyUpdates.push(
        sb.rpc('engine_update_rec_urgency', {
          p_org: orgId,
          p_inventory_item: item.id,
          p_urgency: urgency.urgency,
          p_days_until_stockout: urgency.daysUntilStockout,
        } as never) as unknown as Promise<{ error: unknown }>,
      );
    }

    if (
      burnRateResult.unitsPerDay != null &&
      burnRateResult.unitsPerDay > 0 &&
      item.reorder_point == null &&
      !itemsWithPendingProposal.has(item.id)
    ) {
      const suggested = proposeReorderThreshold(burnRateResult.unitsPerDay, leadDays);
      thresholdCalls.push(
        sb.rpc('propose_reorder_threshold', {
          p_item: item.id,
          p_suggested: suggested,
          p_basis: { burnRatePerDay: burnRateResult.unitsPerDay, leadDays, source: 'engine v1' },
        } as never) as unknown as Promise<{ error: unknown }>,
      );
    }
  }

  await Promise.all([...urgencyUpdates, ...thresholdCalls]);
  result.updated = urgencyUpdates.length;
  result.thresholdProposals = thresholdCalls.length;

  return result;
}

export interface ResearchSweepOpts {
  onlyItemId?: string;
  forceAll?: boolean;
  modeOverride?: OptimizationMode;
  urgencyContext?: Map<string, UrgencyResult>;
  vertical?: Vertical;
  /** A user's edited search text (per-product search bar); used verbatim as the query. */
  queryOverride?: string;
  /**
   * Mid-sweep AI-credit check, consulted before each item. Defaults to the real
   * gate, so every caller of this sweep is metered without opting in.
   *
   * A sweep is the one place a single authorization can turn into dozens of
   * billable AI calls: callers that check credit once up front (the crons) let
   * an org one micro-dollar above zero spend a whole batch, and
   * POST /api/buy/research had no check at all. Injectable for tests.
   */
  hasCredit?: () => Promise<boolean>;
}

/**
 * Stage 2: Research sweep with mode-aware sorting and fallback to equivalent products.
 * Selects eligible items, loads org optimization mode, applies mode-aware sorting,
 * runs same-product research first, then falls back to equivalent research if no savings found.
 * Writes recs with urgency/kind/annual-savings populated from context.
 */
export async function runResearchSweep(
  sb: ServiceClient,
  orgId: string,
  opts: ResearchSweepOpts = {},
  /** Injected by tests with scripted offers; production leaves these unset so
   *  the real, metered researchers are used. */
  research?: ResearchFn,
  equivalentResearch?: (item: ItemToResearch, hint?: string) => Promise<ResearchedOffer | null>,
): Promise<ResearchRunResult> {
  const result: ResearchRunResult = { researched: 0, created: 0, skipped: [] };

  const items = await selectEligibleItems(sb, orgId, {
    onlyItemId: opts.onlyItemId,
    forceAll: opts.forceAll,
  });
  if (items.length === 0) {
    // Nothing to research, but spam cleanup should still happen (see below).
    await purgeNonRetailerArtifacts(sb, orgId);
    return result;
  }

  const { data: modeSetting } = await sb
    .from('org_settings')
    .select('value')
    .eq('organization_id', orgId)
    .eq('key', 'optimization.default_mode')
    .maybeSingle();
  const mode: OptimizationMode =
    opts.modeOverride ??
    (['smart', 'cheapest', 'consolidated'].includes(
      String((modeSetting as { value?: unknown } | null)?.value),
    )
      ? (String((modeSetting as { value: unknown }).value) as OptimizationMode)
      : 'smart');

  // Load org vendor network for mode-aware vendor constraint.
  const { data: vendorRows } = await sb
    .from('vendors')
    .select('name, website, tier')
    .eq('organization_id', orgId)
    .eq('in_universe', true);
  const orgVendors: OrgVendor[] = (vendorRows ?? []).map((v) => ({
    name: v.name,
    website: v.website ?? null,
    tier: v.tier ?? null,
  }));
  const searchHint = buildSearchHint(mode, orgVendors);

  const urgencyContext = opts.urgencyContext ?? new Map<string, UrgencyResult>();
  const modeCtx: ModeContext = {
    urgencyByItem: new Map([...urgencyContext.entries()].map(([k, v]) => [k, v.urgency])),
    existingVendorItemIds: new Set(
      items.filter((it) => it.currentUnitPrice != null).map((it) => it.id),
    ),
  };
  const sortedItems = applyMode(items, mode, modeCtx);

  // Bind the org's meter into the default researchers so every Claude call in
  // the sweep bills the right org. Test-injected overrides receive no hint
  // (they supply scripted offers) and make no API calls, so nothing to meter.
  const meter: AiMeter = { orgId, sb };
  const effectiveResearch: ResearchFn =
    research ?? ((item) => researchOfferWithClaude(item, meter, searchHint, opts.queryOverride));
  const effectiveEquivalent =
    equivalentResearch ?? ((item, hint) => researchEquivalentWithClaude(item, meter, hint));

  // Cache the runner-up candidates from a research pass as vendor prices so the
  // board/item page show a multi-vendor comparison. Best-effort, never throws.
  const cacheAlternates = async (itemId: string, offer: ResearchedOffer | null): Promise<void> => {
    for (const alt of offer?.alternates ?? []) {
      await cacheOfferPrice(sb, orgId, itemId, alt);
    }
  };

  const hasCredit = opts.hasCredit ?? (() => hasAiCredit(orgId, sb));
  let creditExhausted = false;
  // Items whose research came back with an answer (a price or "none found").
  // Items that threw or were skipped for credit do not count.
  let answered = 0;

  // One item's full research → decide → write flow. Ordinary failures are
  // captured so one bad item can't abort the sweep; exhausted quota is fatal.
  const processItem = async (itemToResearch: ItemToResearch): Promise<void> => {
    // Checked per item, not once per sweep: each item is several billable AI +
    // Tavily calls, so a single up-front check lets an org that is one
    // micro-dollar from zero spend the whole batch. Once exhausted we latch, so
    // the remaining items cost one boolean instead of a DB round-trip each.
    // Items already in flight under mapWithConcurrency still finish — the
    // overshoot is bounded by the concurrency limit rather than the batch size.
    if (creditExhausted) {
      result.skipped.push({ item: itemToResearch.displayName, reason: CREDIT_EXHAUSTED_REASON });
      return;
    }
    if (!(await hasCredit())) {
      creditExhausted = true;
      result.skipped.push({ item: itemToResearch.displayName, reason: CREDIT_EXHAUSTED_REASON });
      return;
    }

    result.researched++;
    try {
      const urgency = urgencyContext.get(itemToResearch.id);
      const offer = await effectiveResearch(itemToResearch);
      answered++;
      const built = buildSavingsRec(itemToResearch, offer, {
        urgency,
        burnRate: urgency?.unitsPerDay ?? null,
        kind: 'exact_match',
      });

      if (!built.skip) {
        const { data: recId, error } = (await sb.rpc('engine_upsert_savings_rec', {
          p_org: orgId,
          ...built.args,
          // pass NULL, not '' — '' fails the uuid bind for non-canonical items
          p_canonical_item: built.args.p_canonical_item as unknown as string,
          p_vendor_website: built.args.p_vendor_website ?? '',
          p_current_unit_price: built.args.p_current_unit_price ?? 0,
          p_est_annual_savings: built.args.p_est_annual_savings ?? 0,
          p_days_until_stockout: built.args.p_days_until_stockout ?? 0,
        })) as { data: string | null; error: { message: string } | null };
        if (error) {
          result.skipped.push({
            item: itemToResearch.displayName,
            reason: `write failed: ${error.message}`,
          });
          return;
        }
        if (recId && offer?.sourceUrl) {
          // eslint-disable-next-line no-restricted-syntax
          await sb.from('recommendations').update({ source_url: offer.sourceUrl }).eq('id', recId);
        }
        await cacheAlternates(itemToResearch.id, offer);
        result.created++;
        return;
      }

      // Exact match found no savings — cache its price anyway (so the item still
      // surfaces a "found price" on the board), then try equivalent research.
      if (offer) {
        await cacheOfferPrice(sb, orgId, itemToResearch.id, offer);
        await cacheAlternates(itemToResearch.id, offer);
      }

      const eqOffer = await effectiveEquivalent(itemToResearch, searchHint);
      const eqBuilt = buildSavingsRec(itemToResearch, eqOffer, {
        urgency,
        burnRate: urgency?.unitsPerDay ?? null,
        kind: 'equivalent',
      });
      if (eqBuilt.skip) {
        if (eqOffer) {
          await cacheOfferPrice(sb, orgId, itemToResearch.id, eqOffer);
          await cacheAlternates(itemToResearch.id, eqOffer);
        }
        result.skipped.push({ item: itemToResearch.displayName, reason: eqBuilt.reason });
        return;
      }

      const { data: eqRecId, error: eqErr } = (await sb.rpc('engine_upsert_savings_rec', {
        p_org: orgId,
        ...eqBuilt.args,
        // pass NULL, not '' — '' fails the uuid bind for non-canonical items
        p_canonical_item: eqBuilt.args.p_canonical_item as unknown as string,
        p_vendor_website: eqBuilt.args.p_vendor_website ?? '',
        p_current_unit_price: eqBuilt.args.p_current_unit_price ?? 0,
        p_est_annual_savings: eqBuilt.args.p_est_annual_savings ?? 0,
        p_days_until_stockout: eqBuilt.args.p_days_until_stockout ?? 0,
      })) as { data: string | null; error: { message: string } | null };
      if (eqErr) {
        result.skipped.push({
          item: itemToResearch.displayName,
          reason: `write failed: ${eqErr.message}`,
        });
        return;
      }
      if (eqRecId && eqOffer?.sourceUrl) {
        // eslint-disable-next-line no-restricted-syntax
        await sb
          .from('recommendations')
          .update({ source_url: eqOffer.sourceUrl })
          .eq('id', eqRecId);
      }
      await cacheAlternates(itemToResearch.id, eqOffer);
      result.created++;
    } catch (err) {
      if (isUpstreamQuotaError(err)) throw asUpstreamQuotaError(err);
      result.skipped.push({
        item: itemToResearch.displayName,
        reason: err instanceof Error ? err.message : 'research error',
      });
    }
  };

  // Bounded concurrency across items (sequential per item): a ~65-item sweep
  // collapses to ~⌈65/limit⌉ batches instead of strictly sequential wall-time.
  await mapWithConcurrency(sortedItems, researchConcurrency(), processItem);

  // Classify any untiered vendors for this org so the buy-page tier
  // filter buttons work. Runs on every sweep (safe — skips if none).
  if (opts.vertical) {
    await classifyNewVendors(sb, orgId, opts.vertical);
  }

  // Remove prices/recs from vendors the classifier judged not to be real
  // merchants (spam "storefront" pages on blogs/newsletters — see the FinOps
  // Weekly incident, 2026-06-09). Runs every sweep so a re-cached junk price
  // never outlives the scan that wrote it.
  await purgeNonRetailerArtifacts(sb, orgId);

  // Two stamps (PM-540). `buy.last_scanned_at` throttles the Buy page's 24 h
  // auto-scan, so every run with items to research moves it — even one in which
  // every item failed, or a failing search would re-run a full paid sweep on
  // every admin visit.
  // `buy.last_scan_answered_at` is what the "scanned" label reads, so it moves
  // only when research answered for at least one item (an answer with no price
  // counts): a run that answered nothing never claims prices were just checked.
  const stampedAt = new Date().toISOString();
  const keys = ['buy.last_scanned_at', ...(answered > 0 ? ['buy.last_scan_answered_at'] : [])];
  // eslint-disable-next-line no-restricted-syntax
  await sb.from('org_settings').upsert(
    keys.map((key) => ({
      organization_id: orgId,
      key,
      value: stampedAt,
      updated_at: stampedAt,
    })),
    { onConflict: 'organization_id,key' },
  );

  return result;
}

/**
 * Finds untiered vendors for this org (created by the buy agent RPC) and
 * batch-classifies them with a single Haiku call. Safe to run after every sweep.
 */
async function classifyNewVendors(
  sb: ServiceClient,
  orgId: string,
  vertical: Vertical,
): Promise<void> {
  const { data: untiered } = await sb
    .from('vendors')
    .select('id, name, website')
    .eq('organization_id', orgId)
    .is('tier', null);

  if (!untiered || untiered.length === 0) return;

  const vendorsToClassify = untiered.map((v) => ({
    name: v.name,
    website: v.website ?? null,
  }));

  try {
    const classifications = await classifyVendors(vendorsToClassify, vertical, { orgId, sb });
    const updates = untiered
      .map((v) => {
        const c = classifications.get(v.name.toLowerCase());
        if (!c) return null;
        return {
          id: v.id,
          tier: c.tier,
          verify_before_ordering: c.verify_before_ordering,
          is_retailer: c.is_retailer,
        };
      })
      .filter((u): u is NonNullable<typeof u> => u !== null);

    await Promise.all(
      updates.map((u) =>
        sb
          .from('vendors')
          // Cast: is_retailer was added in migration 0084; regenerate
          // database.types.ts (npm run db:types) to drop the cast.
          .update({
            tier: u.tier,
            verify_before_ordering: u.verify_before_ordering,
            is_retailer: u.is_retailer,
          } as never)
          .eq('id', u.id),
      ),
    );
  } catch {
    // Classification is best-effort — don't fail the sweep if it errors.
  }
}

/**
 * Delete cached vendor_prices and recommendations belonging to vendors flagged
 * is_retailer = false. The vendor row itself is kept as a tombstone: research
 * may re-cache a price for it mid-sweep, and this end-of-sweep pass removes it
 * again. Best-effort — a purge failure never aborts the sweep.
 */
async function purgeNonRetailerArtifacts(sb: ServiceClient, orgId: string): Promise<void> {
  try {
    // .filter() instead of .eq(): is_retailer (migration 0084) isn't in the
    // generated types yet; regenerate database.types.ts to switch back.
    const { data: flagged } = await sb
      .from('vendors')
      .select('id')
      .eq('organization_id', orgId)
      .filter('is_retailer', 'eq', false);
    const ids = (flagged ?? []).map((v) => v.id);
    if (ids.length === 0) return;

    // Recs first: they may reference the price rows being deleted.
    // eslint-disable-next-line no-restricted-syntax
    await sb
      .from('recommendations')
      .delete()
      .eq('organization_id', orgId)
      .in('suggested_vendor_id', ids);

    await sb.from('vendor_prices').delete().eq('organization_id', orgId).in('vendor_id', ids);
  } catch {
    // best-effort cleanup; don't fail the sweep
  }
}

/**
 * Build the per-item research set: active (non-removed) inventory enriched with
 * the org's current price and identifiers. When `onlyItemId` is given (per-item
 * Rescan) it forces that one item regardless of an existing rec; otherwise items
 * that already have an active rec are excluded (except stale ones, which are re-researched),
 * and items dismissed within the return window are excluded, then prioritized and capped.
 */
export async function selectEligibleItems(
  sb: ServiceClient,
  orgId: string,
  opts: { onlyItemId?: string; forceAll?: boolean } = {},
): Promise<ItemToResearch[]> {
  let q = sb
    .from('inventory_items')
    .select(
      'id, canonical_item_id, display_name, brand, category, quantity_on_hand, primary_vendor',
    )
    .eq('organization_id', orgId)
    .is('removed_at', null);
  if (opts.onlyItemId) q = q.eq('id', opts.onlyItemId);

  const { data: rows, error } = await q;
  if (error) throw new Error(error.message);
  let items = rows ?? [];
  if (items.length === 0) return [];

  if (!opts.onlyItemId) {
    if (!opts.forceAll) {
      // Exclude items with a fresh (non-stale) active rec; stale recs are re-researched.
      interface ActiveRecStaleRow {
        inventory_item_id: string;
        is_stale: boolean;
      }
      const { data: activeRecsRaw } = await sb
        .from('recommendations')
        .select('inventory_item_id, is_stale')
        .eq('organization_id', orgId)
        .eq('status', 'active');
      const activeRecs = (activeRecsRaw ?? []) as unknown as ActiveRecStaleRow[];
      const freshRecItems = new Set(
        activeRecs.filter((r) => !r.is_stale).map((r) => r.inventory_item_id),
      );
      items = items.filter((it) => !freshRecItems.has(it.id));
      if (items.length === 0) return [];
    }

    if (!opts.forceAll) {
      // Dismissed return window: load org setting (default 30 days).
      const { data: settingRow } = await sb
        .from('org_settings')
        .select('value')
        .eq('organization_id', orgId)
        .eq('key', 'recommendation.dismiss_resurface')
        .maybeSingle();
      const raw = (settingRow as { value?: unknown } | null)?.value;
      const dismissedReturnDays =
        typeof raw === 'number' ? raw : typeof raw === 'string' ? parseInt(raw, 10) || 30 : 30;

      const { data: dismissedRecs } = await sb
        .from('recommendations')
        .select('inventory_item_id, dismissed_at')
        .eq('organization_id', orgId)
        .eq('status', 'dismissed')
        .not('dismissed_at', 'is', null)
        .order('dismissed_at', { ascending: false });

      // Keep only the most recent dismissed rec per item.
      const latestDismissed = new Map<string, string>();
      for (const r of dismissedRecs ?? []) {
        if (!latestDismissed.has(r.inventory_item_id)) {
          latestDismissed.set(r.inventory_item_id, r.dismissed_at);
        }
      }

      const windowMs = dismissedReturnDays * 86400 * 1000;
      const dismissedWithinWindow = new Set<string>();
      for (const [itemId, dismissedAt] of latestDismissed) {
        if (Date.now() - new Date(dismissedAt).getTime() < windowMs) {
          dismissedWithinWindow.add(itemId);
        }
      }
      items = items.filter((it) => !dismissedWithinWindow.has(it.id));
      if (items.length === 0) return [];
    }
  }

  // Current prices for baseline + coverage. We need vendor name (to prefer the
  // primary vendor as baseline, §3.5) and quoted_at (staleness for refresh).
  const { data: prices } = await sb
    .from('vendor_prices')
    .select('inventory_item_id, unit_price, quoted_at, vendors(name)')
    .eq('organization_id', orgId)
    .eq('is_current', true);

  const pricesByItem = new Map<string, VendorUnitPrice[]>();
  const latestQuotedAtByItem = new Map<string, string>();
  for (const p of prices ?? []) {
    const iid = p.inventory_item_id;
    if (!iid) continue;
    const v = Array.isArray(p.vendors) ? p.vendors[0] : p.vendors;
    const list = pricesByItem.get(iid) ?? [];
    list.push({ vendorName: v?.name ?? '', unitPrice: p.unit_price });
    pricesByItem.set(iid, list);
    if (p.quoted_at) {
      const prevQ = latestQuotedAtByItem.get(iid);
      if (!prevQ || new Date(p.quoted_at).getTime() > new Date(prevQ).getTime()) {
        latestQuotedAtByItem.set(iid, p.quoted_at);
      }
    }
  }

  // Identifiers, keyed by canonical_item_id.
  const canonicalIds = items.map((it) => it.canonical_item_id).filter((v): v is string => !!v);
  const idByCanonical = new Map<string, { type: string; value: string }[]>();
  if (canonicalIds.length > 0) {
    const { data: idents } = await sb
      .from('item_identifiers')
      .select('canonical_item_id, identifier_type, identifier_value')
      .or(`organization_id.eq.${orgId},and(organization_id.is.null,is_curated.eq.true)`)
      .in('canonical_item_id', canonicalIds);
    for (const r of idents ?? []) {
      const cid = r.canonical_item_id;
      if (!cid) continue;
      const list = idByCanonical.get(cid) ?? [];
      list.push({ type: r.identifier_type, value: r.identifier_value });
      idByCanonical.set(cid, list);
    }
  }

  const mapped: ItemToResearch[] = items.map((it) => ({
    id: it.id,
    canonicalItemId: it.canonical_item_id,
    displayName: it.display_name,
    brand: it.brand,
    category: it.category,
    identifiers: it.canonical_item_id ? (idByCanonical.get(it.canonical_item_id) ?? []) : [],
    currentUnitPrice: pickBaselineUnitPrice(
      it.primary_vendor ?? null,
      pricesByItem.get(it.id) ?? [],
    ),
    quantityOnHand: it.quantity_on_hand ?? 0,
  }));

  if (opts.onlyItemId) return mapped;

  // Coverage: research never-priced items first (uncapped), then refresh stale ones.
  // Items with a fresh active rec were already removed above, so the refresh bucket
  // never sees them — freshRecItemIds can stay empty here.
  return selectCoverage(mapped, {
    coveredQuotedAtByItem: latestQuotedAtByItem,
    freshRecItemIds: new Set<string>(),
    now: Date.now(),
    refreshWindowDays: REFRESH_WINDOW_DAYS,
    uncoveredBudget: UNCOVERED_BUDGET,
    refreshCap: REFRESH_CAP,
  });
}

/**
 * Research each item and write a savings rec where the numbers defend one.
 * Ordinary per-item failures are captured so one bad item can't abort the run.
 * Exhausted upstream quota is fatal so remaining research does not burn requests.
 */
export async function researchSavingsForItems(
  sb: ServiceClient,
  orgId: string,
  items: ItemToResearch[],
  research?: ResearchFn,
  hasCredit: () => Promise<boolean> = () => hasAiCredit(orgId, sb),
): Promise<ResearchRunResult> {
  const result: ResearchRunResult = { researched: 0, created: 0, skipped: [] };
  const meter: AiMeter = { orgId, sb };
  const effectiveResearch: ResearchFn =
    research ?? ((item) => researchOfferWithClaude(item, meter));

  for (const item of items) {
    if (!(await hasCredit())) {
      result.skipped.push({ item: item.displayName, reason: CREDIT_EXHAUSTED_REASON });
      continue;
    }
    result.researched += 1;
    try {
      const offer = await effectiveResearch(item);
      const built = buildSavingsRec(item, offer);
      if (built.skip) {
        result.skipped.push({ item: item.displayName, reason: built.reason });
        continue;
      }
      const { data: recId, error } = (await sb.rpc('engine_upsert_savings_rec', {
        p_org: orgId,
        ...built.args,
        // pass NULL, not '' — '' fails the uuid bind for non-canonical items
        p_canonical_item: built.args.p_canonical_item as unknown as string,
        p_vendor_website: built.args.p_vendor_website ?? '',
        p_current_unit_price: built.args.p_current_unit_price ?? 0,
        p_est_annual_savings: built.args.p_est_annual_savings ?? 0,
        p_days_until_stockout: built.args.p_days_until_stockout ?? 0,
      })) as { data: string | null; error: { message: string } | null };
      if (error) {
        result.skipped.push({ item: item.displayName, reason: `write failed: ${error.message}` });
        continue;
      }
      if (recId && offer?.sourceUrl) {
        // eslint-disable-next-line no-restricted-syntax
        await sb.from('recommendations').update({ source_url: offer.sourceUrl }).eq('id', recId);
      }
      result.created += 1;
    } catch (e) {
      if (isUpstreamQuotaError(e)) throw asUpstreamQuotaError(e);
      result.skipped.push({
        item: item.displayName,
        reason: e instanceof Error ? e.message : 'research error',
      });
    }
  }

  return result;
}
