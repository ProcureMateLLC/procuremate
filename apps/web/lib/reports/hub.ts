/**
 * Pure builders for the Reports hub (Direction A "Morning Briefing"). Supabase-free
 * and unit-tested; `hub-load.ts` does the DB reads and shapes rows into these inputs.
 *
 * The hub shows four report cards (Usage · Savings · Spend · Supplier mix), each with
 * a metric, a sparkline series, a trend, and a plain-English one-line takeaway, plus a
 * hero summary sentence for the period. Spend uses the canonical exact purchasing
 * service; per-item usage cost comes from inventory_items.unit_cost. The usage card stays units-led — the $ detail lives on the
 * usage report page.
 */
import {
  consumptionCoverageLabel,
  type ConsumptionAnalysis,
} from '@/lib/buy-agent/consumption-coverage';
import {
  spendCoverage,
  spendHeadline,
  spendSeries,
  spendSuppliers,
  spendTrend,
  type SpendReport,
} from './spend-report';

type ReportKey = 'usage' | 'savings' | 'spend' | 'suppliers';
export type Trend = 'up' | 'down' | 'flat';
export type SparkKind = 'line' | 'bar' | 'area';
type CardAccent = 'aqua' | 'teal' | 'violet';
type ReportDeltaTone = 'positive' | 'warning' | 'aqua' | 'violet' | 'neutral';

export interface ReportCard {
  key: ReportKey;
  title: string;
  /** Formatted headline metric, e.g. "1,240" or "$4.3k". */
  metric: string;
  /** Optional unit rendered smaller after the metric, e.g. "units". */
  unit?: string;
  /** Raw series for the card sparkline (chronological, oldest→newest). */
  spark: number[];
  sparkKind: SparkKind;
  trend: Trend;
  /** Short delta chip text, e.g. "▲ 12%", or null when there's no baseline. */
  deltaLabel: string | null;
  /** Meaning-aware chip tone shared by desktop and mobile. */
  deltaTone: ReportDeltaTone;
  takeaway: string;
  href: string;
  accent: CardAccent;
}

interface UsageItem {
  name: string;
  /** Units consumed in the last 30 days. */
  units: number;
  /** Units consumed in the prior 30 days (30–60 days ago) — the item's own baseline. */
  prevUnits: number;
}

interface UsageInput {
  coverage?: ConsumptionAnalysis;
  comparablePeriods?: boolean;
  monthlyUnits: number[];
  units30d: number;
  prevUnits30d: number;
  /** Per-item usage, current vs the item's own prior-period baseline. */
  items: UsageItem[];
}
export interface SavingsInput {
  /**
   * Real-price annual savings only — grounded in invoices / manually-entered prices.
   * The buy-agent's research estimates (est_annual_savings) are NOT savings and never
   * feed this. Sourced from `loadRealizedSavings` via `toSavingsInput` (see hub-load).
   */
  totalAnnual: number;
  monthly: number[];
  lastMonthAdded: number;
}
interface SuppliersInput {
  /** Active vendor-switch recommendations available ("swaps found"). */
  swapsFound: number;
}

export interface HubInput {
  usage: UsageInput;
  savings: SavingsInput;
  spend: SpendReport;
  suppliers: SuppliersInput;
  /** At least one bounded IO stream contained more rows than were summarized. */
  truncated?: boolean;
}

// ── formatting / math ───────────────────────────────────────────────────────

export function fmtCompactMoney(n: number): string {
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}k`;
  return `$${Math.round(n)}`;
}

export function fmtCount(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** Rounded percent change, or null when there's no prior baseline to compare against. */
export function pctDelta(curr: number, prev: number): number | null {
  if (prev <= 0) return null;
  return Math.round(((curr - prev) / prev) * 100);
}

/** Direction of a delta, with a ±1% dead zone so noise reads as "flat". */
export function trendOf(deltaPct: number | null): Trend {
  if (deltaPct === null || Math.abs(deltaPct) <= 1) return 'flat';
  return deltaPct > 0 ? 'up' : 'down';
}

function reportDeltaTone(key: ReportKey, trend: Trend): ReportDeltaTone {
  if (key === 'savings') return 'positive';
  if (key === 'suppliers') return 'violet';
  if (trend === 'up') return key === 'spend' ? 'warning' : 'aqua';
  if (trend === 'down') return key === 'spend' ? 'positive' : 'warning';
  return 'neutral';
}

/**
 * Human delta chip. Avoids absurd percentages off a near-zero baseline (e.g. 2→160
 * units reading as "7900%"): a tiny prior period shows "new activity", and any
 * runaway percentage collapses to "way up/down" rather than a meaningless number.
 */
function deltaLabelOf(curr: number, prev: number): string | null {
  const d = pctDelta(curr, prev);
  if (d === null) return null;
  if (prev < 5 && curr > prev) return '▲ new activity';
  const arrow = d > 1 ? '▲' : d < -1 ? '▼' : '—';
  if (Math.abs(d) >= 1000) return `${arrow} ${d > 0 ? 'way up' : 'way down'}`;
  return `${arrow} ${Math.abs(d)}%`;
}

/** The item using the most units right now (for "your most-used item" copy). */
function topUsageItem(items: UsageItem[]): string | null {
  return [...items].sort((a, b) => b.units - a.units)[0]?.name ?? null;
}

/**
 * The item that "sticks out" — used materially more than its own normal. Picks the
 * biggest relative jump among items with meaningful volume (≥5 units), requiring at
 * least a 1.5× rise so a steady month surfaces nothing. Returns null when nothing
 * is unusual. This is the anomaly, not the biggest pile.
 */
function standoutUsageItem(items: UsageItem[]): UsageItem | null {
  const ratio = (i: UsageItem) => i.units / Math.max(i.prevUnits, 1);
  const candidate = items
    .filter((i) => i.units >= 5 && ratio(i) >= 1.5)
    .sort((a, b) => ratio(b) - ratio(a) || b.units - a.units)[0];
  return candidate ?? null;
}

// ── card builders ───────────────────────────────────────────────────────────

function buildUsageCard(u: UsageInput): ReportCard {
  const comparable = u.comparablePeriods ?? !u.coverage;
  const trend = trendOf(comparable ? pctDelta(u.units30d, u.prevUnits30d) : null);
  const standout = standoutUsageItem(u.items);
  let takeaway: string;
  if (!comparable && u.coverage) {
    takeaway = consumptionCoverageLabel(u.coverage);
  } else if (u.units30d === 0) {
    takeaway = 'No consumption recorded in this window yet.';
  } else if (standout && standout.prevUnits <= 0) {
    takeaway = `${standout.name} are new this month — ${fmtCount(standout.units)} used.`;
  } else if (standout) {
    takeaway = `You're using more ${standout.name} than usual — ${fmtCount(standout.units)} vs ${fmtCount(standout.prevUnits)} last month.`;
  } else {
    const top = topUsageItem(u.items);
    takeaway = `Steady month — ${fmtCount(u.units30d)} units used${top ? `, mostly ${top}` : ''}.`;
  }
  return {
    key: 'usage',
    title: 'Usage & consumption',
    metric: fmtCount(u.units30d),
    unit: 'units',
    spark: u.monthlyUnits,
    sparkKind: 'line',
    trend,
    deltaLabel: comparable ? deltaLabelOf(u.units30d, u.prevUnits30d) : null,
    deltaTone: reportDeltaTone('usage', trend),
    takeaway,
    href: '/reports/usage',
    accent: 'aqua',
  };
}

function buildSavingsCard(s: SavingsInput): ReportCard {
  const takeaway =
    s.totalAnnual > 0
      ? `Verified from your invoices — ${fmtCompactMoney(s.totalAnnual)} saved in the last 12 months.`
      : 'Tracked from your invoices — none yet.';
  return {
    key: 'savings',
    title: 'Savings',
    metric: fmtCompactMoney(s.totalAnnual),
    spark: s.monthly,
    sparkKind: 'bar',
    trend: s.lastMonthAdded > 0 ? 'up' : 'flat',
    deltaLabel: s.lastMonthAdded > 0 ? `▲ ${fmtCompactMoney(s.lastMonthAdded)} this mo` : null,
    deltaTone: reportDeltaTone('savings', s.lastMonthAdded > 0 ? 'up' : 'flat'),
    takeaway,
    href: '/reports/savings',
    accent: 'teal',
  };
}

function buildSpendCard(report: SpendReport): ReportCard {
  const { trend, label } = spendTrend(report);
  return {
    key: 'spend',
    title: 'Verified purchase spend',
    metric: spendHeadline(report.current),
    spark: spendSeries(report),
    sparkKind: 'area',
    trend,
    deltaLabel: label,
    deltaTone: reportDeltaTone('spend', trend),
    takeaway: spendCoverage(report.current),
    href: '/reports/spend',
    accent: 'violet',
  };
}

function buildSuppliersCard(report: SpendReport, suppliers: SuppliersInput): ReportCard {
  const count = spendSuppliers(report);
  return {
    key: 'suppliers',
    title: 'Supplier mix',
    metric: String(count),
    unit: 'vendors',
    spark: [],
    sparkKind: 'bar',
    trend: 'flat',
    deltaLabel: suppliers.swapsFound > 0 ? suppliers.swapsFound + ' swaps found' : null,
    deltaTone: reportDeltaTone('suppliers', 'flat'),
    takeaway:
      'Verified purchase suppliers. Original currencies stay separate. ' +
      spendCoverage(report.current),
    href: '/reports/suppliers',
    accent: 'aqua',
  };
}

export function buildReportCards(input: HubInput): ReportCard[] {
  return [
    buildUsageCard(input.usage),
    buildSavingsCard(input.savings),
    buildSpendCard(input.spend),
    buildSuppliersCard(input.spend, input.suppliers),
  ];
}

// ── hero summary ────────────────────────────────────────────────────────────

/**
 * Usage-led hero sentence. Surfaces the anomaly — what you're burning through faster
 * than your own normal — in plain language, since that's what someone scanning the
 * page actually wants to catch. Falls back to a calm total when nothing stands out.
 */
export function buildHubSummary(input: HubInput): string {
  const { units30d, items } = input.usage;
  if (input.usage.coverage && !input.usage.comparablePeriods) {
    return `${fmtCount(units30d)} units of recorded use. ${consumptionCoverageLabel(input.usage.coverage)}`;
  }
  if (units30d <= 0) return 'Your usage report lights up as counts come in.';

  const standout = standoutUsageItem(items);
  if (standout && standout.prevUnits <= 0) {
    return `Heads up — you're suddenly using ${standout.name}: ${fmtCount(standout.units)} this month, none before.`;
  }
  if (standout) {
    return `You're going through ${standout.name} faster than usual — ${fmtCount(standout.units)} this month vs ${fmtCount(standout.prevUnits)} last.`;
  }
  const units = `${fmtCount(units30d)} ${units30d === 1 ? 'unit' : 'units'}`;
  return `You've used ${units} this period — nothing out of the ordinary.`;
}
