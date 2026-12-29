import {
  formatSpendMoney,
  type SpendBucket,
  type SpendMetrics,
  type SpendMoney,
  type spendWindow,
} from './spend-metrics';

export interface SpendReport {
  window: ReturnType<typeof spendWindow>;
  current: SpendMetrics;
  previous: SpendMetrics;
  monthly: SpendMetrics;
  cash: SpendMetrics;
  commitments: SpendMetrics;
}
export function spendTotals(metrics: SpendMetrics): SpendBucket[] {
  return metrics.buckets.filter((b) => b.dimension === 'total');
}
export function spendHeadline(metrics: SpendMetrics): string {
  const groups = spendTotals(metrics);
  if (!groups.length)
    return metrics.coverage.excludedFactCount ? 'Evidence restricted' : 'No verified facts';
  if (groups.length > 1)
    return new Set(groups.map((g) => g.currency)).size > 1
      ? `${new Set(groups.map((g) => g.currency)).size} currencies`
      : `${groups[0]!.currency}: different precisions`;
  return formatSpendMoney(groups[0]!);
}
export function spendCoverage(metrics: SpendMetrics): string {
  const c = metrics.coverage;
  const notes = [
    metrics.view === 'purchase'
      ? 'Captured spend, not all company spending. Verified purchases less linked supplier credits; source coverage is not yet certified.'
      : metrics.view === 'cash'
        ? 'Captured payment evidence only; source coverage is not yet certified.'
        : 'Captured order evidence only; source coverage is not yet certified.',
  ];
  if (c.unknownAmountCount)
    notes.push(`${c.unknownAmountCount} facts have unknown amounts for this basis.`);
  if (c.excludedFactCount) notes.push(`${c.excludedFactCount} source-restricted facts excluded.`);
  if (c.unverifiedOrganizationCount)
    notes.push(`${c.unverifiedOrganizationCount} unverified records in the workspace excluded.`);
  if (c.pendingReviewCount) notes.push(`${c.pendingReviewCount} purchase reviews pending.`);
  if (c.unlocatedFactCount)
    notes.push(
      `${c.unlocatedFactCount} ${c.unlocatedFactCount === 1 ? 'fact has' : 'facts have'} no room allocation.`,
    );
  return notes.join(' ');
}
/** An empty scoped read says nothing about unrecorded or out-of-window payments. */
export function spendEmptyState(metrics: SpendMetrics): string {
  if (metrics.view === 'cash')
    return metrics.coverage.excludedFactCount
      ? 'Payment status unknown. Payment evidence is restricted in this scope.'
      : 'Payment status unknown. No eligible payment evidence is recorded in this scope.';
  if (metrics.coverage.excludedFactCount) return 'Evidence is restricted in this scope.';
  return metrics.view === 'purchase'
    ? 'No eligible verified purchases in this scope. Review purchase evidence to complete the record.'
    : 'No eligible order commitments recorded in this scope.';
}
/** Ratios are computed from exact integers. These are display percentages, never money. */
export function spendPercent(part: SpendMoney, total: SpendMoney): number | null {
  if (
    part.currency !== total.currency ||
    part.exponent !== total.exponent ||
    part.amountMinor === null ||
    total.amountMinor === null ||
    BigInt(total.amountMinor) <= 0n
  )
    return null;
  const numerator = BigInt(part.amountMinor) * 100n;
  const denominator = BigInt(total.amountMinor);
  const result =
    (numerator + (numerator >= 0n ? denominator / 2n : -denominator / 2n)) / denominator;
  return result >= BigInt(Number.MIN_SAFE_INTEGER) && result <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(result)
    : null;
}
export function spendTrend(report: SpendReport): {
  trend: 'up' | 'down' | 'flat';
  label: string | null;
} {
  const current = spendTotals(report.current),
    previous = spendTotals(report.previous);
  if (current.length !== 1 || previous.length !== 1) return { trend: 'flat', label: null };
  const c = current[0]!,
    p = previous[0]!;
  if (
    c.currency !== p.currency ||
    c.exponent !== p.exponent ||
    c.amountMinor === null ||
    p.amountMinor === null ||
    BigInt(p.amountMinor) <= 0n
  )
    return { trend: 'flat', label: null };
  const delta = BigInt(c.amountMinor) - BigInt(p.amountMinor);
  const percent = spendPercent({ ...c, amountMinor: delta.toString() }, p);
  if (percent === null) return { trend: delta > 0n ? 'up' : 'down', label: 'Large change' };
  const trend = Math.abs(percent) <= 1 ? 'flat' : percent > 0 ? 'up' : 'down';
  return {
    trend,
    label: `${trend === 'up' ? '▲' : trend === 'down' ? '▼' : '—'} ${Math.abs(percent) >= 1000 ? 'over 1,000' : Math.abs(percent)}%`,
  };
}
/** Approximate chart coordinates only. Exact money remains in the labels/tables. */
export function spendSeries(report: SpendReport): number[] {
  const totals = spendTotals(report.monthly);
  if (totals.length !== 1 || totals[0]!.amountMinor === null) return [];
  const total = totals[0]!;
  const points = Array.from({ length: 6 }, (_, i) => {
    const month = new Date(report.window.monthStart + 'T00:00:00Z');
    month.setUTCMonth(month.getUTCMonth() + i);
    const bucket = report.monthly.buckets.find(
      (b) =>
        b.dimension === 'month' &&
        b.key === month.toISOString().slice(0, 7) &&
        b.currency === total.currency &&
        b.exponent === total.exponent,
    );
    return bucket?.amountMinor === null ? null : BigInt(bucket?.amountMinor ?? '0');
  });
  if (
    points.some(
      (p) =>
        p === null || p > BigInt(Number.MAX_SAFE_INTEGER) || p < BigInt(Number.MIN_SAFE_INTEGER),
    )
  )
    return [];
  return points.map((p) => Number(p!) / 10 ** total.exponent);
}
export function spendSuppliers(report: SpendReport) {
  const rows = report.current.buckets.filter((b) => b.dimension === 'supplier' && b.key !== null);
  return new Set(rows.map((r) => r.key)).size;
}
