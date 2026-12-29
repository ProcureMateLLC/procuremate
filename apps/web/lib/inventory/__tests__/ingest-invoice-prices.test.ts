import { describe, it, expect, vi } from 'vitest';
import { ingestInvoiceLinePrices, unitPriceFromParsedLines } from '../ingest-invoice-prices';

function mockSb() {
  const insert = vi.fn().mockResolvedValue({ error: null });
  const sb = { from: vi.fn().mockReturnValue({ insert }) };
  return { sb, insert };
}

const BASE = {
  organizationId: 'org-1',
  vendorId: 'vendor-1',
  quotedAt: '2026-05-20T00:00:00.000Z',
};

describe('ingestInvoiceLinePrices', () => {
  it('writes one vendor_prices row per priced line with the right fields', async () => {
    const { sb, insert } = mockSb();
    const res = await ingestInvoiceLinePrices(sb as never, {
      ...BASE,
      lines: [
        { inventoryItemId: 'item-a', unitPrice: 4.5 },
        { inventoryItemId: 'item-b', unitPrice: 12 },
      ],
    });
    expect(sb.from).toHaveBeenCalledWith('vendor_prices');
    expect(insert).toHaveBeenCalledTimes(1);
    const rows = insert.mock.calls[0]![0] as Record<string, unknown>[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      organization_id: 'org-1',
      vendor_id: 'vendor-1',
      inventory_item_id: 'item-a',
      unit_price: 4.5,
      quoted_at: '2026-05-20T00:00:00.000Z',
      source: 'invoice',
      is_current: true,
    });
    expect(res).toEqual({ written: 2 });
  });

  it('skips lines with null, zero, or negative price', async () => {
    const { sb, insert } = mockSb();
    const res = await ingestInvoiceLinePrices(sb as never, {
      ...BASE,
      lines: [
        { inventoryItemId: 'a', unitPrice: null },
        { inventoryItemId: 'b', unitPrice: 0 },
        { inventoryItemId: 'c', unitPrice: -3 },
        { inventoryItemId: 'd', unitPrice: 9.99 },
      ],
    });
    const rows = insert.mock.calls[0]![0] as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ inventory_item_id: 'd', unit_price: 9.99 });
    expect(res).toEqual({ written: 1 });
  });

  it('does not touch the DB when nothing is priced', async () => {
    const { sb, insert } = mockSb();
    const res = await ingestInvoiceLinePrices(sb as never, {
      ...BASE,
      lines: [{ inventoryItemId: 'a', unitPrice: null }],
    });
    expect(insert).not.toHaveBeenCalled();
    expect(res).toEqual({ written: 0 });
  });
});

describe('unitPriceFromParsedLines', () => {
  const lines = [
    { description: 'Nitrile Gloves 4x4 box', unit_price: 8.5 },
    { description: 'Hand Sanitizer 8oz', unit_price: 3.25 },
  ];

  it('returns the price on a single substring match (either direction)', () => {
    expect(unitPriceFromParsedLines('Nitrile Gloves', lines)).toBe(8.5);
  });

  it('returns null when no description matches', () => {
    expect(unitPriceFromParsedLines('Gauze Pads', lines)).toBeNull();
  });

  it('returns null when the match is ambiguous', () => {
    const ambiguous = [
      { description: 'Glove box small', unit_price: 5 },
      { description: 'Glove box large', unit_price: 6 },
    ];
    expect(unitPriceFromParsedLines('Glove box', ambiguous)).toBeNull();
  });

  it('returns null when the matched line has no usable price', () => {
    expect(
      unitPriceFromParsedLines('Hand Sanitizer 8oz', [
        { description: 'Hand Sanitizer 8oz', unit_price: 0 },
      ]),
    ).toBeNull();
  });
});
