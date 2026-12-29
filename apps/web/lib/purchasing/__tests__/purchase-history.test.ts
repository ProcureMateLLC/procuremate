import { describe, expect, it } from 'vitest';
import {
  explainPurchaseHistory,
  purchaseHistoryPageSchema,
  purchaseHistoryBatchSchema,
  purchaseHistoryCommandSchema,
} from '../purchase-history';

const id = '65800000-0000-4000-8000-000000000001';
const entry = {
  key: `spend_event:${id}`,
  sourceType: 'spend_event',
  sourceId: id,
  fingerprint: 'a'.repeat(64),
  recordedAt: '2026-10-25T12:00:00+00:00',
  classification: 'verified_fact',
  reason: 'existing_verified_fact',
  legacy: null,
  linkedFactIds: [],
  fact: {
    id,
    claimId: id,
    measureKind: 'verified_purchase',
    amountMinor: '9007199254740993',
    currency: 'JPY',
    exponent: 0,
    amountBasis: 'gross',
    businessDate: '2024-02-29',
    occurredAt: null,
    quantity: null,
    unit: null,
    originalEventId: null,
    unallocatedMinor: '9007199254740993',
    ownAnalytics: true,
  },
};
const page = () => ({
  version: 'purchase-history-v1',
  contractVersion: 'restock-v2-binding-2026-10-25-draft.1',
  runId: null,
  mode: 'dry_run',
  asOf: '2026-10-25T12:00:00+00:00',
  entries: [structuredClone(entry)],
  nextCursor: null,
  summary: {
    complete: true,
    totalCount: 1,
    pendingCount: 0,
    excludedCount: 0,
    evidenceOnlyCount: 0,
    unknownCurrencyCount: 0,
    unknownAmountCount: 0,
    legacyTotalsComparable: false,
    amounts: [
      {
        currency: 'JPY',
        exponent: 0,
        measureKind: 'verified_purchase',
        amountBasis: 'gross',
        includedCount: 1,
        includedMinor: '9007199254740993',
        excludedCount: 0,
        excludedMinor: '0',
        unallocatedCount: 1,
        unallocatedMinor: '9007199254740993',
      },
    ],
  },
});
describe('historical cutover contract', () => {
  it('preserves large exact amounts, original dates, unknown units and separate measures', () => {
    const parsed = purchaseHistoryPageSchema.parse(page());
    expect(parsed.entries[0]?.fact).toMatchObject({
      amountMinor: '9007199254740993',
      businessDate: '2024-02-29',
      quantity: null,
    });
    expect(explainPurchaseHistory(parsed).totalsComparable).toBe(false);
    expect(explainPurchaseHistory(parsed).differences.join(' ')).toContain('unit price');
  });
  it('rejects falsely complete partial totals', () => {
    const input = page();
    input.summary.pendingCount = 1;
    expect(purchaseHistoryPageSchema.safeParse(input).success).toBe(false);
    expect(
      purchaseHistoryPageSchema.safeParse({
        ...input,
        summary: { ...input.summary, complete: false, amounts: null },
      }).success,
    ).toBe(true);
  });
  it('rejects duplicate or skipped pagination keys', () => {
    const input = page();
    input.entries.push(entry);
    expect(purchaseHistoryPageSchema.safeParse(input).success).toBe(false);
    expect(
      purchaseHistoryPageSchema.safeParse({ ...page(), nextCursor: `invoice:${id}` }).success,
    ).toBe(false);
  });
  it('refuses ineligible facts and forged evidence-only totals', () => {
    const input = page();
    input.entries[0]!.fact.ownAnalytics = false;
    expect(purchaseHistoryPageSchema.safeParse(input).success).toBe(false);
    input.entries[0]!.classification = 'evidence_only';
    expect(purchaseHistoryPageSchema.safeParse(input).success).toBe(false);
  });
  it('rejects duplicate currency/measure groups, float amounts and guessed currency totals', () => {
    const input = page();
    input.summary.amounts.push(input.summary.amounts[0]!);
    expect(purchaseHistoryPageSchema.safeParse(input).success).toBe(false);
    expect(
      purchaseHistoryPageSchema.safeParse({
        ...page(),
        summary: { ...page().summary, legacyTotalsComparable: true },
      }).success,
    ).toBe(false);
    const float = page();
    float.entries[0]!.fact.amountMinor = '12.50';
    expect(purchaseHistoryPageSchema.safeParse(float).success).toBe(false);
  });
  it('requires exact, bounded explicit mutation requests and complete receipts', () => {
    expect(
      purchaseHistoryCommandSchema.safeParse({
        version: 'purchase-history-v1',
        action: 'start',
        runId: id,
        organizationId: id,
      }).success,
    ).toBe(false);
    expect(
      purchaseHistoryCommandSchema.safeParse({
        version: 'purchase-history-v1',
        action: 'process',
        runId: id,
        batchId: id,
        limit: 101,
      }).success,
    ).toBe(false);
    expect(
      purchaseHistoryBatchSchema.safeParse({
        version: 'purchase-history-v1',
        runId: id,
        batchId: id,
        processedCount: 1,
        remainingCount: 0,
        complete: true,
        processedKeys: [],
      }).success,
    ).toBe(false);
  });
});
