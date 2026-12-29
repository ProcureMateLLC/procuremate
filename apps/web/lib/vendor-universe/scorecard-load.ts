/**
 * IO shell for the vendor reliability scorecard. Reads completed order lifecycles
 * off `recommendations` (purchased + received), grouped by the vendor the order was
 * placed with (`suggested_vendor_id`), using the vendor's default_lead_days as the
 * on-time yardstick. Vendors with no completed orders simply aren't in the map.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  computeVendorScorecard,
  type ReconcileStatus,
  type VendorOrderObservation,
  type VendorScorecard,
} from './scorecard';

interface Sb {
  from: SupabaseClient['from'];
}

export interface VendorScorecardRow {
  vendorId: string;
  vendorName: string;
  scorecard: VendorScorecard;
}

interface RecLifecycleRow {
  suggested_vendor_id: string;
  expected_qty: number | null;
  received_qty: number | null;
  purchased_at: string | null;
  received_at: string | null;
  reconcile_status: ReconcileStatus;
  suggested_vendor:
    | { name: string | null; default_lead_days: number | null }
    | { name: string | null; default_lead_days: number | null }[]
    | null;
}

const firstOf = <T>(v: T | T[] | null): T | null => (Array.isArray(v) ? (v[0] ?? null) : v);

export async function loadVendorScorecards(
  sb: Sb,
  organizationId: string,
): Promise<Map<string, VendorScorecardRow>> {
  const { data, error } = await sb
    .from('recommendations')
    .select(
      'suggested_vendor_id, expected_qty, received_qty, purchased_at, received_at, reconcile_status, suggested_vendor:vendors!recommendations_suggested_vendor_id_fkey(name, default_lead_days)',
    )
    .eq('organization_id', organizationId)
    .not('purchased_at', 'is', null)
    .not('received_at', 'is', null);
  if (error) throw new Error(error.message);

  const byVendor = new Map<string, { name: string; obs: VendorOrderObservation[] }>();
  for (const raw of (data ?? []) as RecLifecycleRow[]) {
    if (
      raw.expected_qty == null ||
      raw.received_qty == null ||
      !raw.purchased_at ||
      !raw.received_at
    )
      continue;
    const vendor = firstOf(raw.suggested_vendor);
    const entry = byVendor.get(raw.suggested_vendor_id) ?? {
      name: (vendor?.name ?? 'Vendor').trim() || 'Vendor',
      obs: [],
    };
    entry.obs.push({
      purchasedAt: raw.purchased_at,
      receivedAt: raw.received_at,
      expectedQty: raw.expected_qty,
      receivedQty: raw.received_qty,
      reconcileStatus: raw.reconcile_status,
      leadDays: vendor?.default_lead_days ?? 3,
    });
    byVendor.set(raw.suggested_vendor_id, entry);
  }

  const out = new Map<string, VendorScorecardRow>();
  for (const [vendorId, { name, obs }] of byVendor) {
    out.set(vendorId, { vendorId, vendorName: name, scorecard: computeVendorScorecard(obs) });
  }
  return out;
}
