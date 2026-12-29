import type { SupabaseClient } from '@supabase/supabase-js';
import { loadSpendReport, type SpendMetricsClient } from './spend-metrics-load';
import { availableSavings } from '@/lib/recommendations/available';
import { loadRealizedSavings } from './realized-savings-load';
import { toSavingsInput } from './realized-savings';
import { analyzeUsageEvents, comparableUsagePeriods, loadUsageEvents } from './usage-load';
import { daysAgo, firstOfMonth, monthIndex } from './windows';
import type { HubInput } from './hub';

interface Sb extends SpendMetricsClient {
  from: SupabaseClient['from'];
}

/**
 * Read the inventory/invoice/savings data behind the Reports hub and shape it into the
 * pure `HubInput`. Thin IO shell over `lib/reports/hub.ts`; all derivation/formatting
 * lives in the pure layer. Every read takes the org id explicitly, on top of RLS.
 * Usage comes from the one consumption definition (`usage-load.ts`), read in full.
 */
export async function loadHubInput(sb: Sb, organizationId: string): Promise<HubInput> {
  const now = new Date();
  const sixMo = firstOfMonth(5);
  const thirty = daysAgo(30);
  const sixty = daysAgo(60);

  const [spend, usageEvents, available, realized] = await Promise.all([
    loadSpendReport(sb, organizationId, now),
    loadUsageEvents(sb, organizationId, sixMo.toISOString(), now.toISOString()),
    availableSavings(sb, organizationId),
    loadRealizedSavings(sb, organizationId, now),
  ]);

  // ── Usage (quantity consumed, PM-551) ───────────────────────────────────
  // Track each item's current 30d vs its own prior 30d (30–60 days ago) so the hub
  // can surface what's being used *more than normal*, not just the biggest pile.
  const monthlyUnits = new Array<number>(6).fill(0);
  let units30d = 0;
  let prevUnits30d = 0;
  const perItem = new Map<string, { units: number; prevUnits: number }>();
  for (const event of usageEvents) {
    const dt = event.createdAt;
    const qty = event.units;
    const mi = monthIndex(dt, sixMo);
    if (mi >= 0) monthlyUnits[mi]! += qty;
    const name = event.name;
    if (dt >= thirty) {
      units30d += qty;
      if (name) {
        const e = perItem.get(name) ?? { units: 0, prevUnits: 0 };
        e.units += qty;
        perItem.set(name, e);
      }
    } else if (dt >= sixty) {
      prevUnits30d += qty;
      if (name) {
        const e = perItem.get(name) ?? { units: 0, prevUnits: 0 };
        e.prevUnits += qty;
        perItem.set(name, e);
      }
    }
  }
  const items = [...perItem.entries()]
    .map(([name, e]) => ({ name, units: e.units, prevUnits: e.prevUnits }))
    .sort((a, b) => b.units - a.units)
    .slice(0, 20);

  // ── Savings (real prices only — invoices / manually-entered prices) ──────
  // Grounded in confirmed prices (invoice-sourced vendor_prices + manual unit_cost),
  // never the buy-agent's est_annual_savings. See lib/reports/realized-savings.ts.
  const savings = toSavingsInput(realized, now);

  return {
    usage: {
      monthlyUnits,
      units30d,
      prevUnits30d,
      items,
      coverage: analyzeUsageEvents(usageEvents, thirty, now),
      comparablePeriods: comparableUsagePeriods(usageEvents, sixty, thirty, now),
    },
    savings,
    spend,
    suppliers: { swapsFound: available.recCount },
    truncated: realized.truncated === true,
  };
}
