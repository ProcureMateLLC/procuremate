// READ tools for the chat tool-use loop. All five execute inline and feed
// results back to Claude. They never write to the DB.
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { OptimizationMode } from '@procuremate/shared-types';
import { lineNameMatches } from '@/lib/inventory/name-match';
import {
  searchInventoryFuzzy,
  itemsInLocation as itemsInLocationFuzzy,
  type InventoryHit,
  type LocationItems,
} from '@/lib/inventory/fuzzy-search';
import { logger } from '@/lib/logger';
import { loadProductRoomRecords, parFields } from '@/lib/buy/reorder-board-load';
import { buildLowStock, type LowStockResult } from './low-stock';
import { buildReorderBoard } from '@/lib/buy/reorder-board';
import { loadShopExtras } from '@/lib/buy/shop-extras-load';
import { loadReorderByPlans } from '@/lib/buy-agent/reorder-by-load';
import { describeReorderBy, reorderByKey, type ReorderByView } from '@/lib/buy-agent/reorder-by';
import { loadOpenOrders } from '@/lib/ordering/orders-load';
import { loadStockDiscrepancies } from '@/lib/inventory/stock-discrepancies-load';
import { readAllPages, KEYSET_PAGE_SIZE } from '@/lib/supabase/read-all-pages';
import { listActiveRecs } from '@/lib/recommendations/reads';
import { canonicalActiveRecs } from '@/lib/recommendations/canonical';
import {
  decideAllReorders,
  phraseDecision,
  buildItemVerdicts,
  combineVerdicts,
  type ItemVerdict,
  type ProductRoomRecord,
  type ReorderDecision,
} from '@/lib/inventory/reorder-engine';
import { availableSavings } from '@/lib/recommendations/available';
import { loadItemFindings, type ItemFindings } from '@/lib/pricing/findings';
import { loadRealizedSavings } from '@/lib/reports/realized-savings-load';
import type { RealizedSavings } from '@/lib/reports/realized-savings';
import type { PriceContext, SubstituteTier, Verdict } from '@procuremate/shared-types';
import { loadVendorScorecards } from '@/lib/vendor-universe/scorecard-load';
import { EMPTY_VENDOR_SCORECARD, type VendorScorecard } from '@/lib/vendor-universe/scorecard';

interface Sb {
  from: SupabaseClient['from'];
}

/** Compact price context for chat rec rows — enough for Argus to cite price movement. */
interface CompactPriceContext {
  label: 'GOOD' | 'FAIR' | 'BAD';
  deltaPct: number;
  sampleSize: number;
}

function compactPriceContext(pc: PriceContext | null): CompactPriceContext | null {
  return pc ? { label: pc.label, deltaPct: pc.delta_pct, sampleSize: pc.sample_size } : null;
}

export interface ChatRecRow {
  recId: string;
  itemId: string;
  humanLabel: string;
  urgencyLevel: string;
  estAnnualSavings: number | null;
  verdict: Verdict;
  priceContext: CompactPriceContext | null;
}

export interface PendingInvoiceRow {
  id: string;
  vendor_name: string | null;
  total_amount: number | null;
  review_status: string;
}

export interface ActivityRow {
  id: string;
  action: string;
  actor_email: string | null;
  occurred_at: string;
}

/**
 * What needs attention right now — the SAME engine output the dashboard KPI, the
 * Buy board, and the Inventory pills render, so Argus can never contradict the
 * screen the user is looking at. See `buildLowStock` for why this isn't a query.
 */
export async function listLowStock(sb: Sb, organizationId: string): Promise<LowStockResult> {
  return buildLowStock(await loadProductRoomRecords(sb, organizationId));
}

export async function listActiveRecsForChat(
  sb: Sb,
  organizationId: string,
): Promise<{ items: ChatRecRow[] }> {
  const recs = canonicalActiveRecs(await listActiveRecs(sb, organizationId), 'smart').filter(
    (r) => (r.est_annual_savings ?? 0) > 0,
  );
  const items = recs.map((r) => {
    const item = r.inventory_items?.display_name ?? 'Item';
    const vendor = r.suggested_vendor?.name ?? 'Vendor';
    const savings = r.est_annual_savings
      ? `, save $${Math.round(r.est_annual_savings).toLocaleString()}/yr`
      : '';
    return {
      recId: r.id,
      itemId: r.inventory_item_id,
      humanLabel: `${item} — ${vendor}${savings}`,
      urgencyLevel: r.urgency_level,
      estAnnualSavings: r.est_annual_savings,
      verdict: r.verdict,
      priceContext: compactPriceContext(r.price_context),
    };
  });
  return { items };
}

export async function listPendingInvoices(
  sb: Sb,
  organizationId: string,
): Promise<{ items: PendingInvoiceRow[] }> {
  const { data, error } = await sb
    .from('invoices')
    .select('id, vendor_name, total_amount, review_status')
    .eq('organization_id', organizationId)
    .eq('review_status', 'pending')
    .order('created_at', { ascending: false });
  if (error) throw new Error(error.message);
  return { items: (data ?? []) as unknown as PendingInvoiceRow[] };
}

export async function listRecentActivity(
  sb: Sb,
  organizationId: string,
): Promise<{ items: ActivityRow[] }> {
  const { data, error } = await sb
    .from('audit_log')
    .select('id, action, actor_email, occurred_at')
    .eq('organization_id', organizationId)
    .order('occurred_at', { ascending: false })
    .limit(20);
  if (error) throw new Error(error.message);
  return { items: (data ?? []) as unknown as ActivityRow[] };
}

export async function savingsSummary(
  sb: Sb,
  organizationId: string,
): Promise<{ totalAnnualSavings: number; recCount: number }> {
  return availableSavings(sb, organizationId);
}

/** A search hit carrying the engine's call on it, so an answer can offer the fix. */
interface SearchHit extends InventoryHit {
  /**
   * This ROOM's own verdict. A room at/above its par is 'ok' even when the
   * product is short elsewhere — so this alone must never be read as "fine".
   */
  verdict: ItemVerdict | null;
  /**
   * The verdict for the PRODUCT across every room, combined restock > move > ok
   * — the same roll-up the Inventory list pill shows. This is the one that
   * answers "is this a problem?".
   *
   * Both are needed because fuzzy search orders by quantity descending, so the
   * FULLEST room is hit #1: keying off `verdict` alone would have Argus answer
   * "you have 30, you're fine" for a product pilled Critical.
   */
  productVerdict: ItemVerdict | null;
}

export interface SearchResult {
  items: SearchHit[];
  /**
   * True when the engine read failed, so every verdict is null and means
   * NOTHING. Without this flag a failed read is indistinguishable from "no
   * problem" — which is the exact bug this tooling exists to prevent.
   */
  verdictsUnavailable: boolean;
}

/**
 * Fuzzy inventory search by name. Tolerates spacing/plural/typos and returns each
 * item's location (room), zone, and the engine's verdict.
 *
 * The verdict matters as much as the count: "2 gloves in the Break Room" is a
 * dead end, while "2 in the Break Room — a sibling room can cover it" is the
 * product. Deriving it here, rather than letting the model infer "low" from a
 * raw reorder_point, is what keeps Argus agreeing with the Inventory pill.
 * Reads only.
 */
export async function searchInventory(
  sb: { rpc: SupabaseClient['rpc']; from: SupabaseClient['from'] },
  organizationId: string,
  query: string,
): Promise<SearchResult> {
  const { items } = await searchInventoryFuzzy(sb, organizationId, query, { limit: 20 });
  if (items.length === 0) return { items: [], verdictsUnavailable: false };

  // A failed verdict read must not take the search answer down with it — the
  // count is the question that was asked. But it MUST be declared: see
  // `verdictsUnavailable`.
  let verdicts: Map<string, ItemVerdict> | null = null;
  let records: ProductRoomRecord[] = [];
  try {
    records = await loadProductRoomRecords(sb, organizationId);
    verdicts = buildItemVerdicts(records);
  } catch (err) {
    logger.error('searchInventory: engine read failed — hits returned without a verdict', {
      err,
      organization_id: organizationId,
      hits: items.length,
    });
  }

  // Roll each room's verdict up to its product, matching the Inventory list.
  const byItemId = new Map(records.map((r) => [r.itemId, r] as const));
  const productVerdicts = new Map<string, ItemVerdict>();
  if (verdicts) {
    const byProduct = new Map<string, ItemVerdict[]>();
    for (const rec of records) {
      const v = verdicts.get(rec.itemId);
      if (!v) continue;
      const list = byProduct.get(rec.productKey);
      if (list) list.push(v);
      else byProduct.set(rec.productKey, [v]);
    }
    for (const [productKey, list] of byProduct) {
      productVerdicts.set(productKey, combineVerdicts(list));
    }
  }

  return {
    verdictsUnavailable: verdicts === null,
    items: items.map((it) => {
      const productKey = byItemId.get(it.id)?.productKey;
      return {
        ...it,
        verdict: verdicts?.get(it.id) ?? null,
        productVerdict: productKey ? (productVerdicts.get(productKey) ?? null) : null,
      };
    }),
  };
}

/** Items stored in a fuzzy-matched room; `available` lists rooms on a miss. */
export async function itemsInLocation(
  sb: { rpc: SupabaseClient['rpc'] },
  organizationId: string,
  location: string,
): Promise<LocationItems> {
  return itemsInLocationFuzzy(sb, organizationId, location, { limit: 50 });
}

// ── Location System v2: transfer log + rebalance grounding ──────────────────

// The transfer-log read moved into the org activity feed: see
// lib/history/activity-load.ts (`timeline-activity` tool, PM-277).

export interface RebalanceDecisionOut {
  buildingName: string | null;
  action: ReorderDecision['action'];
  locOnhand: number;
  locPar: number;
  buyQty: number | null;
  rooms: { roomName: string; onhand: number; par: number; short: number; surplus: number }[];
  moves: { from: string; to: string; quantity: number }[];
  phrase: string;
  /** No room of this decision has a configured par — the product is unmeasured
   * here, so an 'ok' action means "no target set", not "healthy" (PM-432). */
  parAssumed: boolean;
}

/**
 * Rebalance-before-buy guidance for a product (Location System v2 §2/§3.5). Finds
 * the product's per-room records within each building and runs the engine, so Argus
 * can say "don't buy — move 6 from central supply" or "ordering 40, no internal
 * surplus". Reads only.
 */
export async function rebalanceCheck(
  sb: { from: SupabaseClient['from']; rpc: SupabaseClient['rpc'] },
  organizationId: string,
  query: string,
): Promise<{ matched: boolean; productName: string | null; decisions: RebalanceDecisionOut[] }> {
  const top = (await searchInventoryFuzzy(sb, organizationId, query, { limit: 1 })).items[0];
  if (!top) return { matched: false, productName: null, decisions: [] };

  const { data: anchor } = await sb
    .from('inventory_items')
    .select('canonical_item_id, display_name')
    .eq('organization_id', organizationId)
    .eq('id', top.id)
    .maybeSingle();
  if (!anchor) return { matched: false, productName: null, decisions: [] };
  const productName = anchor.display_name ?? top.display_name;
  const canonical = anchor.canonical_item_id as string | null;

  // Every room record for this product, with its room + building.
  let rq = sb
    .from('inventory_items')
    .select(
      'id, display_name, quantity_on_hand, reorder_point, room_id, rooms(id, name, location_id, building:locations(name))',
    )
    .eq('organization_id', organizationId)
    .is('removed_at', null);
  rq = canonical ? rq.eq('canonical_item_id', canonical) : rq.eq('display_name', productName);
  const { data: rows, error } = await rq;
  if (error) throw new Error(error.message);

  const bName = (b: { name: string } | { name: string }[] | null): string | undefined => {
    const x = Array.isArray(b) ? b[0] : b;
    return x?.name;
  };
  const records: ProductRoomRecord[] = (rows ?? []).map((r) => {
    const room = Array.isArray(r.rooms) ? r.rooms[0] : r.rooms;
    return {
      productKey: canonical ?? `name:${productName.toLowerCase().trim()}`,
      productName,
      itemId: r.id,
      buildingId: room?.location_id ?? 'none',
      buildingName: room ? bName(room.building) : undefined,
      roomId: r.room_id ?? 'none',
      roomName: room?.name ?? 'Unassigned',
      onhand: r.quantity_on_hand ?? 0,
      // Must be the SAME par rule the board loader uses (par 0 = no target,
      // excluded from the reorder math — PM-432), so Argus and the Buy board
      // can never disagree about the same product.
      ...parFields(r.reorder_point),
    };
  });

  const decisions = decideAllReorders(records).map((d): RebalanceDecisionOut => {
    const dec = d.decision;
    const roomIds = new Set(dec.rooms.map((rm) => rm.roomId));
    return {
      parAssumed: !records.some((r) => roomIds.has(r.roomId) && r.parExplicit),
      buildingName: d.buildingName ?? null,
      action: dec.action,
      locOnhand: dec.locOnhand,
      locPar: dec.locPar,
      buyQty: dec.action === 'buy' ? dec.buyQty : null,
      rooms: dec.rooms.map((rm) => ({
        roomName: rm.roomName,
        onhand: rm.onhand,
        par: rm.par,
        short: rm.short,
        surplus: rm.surplus,
      })),
      moves:
        dec.action === 'move'
          ? dec.moves.map((m) => ({ from: m.fromRoomName, to: m.toRoomName, quantity: m.quantity }))
          : [],
      phrase: phraseDecision(dec, productName, d.buildingName),
    };
  });

  return { matched: true, productName, decisions };
}

export interface ItemPricesResult extends ItemFindings {
  itemName: string;
}

/** Per-item price findings for Argus: cheapest verified offer + all offers + history. */
export async function itemPrices(
  sb: Sb,
  organizationId: string,
  itemId: string,
): Promise<ItemPricesResult> {
  const { data: item, error } = await sb
    .from('inventory_items')
    .select('display_name')
    .eq('id', itemId)
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const findings = await loadItemFindings(sb, organizationId, itemId);
  const itemName =
    ((item as { display_name?: string } | null)?.display_name ?? 'item').trim() || 'item';
  return { itemName, ...findings };
}

/** Org realized savings over time — real invoice/manual prices only. */
export async function savingsRealized(sb: Sb, organizationId: string): Promise<RealizedSavings> {
  return loadRealizedSavings(sb, organizationId, new Date());
}

// Buy-timing moved to the shared loader so the item page and this chat tool run
// the SAME assessment (PM-263). Re-exported under the tool's original name.
export { loadBuyTiming as shouldIBuy } from '@/lib/buy-agent/buy-timing-load';

interface SavingsTrendPoint {
  capturedOn: string;
  totalAvailableSavings: number;
  recCount: number;
}
export interface SavingsTrend {
  points: SavingsTrendPoint[]; // oldest-first, up to 52 most-recent weeks
  latest: SavingsTrendPoint | null;
  earliest: SavingsTrendPoint | null;
  changeFromEarliest: number | null;
}

/** Org available-savings trend from the weekly savings_snapshots series. */
export async function savingsTrend(sb: Sb, organizationId: string): Promise<SavingsTrend> {
  const { data, error } = await sb
    .from('savings_snapshots')
    .select('captured_on, total_available_savings, rec_count')
    .eq('organization_id', organizationId)
    .order('captured_on', { ascending: false })
    .limit(52);
  if (error) throw new Error(error.message);

  interface Row {
    captured_on: string;
    total_available_savings: number | string;
    rec_count: number;
  }
  const points: SavingsTrendPoint[] = ((data ?? []) as Row[])
    .map((r) => ({
      capturedOn: r.captured_on,
      totalAvailableSavings: Number(r.total_available_savings),
      recCount: r.rec_count,
    }))
    .reverse(); // DB desc → oldest-first

  const latest = points[points.length - 1] ?? null;
  const earliest = points[0] ?? null;
  const changeFromEarliest =
    latest && earliest ? latest.totalAvailableSavings - earliest.totalAvailableSavings : null;
  return { points, latest, earliest, changeFromEarliest };
}

// Re-exported from shared-types (single source of truth) for existing consumers.
export type { OptimizationMode };
export type ReorderWindow = 'today' | 'this_week' | 'this_month';

const WINDOW_DAYS: Record<ReorderWindow, number> = {
  today: 0,
  this_week: 7,
  this_month: 30,
};

const URGENCY_RANK: Record<string, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

export interface ReorderPlanItem {
  recId: string | null;
  itemId: string;
  productKey: string;
  buildingId: string;
  buildingName: string | null;
  displayName: string;
  currentQty: number | null;
  urgencyLevel: string;
  daysUntilStockout: number | null;
  daysUntilOrder: number | null;
  orderBy: string | null;
  evidence: ReorderByView;
  suggestedVendor: string | null;
  suggestedLandedCost: number | null;
}

export async function reorderPlan(
  sb: SupabaseClient<Database>,
  organizationId: string,
  opts: { window?: ReorderWindow; mode?: OptimizationMode } = {},
) {
  const window = opts.window ?? 'this_week';
  const mode = opts.mode ?? 'smart';
  const cutoff = WINDOW_DAYS[window];

  const now = new Date();
  const [records, offers, openOrders, countHealth, categoryRows, recRows] = await Promise.all([
    loadProductRoomRecords(sb, organizationId),
    loadShopExtras(sb, organizationId),
    loadOpenOrders(sb, organizationId, { includeArrivals: true }),
    loadStockDiscrepancies(sb, organizationId, { strict: true, now }).catch(() => null),
    readAllPages<{ id: string; category: string | null }>('Reorder categories', (cursor) => {
      let q = sb
        .from('inventory_items')
        .select('id, category')
        .eq('organization_id', organizationId)
        .is('removed_at', null)
        .order('id', { ascending: true })
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) q = q.gt('id', cursor);
      return q;
    }),
    listActiveRecs(sb, organizationId),
  ]);
  const board = buildReorderBoard(records);
  const categoriesByItem = new Map(categoryRows.map((r) => [r.id, r.category]));
  const plans = await loadReorderByPlans(sb, organizationId, {
    records,
    board,
    offers,
    openOrders,
    now,
    countHealth,
    categories: new Map(records.map((r) => [r.productKey, categoriesByItem.get(r.itemId) ?? null])),
  });
  const items: ReorderPlanItem[] = [];
  for (const plan of plans.values()) {
    if (
      plan.status === 'dated' &&
      !plan.evidence.stockNeedsVerification &&
      plan.nextAction !== 'set_target' &&
      plan.daysUntilOrder > cutoff
    )
      continue;
    const group = records.filter(
      (r) => r.productKey === plan.productKey && r.buildingId === plan.buildingId,
    );
    const first = group[0];
    if (!first) continue;
    // Recommendation estimates may sort the plan; they never determine stock or its date.
    const rec = canonicalActiveRecs(
      recRows.filter((r) => group.some((g) => g.itemId === r.inventory_item_id)),
      mode,
    )[0];
    const dated =
      plan.status === 'dated' &&
      !plan.evidence.stockNeedsVerification &&
      plan.nextAction !== 'set_target';
    items.push({
      recId: rec?.id ?? null,
      itemId: first.itemId,
      productKey: plan.productKey,
      buildingId: plan.buildingId,
      buildingName: plan.buildingName,
      displayName: plan.productName,
      currentQty: plan.evidence.stockNeedsVerification ? null : plan.evidence.onHand,
      urgencyLevel: dated ? (plan.daysUntilOrder === 0 ? 'critical' : 'medium') : 'unknown',
      daysUntilStockout: dated ? plan.evidence.daysLeft : null,
      daysUntilOrder: dated ? plan.daysUntilOrder : null,
      orderBy: dated
        ? new Date(now.getTime() + plan.daysUntilOrder * 86_400_000).toISOString()
        : null,
      evidence: describeReorderBy(plan),
      suggestedVendor: rec?.suggested_vendor?.name ?? null,
      suggestedLandedCost: rec?.suggested_landed_cost ?? null,
    });
  }

  if (mode === 'cheapest') {
    items.sort((a, b) => (a.suggestedLandedCost ?? Infinity) - (b.suggestedLandedCost ?? Infinity));
  } else if (mode === 'consolidated') {
    items.sort((a, b) => (a.suggestedVendor ?? '').localeCompare(b.suggestedVendor ?? ''));
  } else {
    items.sort((a, b) => {
      const ur = (URGENCY_RANK[b.urgencyLevel] ?? 0) - (URGENCY_RANK[a.urgencyLevel] ?? 0);
      if (ur !== 0) return ur;
      return (a.daysUntilOrder ?? Infinity) - (b.daysUntilOrder ?? Infinity);
    });
  }

  const moves = board.rebalances.map((move) => {
    const group = records.filter(
      (r) =>
        reorderByKey(r.buildingId, r.productKey) === reorderByKey(move.buildingId, move.productKey),
    );
    const needsVerification =
      countHealth === null ||
      group.some(
        (r) =>
          r.stockNeedsVerification === true ||
          r.recordedOnHand === null ||
          r.buildingResolved === false ||
          (countHealth.has(r.itemId) && countHealth.get(r.itemId)?.kind !== 'recount_differed'),
      );
    return {
      itemId: group[0]?.itemId ?? null,
      productKey: move.productKey,
      buildingId: move.buildingId,
      action: needsVerification ? 'verify_count' : 'move',
      detail: needsVerification
        ? 'Verify the count before moving stock.'
        : 'Review the internal move in Restock before buying.',
    };
  });
  return {
    items,
    moves,
    window,
    mode,
    asOf: now.toISOString(),
    basis:
      'Shared arrival-aware order timing by product and building. Undated items need verification. Recommendation vendor/cost fields are estimates, not verified comparable delivered offers. Source authority is not certified; this read cannot authorize purchasing.',
  };
}

export interface RecExplain {
  id: string;
  inventory_item_id: string;
  status: string;
  urgency_level: string;
  current_unit_price: number | null;
  suggested_unit_price: number | null;
  suggested_shipping: number | null;
  suggested_taxes_fees: number | null;
  suggested_landed_cost: number | null;
  est_annual_savings: number | null;
  days_until_stockout: number | null;
  kind: string;
  why: string | null;
  inventory_items: { display_name: string | null; category: string | null } | null;
  current_vendor: { name: string } | null;
  suggested_vendor: { name: string } | null;
  last_verified_at: string | null;
  source_url: string | null;
  verdict: Verdict;
  verdict_reason: string | null;
  price_context: PriceContext | null;
  substitute_tier: SubstituteTier | null;
}

export async function explainRec(
  sb: Sb,
  organizationId: string,
  recId: string,
): Promise<{ rec: RecExplain | null }> {
  const { data, error } = await sb
    .from('recommendations')
    .select(
      'id, inventory_item_id, status, urgency_level, current_unit_price, suggested_unit_price, suggested_shipping, suggested_taxes_fees, suggested_landed_cost, est_annual_savings, days_until_stockout, kind, why, inventory_items(display_name, category), current_vendor:vendors!recommendations_current_vendor_id_fkey(name), suggested_vendor:vendors!recommendations_suggested_vendor_id_fkey(name), last_verified_at, source_url, verdict, verdict_reason, price_context, substitute_tier',
    )
    .eq('organization_id', organizationId)
    .eq('id', recId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return { rec: (data ?? null) as RecExplain | null };
}

interface InvoiceReviewLine {
  description: string;
  quantity: number;
  unitPrice: number | null;
  amount: number | null;
}

interface InvoiceReviewMatched extends InvoiceReviewLine {
  inventoryItemId: string;
  displayName: string;
}

interface InvoiceReviewUnrecognized extends InvoiceReviewLine {
  reason: 'no_match' | 'ambiguous';
  candidates?: { id: string; displayName: string }[];
}

export interface InvoiceReviewResult {
  invoice: {
    id: string;
    vendorName: string | null;
    totalAmount: number | null;
    ocrStatus: string;
    reviewStatus: string;
  };
  matched: InvoiceReviewMatched[];
  unrecognized: InvoiceReviewUnrecognized[];
}

export async function reviewInvoice(
  sb: Sb,
  organizationId: string,
  invoiceId: string,
): Promise<InvoiceReviewResult> {
  const { data, error } = await sb
    .from('invoices')
    .select('id, vendor_name, total_amount, ocr_status, review_status, parsed_lines')
    .eq('organization_id', organizationId)
    .eq('id', invoiceId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error('not found');

  const inv = data;

  const lines = inv.parsed_lines ?? [];
  const matched: InvoiceReviewMatched[] = [];
  const unrecognized: InvoiceReviewUnrecognized[] = [];

  // Bail out cheaply if there's nothing to match against. The chat tool still
  // returns a useful payload (Claude can tell the user the OCR isn't done yet).
  if (lines.length === 0) {
    return {
      invoice: {
        id: inv.id,
        vendorName: inv.vendor_name,
        totalAmount: inv.total_amount,
        ocrStatus: inv.ocr_status,
        reviewStatus: inv.review_status,
      },
      matched,
      unrecognized,
    };
  }

  // Load the org's active inventory once and match each line against it in
  // memory — far cheaper than N separate ILIKE queries for a typical invoice.
  const { data: itemsData, error: itemsErr } = await sb
    .from('inventory_items')
    .select('id, display_name')
    .eq('organization_id', organizationId)
    .is('removed_at', null);
  if (itemsErr) throw new Error(itemsErr.message);
  const items = ((itemsData ?? []) as { id: string; display_name: string }[]).map((it) => ({
    id: it.id,
    displayName: it.display_name,
    needle: it.display_name.toLowerCase(),
  }));

  for (const line of lines) {
    const desc = (line.description ?? '').toString();
    const descLc = desc.toLowerCase();
    const base = {
      description: desc,
      quantity: line.quantity,
      unitPrice: line.unit_price ?? null,
      amount: line.amount ?? null,
    };
    if (!descLc) {
      unrecognized.push({ ...base, reason: 'no_match' });
      continue;
    }
    // Word-boundary match either direction — handles "Bandages 4x4" → "Bandages"
    // and "Bandages" → "Bandages 4x4 box of 100" without short names like "oil"
    // matching unrelated lines.
    const hits = items.filter((it) => lineNameMatches(descLc, it.needle));
    if (hits.length === 0) {
      unrecognized.push({ ...base, reason: 'no_match' });
    } else if (hits.length > 1) {
      unrecognized.push({
        ...base,
        reason: 'ambiguous',
        candidates: hits.slice(0, 5).map((h) => ({ id: h.id, displayName: h.displayName })),
      });
    } else {
      matched.push({
        ...base,
        inventoryItemId: hits[0]!.id,
        displayName: hits[0]!.displayName,
      });
    }
  }

  return {
    invoice: {
      id: inv.id,
      vendorName: inv.vendor_name,
      totalAmount: inv.total_amount,
      ocrStatus: inv.ocr_status,
      reviewStatus: inv.review_status,
    },
    matched,
    unrecognized,
  };
}

export interface VendorRow {
  id: string;
  name: string;
  tier: number | null;
  website: string | null;
  verifyBeforeOrdering: boolean;
  /** Reliability from completed order history; confidence 'none' until orders flow. */
  scorecard: VendorScorecard;
}

export async function listVendors(
  sb: Sb,
  organizationId: string,
): Promise<{ vendors: VendorRow[] }> {
  const [{ data, error }, scorecards] = await Promise.all([
    sb
      .from('vendors')
      .select('id, name, tier, website, verify_before_ordering')
      .eq('organization_id', organizationId)
      .order('tier', { ascending: true, nullsFirst: false })
      .order('name', { ascending: true }),
    loadVendorScorecards(sb, organizationId),
  ]);
  if (error) throw new Error(error.message);
  const vendors = (
    (data ?? []) as {
      id: string;
      name: string;
      tier: number | null;
      website: string | null;
      verify_before_ordering: boolean;
    }[]
  ).map((r) => ({
    id: r.id,
    name: r.name,
    tier: r.tier,
    website: r.website,
    verifyBeforeOrdering: r.verify_before_ordering,
    scorecard: scorecards.get(r.id)?.scorecard ?? EMPTY_VENDOR_SCORECARD,
  }));
  return { vendors };
}

export interface OpportunityItem {
  recId: string;
  itemId: string;
  displayName: string;
  suggestedVendor: string;
  urgencyLevel: string;
  estAnnualSavings: number | null;
  suggestedLandedCost: number | null;
  sourceUrl: string | null;
  verdict: Verdict;
  priceContext: CompactPriceContext | null;
}

export async function biggestOpportunity(
  sb: Sb,
  organizationId: string,
  opts: { mode?: OptimizationMode; limit?: number } = {},
): Promise<{ items: OpportunityItem[]; mode: OptimizationMode }> {
  const mode = opts.mode ?? 'smart';
  const limit = Math.max(1, Math.min(opts.limit ?? 3, 20));

  const recs = canonicalActiveRecs(await listActiveRecs(sb, organizationId), mode).filter(
    (r) => (r.est_annual_savings ?? 0) > 0,
  );

  const items: OpportunityItem[] = recs.map((r) => ({
    recId: r.id,
    itemId: r.inventory_item_id,
    displayName: r.inventory_items?.display_name ?? 'Item',
    suggestedVendor: r.suggested_vendor?.name ?? 'Vendor',
    urgencyLevel: r.urgency_level,
    estAnnualSavings: r.est_annual_savings,
    suggestedLandedCost: r.suggested_landed_cost,
    sourceUrl: r.source_url,
    verdict: r.verdict,
    priceContext: compactPriceContext(r.price_context),
  }));

  if (mode === 'cheapest') {
    items.sort((a, b) => (a.suggestedLandedCost ?? Infinity) - (b.suggestedLandedCost ?? Infinity));
  } else if (mode === 'consolidated') {
    items.sort((a, b) => a.suggestedVendor.localeCompare(b.suggestedVendor));
  } else {
    items.sort((a, b) => (b.estAnnualSavings ?? 0) - (a.estAnnualSavings ?? 0));
  }

  return { items: items.slice(0, limit), mode };
}

// Re-scanning a single recommendation used to live here as `rescanRec`. It was
// removed: it duplicated `find-savings` with an itemId (which already re-scans an
// item that has a rec), but ran the engine on the caller's RLS client — and
// `engine_upsert_savings_rec` is service-role only (migration 0061), so every
// call burned a live Claude + Tavily request and then silently wrote nothing.
// Being declared a read tool, it also skipped the capability gate that keeps
// research owner/manager-only. `list-active-recs` returns `itemId` beside
// `recId`, so the model reaches `find-savings` from a rec in one hop.
