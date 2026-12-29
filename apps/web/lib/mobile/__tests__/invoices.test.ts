import { describe, expect, it } from 'vitest';
import { buildMobileInvoiceDetail, buildMobileInvoices, type MobileInvoiceRow } from '../invoices';

const invoiceId = '11111111-1111-4111-8111-111111111111';

function row(overrides: Partial<MobileInvoiceRow> = {}): MobileInvoiceRow {
  return {
    id: invoiceId,
    vendorName: 'Sysco',
    invoiceDate: '2026-07-30',
    totalAmount: 42.5,
    kind: 'invoice',
    ocrStatus: 'complete',
    reviewStatus: 'pending',
    paidAt: null,
    parsedLines: [
      { description: 'Nitrile gloves', quantity: 2, unit_price: 5, amount: 10 },
      { description: ' Soap ', quantity: 3, unitPrice: 2.5, amount: 7.5 },
    ],
    extractedAt: '2026-07-30T15:00:00.000Z',
    createdAt: '2026-07-30T14:58:00.000Z',
    ...overrides,
  };
}

describe('buildMobileInvoices', () => {
  it('projects only source-backed summary fields and discloses a bounded result', () => {
    const result = buildMobileInvoices(
      [
        row(),
        row({ id: '22222222-2222-4222-8222-222222222222', paidAt: '2026-07-31T00:00:00.000Z' }),
      ],
      'Harbor Housing',
      1,
    );

    expect(result).toEqual({
      items: [
        {
          id: invoiceId,
          vendorName: 'Sysco',
          invoiceDate: '2026-07-30',
          totalAmount: 42.5,
          kind: 'invoice',
          ocrStatus: 'complete',
          reviewStatus: 'pending',
          paid: false,
          lineCount: 2,
          createdAt: '2026-07-30T14:58:00.000Z',
        },
      ],
      truncated: true,
    });
    expect(JSON.stringify(result)).not.toMatch(/file_url|organization|error_message/i);
  });

  it('uses the canonical unknown-vendor label and preserves a zero total', () => {
    const result = buildMobileInvoices(
      [row({ vendorName: 'Harbor Housing, LLC', totalAmount: 0, parsedLines: null })],
      'Harbor Housing',
      100,
    );

    expect(result.items[0]).toMatchObject({
      vendorName: 'Unknown vendor',
      totalAmount: 0,
      lineCount: 0,
    });
    expect(result.truncated).toBe(false);
  });
});

describe('buildMobileInvoiceDetail', () => {
  it('normalizes valid OCR lines and counts malformed entries without inventing values', () => {
    const result = buildMobileInvoiceDetail(
      row({
        parsedLines: [
          { description: ' Gloves ', quantity: 2, unit_price: 5, amount: 10 },
          { description: 'Soap', quantity: 1.5, unitPrice: null, amount: null },
          { description: '', quantity: 1 },
          { description: 'Bad quantity', quantity: 0 },
          { description: 'Bad money', quantity: 1, amount: -4 },
          'not-an-object',
        ],
      }),
      'Harbor Housing',
      [],
    );

    expect(result.lines).toEqual([
      {
        description: 'Gloves',
        quantity: 2,
        unitPrice: 5,
        amount: 10,
        matched: false,
        canonicalItemId: null,
      },
      {
        description: 'Soap',
        quantity: 1.5,
        unitPrice: null,
        amount: null,
        matched: false,
        canonicalItemId: null,
      },
    ]);
    expect(result.omittedLineCount).toBe(4);
    expect(result.invoice.lineCount).toBe(2);
    expect(result.extractedAt).toBe('2026-07-30T15:00:00.000Z');
  });

  it('keeps failed OCR and null money/date states explicit', () => {
    const result = buildMobileInvoiceDetail(
      row({
        invoiceDate: null,
        totalAmount: Number.NaN,
        ocrStatus: 'failed',
        parsedLines: { unexpected: true },
        extractedAt: null,
      }),
      'Harbor Housing',
      [],
    );

    expect(result.invoice).toMatchObject({
      invoiceDate: null,
      totalAmount: null,
      ocrStatus: 'failed',
      lineCount: 0,
    });
    expect(result.lines).toEqual([]);
    expect(result.omittedLineCount).toBe(1);
    expect(result.extractedAt).toBeNull();
  });

  it('turns impossible calendar dates into the explicit unknown state', () => {
    expect(
      buildMobileInvoiceDetail(row({ invoiceDate: '2026-02-30' }), 'Harbor Housing', []).invoice,
    ).toMatchObject({ invoiceDate: null });
  });
});

describe('buildMobileInvoiceDetail line matching', () => {
  const canonicals = [
    {
      id: '33333333-3333-4333-8333-333333333333',
      canonical_name: 'Nitrile gloves',
      alt_names: ['nitrile exam gloves'],
      category: 'PPE',
      unit_of_measure: 'box',
    },
  ];

  it('marks each line with the strict matcher the stocking engine uses', () => {
    const detail = buildMobileInvoiceDetail(row(), 'Harbor Housing', canonicals);
    expect(
      detail.lines.map((line) => [line.description, line.matched, line.canonicalItemId]),
    ).toEqual([
      ['Nitrile gloves', true, '33333333-3333-4333-8333-333333333333'],
      ['Soap', false, null],
    ]);
  });
});
