import { describe, expect, it } from 'vitest';
import { reconcileInvoice } from '../invoice-reconcile';
import { normalizeInvoiceDocument } from '@/lib/invoices/invoice-document';
import { completeInvoiceSource } from '@/tests/fixtures/invoice-documents';

const check = (change: (doc: ReturnType<typeof completeInvoiceSource>) => void) => {
  const doc = completeInvoiceSource();
  change(doc);
  return reconcileInvoice(normalizeInvoiceDocument(doc));
};

describe('reconcileInvoice exact document arithmetic', () => {
  it('balances explicit tax and shipping against gross', () => {
    expect(
      check((d) => {
        d.adjustments = [
          { kind: 'tax', amount: '8.00' },
          { kind: 'shipping', amount: '2.00' },
        ];
        d.amounts.gross = d.amounts.balance_due = '110.00';
      }).arithmetic,
    ).toBe('balanced');
  });
  it('flags quantity times unit price disagreeing with printed amount', () => {
    const result = check((d) => {
      d.lines[0]!.quantity = '3';
    });
    expect(result.arithmetic).toBe('mismatch');
    expect(result.issues.some((issue) => issue.includes('Nitrile gloves'))).toBe(true);
  });
  it.each(['99.00', '101.00'])(
    'flags either direction of unexplained gross mismatch: %s',
    (gross) => {
      expect(
        check((d) => {
          d.amounts.gross = d.amounts.balance_due = gross;
        }).arithmetic,
      ).toBe('mismatch');
    },
  );
  it('rounds only the arithmetic comparison to the explicit currency precision', () => {
    expect(
      check((d) => {
        d.lines[0]!.quantity = '3';
        d.lines[0]!.unit_price = '3.333';
        d.lines[0]!.amount = '10.00';
        d.amounts.subtotal = d.amounts.gross = d.amounts.balance_due = '10.00';
      }).arithmetic,
    ).toBe('balanced');
  });
  it('requires review for unknown numbers instead of considering skipped checks passed', () => {
    expect(
      check((d) => {
        d.lines[0]!.unit_price = d.lines[0]!.amount = null;
      }),
    ).toMatchObject({ arithmetic: 'insufficient', requires_review: true });
  });
  it('reports multiple inconsistent lines independently', () => {
    const result = check((d) => {
      d.lines[0]!.quantity = '2';
      d.lines.push({ ...d.lines[0]!, id: '2', amount: '77.00' });
      d.completeness.declared_line_count = 2;
    });
    expect(result.arithmetic).toBe('mismatch');
    expect(result.issues.filter((issue) => issue.startsWith('Line '))).toHaveLength(3);
  });
  it('reconciles a negative credit note without turning it into a positive purchase', () => {
    const doc = completeInvoiceSource();
    doc.document_type = 'credit_note';
    doc.lines[0]!.quantity = '-10';
    doc.lines[0]!.amount = '-100.00';
    doc.amounts.subtotal = doc.amounts.gross = doc.amounts.balance_due = '-100.00';
    const normalized = normalizeInvoiceDocument(doc);
    expect(normalized.document_type).toBe('credit_note');
    expect(normalized.amounts.gross).toBe('-100.00');
    expect(reconcileInvoice(normalized).arithmetic).toBe('balanced');
  });
  it('balances line discounts separately from document adjustments', () => {
    expect(
      check((d) => {
        d.lines[0]!.adjustments = [{ kind: 'discount', amount: '-10.00' }];
        d.lines[0]!.amount = d.amounts.subtotal = d.amounts.gross = d.amounts.balance_due = '90.00';
      }).arithmetic,
    ).toBe('balanced');
  });
  it('does not lose cents for values beyond JavaScript safe integers', () => {
    expect(
      check((d) => {
        d.lines[0]!.quantity = '1';
        d.lines[0]!.unit_price =
          d.lines[0]!.amount =
          d.amounts.subtotal =
          d.amounts.gross =
          d.amounts.balance_due =
            '9007199254740993.01';
      }).arithmetic,
    ).toBe('balanced');
  });
  it('does not infer completeness from arithmetic or a missing page count', () => {
    expect(
      check((d) => {
        d.completeness.page_count = null;
      }),
    ).toMatchObject({ arithmetic: 'balanced', completeness: 'unknown', requires_review: true });
    expect(
      check((d) => {
        d.completeness.page_count = 2;
      }),
    ).toMatchObject({ arithmetic: 'balanced', completeness: 'incomplete' });
  });
});
