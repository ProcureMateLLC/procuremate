import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PurchaseImportPreview } from '../purchase-import-preview';
import { previewPurchaseFile } from '@/lib/purchasing/file-import';
const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const csv =
  'id,kind,date,supplier,currency,exponent,amountMinor\na,purchase,2025-02-28,Repair shop,USD,2,1234\nb,customer_sale,2025-02-28,Repair shop,USD,2,500';
function upload(content = csv) {
  const file = new File([content], 'sanitized.csv', { type: 'text/csv' });
  Object.defineProperty(file, 'arrayBuffer', {
    value: () => Promise.resolve(new TextEncoder().encode(content).buffer),
  });
  fireEvent.change(screen.getByLabelText('Purchase or payment file'), {
    target: { files: [file] },
  });
}
afterEach(() => vi.unstubAllGlobals());
describe('accessible file preview', () => {
  it('refuses invalid UTF-8 rather than replacing bytes in retained evidence', async () => {
    render(<PurchaseImportPreview />);
    const file = new File([new Uint8Array([0xc3, 0x28])], 'invalid.csv');
    Object.defineProperty(file, 'arrayBuffer', {
      value: () => Promise.resolve(new Uint8Array([0xc3, 0x28]).buffer),
    });
    fireEvent.change(screen.getByLabelText('Purchase or payment file'), {
      target: { files: [file] },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a UTF-8 file');
    expect(screen.queryByRole('button', { name: 'Preview records' })).toBeNull();
  });
  it('labels mapping and coverage, and requires rights and retained review before confirmation', async () => {
    const fetch = vi.fn().mockImplementation((_url: string, init: RequestInit) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            ok: true,
            data: previewPurchaseFile(
              JSON.parse(typeof init.body === 'string' ? init.body : 'null'),
            ),
          }),
      }),
    );
    vi.stubGlobal('fetch', fetch);
    render(<PurchaseImportPreview />);
    upload();
    await screen.findByRole('button', { name: 'Preview records' });
    expect(screen.getByLabelText('Stable record ID (required)')).toHaveValue('id');
    fireEvent.click(screen.getByRole('button', { name: 'Preview records' }));
    expect(await screen.findByRole('region', { name: 'File preview results' })).toHaveTextContent(
      '2 source rows · 1 financial records · 0 repeated rows · 1 excluded rows',
    );
    expect(screen.getByRole('region', { name: 'File preview results' })).toHaveTextContent(
      'purchases 1234',
    );
    expect(screen.getByRole('region', { name: 'File preview results' })).toHaveTextContent(
      'Unallocated category',
    );
    expect(screen.getByRole('button', { name: 'Save for review' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Confirm financial records' })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Import' })).toBeNull();
    expect(screen.getByRole('link', { name: 'open purchase review' })).toHaveAttribute(
      'href',
      '/buy?tab=receiving&add=1&mode=purchase-review',
    );
  });
  it('saves the original then confirms only its retained ID and hash, preserving payment and stock distinctions', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const mapping = {
      id: 'id',
      kind: 'kind',
      date: 'date',
      supplier: 'supplier',
      currency: 'currency',
      exponent: 'exponent',
      amountMinor: 'amountMinor',
      reference: null,
      description: null,
      category: null,
      relatedRecordId: null,
    };
    const document = previewPurchaseFile({ format: 'csv', content: csv, mapping });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: document }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            ok: true,
            data: {
              fileId: id,
              connectionId: id,
              organizationId: id,
              userId: id,
              content: csv,
              format: 'csv',
              mapping,
              namespace: 'purchase-files',
              hash: 'a'.repeat(64),
              ownAnalytics: true,
              ownPersonalization: false,
              state: 'review',
              document,
              receipts: {},
            },
          }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            ok: true,
            data: { state: 'complete', receipts: [], coverage: document.coverage },
          }),
      });
    vi.stubGlobal('fetch', fetch);
    render(<PurchaseImportPreview />);
    upload();
    fireEvent.click(await screen.findByRole('button', { name: 'Preview records' }));
    await screen.findByRole('button', { name: 'Save for review' });
    fireEvent.click(screen.getByLabelText(/I have permission to retain this file/));
    fireEvent.click(screen.getByRole('button', { name: 'Save for review' }));
    const confirm = await screen.findByRole('button', { name: 'Confirm financial records' });
    expect(screen.queryByText(/Financial records saved/)).toBeNull();
    fireEvent.click(confirm);
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Payment remains unknown without payment evidence. Stock is unchanged.',
    );
    const postedRequest = fetch.mock.calls[2]?.[1] as RequestInit | undefined;
    expect(JSON.parse(postedRequest?.body as string)).toEqual({
      expectedHash: 'a'.repeat(64),
      reviewed: true,
      decisions: [],
    });
    expect(fetch.mock.calls[2]?.[0]).toBe(`/api/buy/purchase-import/${id}`);
    expect(JSON.parse((fetch.mock.calls[1]?.[1] as RequestInit).body as string)).not.toHaveProperty(
      'cohortAuthorizationId',
    );
    expect(refresh).toHaveBeenCalled();
  });
  it('submits only an explicit prospective receipt and clears it when the original file changes', async () => {
    const itemId = '00000000-0000-4000-8000-000000000002';
    const receipt = '00000000-0000-4000-8000-000000000003';
    const content = `id,kind,date,supplier,currency,exponent,amountMinor,inventoryItemId\na,purchase,2025-02-28,Repair shop,USD,2,1234,${itemId}`;
    const fetch = vi.fn().mockImplementation((url: string, init: RequestInit) =>
      Promise.resolve({
        ok: url.endsWith('/preview'),
        json: () =>
          Promise.resolve(
            url.endsWith('/preview')
              ? { ok: true, data: previewPurchaseFile(JSON.parse(init.body as string)) }
              : {
                  ok: false,
                  error: { message: 'Current prospective file authorization required' },
                },
          ),
      }),
    );
    vi.stubGlobal('fetch', fetch);
    render(<PurchaseImportPreview />);
    upload(content);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview records' }));
    expect(await screen.findByRole('region', { name: 'File preview results' })).toHaveTextContent(
      `Exact inventory item: ${itemId}`,
    );
    fireEvent.change(screen.getByLabelText('Prospective file permission receipt'), {
      target: { value: receipt },
    });
    fireEvent.click(screen.getByLabelText(/I have permission to retain this file/));
    fireEvent.click(screen.getByRole('button', { name: 'Save for review' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Current prospective file authorization required',
    );
    expect(JSON.parse((fetch.mock.calls[1]?.[1] as RequestInit).body as string)).toMatchObject({
      content,
      cohortAuthorizationId: receipt,
      mapping: { inventoryItemId: 'inventoryItemId' },
    });
    expect(screen.queryByRole('button', { name: 'Confirm financial records' })).toBeNull();
    upload(content + '\n');
    fireEvent.click(await screen.findByRole('button', { name: 'Preview records' }));
    await screen.findByRole('region', { name: 'File preview results' });
    expect(screen.getByLabelText('Prospective file permission receipt')).toHaveValue('');
  });
  it('keeps file and mapping on failure and permits retry without losing state', async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: false,
      json: () => Promise.resolve({ ok: false, error: { message: 'Try again' } }),
    });
    vi.stubGlobal('fetch', fetch);
    render(<PurchaseImportPreview />);
    upload();
    fireEvent.click(await screen.findByRole('button', { name: 'Preview records' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Try again');
    expect(screen.getByLabelText('Stable record ID (required)')).toHaveValue('id');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Preview records' })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Preview records' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  });
  it('invalidates old totals after a mapping or file change', async () => {
    render(<PurchaseImportPreview />);
    upload('id,id\na,b');
    expect(await screen.findByRole('alert')).toHaveTextContent('distinct');
    expect(screen.queryByRole('button', { name: 'Preview records' })).toBeNull();
  });
});
