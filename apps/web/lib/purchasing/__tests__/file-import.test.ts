import { describe, expect, it } from 'vitest';
import { previewPurchaseFile, readPurchaseFile, type ImportMapping } from '../file-import';

const mapping: ImportMapping = {
  id: 'id',
  kind: 'kind',
  date: 'date',
  supplier: 'supplier',
  currency: 'currency',
  exponent: 'exponent',
  amountMinor: 'amount',
  reference: null,
  description: null,
  category: null,
  relatedRecordId: null,
};
const row = {
  id: 'bill-1',
  kind: 'purchase',
  date: '2025-01-02',
  supplier: 'Repair shop',
  currency: 'USD',
  exponent: '2',
  amount: '9007199254740993',
};
const preview = (rows: unknown[], map = mapping) =>
  previewPurchaseFile({ format: 'json', content: JSON.stringify(rows), mapping: map });

describe('governed purchase file preview', () => {
  it('preserves an explicit existing product reference without guessing from its description', () => {
    const inventoryItemId = '00000000-0000-4000-8000-000000000001';
    expect(
      preview([{ ...row, product: inventoryItemId }], { ...mapping, inventoryItemId: 'product' })
        .records[0],
    ).toMatchObject({ inventoryItemId });
    expect(preview([row]).records[0]).not.toHaveProperty('inventoryItemId');
    expect(
      preview([{ ...row, product: 'similar item' }], { ...mapping, inventoryItemId: 'product' })
        .ready,
    ).toBe(false);
  });
  it('keeps exact non-stock amounts, original dates and unknown attribution', () => {
    const result = preview([row]);
    expect(result.ready).toBe(true);
    expect(result.records[0]).toMatchObject({
      date: '2025-01-02',
      amountMinor: '9007199254740993',
      category: null,
      description: null,
    });
    expect(result.totals).toEqual([
      {
        currency: 'USD',
        exponent: 2,
        purchases: '9007199254740993',
        credits: '0',
        payments: '0',
        refunds: '0',
      },
    ]);
  });
  it('separates payments/credits and explicitly excludes sales and transfers', () => {
    const result = preview([
      row,
      { ...row, id: 'pay', kind: 'payment', amount: '300' },
      { ...row, id: 'credit', kind: 'credit', amount: '-100' },
      { ...row, id: 'sale', kind: 'customer_sale' },
      { ...row, id: 'move', kind: 'transfer' },
    ]);
    expect(result.excluded).toEqual([
      { row: 4, kind: 'customer_sale' },
      { row: 5, kind: 'transfer' },
    ]);
    expect(result.totals[0]).toMatchObject({ payments: '300', credits: '-100' });
    expect(result.coverage).toMatchObject({ sourceRows: 5, financialRecords: 3, excludedRows: 2 });
  });
  it('collapses identical stable IDs but refuses conflicting IDs and mixed precision', () => {
    expect(preview([row, row]).coverage.duplicateRows).toBe(1);
    expect(preview([row, { ...row, amount: '20' }]).ready).toBe(false);
    expect(preview([row, { ...row, id: 'other', exponent: '3' }]).ready).toBe(false);
  });
  it.each([
    { id: '' },
    { date: '2025-02-30' },
    { amount: '1.00' },
    { supplier: '' },
    { kind: 'sale' },
    { currency: '' },
    { exponent: '' },
    { amount: '-1' },
  ])('refuses ambiguity instead of inventing values: %o', (invalid) => {
    expect(preview([{ ...row, ...invalid }]).ready).toBe(false);
  });
  it('reads quoted delimiters/newlines as evidence and never executes formulas', () => {
    const table = readPurchaseFile('csv', 'id,description\r\na,"one, two\n=cmd()"\r\n');
    expect(table.rows).toEqual([{ id: 'a', description: 'one, two\n=cmd()' }]);
  });
  it.each(['id,id\na,b', 'id,x\n"unterminated,x', 'id,x\na,b,c', 'id,x\n"a"junk,b'])(
    'refuses malformed CSV: %s',
    (csv) => {
      expect(() => readPurchaseFile('csv', csv)).toThrow();
    },
  );
  it('requires an explicit one-to-one column mapping', () => {
    expect(() => preview([row], { ...mapping, supplier: 'id' })).toThrow();
    expect(() => preview([row], { ...mapping, supplier: 'missing' })).toThrow();
  });
  it('bounds bytes, rows, columns and cells without truncation', () => {
    expect(() => preview([{ ...row, amount: 12.34 }])).toThrow('JSON cells must be strings');
    expect(() => readPurchaseFile('csv', 'a'.repeat(262145))).toThrow();
    expect(() =>
      readPurchaseFile('json', JSON.stringify(Array.from({ length: 501 }, () => row))),
    ).toThrow();
    expect(() => readPurchaseFile('csv', 'a\n' + 'x'.repeat(301))).toThrow();
    expect(() => readPurchaseFile('json', '[{"id":{"nested":true}}]')).toThrow();
  });
});
