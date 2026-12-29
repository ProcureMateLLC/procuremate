import { z } from 'zod';
import type { QuantityChange } from './burn-rate';

const instant = z.iso.datetime({ offset: true });
const interval = z
  .strictObject({ from: instant, through: instant })
  .refine((v) => Date.parse(v.from) < Date.parse(v.through), 'Coverage end must follow start');
export const consumptionCoverageSchema = z
  .strictObject({
    version: z.literal('consumption-coverage-v1'),
    sourceKey: z.string().min(1).max(500),
    evidenceId: z.string().min(1).max(500),
    ownAnalytics: z.boolean(),
    verifiedFrom: instant,
    verifiedThrough: instant,
    interruptions: z
      .array(
        interval.safeExtend({
          reason: z.enum(['missing_sync', 'closed', 'stockout']),
        }),
      )
      .max(500),
  })
  .refine((v) => Date.parse(v.verifiedFrom) < Date.parse(v.verifiedThrough));

export type ConsumptionSubtype = 'sale' | 'waste' | 'internal_consumption' | 'unknown';
export interface ConsumptionMetadata {
  seriesKey: string;
  precision: 'instant' | 'date' | 'recorded_local';
  subtype: ConsumptionSubtype;
  coverage: unknown;
  window: { start: string; end: string } | null;
}
export interface ConsumptionAnalysis {
  status: 'empty' | 'unknown' | 'partial' | 'complete' | 'interrupted';
  observedUnits: number;
  coveredDays: number | null;
  dataPoints: number;
  unitsPerDay: number | null;
  reasons: string[];
  subtypes: Record<ConsumptionSubtype, number>;
}
const DAY = 86_400_000;
type Range = [number, number];
function union(ranges: Range[]): Range[] {
  const result: Range[] = [];
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
    const last = result.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else result.push([start, end]);
  }
  return result;
}

/** A baseline over attested time, never event-span or upload-span inference. */
export function analyzeConsumption(changes: readonly QuantityChange[]): ConsumptionAnalysis {
  const uses = changes.filter((c) => Number.isFinite(c.quantityDelta) && c.quantityDelta < 0);
  const result: ConsumptionAnalysis = {
    status: uses.length ? 'unknown' : 'empty',
    observedUnits: 0,
    coveredDays: null,
    dataPoints: 0,
    unitsPerDay: null,
    reasons: [],
    subtypes: { sale: 0, waste: 0, internal_consumption: 0, unknown: 0 },
  };
  for (const use of uses) {
    result.observedUnits += -use.quantityDelta;
    result.subtypes[use.usage?.subtype ?? 'unknown'] += -use.quantityDelta;
  }
  if (!uses.length) return result;
  if (uses.some((c) => !c.usage)) {
    result.reasons = ['coverage_unknown'];
    return result;
  }
  const groups = new Map<string, QuantityChange[]>();
  for (const use of uses) {
    const key = use.usage!.seriesKey;
    const group = groups.get(key) ?? [];
    group.push(use);
    groups.set(key, group);
  }
  let rate = 0;
  let minDays = Infinity;
  let partial = false;
  const reasons = new Set<string>();
  for (const group of groups.values()) {
    const firstWindow = group[0]!.usage!.window;
    const start = Date.parse(firstWindow?.start ?? '');
    const end = Date.parse(firstWindow?.end ?? '');
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
      reasons.add('window_unknown');
      continue;
    }
    const ranges: Range[] = [];
    const sources = new Set<string>();
    let invalid = false;
    for (const change of group) {
      const usage = change.usage!;
      if (usage.window?.start !== firstWindow?.start || usage.window?.end !== firstWindow?.end) {
        reasons.add('window_conflict');
        invalid = true;
      }
      if (usage.precision === 'date') {
        reasons.add('date_only_history');
        invalid = true;
      }
      const parsed = consumptionCoverageSchema.safeParse(usage.coverage);
      if (!parsed.success || !parsed.data.ownAnalytics) {
        reasons.add(parsed.success ? 'source_restricted' : 'coverage_unknown');
        invalid = true;
        continue;
      }
      const coverage = parsed.data;
      sources.add(coverage.sourceKey);
      const from = Math.max(start, Date.parse(coverage.verifiedFrom));
      const through = Math.min(end, Date.parse(coverage.verifiedThrough));
      if (from < through) ranges.push([from, through]);
      for (const gap of coverage.interruptions) {
        if (Date.parse(gap.from) < end && Date.parse(gap.through) > start) {
          reasons.add(gap.reason);
          invalid = true;
        }
      }
    }
    if (sources.size > 1) {
      reasons.add('source_conflict');
      invalid = true;
    }
    const covered = union(ranges);
    if (!covered.length) {
      reasons.add('coverage_unknown');
      continue;
    }
    if (covered.length > 1) {
      reasons.add('missing_sync');
      invalid = true;
    }
    const days = covered.reduce((sum, [from, through]) => sum + (through - from) / DAY, 0);
    minDays = Math.min(minDays, days);
    partial ||= days < (end - start) / DAY;
    // Historical rates can be displayed as observed totals; an uncovered tail must
    // not silently drive a current reorder deadline without a bound freshness rule.
    if (covered.at(-1)![1] < end) {
      reasons.add('uncovered_tail');
      invalid = true;
    }
    const observed = group.filter((c) =>
      covered.some(
        ([from, through]) => c.createdAt.getTime() >= from && c.createdAt.getTime() < through,
      ),
    );
    result.dataPoints += observed.length;
    if (observed.length < 3) {
      reasons.add('insufficient_samples');
      invalid = true;
    }
    if (!invalid) rate += observed.reduce((sum, c) => sum - c.quantityDelta, 0) / days;
  }
  result.coveredDays = Number.isFinite(minDays) ? minDays : null;
  result.reasons = [...reasons].sort();
  result.status = ['closed', 'stockout', 'missing_sync'].some((r) => reasons.has(r))
    ? 'interrupted'
    : reasons.size
      ? 'unknown'
      : partial
        ? 'partial'
        : 'complete';
  result.unitsPerDay = reasons.size || !Number.isFinite(rate) ? null : rate;
  return result;
}

export function consumptionCoverageLabel(analysis: ConsumptionAnalysis): string {
  if (analysis.status === 'empty')
    return 'No eligible use recorded. Coverage is unknown; this is not observed zero use.';
  if (analysis.status === 'complete') return 'Recorded use within verified source coverage.';
  if (analysis.status === 'partial')
    return `Partial history: ${analysis.coveredDays?.toFixed(1) ?? 'unknown'} verified days. Missing days are not zero use.`;
  if (analysis.status === 'interrupted')
    return 'Usage coverage is interrupted by missing sync, closed days or stockouts. Verify history before relying on a rate.';
  return 'Observed use only; coverage or timing is insufficient for a reliable rate.';
}

/** Re-scope the same evidence for a report period; ingestion time never enters it. */
export function analyzeConsumptionWindow(
  changes: readonly QuantityChange[],
  start: Date,
  end: Date,
): ConsumptionAnalysis {
  return analyzeConsumption(
    changes
      .filter((c) => c.createdAt >= start && c.createdAt < end)
      .map((c) => ({
        ...c,
        usage: c.usage
          ? {
              ...c.usage,
              window: { start: start.toISOString(), end: end.toISOString() },
            }
          : undefined,
      })),
  );
}
