import type { MobileInvoiceDetailLine } from '@procuremate/shared-types';

import { approveLines, canApprove, initialMappings, unmatchedCount } from '../line-mapping';

const canonical = '22222222-2222-4222-8222-222222222222';
const itemId = '33333333-3333-4333-8333-333333333333';

function line(overrides: Partial<MobileInvoiceDetailLine> = {}): MobileInvoiceDetailLine {
  return {
    description: 'Nitrile gloves',
    quantity: 2,
    unitPrice: 5,
    amount: 10,
    matched: false,
    canonicalItemId: null,
    ...overrides,
  };
}

it('starts every line at what the stocking matcher already knows', () => {
  const mappings = initialMappings([
    line({ matched: true, canonicalItemId: canonical }),
    line({ description: 'Mystery box' }),
  ]);

  expect(mappings).toEqual([
    { kind: 'matched', canonicalItemId: canonical },
    { kind: 'unmatched' },
  ]);
});

it.each([
  ['a fractional quantity', 2.5],
  ['a zero quantity', 0],
  ['a negative quantity', -3],
])('cannot stock %s, whatever the matcher said', (_label, quantity) => {
  expect(initialMappings([line({ matched: true, canonicalItemId: canonical, quantity })])).toEqual([
    { kind: 'unstockable' },
  ]);
});

it('does not trust a matched flag with no product behind it', () => {
  expect(initialMappings([line({ matched: true, canonicalItemId: null })])).toEqual([
    { kind: 'unmatched' },
  ]);
});

it('refuses to approve while a line still needs a product', () => {
  expect(canApprove([{ kind: 'matched', canonicalItemId: canonical }, { kind: 'unmatched' }])).toBe(
    false,
  );
});

it('refuses to approve when nothing on the invoice can be stocked', () => {
  expect(canApprove([{ kind: 'unstockable' }, { kind: 'unstockable' }])).toBe(false);
});

it('approves once every line is mapped and one of them can be stocked', () => {
  expect(
    canApprove([
      { kind: 'matched', canonicalItemId: canonical },
      { kind: 'unstockable' },
      { kind: 'existing', inventoryItemId: itemId, productName: 'Mystery box (12ct)' },
    ]),
  ).toBe(true);
});

it('builds one body line per stockable mapping, in the two shapes the server takes', () => {
  const lines = [
    line({ matched: true, canonicalItemId: canonical }),
    line({ description: 'Half a case', quantity: 2.5, unitPrice: null, amount: null }),
    line({ description: 'Mystery box', quantity: 1, unitPrice: null, amount: null }),
  ];
  const mappings = [
    { kind: 'matched', canonicalItemId: canonical },
    { kind: 'unstockable' },
    { kind: 'existing', inventoryItemId: itemId, productName: 'Mystery box (12ct)' },
  ] as const;

  expect(approveLines(lines, mappings)).toEqual([
    {
      mode: 'new',
      display_name: 'Nitrile gloves',
      canonical_item_id: canonical,
      quantity: 2,
      unit_price: 5,
    },
    { mode: 'existing', inventory_item_id: itemId, quantity: 1, unit_price: null },
  ]);
});

it('never sends a line the person has not pointed at a product', () => {
  expect(approveLines([line({ description: 'Mystery box' })], [{ kind: 'unmatched' }])).toEqual([]);
});

it('counts only the lines that still need a product', () => {
  expect(
    unmatchedCount([
      { kind: 'unmatched' },
      { kind: 'unstockable' },
      { kind: 'matched', canonicalItemId: canonical },
      { kind: 'unmatched' },
    ]),
  ).toBe(2);
});
