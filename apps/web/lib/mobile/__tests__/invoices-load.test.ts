import { describe, expect, it, vi } from 'vitest';
import { fakeFrom } from '@/tests/helpers/fake-supabase';
import {
  loadMobileInvoiceDetail,
  loadMobileInvoices,
  MOBILE_INVOICE_LIMIT,
} from '../invoices-load';

const id = '11111111-1111-4111-8111-111111111111';
const dbRow = {
  id,
  vendor_name: 'Sysco',
  invoice_date: '2026-07-30',
  total_amount: 25,
  kind: 'receipt',
  ocr_status: 'complete',
  review_status: 'pending',
  paid_at: null,
  parsed_lines: [{ description: 'Soap', quantity: 2, amount: 10 }],
  file_url: 'org-1/file.pdf',
  extracted_at: '2026-07-30T15:00:00.000Z',
  created_at: '2026-07-30T14:00:00.000Z',
};

describe('loadMobileInvoices', () => {
  it('reads a bounded org-scoped list and never serializes the stored file path', async () => {
    const query = listQuery({ data: [dbRow], error: null });
    const sb = { from: vi.fn(() => query) } as never;

    const result = await loadMobileInvoices(sb, 'org-1', 'Harbor Housing');

    expect(query.eq).toHaveBeenCalledWith('organization_id', 'org-1');
    expect(query.order).toHaveBeenCalledWith('created_at', { ascending: false });
    expect(query.limit).toHaveBeenCalledWith(MOBILE_INVOICE_LIMIT + 1);
    expect(result.items[0]).toMatchObject({
      id,
      kind: 'receipt',
      lineCount: 1,
    });
    expect(JSON.stringify(result)).not.toContain('org-1/file.pdf');
  });

  it('propagates database failures through the route error seam', async () => {
    const query = listQuery({ data: null, error: { message: 'invoice read failed' } });
    const sb = { from: vi.fn(() => query) } as never;

    await expect(loadMobileInvoices(sb, 'org-1', 'Harbor Housing')).rejects.toThrow(
      'invoice read failed',
    );
  });
});

describe('loadMobileInvoiceDetail', () => {
  it('matches both organization and id before returning parsed detail', async () => {
    const invoicesQuery = detailQuery({ data: dbRow, error: null });
    // The same name in another vertical's catalog must not match the line.
    const catalog = fakeFrom({
      canonical_items: [
        {
          id: 'c-soap',
          canonical_name: 'Soap',
          alt_names: [],
          category: 'hygiene',
          unit_of_measure: 'each',
          vertical: 'pharmacy',
        },
      ],
    });
    const from = vi.fn((table: string) =>
      table === 'canonical_items' ? catalog(table) : invoicesQuery,
    );
    const sb = { from } as never;

    const result = await loadMobileInvoiceDetail(sb, 'org-1', 'Harbor Housing', 'nursing_home', id);

    expect(invoicesQuery.eq).toHaveBeenNthCalledWith(1, 'organization_id', 'org-1');
    expect(invoicesQuery.eq).toHaveBeenNthCalledWith(2, 'id', id);
    expect(result).toMatchObject({
      invoice: { id, vendorName: 'Sysco' },
      lines: [
        {
          description: 'Soap',
          quantity: 2,
          unitPrice: null,
          amount: 10,
          matched: false,
          canonicalItemId: null,
        },
      ],
    });
  });

  it('returns null for missing or foreign invoice ids', async () => {
    const query = detailQuery({ data: null, error: null });
    const sb = { from: vi.fn(() => query) } as never;

    await expect(
      loadMobileInvoiceDetail(sb, 'org-1', 'Harbor Housing', 'nursing_home', id),
    ).resolves.toBeNull();
  });
});

function listQuery(result: unknown) {
  const query = {
    select: vi.fn(),
    eq: vi.fn(),
    order: vi.fn(),
    limit: vi.fn().mockResolvedValue(result),
  };
  query.select.mockReturnValue(query);
  query.eq.mockReturnValue(query);
  query.order.mockReturnValue(query);
  return query;
}

function detailQuery(result: unknown) {
  const query = {
    select: vi.fn(),
    eq: vi.fn(),
    maybeSingle: vi.fn().mockResolvedValue(result),
  };
  query.select.mockReturnValue(query);
  query.eq.mockReturnValue(query);
  return query;
}
