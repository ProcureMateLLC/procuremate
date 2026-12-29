/** Shared report read: usage keeps its existing definition; purchasing uses C04 exact facts. */
import { z } from 'zod';
import { canAdminister } from '@/lib/auth/permissions';
import type { SessionContext } from '@/lib/auth/session';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import { pctDelta } from '@/lib/reports/hub';
import { spendSuppliers } from '@/lib/reports/spend-report';
import type { SpendMetrics } from '@/lib/reports/spend-metrics';
import { loadHubInput } from '@/lib/reports/hub-load';
import { daysAgo, firstOfMonth } from '@/lib/reports/windows';
import type { ActionContext, ReadDefinition } from './index';

/** Local calendar date — the Reports windows are local midnights (lib/reports/windows). */
function isoDate(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

function isoMonth(d: Date): string {
  return isoDate(d).slice(0, 7);
}

const metricSummary = ({ facts: _facts, next: _next, ...summary }: SpendMetrics) => summary;

/**
 * The calendar months the loader bucketed into, oldest first, each with its
 * bucket index. Every label comes from ONE anchor — the `firstOfMonth(5)` the
 * loader starts its window at, plus `index` months — the way the Reports page's
 * `monthLabels(start)` labels the same buckets. Asking `firstOfMonth(5 - i)` for
 * each month instead drifts on the 29th–31st: `firstOfMonth` sets the month
 * before the day, so a short month overflows into the next, and on Dec 31
 * September and November vanish while October and December appear twice.
 *
 * The same overflow can start the loader's window a month late (Jul 31 gives
 * March, not February), which leaves its last bucket in the FUTURE. That bucket
 * is always empty, so it is dropped rather than read out as "$0 in August", and
 * `monthToDate` marks the entry that IS the current month rather than assuming
 * the last bucket is — the running month is flagged because "spend this month"
 * read off a series with no such flag is how a month so far gets quoted as a
 * month's total.
 *
 * Call it in the same tick as `loadHubInput`, so both take the anchor from the
 * same clock reading.
 */
function reportMonths(now: Date): { index: number; month: string; monthToDate: boolean }[] {
  const start = firstOfMonth(5);
  const current = isoMonth(now);
  return Array.from({ length: 6 }, (_, index) => {
    const month = isoMonth(new Date(start.getFullYear(), start.getMonth() + index, 1));
    return { index, month, monthToDate: month === current };
  }).filter((m) => m.month <= current);
}

/**
 * What a non-Pro workspace is told instead of a spend, supplier or savings
 * figure. One sentence for every surface that withholds those reports — this
 * read and savings-realized in the turn route — so Argus refuses them in the
 * same words the Pro-only report pages imply.
 */
export function reportsNotIncludedSentence(role: SessionContext['role']): string {
  const next = canAdminister(role)
    ? 'You can choose a plan in Settings → Billing.'
    : 'Ask a workspace owner or manager about upgrading.';
  return `Spend, supplier and savings reports are included with Pro. ${next} Inventory usage is included on every plan.`;
}

function notIncludedSentence(ctx: ActionContext): string {
  return reportsNotIncludedSentence(ctx.session.role);
}

export const reportsOverviewRead: ReadDefinition<Record<string, never>> = {
  tool: {
    name: 'reports-overview',
    description:
      "Usage and verified purchasing reports from the same scoped service as the Reports hub, detail, supplier pages, exports and phone cards. Usage is a decrease that was not a move between rooms, not undone and not a correction. topItems is the top 20 items by usage; an absent item may still have activity, never say that it had none. Usage windows use original source dates and the existing report calendar. Usage coverage qualifies observed totals; empty days are not verified zero. When comparablePeriods is false, never claim steady demand, a trend, or new activity from missing prior data. Subtypes remain separate and are not POS procurement baskets. Spend has its own explicit UTC half-open date windows: current and previous are 30 calendar days, monthly spans six calendar months and ends tomorrow; the current month is so far, never a completed month's total. Spend amounts are exact signed minor-unit strings with currency and exponent; null is unknown. Never convert currencies or add purchase, cash and commitment views. Current is verified purchases net of linked supplier credits on purchase business date. Cash is payments less cash refunds on settlement date, with unmatched amounts separate. Commitments are residual value on orders in that order-date window, after cancellation and allocated purchasing. Accepted recommendations are unverified intent, never one-unit purchases. All dimensions include the full matched population, including unknown product/supplier groups; suppliers contains exact original-currency totals. coverage.complete describes recorded facts only: sourceCoverage remains unknown, exclusions and pending reviews qualify answers. A read failure is an error, never zero spend. No estimate from inventory quantities or a guessed quantity of one. Spend and suppliers are Pro only: when null relay notIncluded and answer usage alone. incomplete flags a capped legacy report stream, not complete source coverage. Savings are not here: money already saved is savings-realized, part of the Pro Savings report — when notIncluded is set, relay it for a savings question instead of quoting a savings figure. Potential savings is savings-summary or biggest-opportunity; current offers are item-prices. Read-only.",
    inputSchema: z.object({}),
  },
  async run(ctx: ActionContext) {
    const now = new Date();
    // Taken in the same tick loadHubInput anchors its window in, below.
    const months = reportMonths(now);
    const [billing, input] = await Promise.all([
      loadBillingPlan(ctx.sb, ctx.session.organizationId),
      loadHubInput(ctx.sb, ctx.session.organizationId),
    ]);
    const pro = billing.plan === 'pro';
    const { usage, spend, suppliers } = input;

    // Numbers only, no takeaway sentence (see the header).
    const usageData = {
      unitsLast30Days: usage.units30d,
      unitsPrevious30Days: usage.prevUnits30d,
      changePct:
        usage.comparablePeriods === false ? null : pctDelta(usage.units30d, usage.prevUnits30d),
      coverage: usage.coverage ?? null,
      comparablePeriods: usage.comparablePeriods ?? false,
      topItems: usage.items.map((item) => ({
        name: item.name,
        unitsLast30Days: item.units,
        unitsPrevious30Days: item.prevUnits,
      })),
      byMonth: months.map((m) => ({
        month: m.month,
        units: usage.monthlyUnits[m.index] ?? 0,
        monthToDate: m.monthToDate,
      })),
    };

    // Built only on Pro: a Starter reader's spend never enters the data at all,
    // so there is nothing for the model to let slip.
    const spendData = pro
      ? {
          window: spend.window,
          current: metricSummary(spend.current),
          previous: metricSummary(spend.previous),
          monthly: metricSummary(spend.monthly),
          cash: metricSummary(spend.cash),
          commitments: metricSummary(spend.commitments),
        }
      : null;
    const suppliersData = pro
      ? {
          vendorsLast30Days: spendSuppliers(spend),
          spendLast30Days: spend.current.buckets.filter(
            (bucket) => bucket.dimension === 'supplier',
          ),
          cheaperSwapsFound: suppliers.swapsFound,
        }
      : null;

    return {
      data: {
        asOf: isoDate(now),
        windows: {
          last30Days: { from: isoDate(daysAgo(30)), to: isoDate(now) },
          previous30Days: { from: isoDate(daysAgo(60)), to: isoDate(daysAgo(31)) },
        },
        usage: usageData,
        spend: spendData,
        suppliers: suppliersData,
        notIncluded: pro ? null : notIncludedSentence(ctx),
        incomplete: input.truncated === true,
      },
      resultCount:
        usageData.topItems.length +
        (spendData?.current.buckets.filter((bucket) => bucket.dimension === 'category').length ??
          0) +
        (suppliersData?.spendLast30Days.length ?? 0),
    };
  },
};
