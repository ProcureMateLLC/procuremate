// Recommendation READS — never serve from cache (hard limit #9).
import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  OptimizationMode,
  PriceContext,
  SubstituteTier,
  Verdict,
} from '@procuremate/shared-types';
import { ORDER_STATUSES, type OrderLifecycleStatus } from '@/lib/buy/order-lifecycle';

interface Sb {
  from: SupabaseClient['from'];
}

// Single source of truth is @procuremate/shared-types; re-exported here so the
// many consumers importing from `@/lib/recommendations/reads` keep working.
export type { OptimizationMode };

export interface ActiveRecRow {
  id: string;
  inventory_item_id: string;
  canonical_item_id: string | null;
  status: 'active' | 'snoozed';
  urgency_level: 'low' | 'medium' | 'high' | 'critical';
  current_vendor_id: string | null;
  suggested_vendor_id: string;
  current_unit_price: number | null;
  suggested_unit_price: number;
  suggested_shipping: number;
  suggested_taxes_fees: number;
  suggested_landed_cost: number;
  est_annual_savings: number | null;
  days_until_stockout: number | null;
  kind: 'exact_match' | 'equivalent' | 'pack_size';
  why: string;
  verdict: Verdict;
  verdict_reason: string | null;
  price_context: PriceContext | null;
  substitute_tier: SubstituteTier | null;
  shipping_impact: Record<string, unknown> | null;
  consolidation_impact: Record<string, unknown> | null;
  last_verified_at: string;
  snoozed_until: string | null;
  recreated_from_id: string | null;
  source_url: string | null;
  inventory_items: {
    display_name: string | null;
    category: string | null;
    quantity_on_hand: number | null;
    reorder_point: number | null;
  } | null;
  current_vendor: { name: string } | null;
  suggested_vendor: { name: string; tier: number | null; website: string | null } | null;
  is_stale: boolean;
}

const SELECT_REC_ROW = `
  id, inventory_item_id, canonical_item_id, status, urgency_level, current_vendor_id, suggested_vendor_id,
  current_unit_price, suggested_unit_price, suggested_shipping, suggested_taxes_fees,
  suggested_landed_cost, est_annual_savings, days_until_stockout, kind, why,
  verdict, verdict_reason, price_context, substitute_tier,
  shipping_impact, consolidation_impact, last_verified_at, snoozed_until, recreated_from_id,
  source_url,
  inventory_items(display_name, category, quantity_on_hand, reorder_point),
  current_vendor:vendors!recommendations_current_vendor_id_fkey(name),
  suggested_vendor:vendors!recommendations_suggested_vendor_id_fkey(name,tier,website),
  is_stale
`;

export async function listActiveRecs(sb: Sb, organizationId: string): Promise<ActiveRecRow[]> {
  const { data, error } = await sb
    .from('recommendations')
    .select(SELECT_REC_ROW)
    .eq('organization_id', organizationId)
    .in('status', ['active', 'snoozed'])
    .or('snoozed_until.is.null,snoozed_until.gt.' + new Date().toISOString())
    .order('urgency_level', { ascending: false })
    .order('suggested_landed_cost', { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []) as unknown as ActiveRecRow[];
}

export interface PastOrderRow {
  id: string;
  /** Immutable operator-reviewed identity, when this order came from a listing selection. */
  selected_product?: {
    displayName: string;
    title: string;
    brand: string | null;
    packSize: number;
    unit: string;
    productUrl: string;
  } | null;
  inventory_item_id: string;
  /** Related invoice, when receiving/reconciliation attached one to the order. */
  invoice_id?: string | null;
  /** Where the order sits in the buy → receive → reconcile lifecycle. */
  status: OrderLifecycleStatus;
  accepted_at: string | null;
  updated_at: string;
  source_url: string | null;
  current_unit_price: number | null;
  suggested_unit_price: number;
  est_annual_savings: number | null;
  expected_qty: number | null;
  received_qty: number | null;
  inventory_items: { display_name: string | null; category: string | null } | null;
  suggested_vendor: { name: string; website: string | null } | null;
}

const SELECT_PAST_ORDER_ROW = `
  id, inventory_item_id, invoice_id, status, accepted_at, updated_at, source_url, selected_product,
  current_unit_price, suggested_unit_price, est_annual_savings,
  expected_qty, received_qty,
  inventory_items(display_name, category),
  suggested_vendor:vendors!recommendations_suggested_vendor_id_fkey(name,website)
`;

/**
 * Every committed order, whatever stage it has reached — filtering to `accepted`
 * alone made an order vanish from the Orders tab the moment it was marked
 * purchased. `ORDER_STATUSES` is derived from the same pure bucketing helper the
 * sub-tabs use, so the query and the tabs can't disagree.
 */
export async function listPastOrders(
  sb: Sb,
  organizationId: string,
): Promise<{ items: PastOrderRow[]; count: number }> {
  const [countRes, itemsRes] = await Promise.all([
    sb
      .from('recommendations')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', organizationId)
      .in('status', ORDER_STATUSES),
    sb
      .from('recommendations')
      .select(SELECT_PAST_ORDER_ROW)
      .eq('organization_id', organizationId)
      .in('status', ORDER_STATUSES)
      // Newest first. Rows never explicitly accepted (e.g. approved straight to
      // purchased) sort last on `accepted_at` but must still appear, so
      // `updated_at` is the tiebreak.
      .order('accepted_at', { ascending: false, nullsFirst: false })
      .order('updated_at', { ascending: false })
      .limit(50),
  ]);

  if (countRes.error) throw new Error(countRes.error.message);
  if (itemsRes.error) throw new Error(itemsRes.error.message);

  return {
    items: (itemsRes.data ?? []) as unknown as PastOrderRow[],
    count: countRes.count ?? 0,
  };
}

async function readScanStamp(
  sb: Sb,
  organizationId: string,
  key: 'buy.last_scanned_at' | 'buy.last_scan_answered_at',
): Promise<string | null> {
  const { data, error } = await sb
    .from('org_settings')
    .select('value')
    .eq('organization_id', organizationId)
    .eq('key', key)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const raw = (data as { value?: unknown } | null)?.value;
  return typeof raw === 'string' ? raw : null;
}

/** When the price scan last ran. Moves on every run — it throttles the automatic scan. */
export function getLastScannedAt(sb: Sb, organizationId: string): Promise<string | null> {
  return readScanStamp(sb, organizationId, 'buy.last_scanned_at');
}

/**
 * When the price scan last got an answer for at least one item — what the Buy
 * topbar's "scanned …" label says, so it never claims a scan that found nothing.
 */
export function getLastScanAnsweredAt(sb: Sb, organizationId: string): Promise<string | null> {
  return readScanStamp(sb, organizationId, 'buy.last_scan_answered_at');
}

export async function getOptimizationMode(
  sb: Sb,
  organizationId: string,
): Promise<OptimizationMode> {
  const { data, error } = await sb
    .from('org_settings')
    .select('value')
    .eq('organization_id', organizationId)
    .eq('key', 'optimization.default_mode')
    .maybeSingle();
  if (error) throw new Error(error.message);
  const raw = (data as { value?: unknown } | null)?.value;
  if (raw === 'cheapest' || raw === 'consolidated' || raw === 'smart') return raw;
  return 'smart';
}

/**
 * The org's "recommend cheaper suppliers when savings exceed X%" threshold, as a
 * percent (0 = off). Recs whose savings percent is below this are not surfaced on
 * the Buy board. Coalesces to 0 when unset or malformed.
 */
export async function getMinSavingsPct(sb: Sb, organizationId: string): Promise<number> {
  const { data, error } = await sb
    .from('org_settings')
    .select('value')
    .eq('organization_id', organizationId)
    .eq('key', 'savings.min_savings_pct')
    .maybeSingle();
  if (error) throw new Error(error.message);
  const n = Number((data as { value?: unknown } | null)?.value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
