import { describe, expect, it } from 'vitest';
import { buildPriceAnalysis, paymentSupportedHistory } from '../price-analysis';
import { offerFixture, priceRequest } from './price-evidence-fixture';
import type { SpendFact } from '@/lib/reports/spend-metrics';

const request = { ...priceRequest, requiredUnits: '13' };
const input = () => ({
  organizationId: request.organizationId,
  productId: request.productId,
  destinationId: request.destinationId,
  asOf: request.asOf,
  plan: request.plan,
  requiredUnits: '13',
  stored: [receipt('one')],
  legacy: [],
  purchases: [],
  cash: [],
  allocations: [],
  financialAccess: 'available' as const,
});
function receipt(id: string) {
  return {
    id,
    comparison_evidence: {
      version: 'stored-comparison-v1',
      availableAt: request.asOf,
      offer: { ...offerFixture(id), sellerId: id, listingId: 'same-exact-listing' },
      request,
    },
  };
}
const fact = (id: string, kind: SpendFact['measureKind'], amountMinor: string): SpendFact => ({
  id,
  claimId: 'claim-' + id,
  contributingFactIds: [id],
  measureKind: kind,
  amountMinor,
  sourceAmountMinor: amountMinor,
  currency: 'USD',
  exponent: 2,
  sourceAmountBasis: 'gross',
  businessDate: '2026-10-01',
  effectiveDate: '2026-10-01',
  occurredAt: null,
  datePrecision: 'date',
  originalEventId: null,
  productId: request.productId,
  inventoryItemId: null,
  itemName: 'Cable',
  roomId: null,
  buildingId: request.destinationId,
  supplier: 'Seller',
  category: null,
  buyerId: null,
  quantity: '24',
  unit: 'each',
  unallocatedMinor: null,
  unmatchedMinor: null,
});
describe('PM-681 application analysis', () => {
  it('uses the integrated comparator across sellers, with pack rounding and full costs', () => {
    const cheapSticker = receipt('cheap-sticker');
    cheapSticker.comparison_evidence.offer.costs.price.amountMinor = '800';
    cheapSticker.comparison_evidence.offer.costs.shipping.amountMinor = '1500';
    const value = buildPriceAnalysis({
      ...input(),
      stored: [cheapSticker, receipt('lower-delivered')],
    });
    expect(value.comparisons).toHaveLength(1);
    expect(value.comparisons[0]!.result?.bestOfferId).toBe('lower-delivered');
    expect(value.comparisons[0]!.result?.rows[0]).toMatchObject({
      packs: '2',
      suppliedUnits: '24',
      excessUnits: '11',
      total: { amountMinor: '2500' },
    });
    expect(value.series).toHaveLength(2);
    expect(value.customerAdvice).toBe('disabled');
    expect(value.automaticOrderingEligible).toBe(false);
  });
  it('does not promote incomplete, stale or unsafe quotes, or invent missing history', () => {
    const missing = receipt('one');
    missing.comparison_evidence.offer.costs.tax = {
      state: 'unknown',
      amountMinor: null,
      basis: 'order',
    };
    const value = buildPriceAnalysis({ ...input(), stored: [missing] });
    expect(value.comparisons[0]!.result?.bestOfferId).toBeNull();
    expect(value.comparisons[0]!.result?.rows[0]?.reasons).toContain('tax_unverified');
    expect(value.series[0]!.observations[0]!.deliveredTotal).toBeNull();
    expect(value.seasonalState).toBe('insufficient_evidence');
    expect(value.series[0]!.evaluation.costs.savingsMinor).toBeNull();
    const unsafe = buildPriceAnalysis({ ...input(), plan: null });
    expect(unsafe.comparisons[0]!.result?.bestOfferId).toBeNull();
    expect(unsafe.orderBy).toBeNull();
  });
  it('excludes foreign, malformed and not-yet-known receipts without leaking their evidence', () => {
    const foreign = receipt('foreign');
    foreign.comparison_evidence.offer.organizationId = 'other';
    const future = receipt('future');
    future.comparison_evidence.availableAt = '2099-01-01T00:00:00Z';
    const value = buildPriceAnalysis({
      ...input(),
      stored: [foreign, future, { id: 'bad', comparison_evidence: {} }],
    });
    expect(value.excluded).toBe(3);
    expect(value.series).toEqual([]);
    expect(value.comparisons).toEqual([]);
  });
  it('keeps original availability, source dates and exact commercial series apart', () => {
    const euro = receipt('euro');
    euro.comparison_evidence.offer.currency = 'EUR';
    euro.comparison_evidence.request = { ...request, currency: 'EUR' };
    const value = buildPriceAnalysis({ ...input(), stored: [receipt('usd'), euro] });
    expect(value.comparisons).toHaveLength(2);
    expect(value.series.map((s) => s.identity.currency).sort()).toEqual(['EUR', 'USD']);
    expect(value.series[0]!.observations[0]).toMatchObject({
      observedAt: '2026-10-26T11:55:00Z',
      availableAt: request.asOf,
    });
  });
  it('does not call invoices paid, counts only permitted linked same-currency cash, and keeps refunds separate', () => {
    const purchases = [fact('p', 'verified_purchase', '2500')];
    expect(paymentSupportedHistory(purchases, [], [])[0]!.payment).toBe('unknown');
    const cash = [fact('cash', 'cash_settlement', '2500')];
    const allocations = [{ spend_event_id: 'cash', related_event_id: 'p', amount: '2500' }];
    expect(paymentSupportedHistory(purchases, cash, allocations)[0]).toMatchObject({
      payment: 'supported',
      supportedPaymentMinor: '2500',
    });
    expect(paymentSupportedHistory(purchases, [], allocations)[0]!.payment).toBe('unknown');
    const refunded = paymentSupportedHistory(
      purchases,
      [...cash, fact('refund', 'cash_refund', '-100')],
      [...allocations, { spend_event_id: 'refund', related_event_id: 'p', amount: '-100' }],
    );
    expect(refunded[0]).toMatchObject({
      payment: 'partial_or_adjusted',
      supportedPaymentMinor: '2400',
    });
  });
});
