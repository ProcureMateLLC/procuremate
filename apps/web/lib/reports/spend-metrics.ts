import { z } from 'zod';

export const SPEND_METRIC_VERSION = 'spend-metrics-v1';
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const minor = z
  .string()
  .regex(/^(0|-?[1-9]\d*)$/)
  .max(80);
const currency = z.string().regex(/^[A-Z]{3}$/);
const exponent = z.number().int().min(0).max(18);
const ids = z.array(z.uuid()).max(1000).nullable().default(null);
export const spendRequestSchema = z
  .strictObject({
    start: z.iso.date(),
    end: z.iso.date(),
    timezone: z
      .string()
      .min(1)
      .max(100)
      .refine((zone) => {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: zone }).format();
          return true;
        } catch {
          return false;
        }
      }, 'Unknown reporting timezone'),
    dateBasis: z.enum(['purchase_business_date', 'payment_settlement_at', 'commitment_at']),
    amountBasis: z.enum(['gross', 'merchandise_net']),
    currencyMode: z.literal('group_original').default('group_original'),
    filters: z
      .strictObject({
        roomIds: ids,
        buildingIds: ids,
        productIds: ids,
        supplier: z.string().trim().min(1).max(300).nullable().default(null),
        category: z.string().trim().min(1).max(300).nullable().default(null),
        buyerId: z.uuid().nullable().default(null),
        buyerScope: z.enum(['all', 'team', 'buyer']).default('all'),
        currency: currency.nullable().default(null),
      })
      .default({
        roomIds: null,
        buildingIds: null,
        productIds: null,
        supplier: null,
        category: null,
        buyerId: null,
        buyerScope: 'all',
        currency: null,
      }),
    pageSize: z.number().int().min(1).max(500).default(100),
    cursor: z
      .string()
      .regex(/^[a-f0-9]{64}:[a-f0-9-]{36}$/)
      .nullable()
      .default(null),
  })
  .superRefine((value, ctx) => {
    if (value.start >= value.end)
      ctx.addIssue({ code: 'custom', message: 'Window end must follow start' });
    if ((value.filters.buyerScope === 'buyer') !== (value.filters.buyerId !== null))
      ctx.addIssue({ code: 'custom', message: 'A buyer filter requires its explicit buyer ID' });
  });
export type SpendRequest = z.infer<typeof spendRequestSchema>;

export const spendMoneySchema = z.strictObject({
  currency,
  exponent,
  amountMinor: minor.nullable(),
});
export type SpendMoney = z.infer<typeof spendMoneySchema>;
export const spendBucketSchema = spendMoneySchema.extend({
  dimension: z.enum([
    'total',
    'supplier',
    'category',
    'product',
    'buyer',
    'month',
    'room',
    'building',
  ]),
  key: z.string().nullable(),
  label: z.string(),
  knownMinor: minor,
  factCount: count,
  unknownAmountCount: count,
  unknownQuantityCount: count,
  unallocatedMinor: minor.nullable(),
  unmatchedMinor: minor.nullable(),
});
export type SpendBucket = z.infer<typeof spendBucketSchema>;
export const spendFactSchema = z.strictObject({
  id: z.uuid(),
  claimId: z.uuid(),
  contributingFactIds: z.array(z.uuid()),
  measureKind: z.enum([
    'verified_purchase',
    'supplier_credit',
    'cash_settlement',
    'cash_refund',
    'order_commitment',
  ]),
  amountMinor: minor.nullable(),
  sourceAmountMinor: minor,
  currency,
  exponent,
  sourceAmountBasis: z.enum(['gross', 'merchandise_net', 'cash']),
  businessDate: z.iso.date(),
  effectiveDate: z.iso.date(),
  occurredAt: z.iso.datetime({ offset: true }).nullable(),
  datePrecision: z.enum(['date', 'instant']),
  originalEventId: z.uuid().nullable(),
  productId: z.uuid().nullable(),
  inventoryItemId: z.uuid().nullable(),
  itemName: z.string().nullable(),
  roomId: z.uuid().nullable(),
  buildingId: z.uuid().nullable(),
  supplier: z.string().nullable(),
  category: z.string().nullable(),
  buyerId: z.uuid().nullable(),
  quantity: z.string().nullable(),
  unit: z.string().nullable(),
  unallocatedMinor: minor.nullable(),
  unmatchedMinor: minor.nullable(),
});
export type SpendFact = z.infer<typeof spendFactSchema>;
export const spendMetricsSchema = z
  .strictObject({
    metricVersion: z.literal(SPEND_METRIC_VERSION),
    contractVersion: z.literal('restock-v2-binding-2026-10-25-draft.1'),
    organizationId: z.uuid(),
    request: spendRequestSchema,
    view: z.enum(['purchase', 'cash', 'commitment']),
    buckets: z.array(spendBucketSchema),
    facts: z.array(spendFactSchema),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    next: z.string().nullable(),
    coverage: z.strictObject({
      complete: z.literal(true),
      scope: z.literal('recorded_facts'),
      sourceCoverage: z.literal('unknown'),
      factCount: count,
      excludedFactCount: count,
      unknownAmountCount: count,
      unlocatedFactCount: count,
      unverifiedOrganizationCount: count,
      unverifiedUnknownDateCount: count,
      pendingReviewCount: count,
    }),
    freshness: z.strictObject({
      analyticsReadAt: z.iso.datetime({ offset: true }),
      latestIngestedAt: z.iso.datetime({ offset: true }).nullable(),
      sourceSync: z.null(),
      effectiveThrough: z.null(),
    }),
  })
  .superRefine((value, ctx) => {
    const totals = value.buckets.filter((bucket) => bucket.dimension === 'total');
    if (totals.reduce((sum, bucket) => sum + bucket.factCount, 0) !== value.coverage.factCount)
      ctx.addIssue({ code: 'custom', message: 'Spend totals do not reconcile to their facts' });
    if (new Set(value.facts.map((fact) => fact.id)).size !== value.facts.length)
      ctx.addIssue({ code: 'custom', message: 'Duplicate drilldown fact' });
    for (const bucket of value.buckets) {
      if (bucket.unknownAmountCount > 0 !== (bucket.amountMinor === null))
        ctx.addIssue({ code: 'custom', message: 'Unknown amount presented as a total' });
    }
  });
export type SpendMetrics = z.infer<typeof spendMetricsSchema>;

/** Group already verified service amounts, e.g. export reconciliation. No FX or fallback zero. */
export function groupSpendAmounts(rows: readonly SpendMoney[]): SpendMoney[] {
  const groups = new Map<string, SpendMoney>();
  for (const row of rows) {
    spendMoneySchema.parse({
      currency: row.currency,
      exponent: row.exponent,
      amountMinor: row.amountMinor,
    });
    const key = `${row.currency}:${row.exponent}`;
    const current = groups.get(key);
    groups.set(key, {
      currency: row.currency,
      exponent: row.exponent,
      amountMinor:
        current?.amountMinor === null || row.amountMinor === null
          ? null
          : (BigInt(current?.amountMinor ?? '0') + BigInt(row.amountMinor)).toString(),
    });
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value);
}

export function formatSpendMoney(money: SpendMoney): string {
  spendMoneySchema.parse({
    currency: money.currency,
    exponent: money.exponent,
    amountMinor: money.amountMinor,
  });
  if (money.amountMinor === null) return `${money.currency} amount unknown`;
  const negative = money.amountMinor.startsWith('-');
  const digits = (negative ? money.amountMinor.slice(1) : money.amountMinor).padStart(
    money.exponent + 1,
    '0',
  );
  const whole = money.exponent ? digits.slice(0, -money.exponent) : digits;
  return `${money.currency} ${negative ? '-' : ''}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${money.exponent ? '.' + digits.slice(-money.exponent) : ''}`;
}

/** Calendar-day windows retain date-only purchasing evidence in the declared zone. */
export function spendWindow(now = new Date(), timezone = 'UTC') {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (name: string) => Number(parts.find((p) => p.type === name)!.value);
  const day = new Date(Date.UTC(part('year'), part('month') - 1, part('day')));
  const iso = (date: Date) => date.toISOString().slice(0, 10);
  const end = new Date(day);
  end.setUTCDate(end.getUTCDate() + 1);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 30);
  const previous = new Date(start);
  previous.setUTCDate(previous.getUTCDate() - 30);
  const month = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() - 5, 1));
  return {
    start: iso(start),
    end: iso(end),
    previousStart: iso(previous),
    monthStart: iso(month),
    timezone,
  };
}

/** Export text is quoted and neutralizes spreadsheet formulas in evidence labels. */
export function spendFactsCsv(metrics: SpendMetrics, facts: readonly SpendFact[]): string {
  const cell = (value: string | number | null) => {
    const text = value === null ? '' : String(value);
    const safe = /^[\s]*[=+@-]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  const header = [
    'fact_id',
    'claim_id',
    'measure',
    'effective_date',
    'business_date',
    'date_precision',
    'currency',
    'exponent',
    'amount_minor',
    'amount_known',
    'original_amount_minor',
    'original_basis',
    'quantity',
    'unit',
    'supplier',
    'category',
    'product_id',
    'item_name',
    'room_id_current_allocation',
    'building_id_current_allocation',
    'buyer_id',
    'unallocated_minor',
    'unmatched_minor',
    'contributing_fact_ids',
    'view',
    'date_basis',
    'amount_basis',
    'window_start_inclusive',
    'window_end_exclusive',
    'timezone',
    'filters',
    'metric_version',
    'contract_version',
    'fingerprint',
    'coverage_scope',
    'source_coverage',
    'excluded_fact_count',
    'unknown_amount_count',
  ];
  const rows = facts.map((fact) => [
    fact.id,
    fact.claimId,
    fact.measureKind,
    fact.effectiveDate,
    fact.businessDate,
    fact.datePrecision,
    fact.currency,
    fact.exponent,
    fact.amountMinor,
    fact.amountMinor === null ? 'unknown' : 'known',
    fact.sourceAmountMinor,
    fact.sourceAmountBasis,
    fact.quantity,
    fact.unit,
    fact.supplier,
    fact.category,
    fact.productId,
    fact.itemName,
    fact.roomId,
    fact.buildingId,
    fact.buyerId,
    fact.unallocatedMinor,
    fact.unmatchedMinor,
    fact.contributingFactIds.join('|'),
    metrics.view,
    metrics.request.dateBasis,
    metrics.view === 'cash' ? 'cash' : metrics.request.amountBasis,
    metrics.request.start,
    metrics.request.end,
    metrics.request.timezone,
    JSON.stringify(metrics.request.filters),
    metrics.metricVersion,
    metrics.contractVersion,
    metrics.fingerprint,
    metrics.coverage.scope,
    metrics.coverage.sourceCoverage,
    metrics.coverage.excludedFactCount,
    metrics.coverage.unknownAmountCount,
  ]);
  return [header, ...rows].map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n';
}

/** Start sending only after all pages reconcile. Stream bytes without a buffered payload limit. */
export function spendFactsCsvStream(
  metrics: SpendMetrics,
  facts: readonly SpendFact[],
): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(spendFactsCsv(metrics, facts));
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + 64 * 1024, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
}
