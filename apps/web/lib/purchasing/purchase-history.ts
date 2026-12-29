import { z } from 'zod';

export const PURCHASE_HISTORY_VERSION = 'purchase-history-v1';
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const integer = z
  .string()
  .regex(/^-?(0|[1-9]\d*)$/)
  .max(80);
const cursor = z.string().regex(/^(invoice|order|spend_event):[a-f0-9-]{36}$/);
const measure = z.enum([
  'order_commitment',
  'verified_purchase',
  'supplier_credit',
  'cash_settlement',
  'cash_refund',
]);
const basis = z.enum(['gross', 'merchandise_net', 'cash']);
const classification = z.enum([
  'verified_fact',
  'evidence_only',
  'unverified_intent',
  'needs_review',
  'rejected',
  'excluded',
  'source_changed',
  'pending',
]);
const fact = z.strictObject({
  id: z.uuid(),
  claimId: z.uuid(),
  measureKind: measure,
  amountMinor: integer,
  currency: z.string().regex(/^[A-Z]{3}$/),
  exponent: z.number().int().min(0).max(18),
  amountBasis: basis,
  businessDate: z.iso.date(),
  occurredAt: z.iso.datetime({ offset: true }).nullable(),
  quantity: z.string().nullable(),
  unit: z.string().nullable(),
  originalEventId: z.uuid().nullable(),
  unallocatedMinor: integer,
  ownAnalytics: z.boolean(),
});
export const purchaseHistoryEntrySchema = z
  .strictObject({
    key: cursor,
    sourceType: z.enum(['invoice', 'order', 'spend_event']),
    sourceId: z.uuid(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    recordedAt: z.iso.datetime({ offset: true }),
    classification,
    reason: z.enum([
      'explicit_purchase_evidence_link',
      'confirmed_source_path_changed',
      'financial_review_rejected',
      'financial_confirmation_required',
      'order_currency_and_commitment_unverified',
      'existing_verified_fact',
      'source_analytics_ineligible',
      'unit_price_is_not_purchase',
      'source_removed_after_snapshot',
      'source_changed_after_snapshot',
      'scan_not_processed',
    ]),
    legacy: z
      .strictObject({
        amount: z
          .string()
          .regex(/^-?\d+(\.\d+)?$/)
          .nullable(),
        currency: z.null(),
        basis: z.enum([
          'document_total',
          'maximum_order_exposure',
          'order_total_minor_unknown_currency',
          'unit_price_only',
        ]),
        quantity: z.string().nullable(),
        storedDate: z.string().nullable(),
      })
      .nullable(),
    fact: fact.nullable(),
    linkedFactIds: z.array(z.uuid()),
  })
  .superRefine((entry, ctx) => {
    if (entry.key !== `${entry.sourceType}:${entry.sourceId}`)
      ctx.addIssue({ code: 'custom', message: 'History source identity differs' });
    if (
      entry.classification === 'verified_fact' &&
      (!entry.fact?.ownAnalytics || entry.fact.id !== entry.sourceId)
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Included history requires its eligible original fact',
      });
    if (
      entry.classification === 'evidence_only' &&
      (entry.fact !== null || !entry.linkedFactIds.length)
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Evidence must link existing facts without counting again',
      });
  });
const summary = z
  .strictObject({
    complete: z.boolean(),
    totalCount: count,
    pendingCount: count,
    excludedCount: count,
    evidenceOnlyCount: count,
    unknownCurrencyCount: count,
    unknownAmountCount: count,
    legacyTotalsComparable: z.literal(false),
    amounts: z
      .array(
        z.strictObject({
          currency: z.string().regex(/^[A-Z]{3}$/),
          exponent: z.number().int().min(0).max(18),
          measureKind: measure,
          amountBasis: basis,
          includedCount: count,
          includedMinor: integer,
          excludedCount: count,
          excludedMinor: integer,
          unallocatedCount: count,
          unallocatedMinor: integer,
        }),
      )
      .nullable(),
  })
  .superRefine((value, ctx) => {
    if (
      value.complete !== (value.pendingCount === 0) ||
      value.complete !== (value.amounts !== null)
    )
      ctx.addIssue({ code: 'custom', message: 'Incomplete history cannot supply complete totals' });
    const keys =
      value.amounts?.map(
        (row) => `${row.currency}:${row.exponent}:${row.measureKind}:${row.amountBasis}`,
      ) ?? [];
    if (new Set(keys).size !== keys.length)
      ctx.addIssue({ code: 'custom', message: 'Duplicate history amount group' });
  });
export const purchaseHistoryPageSchema = z
  .strictObject({
    version: z.literal(PURCHASE_HISTORY_VERSION),
    contractVersion: z.literal('restock-v2-binding-2026-10-25-draft.1'),
    runId: z.uuid().nullable(),
    mode: z.enum(['dry_run', 'recorded']),
    asOf: z.iso.datetime({ offset: true }),
    entries: z.array(purchaseHistoryEntrySchema).max(100),
    nextCursor: cursor.nullable(),
    summary,
  })
  .superRefine((page, ctx) => {
    if ((page.mode === 'dry_run') !== (page.runId === null))
      ctx.addIssue({ code: 'custom', message: 'History mode differs from run identity' });
    const keys = page.entries.map((row) => row.key);
    if (keys.some((key, index) => index > 0 && key <= keys[index - 1]!))
      ctx.addIssue({ code: 'custom', message: 'History entries are not uniquely ordered' });
    if (page.nextCursor !== null && page.nextCursor !== keys.at(-1))
      ctx.addIssue({ code: 'custom', message: 'History cursor skips unreturned evidence' });
  });
export const purchaseHistoryQuerySchema = z.strictObject({
  runId: z.uuid().optional(),
  after: cursor.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(100),
});
export const purchaseHistoryCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    version: z.literal(PURCHASE_HISTORY_VERSION),
    action: z.literal('start'),
    runId: z.uuid(),
  }),
  z.strictObject({
    version: z.literal(PURCHASE_HISTORY_VERSION),
    action: z.literal('process'),
    runId: z.uuid(),
    batchId: z.uuid(),
    limit: z.number().int().min(1).max(100).default(100),
  }),
]);
export const purchaseHistoryStartSchema = z.strictObject({
  version: z.literal(PURCHASE_HISTORY_VERSION),
  runId: z.uuid(),
  asOf: z.iso.datetime({ offset: true }),
  sourceCount: count,
});
export const purchaseHistoryBatchSchema = z
  .strictObject({
    version: z.literal(PURCHASE_HISTORY_VERSION),
    runId: z.uuid(),
    batchId: z.uuid(),
    processedCount: count.max(100),
    remainingCount: count,
    complete: z.boolean(),
    processedKeys: z.array(cursor).max(100),
  })
  .superRefine((receipt, ctx) => {
    if (
      receipt.processedCount !== receipt.processedKeys.length ||
      new Set(receipt.processedKeys).size !== receipt.processedCount ||
      receipt.complete !== (receipt.remainingCount === 0)
    )
      ctx.addIssue({ code: 'custom', message: 'Incomplete history processing receipt' });
  });
export type PurchaseHistoryPage = z.infer<typeof purchaseHistoryPageSchema>;

/** A cutover explanation, not another spend engine. Legacy currency was never
 * stored and accepting a recommendation selected only a unit price. A numeric
 * old/new delta would pretend those incompatible measures were comparable. */
export function explainPurchaseHistory(page: PurchaseHistoryPage) {
  return {
    totalsComparable: false as const,
    differences: [
      'Verified purchases, commitments, supplier credits and cash remain separate measures.',
      'Receiving approval and paid_at are not financial confirmation or settlement evidence.',
      'Legacy recommendation acceptance contains a unit price, not a verified full purchase.',
      'Unknown currency values remain on individual source rows; no currency or exchange rate is inferred.',
      ...(page.summary.evidenceOnlyCount
        ? ['Linked invoices and orders describe existing facts and are not counted again.']
        : []),
      ...(!page.summary.complete
        ? ['Processing is incomplete; complete monetary totals are unavailable.']
        : []),
    ],
    resolution:
      'Review unresolved source evidence through purchase confirmation, then start a new scan. Recorded scans retain their original membership and versions.',
  };
}
