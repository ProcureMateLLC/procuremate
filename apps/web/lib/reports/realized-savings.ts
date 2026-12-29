/**
 * Real-price realized savings (PM-256) — pure, no I/O, no clock.
 *
 * Values each confirmed delivery receipt by the verified invoice price drop for
 * that item: (prior invoice price − price paid) × quantity received. "Prior" is the
 * invoice price immediately before the one in effect at the receipt, else the manual
 * inventory_items.unit_cost. Only real prices (invoice / manual) ever contribute;
 * any ambiguity yields no saving. Est/web-research prices never reach this module.
 */
import type { SavingsInput } from '@/lib/reports/hub';

const DAY_MS = 86_400_000;

export interface DeliveryReceipt {
  itemId: string;
  itemName: string;
  /** ISO timestamp of the receipt (vendor_delivery change). */
  at: string;
  qty: number;
}

export interface PriceObservation {
  /** ISO timestamp (vendor_prices.quoted_at). */
  at: string;
  unitPrice: number;
}

/** Per item: ascending-by-date invoice price timeline + optional manual baseline. */
export interface ItemPriceHistory {
  timeline: PriceObservation[];
  unitCost: number | null;
}

export interface RealizedSavings {
  /** Σ realized savings over the trailing 12 months. */
  total: number;
  /** Month-by-month, ascending 'YYYY-MM'. */
  monthly: { month: string; amount: number }[];
  /** Per-item realized total, descending by saved. */
  byItem: { itemId: string; itemName: string; saved: number }[];
  /** Delivery receipts exceeded the bounded read used by the loader. */
  truncated?: boolean;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const msOf = (iso: string): number => new Date(iso).getTime();

/**
 * The invoice price paid at time `t` and the one immediately prior. `paid` is the
 * latest timeline entry with `at <= t`; `prior` is the entry just before it (or null
 * when `paid` is the first entry). Returns null when no price is effective by `t`.
 */
function priceAt(
  timeline: PriceObservation[],
  t: number,
): { paid: number; prior: number | null } | null {
  let idx = -1;
  for (let i = 0; i < timeline.length; i++) {
    if (msOf(timeline[i]!.at) <= t) idx = i;
    else break;
  }
  if (idx < 0) return null;
  return { paid: timeline[idx]!.unitPrice, prior: idx > 0 ? timeline[idx - 1]!.unitPrice : null };
}

export function summarizeRealizedSavings(
  receipts: DeliveryReceipt[],
  priceByItem: Map<string, ItemPriceHistory>,
  now: Date,
): RealizedSavings {
  const cutoff = now.getTime() - 365 * DAY_MS;
  const monthMap = new Map<string, number>();
  const itemMap = new Map<string, { itemName: string; saved: number }>();

  for (const r of receipts) {
    const t = msOf(r.at);
    if (!Number.isFinite(t) || t < cutoff || !(r.qty > 0)) continue;
    const hist = priceByItem.get(r.itemId);
    if (!hist) continue;
    const at = priceAt(hist.timeline, t);
    if (!at) continue; // no invoice price effective by the receipt date
    const prior = at.prior ?? hist.unitCost;
    if (prior == null || !(prior > 0) || !(at.paid < prior)) continue;
    const saved = round2((prior - at.paid) * r.qty);
    if (saved <= 0) continue;

    const month = r.at.slice(0, 7); // 'YYYY-MM'
    monthMap.set(month, round2((monthMap.get(month) ?? 0) + saved));
    const it = itemMap.get(r.itemId) ?? { itemName: r.itemName, saved: 0 };
    it.saved = round2(it.saved + saved);
    itemMap.set(r.itemId, it);
  }

  const monthly = [...monthMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, amount]) => ({ month, amount }));
  const total = round2(monthly.reduce((s, m) => s + m.amount, 0));
  const byItem = [...itemMap.entries()]
    .map(([itemId, v]) => ({ itemId, itemName: v.itemName, saved: v.saved }))
    .sort((a, b) => b.saved - a.saved);

  return { total, monthly, byItem };
}

/** Map to the hub's SavingsInput: 6-month sparkline ending at the current month. */
export function toSavingsInput(r: RealizedSavings, now: Date): SavingsInput {
  const months: string[] = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    months.push(d.toISOString().slice(0, 7));
  }
  const byMonth = new Map(r.monthly.map((m) => [m.month, m.amount]));
  const monthly = months.map((m) => byMonth.get(m) ?? 0);
  return { totalAnnual: r.total, monthly, lastMonthAdded: byMonth.get(months[5]!) ?? 0 };
}
