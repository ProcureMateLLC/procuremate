import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { createAuthedApi, createGuestApi } from '../add-inventory-api';
import { completeInvoiceSource } from '@/tests/fixtures/invoice-documents';
import { normalizeInvoiceDocument } from '@/lib/invoices/invoice-document';
import { reconcileInvoice } from '@/lib/claude/invoice-reconcile';

const uploadForProcessing = vi.hoisted(() => vi.fn());
vi.mock('@/lib/uploads/client', () => ({ uploadForProcessing }));

afterEach(() => {
  vi.restoreAllMocks();
  uploadForProcessing.mockReset();
});

function scanResponse(items: unknown[]): Response {
  return new Response(JSON.stringify({ ok: true, data: { engine: 'claude', items } }), {
    status: 200,
  });
}

const SCANNED = [
  { name: 'Gloves', quantity: 3, unit: 'box', count_confidence: 'high' },
  { name: 'Wipes', quantity: 2, unit: 'pack', count_confidence: 'low' },
  { name: 'Unknown item', quantity: null, unit: '', count_confidence: 'low' },
];

describe.each([
  ['authenticated', () => createAuthedApi(router(), '/inventory')],
  ['guest', () => createGuestApi(vi.fn())],
] as const)('%s photo reads', (_label, makeApi) => {
  it('marks a count the photo filled in, and how sure the reader was', async () => {
    uploadForProcessing.mockResolvedValue(scanResponse(SCANNED));
    const rows = await makeApi().photoParse(new File(['x'], 'shelf.png', { type: 'image/png' }));
    expect(rows.map((row) => [row.name, row.countSource, row.countConfidence])).toEqual([
      ['Gloves', 'photo', 'high'],
      ['Wipes', 'photo', 'low'],
      // No count was read, so there is no photo count to check — the row
      // keeps its plain "Needs review" (a missing quantity).
      ['Unknown item', undefined, 'low'],
    ]);
  });
});

describe('authenticated add-inventory API', () => {
  function invoiceResponse(source = completeInvoiceSource()) {
    const draft = normalizeInvoiceDocument(source);
    return new Response(
      JSON.stringify({
        ok: true,
        data: {
          extracted: { ...draft, trust: reconcileInvoice(draft) },
          file_url: null,
          file_path: 'org/fixture/invoice.pdf',
        },
      }),
    );
  }

  it('preserves invoice units and unknown counts and avoids interpreting foreign money as USD', async () => {
    const source = completeInvoiceSource();
    source.currency = 'EUR';
    source.lines[0]!.quantity = null;
    source.lines[0]!.unit = 'case';
    uploadForProcessing.mockResolvedValue(invoiceResponse(source));
    const rows = await createAuthedApi(router()).invoiceExtract(
      new File(['fixture'], 'invoice.pdf'),
    );
    expect(rows[0]).toMatchObject({
      quantity: null,
      unit: 'case',
      requiresUnit: true,
      unitCost: null,
    });
    expect(rows[0]?.invoiceReview).toContain('Some quantities or amounts are unknown.');
  });

  it('keeps fractional quantities for review rather than silently truncating them', async () => {
    const source = completeInvoiceSource();
    source.lines[0]!.quantity = '2.5';
    uploadForProcessing.mockResolvedValue(invoiceResponse(source));
    const rows = await createAuthedApi(router()).invoiceExtract(
      new File(['fixture'], 'invoice.pdf'),
    );
    expect(rows[0]?.quantity).toBeNull();
  });

  it('blocks a credit or statement from the stock-add flow', async () => {
    const source = completeInvoiceSource();
    source.document_type = 'credit_note';
    uploadForProcessing.mockResolvedValue(invoiceResponse(source));
    await expect(
      createAuthedApi(router()).invoiceExtract(new File(['fixture'], 'credit.pdf')),
    ).rejects.toThrow('cannot add stock');
  });

  it('refuses to send an invoice row with an unknown counting unit', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    await expect(
      createAuthedApi(router()).confirmItems(
        [{ name: 'Gloves', quantity: 2, unit: '', requiresUnit: true }],
        'room-1',
      ),
    ).rejects.toThrow('counting unit');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('saves stock once and ignores obsolete photo metadata and follow-up commands', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            inserted: 1,
            ids: ['item-1'],
            appearance_enrollment_request: { items: ['old-command'] },
          },
        }),
        { status: 200 },
      ),
    );
    const api = createAuthedApi(router(), '/inventory');
    const oldRows = [
      {
        name: 'Beans',
        quantity: 2,
        unit: 'can',
        appearance: { storage_key: 'org/user/scans/photo.jpg', region_box: [10, 20, 300, 400] },
      },
    ];
    // Photo-count marks are screen-only: they never reach the server.
    const markedRows = oldRows.map((row) => ({
      ...row,
      countSource: 'photo' as const,
      countConfidence: 'low' as const,
    }));
    await expect(api.confirmItems(markedRows, 'room-1')).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('/api/chat/confirm');
    if (typeof init?.body !== 'string') throw new Error('expected a JSON body');
    expect(JSON.parse(init.body)).toEqual({
      location_id: 'room-1',
      items: [
        {
          name: 'Beans',
          quantity: 2,
          unit: 'can',
          brand: null,
          vendor: null,
          reorder_point: null,
          unit_cost: null,
        },
      ],
    });
  });
});

function router(): AppRouterInstance {
  return {
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  };
}
