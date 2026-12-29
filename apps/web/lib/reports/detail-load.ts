import type { SupabaseClient } from '@supabase/supabase-js';
import { loadSpendReport, type SpendMetricsClient } from './spend-metrics-load';
import { availableSavings } from '@/lib/recommendations/available';
import { analyzeUsageEvents, comparableUsagePeriods, loadUsageEvents } from './usage-load';
import type { ConsumptionAnalysis } from '@/lib/buy-agent/consumption-coverage';
import { daysAgo, firstOfMonth, monthIndex, monthLabels } from './windows';

interface Sb {
  from: SupabaseClient['from'];
}

interface UsageItemDetail {
  name: string;
  category: string;
  qty: number;
  /** Dollar value of the consumed units at the item's unit_cost (0 when unpriced). */
  spend: number;
}

export interface UsageDetail {
  coverage: ConsumptionAnalysis;
  comparablePeriods: boolean;
  monthlyUnits: number[];
  monthLabels: string[];
  units30d: number;
  prevUnits30d: number;
  topItems: UsageItemDetail[];
  /** Total $ value of the last 30 days' consumption (0 when nothing is priced). */
  spend30d: number;
  /** The same items ranked by $ spend instead of quantity — only the priced ones. */
  topBySpend: UsageItemDetail[];
}

/** Usage over six months, consumption only (PM-551): no moves, undone changes or corrections. */
export async function loadUsageDetail(sb: Sb, organizationId: string): Promise<UsageDetail> {
  const now = new Date();
  const sixMo = firstOfMonth(5);
  const thirty = daysAgo(30);
  const sixty = daysAgo(60);

  const events = await loadUsageEvents(sb, organizationId, sixMo.toISOString(), now.toISOString());
  const monthlyUnits = new Array<number>(6).fill(0);
  let units30d = 0;
  let prevUnits30d = 0;
  let spend30d = 0;
  const items = new Map<string, UsageItemDetail>();

  for (const event of events) {
    const dt = event.createdAt;
    const qty = event.units;
    const mi = monthIndex(dt, sixMo);
    if (mi >= 0) monthlyUnits[mi]! += qty;
    if (dt >= thirty) {
      units30d += qty;
      const name = event.name;
      if (name) {
        const cost = Number(event.unitCost ?? 0);
        const spent = cost > 0 ? cost * qty : 0;
        spend30d += spent;
        const prev = items.get(name) ?? { name, category: event.category ?? '—', qty: 0, spend: 0 };
        prev.qty += qty;
        prev.spend += spent;
        items.set(name, prev);
      }
    } else if (dt >= sixty) {
      prevUnits30d += qty;
    }
  }

  const all = [...items.values()];
  const topItems = [...all].sort((a, b) => b.qty - a.qty).slice(0, 10);
  const topBySpend = all
    .filter((i) => i.spend > 0)
    .sort((a, b) => b.spend - a.spend)
    .slice(0, 10);
  return {
    coverage: analyzeUsageEvents(events, thirty, now),
    comparablePeriods: comparableUsagePeriods(events, sixty, thirty, now),
    monthlyUnits,
    monthLabels: monthLabels(sixMo),
    units30d,
    prevUnits30d,
    topItems,
    spend30d: Math.round(spend30d * 100) / 100,
    topBySpend,
  };
}

export const loadSpendDetail = loadSpendReport;

export async function loadSupplierDetail(sb: Sb & SpendMetricsClient, organizationId: string) {
  const [report, available] = await Promise.all([
    loadSpendReport(sb, organizationId),
    availableSavings(sb, organizationId),
  ]);
  return { report, swapsFound: available.recCount };
}
