import type { z } from 'zod';
import { approveInvoice, loadInvoiceDetail, loadInvoices, rejectInvoice } from '../invoices';

const id = '11111111-1111-4111-8111-111111111111';
const canonicalItemId = '22222222-2222-4222-8222-222222222222';
const summary = {
  id,
  vendorName: 'Sysco',
  invoiceDate: '2026-07-30',
  totalAmount: 42.5,
  kind: 'invoice',
  ocrStatus: 'complete',
  reviewStatus: 'pending',
  paid: false,
  lineCount: 1,
  createdAt: '2026-07-30T14:58:00.000Z',
} as const;

function clientFor(payload: unknown) {
  return {
    get: jest.fn(async (_path: string, schema: z.ZodType<unknown>) => schema.parse(payload)),
  };
}

it('loads and exactly parses the invoice list contract', async () => {
  const client = clientFor({ items: [summary], truncated: false });

  await expect(loadInvoices({ client: client as never })).resolves.toEqual({
    items: [summary],
    truncated: false,
  });
  expect(client.get).toHaveBeenCalledWith('/api/mobile/invoices', expect.anything(), {
    signal: undefined,
  });
});

it('loads a UUID-encoded invoice detail with normalized lines', async () => {
  const payload = {
    invoice: summary,
    lines: [
      {
        description: 'Soap',
        quantity: 2,
        unitPrice: null,
        amount: 10,
        matched: true,
        canonicalItemId,
      },
    ],
    omittedLineCount: 0,
    extractedAt: '2026-07-30T15:00:00.000Z',
  };
  const client = clientFor(payload);

  await expect(loadInvoiceDetail(id, { client: client as never })).resolves.toEqual(payload);
  expect(client.get).toHaveBeenCalledWith(`/api/mobile/invoices/${id}`, expect.anything(), {
    signal: undefined,
  });
});

it.each([
  { items: [{ ...summary, amount: 12 }], truncated: false },
  { items: [{ ...summary, invoiceDate: 'July 30' }], truncated: false },
  { items: [{ ...summary, invoiceDate: '2026-02-30' }], truncated: false },
  { items: [{ ...summary, totalAmount: Number.NaN }], truncated: false },
  { items: [{ ...summary, ocrStatus: 'done' }], truncated: false },
  { items: [{ ...summary, lineCount: -1 }], truncated: false },
])('rejects malformed invoice summaries %#', async (payload) => {
  await expect(loadInvoices({ client: clientFor(payload) as never })).rejects.toThrow();
});

it.each([
  {
    invoice: summary,
    lines: [{ description: '', quantity: 2, unitPrice: null, amount: 10 }],
    omittedLineCount: 0,
    extractedAt: null,
  },
  {
    invoice: summary,
    lines: [{ description: 'Soap', quantity: 0, unitPrice: null, amount: 10 }],
    omittedLineCount: 0,
    extractedAt: null,
  },
  {
    invoice: summary,
    lines: [{ description: 'Soap', quantity: 1, unitPrice: -1, amount: 10 }],
    omittedLineCount: 0,
    extractedAt: null,
  },
  {
    invoice: summary,
    lines: [],
    omittedLineCount: 0,
    extractedAt: null,
    extra: true,
  },
])('rejects malformed invoice detail %#', async (payload) => {
  await expect(loadInvoiceDetail(id, { client: clientFor(payload) as never })).rejects.toThrow();
});

it.each(['not-a-uuid', `${id}/extra`, `https://evil.example/${id}`])(
  'rejects an invalid invoice route id before transport: %s',
  (invoiceId) => {
    const client = clientFor({});
    expect(() => loadInvoiceDetail(invoiceId, { client: client as never })).toThrow();
    expect(client.get).not.toHaveBeenCalled();
  },
);

describe('invoice decisions', () => {
  const invoiceId = '11111111-1111-4111-8111-111111111111';

  it('approves with the mapped lines under the caller-owned key', async () => {
    const request = jest.fn().mockResolvedValue({ approved: true, linesStocked: 1, unmatched: [] });
    const lines = [
      { mode: 'existing' as const, inventory_item_id: invoiceId, quantity: 2, unit_price: 5 },
    ];
    await expect(
      approveInvoice(
        { invoiceId, lines, requestKey: 'invoice-approve-1' },
        { client: { request } },
      ),
    ).resolves.toEqual({ approved: true, linesStocked: 1, unmatched: [] });
    expect(request).toHaveBeenCalledWith(
      `/api/mobile/invoices/${invoiceId}/approve`,
      expect.anything(),
      expect.objectContaining({
        method: 'POST',
        body: { lines },
        idempotencyKey: 'invoice-approve-1',
      }),
    );
  });

  it('rejects through POST and validates the receipt', async () => {
    const request = jest.fn().mockResolvedValue({ id: invoiceId, reviewStatus: 'rejected' });
    await expect(rejectInvoice({ invoiceId }, { client: { request } })).resolves.toEqual({
      id: invoiceId,
      reviewStatus: 'rejected',
    });
    expect(request).toHaveBeenCalledWith(
      `/api/mobile/invoices/${invoiceId}/reject`,
      expect.anything(),
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('tolerates a detail line without match state from an older server', async () => {
    const payload = {
      invoice: summary,
      lines: [{ description: 'Gloves', quantity: 2, unitPrice: null, amount: null }],
      omittedLineCount: 0,
      extractedAt: null,
    };
    const detail = await loadInvoiceDetail(invoiceId, { client: clientFor(payload) as never });
    expect(detail.lines[0]).toEqual({
      description: 'Gloves',
      quantity: 2,
      unitPrice: null,
      amount: null,
      matched: false,
      canonicalItemId: null,
    });
  });
});
