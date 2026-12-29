import { beforeEach, describe, expect, it, vi } from 'vitest';
import { completeInvoiceSource } from '@/tests/fixtures/invoice-documents';
import { normalizeInvoiceDocument } from '../invoice-document';
import { reconcileInvoice } from '@/lib/claude/invoice-reconcile';
import { extractInvoiceFile } from '../upload-client';

const upload = vi.hoisted(() => vi.fn());
vi.mock('@/lib/uploads/client', () => ({ uploadForProcessing: upload }));
beforeEach(() => vi.clearAllMocks());
const file = new File(['fixture'], 'invoice.pdf', { type: 'application/pdf' });
it('uses the versioned route and retains the full validated draft', async () => {
  const source = completeInvoiceSource();
  source.amounts.paid_amount = '30.00';
  source.amounts.balance_due = '70.00';
  const draft = normalizeInvoiceDocument(source);
  const extracted = { ...draft, trust: reconcileInvoice(draft) };
  upload.mockResolvedValue(
    new Response(
      JSON.stringify({
        ok: true,
        data: { extracted, file_url: null, file_path: 'org/fixture/invoice.pdf' },
      }),
    ),
  );
  expect((await extractInvoiceFile(file)).extracted).toEqual(extracted);
  expect(upload).toHaveBeenCalledWith({
    file,
    resource: 'invoice',
    endpoint: '/api/invoices/extract-v2',
  });
});
describe('invalid extraction responses', () => {
  it('rejects an unversioned or incomplete response', async () => {
    upload.mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          data: { extracted: { lines: [] }, file_url: null, file_path: 'fixture' },
        }),
      ),
    );
    await expect(extractInvoiceFile(file)).rejects.toThrow('could not be read safely');
  });
  it('preserves an actionable server error', async () => {
    upload.mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: { message: 'Use fewer pages' } }), {
        status: 422,
      }),
    );
    await expect(extractInvoiceFile(file)).rejects.toThrow('Use fewer pages');
  });
});
