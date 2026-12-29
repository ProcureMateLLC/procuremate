/**
 * Opportunistic buy module (spec 04 §5) — enabled by default, flag-gated.
 *
 * Expands the engine trigger model from threshold-reactive to price-opportunistic:
 * it surfaces a WELL-STOCKED item purely because a price drop created a savings
 * opportunity. Because it re-researches prices on items that are not low, it is a
 * cost-fan-out risk, so it is bounded hard:
 *
 *   1. Killswitch: when OPPORTUNISTIC_BUY_ENABLED=false this is a no-op and NO
 *      price lookup ever runs.
 *   2. A per-run item cap (OPPORTUNISTIC_MAX_ITEMS_PER_RUN). If more candidates
 *      qualify than the cap allows, the run hits the circuit breaker: it logs a
 *      visible structured line and ABORTS without researching anything.
 *   3. A minimum interval between sweeps (OPPORTUNISTIC_MIN_INTERVAL_HOURS).
 *   4. Survivors pass the existing cheap pre-filter before any web-search lookup.
 *
 * Mirrors the established pricing-runner cap and circuit-breaker patterns.
 * Enabled by default (2026-06-09) — the spec's Q11 gate was waived.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { getEnv } from '@/lib/env';
import { logger } from '@/lib/logger';
import { buildSavingsRec, type ItemToResearch } from './compute';
import { researchOfferWithClaude, type ResearchFn } from './research';
import {
  prefilterPair,
  type PreFilterItem,
  type PreFilterVendor,
  type PreFilterResult,
} from '@/lib/pricing/pre-filter';
import type { AiMeter } from '@/lib/ai-credit/record';
import { asUpstreamQuotaError, isUpstreamQuotaError } from '@/lib/api/upstream-quota';

type ServiceClient = SupabaseClient<Database>;

/** The `org_settings` stamp of a workspace's last opportunistic run; the cron rotates by it. */
export const OPPORTUNISTIC_LAST_SWEEP_KEY = 'buy.last_opportunistic_at';

export interface OpportunisticItem extends ItemToResearch {
  reorderPoint: number | null;
  primaryVendor: string | null;
  hasActiveRec: boolean;
}

export interface OpportunisticResult {
  ran: boolean;
  reason?: 'disabled' | 'too_soon' | 'no_candidates' | 'circuit_breaker';
  eligible: number;
  prefilterPassed: number;
  researched: number;
  created: number;
}

/** Well-stocked = above reorder threshold (or simply on-hand when no threshold). */
function isWellStocked(item: OpportunisticItem): boolean {
  return item.reorderPoint == null
    ? item.quantityOnHand > 0
    : item.quantityOnHand > item.reorderPoint;
}

/**
 * Pure candidate selection. An opportunistic candidate is a well-stocked item
 * that already has a known current price (so a drop is detectable) and has no
 * active rec. Sorted by estimated spend (biggest impact first).
 */
export function selectOpportunisticCandidates(items: OpportunisticItem[]): OpportunisticItem[] {
  return items
    .filter(
      (it) =>
        isWellStocked(it) &&
        it.currentUnitPrice != null &&
        it.currentUnitPrice > 0 &&
        !it.hasActiveRec,
    )
    .sort((a, b) => {
      const sa = (a.currentUnitPrice ?? 0) * Math.max(a.quantityOnHand, 0);
      const sb = (b.currentUnitPrice ?? 0) * Math.max(b.quantityOnHand, 0);
      return sb - sa;
    });
}

export interface OpportunisticDeps {
  research?: ResearchFn;
  /** Test seam: returns scripted verdicts and makes no API call, so unlike the
   *  real prefilterPair it takes no meter. */
  prefilter?: (item: PreFilterItem, vendor: PreFilterVendor) => Promise<PreFilterResult>;
  /** Override "now" for testing the interval gate. */
  now?: number;
  /** Injectable I/O edges — defaults hit Supabase; tests provide fakes. */
  loadItems?: (sb: ServiceClient, orgId: string) => Promise<OpportunisticItem[]>;
  getLastSweepAt?: (sb: ServiceClient, orgId: string) => Promise<number>;
  markSwept?: (sb: ServiceClient, orgId: string, now: number) => Promise<void>;
}

/**
 * Run one opportunistic sweep for an org. Returns immediately (ran:false) when
 * the flag is off, the interval hasn't elapsed, or the candidate set exceeds the
 * per-run cap (circuit breaker). Best-effort per item otherwise, except exhausted
 * upstream quota, which stops the sweep immediately.
 */
export async function runOpportunisticSweep(
  sb: ServiceClient,
  orgId: string,
  deps: OpportunisticDeps = {},
): Promise<OpportunisticResult> {
  const env = getEnv();
  const result: OpportunisticResult = {
    ran: false,
    eligible: 0,
    prefilterPassed: 0,
    researched: 0,
    created: 0,
  };

  // Gate 1 — the flag. When off, NO price lookup runs (cost guarantee).
  if (env.OPPORTUNISTIC_BUY_ENABLED !== 'true') {
    return { ...result, reason: 'disabled' };
  }

  const cap = env.OPPORTUNISTIC_MAX_ITEMS_PER_RUN;
  const now = deps.now ?? Date.now();
  const loadItems = deps.loadItems ?? loadOpportunisticItems;
  const getLastSweepAt = deps.getLastSweepAt ?? defaultGetLastSweepAt;
  const markSwept = deps.markSwept ?? markSweep;

  // Gate 3 — minimum interval between sweeps. The slack keeps a daily cron from
  // flapping: each run lands seconds after the previous run's timestamp, so an
  // exact >= interval check would skip every other day as "too soon".
  const SCHEDULE_SLACK_MS = 30 * 60_000;
  const lastAt = await getLastSweepAt(sb, orgId);
  if (
    lastAt &&
    now - lastAt < env.OPPORTUNISTIC_MIN_INTERVAL_HOURS * 3_600_000 - SCHEDULE_SLACK_MS
  ) {
    return { ...result, reason: 'too_soon' };
  }

  const items = await loadItems(sb, orgId);
  const candidates = selectOpportunisticCandidates(items);
  result.eligible = candidates.length;

  if (candidates.length === 0) {
    await markSwept(sb, orgId, now);
    return { ...result, ran: true, reason: 'no_candidates' };
  }

  // Gate 2 — circuit breaker. More candidates than the cap → log + abort. We
  // never research a partial batch silently; the operator sees the cap was hit.
  if (candidates.length > cap) {
    logger.warn('opportunistic sweep aborted — candidate cap exceeded', {
      subsystem: 'web:opportunistic',
      event: 'circuit_breaker',
      organization_id: orgId,
      candidates: candidates.length,
      cap,
    });
    // Mark the attempt so the interval gate rate-limits the breaker too —
    // otherwise an over-cap org (lastAt = 0) reloads its whole inventory and
    // re-warns on every invocation.
    await markSwept(sb, orgId, now);
    return { ...result, ran: false, reason: 'circuit_breaker' };
  }

  const meter: AiMeter = { orgId, sb };
  const research = deps.research ?? ((item) => researchOfferWithClaude(item, meter));
  const prefilter = deps.prefilter ?? ((item, vendor) => prefilterPair(item, vendor, meter));

  for (const candidate of candidates) {
    // Gate 4 — cheap pre-filter before any web-search lookup. With no primary
    // vendor to gate against, the candidate passes through.
    if (candidate.primaryVendor) {
      try {
        const pre = await prefilter(
          {
            displayName: candidate.displayName,
            category: candidate.category,
            identifiers: candidate.identifiers,
          },
          { name: candidate.primaryVendor, website: null, notes: null },
        );
        if (!pre.likely) continue;
      } catch {
        // pre-filter failure shouldn't drop a candidate — fall through to research.
      }
    }
    result.prefilterPassed++;

    try {
      result.researched++;
      const offer = await research(candidate);
      // Reuse the deterministic savings math; opportunistic recs are still
      // savings-only and never escalate urgency (urgency stays 'low').
      const built = buildSavingsRec(candidate, offer, { kind: 'exact_match' });
      if (built.skip) continue;

      const { error } = (await sb.rpc('engine_upsert_savings_rec', {
        p_org: orgId,
        ...built.args,
        // pass NULL, not '' — '' fails the uuid bind for non-canonical items
        p_canonical_item: built.args.p_canonical_item as unknown as string,
        p_vendor_website: built.args.p_vendor_website ?? '',
        p_current_unit_price: built.args.p_current_unit_price ?? 0,
        p_est_annual_savings: built.args.p_est_annual_savings ?? 0,
        p_days_until_stockout: built.args.p_days_until_stockout ?? 0,
        p_source: 'engine v1 opportunistic',
      } as never)) as { error: { message: string } | null };
      if (!error) result.created++;
    } catch (err) {
      if (isUpstreamQuotaError(err)) throw asUpstreamQuotaError(err);
      logger.warn('opportunistic research failed for item', {
        subsystem: 'web:opportunistic',
        itemId: candidate.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  await markSwept(sb, orgId, now);
  return { ...result, ran: true };
}

async function defaultGetLastSweepAt(sb: ServiceClient, orgId: string): Promise<number> {
  const { data } = await sb
    .from('org_settings')
    .select('value')
    .eq('organization_id', orgId)
    .eq('key', OPPORTUNISTIC_LAST_SWEEP_KEY)
    .maybeSingle();
  const raw = (data as { value?: unknown } | null)?.value;
  return typeof raw === 'string' ? new Date(raw).getTime() : 0;
}

async function markSweep(sb: ServiceClient, orgId: string, now: number): Promise<void> {
  // eslint-disable-next-line no-restricted-syntax
  await sb.from('org_settings').upsert(
    {
      organization_id: orgId,
      key: OPPORTUNISTIC_LAST_SWEEP_KEY,
      value: new Date(now).toISOString(),
      updated_at: new Date(now).toISOString(),
    },
    { onConflict: 'organization_id,key' },
  );
}

/** Load active inventory enriched with current price + active-rec flag. */
async function loadOpportunisticItems(
  sb: ServiceClient,
  orgId: string,
): Promise<OpportunisticItem[]> {
  const { data: rows } = await sb
    .from('inventory_items')
    .select(
      'id, canonical_item_id, display_name, brand, category, quantity_on_hand, reorder_point, primary_vendor',
    )
    .eq('organization_id', orgId)
    .is('removed_at', null);
  if (!rows || rows.length === 0) return [];

  const { data: prices } = await sb
    .from('vendor_prices')
    .select('inventory_item_id, unit_price')
    .eq('organization_id', orgId)
    .eq('is_current', true);
  const priceByItem = new Map<string, number>();
  for (const p of prices ?? []) {
    const iid = (p as { inventory_item_id: string | null }).inventory_item_id;
    if (!iid) continue;
    const up = (p as { unit_price: number }).unit_price;
    const prev = priceByItem.get(iid);
    if (prev == null || up < prev) priceByItem.set(iid, up);
  }

  const { data: activeRecs } = await sb
    .from('recommendations')
    .select('inventory_item_id')
    .eq('organization_id', orgId)
    .eq('status', 'active');
  const withRec = new Set((activeRecs ?? []).map((r) => r.inventory_item_id));

  return rows.map((r) => ({
    id: r.id,
    canonicalItemId: r.canonical_item_id,
    displayName: r.display_name,
    brand: r.brand,
    category: r.category,
    identifiers: [],
    currentUnitPrice: priceByItem.get(r.id) ?? null,
    quantityOnHand: r.quantity_on_hand ?? 0,
    reorderPoint: r.reorder_point,
    primaryVendor: r.primary_vendor,
    hasActiveRec: withRec.has(r.id),
  }));
}
