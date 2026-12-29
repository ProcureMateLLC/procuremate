import { describe, expect, it } from 'vitest';
import { completeInvoiceSource } from '@/tests/fixtures/invoice-documents';
import { reconcileInvoice } from '@/lib/claude/invoice-reconcile';
import { normalizeInvoiceDocument } from '../invoice-document';

describe('invoice document v2 golden contracts', () => {
  it('keeps gross separate from remaining balance on a partly paid invoice', () => {
    const source = completeInvoiceSource();
    source.amounts.paid_amount = '30.00';
    source.amounts.balance_due = '70.00';
    const doc = normalizeInvoiceDocument(source);
    expect(doc.amounts).toMatchObject({ gross: '100.00', balance_due: '70.00' });
    expect(reconcileInvoice(doc)).toMatchObject({
      arithmetic: 'balanced',
      product_identity: 'unverified',
      requires_review: true,
    });
  });
  it('does not mistake a legitimate discount for an oversum', () => {
    const source = completeInvoiceSource();
    source.adjustments = [
      { kind: 'discount', amount: '-10.00' },
      { kind: 'tax', amount: '9.00' },
      { kind: 'shipping', amount: '1.00' },
    ];
    expect(reconcileInvoice(normalizeInvoiceDocument(source)).arithmetic).toBe('balanced');
  });
  it('keeps incomplete extraction in review even when its arithmetic balances', () => {
    const source = completeInvoiceSource();
    source.completeness.declared_line_count = 2;
    expect(reconcileInvoice(normalizeInvoiceDocument(source))).toMatchObject({
      arithmetic: 'balanced',
      completeness: 'incomplete',
      requires_review: true,
    });
  });
  it('keeps unsupported source amounts as evidence instead of converting them to zero', () => {
    const source = completeInvoiceSource();
    source.amounts.gross = 'TBD';
    source.lines[0]!.quantity = null;
    const doc = normalizeInvoiceDocument(source);
    expect(doc.amounts.gross).toBeNull();
    expect(doc.lines[0]!.quantity).toBeNull();
    expect(doc.unsupported_fields).toContainEqual({ path: 'amounts.gross', value: 'TBD' });
    expect(reconcileInvoice(doc)).toMatchObject({
      arithmetic: 'unsupported',
      requires_review: true,
    });
  });
  it('rejects model-supplied authority, policy or extra instruction fields', () => {
    expect(() =>
      normalizeInvoiceDocument({
        ...completeInvoiceSource(),
        authority: 'verified',
        execute: 'buy',
      }),
    ).toThrow();
  });
  it('uses explicit currency precision and refuses an unknown code fallback', () => {
    const source = completeInvoiceSource();
    source.currency = 'JPY';
    expect(normalizeInvoiceDocument(source).currency_exponent).toBe(0);
    source.currency = 'KWD';
    expect(normalizeInvoiceDocument(source).currency_exponent).toBe(3);
    source.currency = 'ZZZ';
    expect(normalizeInvoiceDocument(source).currency_exponent).toBeNull();
    expect(reconcileInvoice(normalizeInvoiceDocument(source)).arithmetic).toBe('unsupported');
  });
});
