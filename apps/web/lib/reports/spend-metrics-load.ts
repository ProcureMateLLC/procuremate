import 'server-only';
import { recordRestockMetric } from '@/lib/observability/restock';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@procuremate/shared-types';
import {
  spendMetricsSchema,
  spendRequestSchema,
  spendWindow,
  type SpendMetrics,
  type SpendRequest,
} from './spend-metrics';
import type { SpendReport } from './spend-report';

export type SpendMetricsClient = Pick<SupabaseClient<Database>, 'rpc'>;
export class SpendReadError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/** The sole read boundary for purchasing reports and their drilldowns/exports. */
export async function loadSpendMetricsV1(
  sb: SpendMetricsClient,
  organizationId: string,
  input: unknown,
): Promise<SpendMetrics> {
  const started = performance.now();
  try {
    const request = spendRequestSchema.parse(input);
    const { data, error } = await sb.rpc('load_spend_metrics_v1', {
      p_org: organizationId,
      p_request: request as Json,
    });
    if (error)
      throw new SpendReadError(
        error.code === 'PT409' || error.code === '40001'
          ? 'Spend changed. Reload the report before continuing.'
          : error.code === '42501'
            ? 'This spend scope is unavailable.'
            : error.code === '22023'
              ? 'The spend filters are invalid.'
              : 'Spend could not be loaded. Try again.',
        error.code === 'PT409' ? 'snapshot_changed' : error.code,
      );
    const result = spendMetricsSchema.safeParse(data);
    if (
      !result.success ||
      result.data.organizationId !== organizationId ||
      JSON.stringify(result.data.request) !== JSON.stringify(request)
    )
      throw new SpendReadError('Spend response could not be verified.', 'invalid_response');
    recordRestockMetric({
      stage: 'spend_read',
      outcome: 'success',
      durationMs: performance.now() - started,
      rows: result.data.coverage.factCount,
      unknownAmounts: result.data.coverage.unknownAmountCount,
      unlocated: result.data.coverage.unlocatedFactCount,
      pendingReview: result.data.coverage.pendingReviewCount,
      sourceAgeMs: null,
    });
    return result.data;
  } catch (error) {
    recordRestockMetric({
      stage: 'spend_read',
      outcome:
        error instanceof SpendReadError
          ? error.code === 'snapshot_changed' || error.code === '40001'
            ? 'changed'
            : error.code === '42501'
              ? 'forbidden'
              : error.code === 'invalid_response'
                ? 'invalid'
                : 'unavailable'
          : 'invalid',
      durationMs: performance.now() - started,
    });
    throw error;
  }
}

/** Streaming callers may keep rows only after the final, consistent page succeeds. */
export async function loadAllSpendFactsV1(
  sb: SpendMetricsClient,
  organizationId: string,
  input: SpendRequest,
) {
  const started = performance.now();
  let page = await loadSpendMetricsV1(sb, organizationId, {
    ...input,
    cursor: null,
    pageSize: 500,
  });
  const initial = page;
  const facts: SpendMetrics['facts'] = [];
  const seen = new Set<string>();
  const accept = () => {
    if (
      page.fingerprint !== initial.fingerprint ||
      page.coverage.factCount !== initial.coverage.factCount
    )
      throw new SpendReadError('Spend changed. Reload the export.', 'snapshot_changed');
    const remaining = initial.coverage.factCount - facts.length;
    if (page.facts.length !== Math.min(500, remaining))
      throw new SpendReadError('Spend export did not reconcile.', 'invalid_response');
    let previous = facts.at(-1)?.id;
    for (const fact of page.facts) {
      if (seen.has(fact.id) || (previous && fact.id <= previous))
        throw new SpendReadError('Spend export did not reconcile.', 'invalid_response');
      seen.add(fact.id);
      previous = fact.id;
    }
    facts.push(...page.facts);
    const expectedNext =
      facts.length < initial.coverage.factCount
        ? initial.fingerprint + ':' + facts.at(-1)!.id
        : null;
    if (page.next !== expectedNext)
      throw new SpendReadError('Spend export cursor could not be verified.', 'invalid_response');
  };
  try {
    accept();
    while (page.next) {
      page = await loadSpendMetricsV1(sb, organizationId, {
        ...input,
        pageSize: 500,
        cursor: page.next,
      });
      accept();
    }
    recordRestockMetric({
      stage: 'spend_export',
      outcome: 'success',
      durationMs: performance.now() - started,
      rows: facts.length,
    });
    return { metrics: initial, facts };
  } catch (error) {
    recordRestockMetric({
      stage: 'spend_export',
      outcome: 'invalid',
      durationMs: performance.now() - started,
    });
    throw error;
  }
}

export async function loadSpendReport(
  sb: SpendMetricsClient,
  organizationId: string,
  now = new Date(),
  timezone = 'UTC',
  filters: Partial<SpendRequest['filters']> = {},
): Promise<SpendReport> {
  const window = spendWindow(now, timezone);
  const request = { start: window.start, end: window.end, timezone, amountBasis: 'gross', filters };
  const [current, previous, monthly, cash, commitments] = await Promise.all([
    loadSpendMetricsV1(sb, organizationId, { ...request, dateBasis: 'purchase_business_date' }),
    loadSpendMetricsV1(sb, organizationId, {
      ...request,
      start: window.previousStart,
      end: window.start,
      dateBasis: 'purchase_business_date',
    }),
    loadSpendMetricsV1(sb, organizationId, {
      ...request,
      start: window.monthStart,
      dateBasis: 'purchase_business_date',
    }),
    loadSpendMetricsV1(sb, organizationId, { ...request, dateBasis: 'payment_settlement_at' }),
    loadSpendMetricsV1(sb, organizationId, { ...request, dateBasis: 'commitment_at' }),
  ]);
  return { window, current, previous, monthly, cash, commitments };
}
