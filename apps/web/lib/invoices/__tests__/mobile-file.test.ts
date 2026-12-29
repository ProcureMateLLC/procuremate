import { beforeEach, describe, expect, it, vi } from 'vitest';

const stockDelivery = vi.hoisted(() => vi.fn());
vi.mock('@/lib/receiving/stock-delivery-load', () => ({ stockDelivery }));

import { MobileInvoiceFileError, fileInvoice } from '../mobile-file';

const CLAIM_ID = '11111111-1111-4111-8111-111111111111';
const INVOICE_ID = '22222222-2222-4222-8222-222222222222';

/** A client whose invoice insert succeeds and whose RPCs are scripted. */
function client(
  rpc: ReturnType<typeof vi.fn>,
  { insertError = null }: { insertError?: { message: string } | null } = {},
) {
  const update = { eq: () => update, then: (r: (v: unknown) => void) => r({ error: null }) };
  const builder = {
    insert: () => builder,
    select: () => builder,
    single: () =>
      Promise.resolve(
        insertError
          ? { data: null, error: insertError }
          : { data: { id: INVOICE_ID }, error: null },
      ),
    update: () => update,
  };
  return { from: () => builder, rpc } as never;
}

const baseInput = {
  organizationId: 'org-1',
  organizationName: 'Harbor',
  userId: 'user-1',
  vertical: 'homeless_shelter',
  requestId: 'invoice-abc',
};

const body = {
  vendor_name: 'Restaurant Depot',
  invoice_date: '2026-08-01',
  total_amount: 120,
  file_path: 'org-1/invoices/receipt.jpg',
  lines: [{ description: 'Nitrile gloves', quantity: 4, unitPrice: 30, amount: 120 }],
};

const claimed = (name: string) =>
  Promise.resolve(
    name === 'mobile_write_claim' ? { data: CLAIM_ID, error: null } : { data: null, error: null },
  );

beforeEach(() => {
  vi.clearAllMocks();
  stockDelivery.mockResolvedValue({
    unmatched: [],
    linesApplied: 1,
    receivedMatched: 0,
    pricedLines: [],
  });
});

describe('fileInvoice', () => {
  it('claims the request id BEFORE creating the invoice row', async () => {
    const order: string[] = [];
    const rpc = vi.fn((name: string) => {
      order.push(name);
      return claimed(name);
    });
    stockDelivery.mockImplementationOnce(() => {
      order.push('stockDelivery');
      return Promise.resolve({
        unmatched: [],
        linesApplied: 1,
        receivedMatched: 0,
        pricedLines: [],
      });
    });

    await fileInvoice(client(rpc), { ...baseInput, body });

    expect(order).toEqual(['mobile_write_claim', 'stockDelivery', 'mobile_write_complete']);
  });

  it('stocks every matched line and marks the invoice approved', async () => {
    const rpc = vi.fn(claimed);

    await expect(fileInvoice(client(rpc), { ...baseInput, body })).resolves.toEqual({
      invoiceId: INVOICE_ID,
      approved: true,
      linesStocked: 1,
      unmatched: [],
    });
    expect(stockDelivery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        proof: { kind: 'invoice', ref_id: INVOICE_ID },
        invoiceId: INVOICE_ID,
        lines: [
          expect.objectContaining({
            mode: 'new',
            display_name: 'Nitrile gloves',
            quantity: 4,
            unit_price: 30,
          }),
        ],
      }),
    );
  });

  // The web approve route's rule, kept identical: any unmatched line means
  // nothing was stocked and the invoice waits for a person.
  it('records but does not approve when a line cannot be matched', async () => {
    const rpc = vi.fn(claimed);
    stockDelivery.mockResolvedValueOnce({
      unmatched: ['Mystery box'],
      linesApplied: 0,
      receivedMatched: 0,
      pricedLines: [],
    });

    await expect(fileInvoice(client(rpc), { ...baseInput, body })).resolves.toEqual({
      invoiceId: INVOICE_ID,
      approved: false,
      linesStocked: 0,
      unmatched: ['Mystery box'],
    });
  });

  // Rounding a fractional quantity up would invent inventory nobody received.
  it('refuses to stock a fractional or zero quantity, reporting it instead', async () => {
    const rpc = vi.fn(claimed);
    await expect(
      fileInvoice(client(rpc), {
        ...baseInput,
        body: {
          ...body,
          lines: [
            { description: 'Bulk rice', quantity: 2.5, unitPrice: null, amount: null },
            { description: 'Free sample', quantity: 0, unitPrice: null, amount: null },
          ],
        },
      }),
    ).resolves.toEqual({
      invoiceId: INVOICE_ID,
      approved: false,
      linesStocked: 0,
      unmatched: ['Bulk rice', 'Free sample'],
    });
    expect(stockDelivery).not.toHaveBeenCalled();
  });

  it('returns the stored receipt and files NOTHING when the key was already spent', async () => {
    const stored = { invoiceId: INVOICE_ID, approved: true, linesStocked: 3, unmatched: [] };
    const rpc = vi.fn((name: string) =>
      Promise.resolve(
        name === 'mobile_write_receipt'
          ? { data: stored, error: null }
          : { data: null, error: null },
      ),
    );

    await expect(fileInvoice(client(rpc), { ...baseInput, body })).resolves.toEqual(stored);
    expect(stockDelivery).not.toHaveBeenCalled();
  });

  it('raises a typed error when the invoice row cannot be written', async () => {
    const rpc = vi.fn(claimed);
    await expect(
      fileInvoice(client(rpc, { insertError: { message: 'permission denied' } }), {
        ...baseInput,
        body,
      }),
    ).rejects.toBeInstanceOf(MobileInvoiceFileError);
    expect(stockDelivery).not.toHaveBeenCalled();
  });
});
