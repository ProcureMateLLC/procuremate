// apps/web/lib/pricing/runner.ts
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { hasAiCredit } from '@/lib/ai-credit/gate';
import { logger } from '@/lib/logger';
import { KEYSET_PAGE_SIZE, readAllPages } from '@/lib/supabase/read-all-pages';
import { mapWithConcurrency } from '@/lib/utils/map-with-concurrency';
import { httpUrlFrom } from './findings';
import { prefilterPair, type PreFilterItem, type PreFilterVendor } from './pre-filter';
import {
  attemptPatch,
  planWatchedChecks,
  WATCH_DUE_AFTER_DAYS,
  WATCH_RUN_CAP,
  type CheckOutcome,
  type CurrentPrice,
  type DueWatch,
  type PlannedCheck,
  type StockRow,
} from './price-watch';
import {
  researchPrice,
  type ResearchPriceFn,
  type ResearchResult,
  type PricingItem,
  type PricingVendor,
} from './research';

type ServiceClient = SupabaseClient<Database>;

export const SWEEP_CAP = 50;
// Org-default pricing freshness window. Overridden per-org by the
// `recommendation.stale_window` setting (see getStaleWindowMs); this is only the
// fallback when an org has no setting. 30d (raised from 14d): B2B vendor prices
// typically move weeks-to-monthly, so re-researching at 14d mostly re-billed
// unchanged prices — widening to 30d ~halves stale-pair volume per sweep at no
// realistic accuracy cost. Tighten per-org for volatile categories.
export const DEFAULT_STALE_MS = 30 * 24 * 60 * 60 * 1000;

export interface SweepResult {
  researched: number;
  written: number;
  capped: boolean;
  skipped: { pair: string; reason: string }[];
}

export interface VendorRow {
  id: string;
  name: string;
  website: string | null;
  notes: string | null;
}

export interface ItemRow {
  id: string;
  display_name: string;
  category: string | null;
  canonical_item_id: string | null;
}

/**
 * Pure pair-selection: returns (vendor, item) pairs that need pricing research.
 * Missing pairs (no existing price) are always included.
 * Fresh pairs (quoted_at within stale window) are excluded.
 */
export function buildStalePairs(
  currentPrices: Map<string, Date>,
  vendors: VendorRow[],
  items: ItemRow[],
  now: number,
  staleWindowMs: number,
): { vendor: VendorRow; item: ItemRow }[] {
  const pairs: { vendor: VendorRow; item: ItemRow }[] = [];
  for (const vendor of vendors) {
    for (const item of items) {
      const quotedAt = currentPrices.get(`${vendor.id}:${item.id}`);
      if (quotedAt && now - quotedAt.getTime() < staleWindowMs) continue;
      pairs.push({ vendor, item });
    }
  }
  return pairs;
}

export interface RunnerOpts {
  research?: ResearchPriceFn;
  /** Epoch ms after which no new pair starts (the cron route's time budget). */
  deadline?: number;
  /** Override the current timestamp for testing. */
  _now?: number;
  /** Skip the pre-filter Claude call in tests. */
  _skipPrefilter?: boolean;
}

async function loadVendors(sb: ServiceClient, orgId: string): Promise<VendorRow[]> {
  const { data, error } = await sb
    .from('vendors')
    .select('id, name, website, notes')
    .eq('organization_id', orgId)
    .eq('in_universe', true);
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    website: r.website ?? null,
    notes: r.notes ?? null,
  }));
}

async function loadItems(sb: ServiceClient, orgId: string, itemId?: string): Promise<ItemRow[]> {
  let q = sb
    .from('inventory_items')
    .select('id, display_name, category, canonical_item_id')
    .eq('organization_id', orgId)
    .is('removed_at', null);
  if (itemId) q = q.eq('id', itemId);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => ({
    id: r.id,
    display_name: r.display_name,
    category: r.category ?? null,
    canonical_item_id: r.canonical_item_id ?? null,
  }));
}

async function loadCurrentPrices(sb: ServiceClient, orgId: string): Promise<Map<string, Date>> {
  const { data, error } = await sb
    .from('vendor_prices')
    .select('vendor_id, inventory_item_id, quoted_at')
    .eq('organization_id', orgId)
    .eq('is_current', true)
    .not('inventory_item_id', 'is', null);
  if (error) throw new Error(error.message);
  const map = new Map<string, Date>();
  for (const row of data ?? []) {
    const iid = row.inventory_item_id;
    if (!iid) continue;
    map.set(`${row.vendor_id}:${iid}`, new Date(row.quoted_at));
  }
  return map;
}

async function loadIdentifiers(
  sb: ServiceClient,
  items: ItemRow[],
  orgId: string,
): Promise<Map<string, { type: string; value: string }[]>> {
  const canonicalIds = items.map((it) => it.canonical_item_id).filter((v): v is string => !!v);
  if (canonicalIds.length === 0) return new Map();
  const { data } = await sb
    .from('item_identifiers')
    .select('canonical_item_id, identifier_type, identifier_value')
    .or(`organization_id.eq.${orgId},and(organization_id.is.null,is_curated.eq.true)`)
    .in('canonical_item_id', canonicalIds);
  const map = new Map<string, { type: string; value: string }[]>();
  for (const r of data ?? []) {
    const cid = r.canonical_item_id;
    if (!cid) continue;
    const list = map.get(cid) ?? [];
    list.push({ type: r.identifier_type, value: r.identifier_value });
    map.set(cid, list);
  }
  return map;
}

async function getStaleWindowMs(sb: ServiceClient, orgId: string): Promise<number> {
  const { data } = await sb
    .from('org_settings')
    .select('value')
    .eq('organization_id', orgId)
    .eq('key', 'recommendation.stale_window')
    .maybeSingle();
  if (data && typeof data === 'object' && 'value' in data) {
    const match = /^(\d+)\s*days?$/i.exec(String((data as { value: unknown }).value));
    if (match) return parseInt(match[1]!, 10) * 86400 * 1000;
  }
  return DEFAULT_STALE_MS;
}

/**
 * One store's price on these stock rows, in ONE insert statement: either every
 * row takes the new price or none does, so a failure never leaves one room
 * quoting the new price and a sibling the old one as current.
 */
async function writePriceRows(
  sb: ServiceClient,
  orgId: string,
  vendorId: string,
  itemIds: readonly string[],
  offer: {
    unitPrice: number;
    packSize: number | null;
    shipping: number | null;
    sourceUrl: string | null;
  },
): Promise<void> {
  const { error } = await sb.from('vendor_prices').insert(
    itemIds.map((itemId) => ({
      organization_id: orgId,
      vendor_id: vendorId,
      inventory_item_id: itemId,
      unit_price: offer.unitPrice,
      pack_size: offer.packSize ?? 1,
      shipping: offer.shipping ?? 0,
      is_current: true,
      source: offer.sourceUrl ?? 'pricing-sourcing',
    })),
  );
  if (error) throw new Error(error.message);
}

async function researchAndWrite(
  sb: ServiceClient,
  orgId: string,
  vendor: VendorRow,
  item: ItemRow,
  research: ResearchPriceFn,
  skipPrefilter: boolean,
  identifiers: { type: string; value: string }[],
): Promise<{ written: boolean; skipReason?: string }> {
  if (!skipPrefilter) {
    const pfi: PreFilterItem = {
      displayName: item.display_name,
      category: item.category,
      identifiers,
    };
    const pfv: PreFilterVendor = {
      name: vendor.name,
      website: vendor.website,
      notes: vendor.notes,
    };
    const { likely } = await prefilterPair(pfi, pfv, { orgId, sb });
    if (!likely) {
      return { written: false, skipReason: 'pre-filter: vendor unlikely to carry item' };
    }
  }

  const pi: PricingItem = {
    displayName: item.display_name,
    category: item.category,
    identifiers,
  };
  const pv: PricingVendor = { name: vendor.name, website: vendor.website };

  const { offer } = await research(pi, pv, { orgId, sb });
  if (!offer) return { written: false, skipReason: 'research: no price found' };

  await writePriceRows(sb, orgId, vendor.id, [item.id], offer);
  return { written: true };
}

function isPastDeadline(deadline: number | undefined): boolean {
  return deadline !== undefined && Date.now() >= deadline;
}

export async function sweepStalePrices(
  sb: ServiceClient,
  orgId: string,
  opts: RunnerOpts = {},
): Promise<SweepResult> {
  const research = opts.research ?? researchPrice;
  const now = opts._now ?? Date.now();
  const skipPrefilter = opts._skipPrefilter ?? false;
  const result: SweepResult = { researched: 0, written: 0, capped: false, skipped: [] };

  const [vendors, items, currentPrices, staleWindowMs] = await Promise.all([
    loadVendors(sb, orgId),
    loadItems(sb, orgId),
    loadCurrentPrices(sb, orgId),
    getStaleWindowMs(sb, orgId),
  ]);

  if (vendors.length === 0 || items.length === 0) return result;

  const identifiersByCanonical = await loadIdentifiers(sb, items, orgId);

  const stalePairs = buildStalePairs(currentPrices, vendors, items, now, staleWindowMs);

  for (const { vendor, item } of stalePairs) {
    if (result.researched >= SWEEP_CAP || isPastDeadline(opts.deadline)) {
      result.capped = true;
      return result;
    }
    result.researched += 1;
    const pairLabel = `${item.display_name} @ ${vendor.name}`;
    try {
      const { written, skipReason } = await researchAndWrite(
        sb,
        orgId,
        vendor,
        item,
        research,
        skipPrefilter,
        identifiersByCanonical.get(item.canonical_item_id ?? '') ?? [],
      );
      if (written) {
        result.written += 1;
      } else {
        result.skipped.push({ pair: pairLabel, reason: skipReason ?? 'skipped' });
      }
    } catch (e) {
      result.skipped.push({
        pair: pairLabel,
        reason: e instanceof Error ? e.message : 'unknown error',
      });
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Watched stores (PM-540): the pairs a person chose, checked about once a week.
// ---------------------------------------------------------------------------

interface WatchedRunResult {
  /** Checks that ran to an outcome (success or a recorded failure). */
  checked: number;
  succeeded: number;
  failed: number;
  /** Watches switched off because their product is no longer stocked. */
  switchedOff: number;
  /** Some due pairs were left for next week (the per-run cap or the time budget). */
  capped: boolean;
}

interface WatchedRunOpts {
  /**
   * The end of the watched stores' time budget, a hard stop: once it aborts no
   * check starts, and a check still running is cut off and not recorded.
   */
  signal: AbortSignal;
  research?: ResearchPriceFn;
  hasCredit?: (orgId: string) => Promise<boolean>;
  /** Override the current timestamp for testing. */
  _now?: number;
}

/** Checks in flight at once: each is a slow web search, the budget is fixed. */
const WATCH_CONCURRENCY = 4;
/** Due watches read per run — more than the cap, so the turn-taking has room. */
const WATCH_READ_LIMIT = 100;
/** PostgREST puts `.in()` lists in the URL; keep each one short. */
const IN_CHUNK = 100;
const DAY_MS = 86_400_000;

const unique = <T>(values: T[]): T[] => [...new Set(values)];

function chunks<T>(values: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += IN_CHUNK) out.push(values.slice(i, i + IN_CHUNK));
  return out;
}

async function loadDueWatches(sb: ServiceClient, dueBefore: string): Promise<DueWatch[]> {
  const { data, error } = await sb
    .from('price_watches')
    .select(
      'id, organization_id, canonical_item_id, inventory_item_id, vendor_id, last_attempt_at, organizations!inner(deleted_at)',
    )
    .eq('watching', true)
    .is('organizations.deleted_at', null)
    .or(`last_attempt_at.is.null,last_attempt_at.lt.${dueBefore}`)
    .order('last_attempt_at', { ascending: true, nullsFirst: true })
    .limit(WATCH_READ_LIMIT);
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => ({
    id: r.id,
    organizationId: r.organization_id,
    canonicalItemId: r.canonical_item_id,
    inventoryItemId: r.inventory_item_id,
    vendorId: r.vendor_id,
    lastAttemptAt: r.last_attempt_at,
  }));
}

const STOCK_SELECT = 'id, organization_id, canonical_item_id, display_name, category, created_at';

function toStockRow(r: {
  id: string;
  organization_id: string;
  canonical_item_id: string | null;
  display_name: string;
  category: string | null;
  created_at: string;
}): StockRow {
  return {
    id: r.id,
    organizationId: r.organization_id,
    canonicalItemId: r.canonical_item_id,
    displayName: r.display_name,
    category: r.category,
    createdAt: r.created_at,
  };
}

/** The live stock rows of every watched product (the planner matches workspaces). */
async function loadWatchedStock(sb: ServiceClient, watches: DueWatch[]): Promise<StockRow[]> {
  const orgIds = unique(watches.map((w) => w.organizationId));
  const canonicalIds = unique(watches.flatMap((w) => w.canonicalItemId ?? []));
  const itemIds = unique(
    watches.flatMap((w) => (w.canonicalItemId === null ? (w.inventoryItemId ?? []) : [])),
  );
  const byId = new Map<string, StockRow>();
  // Every page: a product whose rows fell past PostgREST's cap would read as no
  // longer stocked, and its watch would be switched off.
  for (const ids of chunks(canonicalIds)) {
    const rows = await readAllPages('Watched stock', (cursor) => {
      let query = sb
        .from('inventory_items')
        .select(STOCK_SELECT)
        .in('canonical_item_id', ids)
        .in('organization_id', orgIds)
        .is('removed_at', null)
        .order('id', { ascending: true })
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    });
    for (const r of rows) byId.set(r.id, toStockRow(r));
  }
  for (const ids of chunks(itemIds)) {
    const { data, error } = await sb
      .from('inventory_items')
      .select(STOCK_SELECT)
      .in('id', ids)
      .is('removed_at', null);
    if (error) throw new Error(error.message);
    for (const r of data ?? []) byId.set(r.id, toStockRow(r));
  }
  return [...byId.values()];
}

/** Which of those rows already hold a current price from a watched store. */
async function loadWatchedCurrentPrices(
  sb: ServiceClient,
  watches: DueWatch[],
  stockRows: StockRow[],
): Promise<CurrentPrice[]> {
  const vendorIds = unique(watches.map((w) => w.vendorId));
  const prices: CurrentPrice[] = [];
  // Every page: a holder row missed here would keep the old price as current.
  for (const ids of chunks(stockRows.map((r) => r.id))) {
    const rows = await readAllPages('Watched prices', (cursor) => {
      let query = sb
        .from('vendor_prices')
        .select('id, vendor_id, inventory_item_id')
        .eq('is_current', true)
        .in('vendor_id', vendorIds)
        .in('inventory_item_id', ids)
        .order('id', { ascending: true })
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    });
    for (const r of rows) {
      if (r.inventory_item_id)
        prices.push({ vendorId: r.vendor_id, inventoryItemId: r.inventory_item_id });
    }
  }
  return prices;
}

async function loadVendorsById(
  sb: ServiceClient,
  vendorIds: string[],
): Promise<Map<string, PricingVendor>> {
  const { data, error } = await sb.from('vendors').select('id, name, website').in('id', vendorIds);
  if (error) throw new Error(error.message);
  return new Map((data ?? []).map((v) => [v.id, { name: v.name, website: v.website ?? null }]));
}

/**
 * Re-price every workspace's due watched (product, store) pairs, up to the
 * per-run cap and the time budget, and record one attempt per pair. A failure
 * never touches the old price — it keeps its date and the check says it failed.
 * A check cut off at the budget's stop is not an attempt: nothing is recorded,
 * so the pair stays due and goes first next week.
 */
export async function refreshWatchedPrices(
  sb: ServiceClient,
  opts: WatchedRunOpts,
): Promise<WatchedRunResult> {
  const research = opts.research ?? researchPrice;
  const hasCredit = opts.hasCredit ?? ((orgId: string) => hasAiCredit(orgId, sb));
  const clock = (): number => opts._now ?? Date.now();
  const result: WatchedRunResult = {
    checked: 0,
    succeeded: 0,
    failed: 0,
    switchedOff: 0,
    capped: false,
  };

  const watches = await loadDueWatches(
    sb,
    new Date(clock() - WATCH_DUE_AFTER_DAYS * DAY_MS).toISOString(),
  );
  if (watches.length === 0) return result;

  const stockRows = await loadWatchedStock(sb, watches);
  const currentPrices = await loadWatchedCurrentPrices(sb, watches, stockRows);
  const plan = planWatchedChecks({
    watches,
    stockRows,
    currentPrices,
    now: new Date(clock()).toISOString(),
    cap: WATCH_RUN_CAP,
  });
  result.capped = plan.capped;

  if (plan.orphanWatchIds.length > 0) {
    const { error } = await sb
      .from('price_watches')
      .update({ watching: false })
      .in('id', plan.orphanWatchIds);
    if (error) throw new Error(error.message);
    result.switchedOff = plan.orphanWatchIds.length;
  }
  if (plan.checks.length === 0) return result;

  const vendors = await loadVendorsById(sb, unique(plan.checks.map((c) => c.vendorId)));
  const identifiersByOrg = new Map<string, Map<string, { type: string; value: string }[]>>();
  for (const orgId of new Set(plan.checks.map((c) => c.organizationId))) {
    identifiersByOrg.set(
      orgId,
      await loadIdentifiers(
        sb,
        plan.checks
          .filter((c) => c.organizationId === orgId)
          .map((c) => ({
            id: c.subject.id,
            display_name: c.subject.displayName,
            category: c.subject.category,
            canonical_item_id: c.subject.canonicalItemId,
          })),
        orgId,
      ),
    );
  }
  // Latched per workspace, as the buy agent does: once out, the rest of its
  // pairs cost a boolean instead of a balance read each.
  const outOfCredit = new Set<string>();

  /** What the check found, or null when the stop cut it off (not an attempt). */
  const check = async (planned: PlannedCheck): Promise<CheckOutcome | null> => {
    const orgId = planned.organizationId;
    const vendor = vendors.get(planned.vendorId);
    let answer: ResearchResult;
    try {
      if (outOfCredit.has(orgId) || !(await hasCredit(orgId))) {
        outOfCredit.add(orgId);
        return { ok: false, reason: 'credit_exhausted', costMicros: null };
      }
      if (!vendor) throw new Error('watched store not found');
      // No pre-filter: a person chose this store for this product.
      answer = await research(
        {
          displayName: planned.subject.displayName,
          category: planned.subject.category,
          identifiers:
            identifiersByOrg.get(orgId)?.get(planned.subject.canonicalItemId ?? '') ?? [],
        },
        vendor,
        { orgId, sb },
        opts.signal,
      );
    } catch (e) {
      if (opts.signal.aborted) return null;
      logger.warn('pricing: watched-store check failed', {
        watchId: planned.watchId,
        error: e instanceof Error ? e.message : String(e),
      });
      return { ok: false, reason: 'error', costMicros: null };
    }
    const { offer, costMicros } = answer;
    // A price with no product link would never be shown, so it is not a find.
    if (!offer || httpUrlFrom(offer.sourceUrl) === null) {
      return { ok: false, reason: 'not_found', costMicros };
    }
    try {
      await writePriceRows(sb, orgId, planned.vendorId, planned.writeTargetIds, offer);
    } catch (e) {
      logger.warn('pricing: watched-store price not written', {
        watchId: planned.watchId,
        error: e instanceof Error ? e.message : String(e),
      });
      return { ok: false, reason: 'error', costMicros };
    }
    return { ok: true, costMicros };
  };

  await mapWithConcurrency(plan.checks, WATCH_CONCURRENCY, async (planned) => {
    if (opts.signal.aborted) {
      result.capped = true;
      return;
    }
    const outcome = await check(planned);
    if (outcome === null) {
      result.capped = true;
      return;
    }
    result.checked += 1;
    if (outcome.ok) result.succeeded += 1;
    else result.failed += 1;
    const { error } = await sb
      .from('price_watches')
      .update(attemptPatch(outcome, new Date(clock()).toISOString()))
      .eq('id', planned.watchId)
      .eq('organization_id', planned.organizationId);
    if (error) {
      logger.warn('pricing: watched-store attempt not recorded', {
        watchId: planned.watchId,
        error: error.message,
      });
    }
  });

  return result;
}
