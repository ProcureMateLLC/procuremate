import type { Mock } from 'vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  stockDelivery: vi.fn(),
  growVendorFromInvoice: vi.fn(),
  ingestInvoiceLinePrices: vi.fn(),
}));
vi.mock('@/lib/receiving/stock-delivery-load', () => ({ stockDelivery: mocks.stockDelivery }));
vi.mock('@/lib/vendor-universe/auto-grow', () => ({
  growVendorFromInvoice: mocks.growVendorFromInvoice,
}));
vi.mock('@/lib/inventory/ingest-invoice-prices', () => ({
  ingestInvoiceLinePrices: mocks.ingestInvoiceLinePrices,
}));

import { MobileInvoiceApproveError, approveInvoiceFromHandheld } from '../mobile-approve';

const CLAIM_ID = '11111111-1111-4111-8111-111111111111';
const INVOICE_ID = '22222222-2222-4222-8222-222222222222';
const ITEM_ID = '33333333-3333-4333-8333-333333333333';
const VENDOR_ID = '44444444-4444-4444-8444-444444444444';

interface RpcResponse {
  data: unknown;
  error: { message: string } | null;
}
type RpcMock = Mock<(name: string) => Promise<RpcResponse>>;

/**
 * A client whose `invoices` read answers with a pending invoice and whose
 * status flip resolves. The chain mirrors the seam exactly:
 * `select…eq…eq…maybeSingle()` to read, `update…eq…eq` to flip.
 */
function client(overrides: { rpc?: RpcMock; invoice?: unknown; updateError?: unknown } = {}) {
  const rpc: RpcMock =
    overrides.rpc ??
    vi.fn((name: string) =>
      Promise.resolve(
        name === 'mobile_write_claim'
          ? { data: CLAIM_ID, error: null }
          : { data: null, error: null },
      ),
    );
  const update = vi.fn(() => ({
    eq: () => ({
      eq: () => Promise.resolve({ error: overrides.updateError ?? null }),
    }),
  }));
  const from = vi.fn(() => ({
    select: () => ({
      eq: () => ({
        eq: () => ({
          maybeSingle: () =>
            Promise.resolve({
              data:
                overrides.invoice === undefined
                  ? {
                      id: INVOICE_ID,
                      review_status: 'pending',
                      vendor_name: 'Sysco',
                      invoice_date: '2026-07-30',
                    }
                  : overrides.invoice,
              error: null,
            }),
        }),
      }),
    }),
    update,
  }));
  return { rpc, from, update };
}

const input = {
  organizationId: 'org-1',
  vertical: 'nursing_home',
  invoiceId: INVOICE_ID,
  requestId: 'req-1',
  userId: 'user-1',
  lines: [{ mode: 'existing' as const, inventory_item_id: ITEM_ID, quantity: 2, unit_price: 5 }],
};

const PRICED_LINES = [{ inventoryItemId: ITEM_ID, unitPrice: 5 }];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.stockDelivery.mockResolvedValue({
    unmatched: [],
    linesApplied: 1,
    receivedMatched: 0,
    pricedLines: PRICED_LINES,
  });
  mocks.growVendorFromInvoice.mockResolvedValue({
    added: true,
    skipped: false,
    vendor: { id: VENDOR_ID, name: 'Sysco', tier: null },
  });
  mocks.ingestInvoiceLinePrices.mockResolvedValue({ written: 1 });
});

describe('approveInvoiceFromHandheld', () => {
  it('claims the ledger before stocking, stocks through the shared engine, and approves', async () => {
    const c = client();
    await expect(approveInvoiceFromHandheld(c as never, input)).resolves.toEqual({
      approved: true,
      linesStocked: 1,
      unmatched: [],
    });
    const order = c.rpc.mock.calls.map((call) => call[0]);
    expect(order[0]).toBe('mobile_write_claim');
    expect(mocks.stockDelivery).toHaveBeenCalledWith(
      c,
      expect.objectContaining({
        invoiceId: INVOICE_ID,
        proof: { kind: 'invoice', ref_id: INVOICE_ID },
        lines: [
          expect.objectContaining({ mode: 'existing', inventory_item_id: ITEM_ID, quantity: 2 }),
        ],
      }),
    );
    expect(c.rpc).toHaveBeenCalledWith('mobile_write_complete', {
      p_claim: CLAIM_ID,
      p_receipt: { approved: true, linesStocked: 1, unmatched: [] },
    });
  });

  it('replays the stored receipt for a repeated key without stocking again', async () => {
    const rpc: RpcMock = vi.fn((name: string) =>
      Promise.resolve(
        name === 'mobile_write_claim'
          ? { data: null, error: null }
          : name === 'mobile_write_receipt'
            ? { data: { approved: true, linesStocked: 1, unmatched: [] }, error: null }
            : { data: null, error: null },
      ),
    );
    await expect(approveInvoiceFromHandheld(client({ rpc }) as never, input)).resolves.toEqual({
      approved: true,
      linesStocked: 1,
      unmatched: [],
    });
    expect(mocks.stockDelivery).not.toHaveBeenCalled();
  });

  it('records an unmatched outcome as a completed receipt with nothing stocked', async () => {
    mocks.stockDelivery.mockResolvedValue({
      unmatched: ['Mystery box'],
      linesApplied: 0,
      receivedMatched: 0,
      pricedLines: [],
    });
    const c = client();
    await expect(approveInvoiceFromHandheld(c as never, input)).resolves.toEqual({
      approved: false,
      linesStocked: 0,
      unmatched: ['Mystery box'],
    });
    expect(c.update).not.toHaveBeenCalled();
    expect(c.rpc).toHaveBeenCalledWith('mobile_write_complete', {
      p_claim: CLAIM_ID,
      p_receipt: { approved: false, linesStocked: 0, unmatched: ['Mystery box'] },
    });
  });

  it('refuses an invoice that is not pending before claiming anything', async () => {
    const c = client({ invoice: { id: INVOICE_ID, review_status: 'approved' } });
    await expect(approveInvoiceFromHandheld(c as never, input)).rejects.toMatchObject({
      kind: 'not_pending',
    });
    expect(c.rpc).not.toHaveBeenCalled();
    expect(mocks.stockDelivery).not.toHaveBeenCalled();
  });

  it('refuses an invoice that does not exist', async () => {
    const c = client({ invoice: null });
    await expect(approveInvoiceFromHandheld(c as never, input)).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(c.rpc).not.toHaveBeenCalled();
  });

  it('surfaces an in-flight claim as a conflict', async () => {
    const rpc: RpcMock = vi.fn((name: string) =>
      Promise.resolve(
        name === 'mobile_write_claim'
          ? { data: null, error: null }
          : { data: null, error: { message: 'conflict: command in flight, please retry' } },
      ),
    );
    await expect(
      approveInvoiceFromHandheld(client({ rpc }) as never, input),
    ).rejects.toBeInstanceOf(MobileInvoiceApproveError);
  });

  // The stock is already in. Reporting the failed flip as an error would invite
  // a retry under a fresh key that stocks the invoice a second time.
  it('reports a failed status flip as filed-not-approved rather than failing', async () => {
    const c = client({ updateError: { message: 'connection reset' } });
    await expect(approveInvoiceFromHandheld(c as never, input)).resolves.toEqual({
      approved: false,
      linesStocked: 1,
      unmatched: [],
    });
  });

  it('refuses a stored receipt that is not an approve receipt', async () => {
    const rpc: RpcMock = vi.fn((name: string) =>
      Promise.resolve(
        name === 'mobile_write_claim'
          ? { data: null, error: null }
          : name === 'mobile_write_receipt'
            ? { data: { item_ids: ['whatever'], lines_applied: 1 }, error: null }
            : { data: null, error: null },
      ),
    );
    await expect(approveInvoiceFromHandheld(client({ rpc }) as never, input)).rejects.toMatchObject(
      { kind: 'conflict' },
    );
    expect(mocks.stockDelivery).not.toHaveBeenCalled();
  });

  // The phone is the only invoice client, so the vendor universe and the price
  // cache are fed here or nowhere.
  it('grows the vendor and ingests the line prices once the invoice is approved', async () => {
    const c = client();
    await approveInvoiceFromHandheld(c as never, input);
    expect(mocks.growVendorFromInvoice).toHaveBeenCalledWith(c, 'org-1', 'user-1', 'Sysco');
    expect(mocks.ingestInvoiceLinePrices).toHaveBeenCalledWith(c, {
      organizationId: 'org-1',
      vendorId: VENDOR_ID,
      quotedAt: '2026-07-30',
      lines: PRICED_LINES,
    });
  });

  it('keeps the receipt when the vendor growth throws', async () => {
    mocks.growVendorFromInvoice.mockRejectedValue(new Error('vendors unavailable'));
    await expect(approveInvoiceFromHandheld(client() as never, input)).resolves.toEqual({
      approved: true,
      linesStocked: 1,
      unmatched: [],
    });
    expect(mocks.ingestInvoiceLinePrices).not.toHaveBeenCalled();
  });

  it('does not grow a vendor or ingest prices when nothing was stocked', async () => {
    mocks.stockDelivery.mockResolvedValue({
      unmatched: ['Mystery box'],
      linesApplied: 0,
      receivedMatched: 0,
      pricedLines: [],
    });
    await approveInvoiceFromHandheld(client() as never, input);
    expect(mocks.growVendorFromInvoice).not.toHaveBeenCalled();
    expect(mocks.ingestInvoiceLinePrices).not.toHaveBeenCalled();
  });
});
