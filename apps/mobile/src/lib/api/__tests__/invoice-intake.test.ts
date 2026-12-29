import type { AuthorizedTransport } from '../authorized-transport';
import { extractInvoiceFile } from '../invoice-intake';

const scope = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  userId: '22222222-2222-4222-8222-222222222222',
} as const;
const replayId = 'pm-invoice-upload-v1.33333333-3333-4333-8333-333333333333.4096.pdf';

it('direct-uploads a queued invoice under its replay key before extracting the stored object', async () => {
  const response = new Response(
    JSON.stringify({
      ok: true,
      data: {
        extracted: {
          confidence: 0.9,
          invoice_date: '2026-08-11',
          lines: [{ amount: 12, description: 'Gloves', quantity: 2, unit_price: 6 }],
          reconciled: true,
          total_amount: 12,
          vendor_name: 'Supply Co',
        },
        file_path: `org/${scope.organizationId}/mobile/${scope.userId}/invoice.pdf`,
      },
    }),
    { status: 200 },
  );
  const lease = {
    dispose: jest.fn(),
    race: <T>(operation: Promise<T>) => operation,
    response,
    signal: new AbortController().signal,
    throwIfAborted: jest.fn(),
  };
  const transport: AuthorizedTransport = { request: jest.fn().mockResolvedValue(lease) };
  const upload = jest.fn().mockResolvedValue({ bucket: 'invoices', key: 'org/key.pdf' });

  await expect(
    extractInvoiceFile(
      {
        mimeType: 'application/pdf',
        name: 'invoice.pdf',
        size: 4096,
        uri: 'file:///private/invoice.pdf',
      },
      { byteSize: 4096, replayId, scope, transport, upload },
    ),
  ).resolves.toMatchObject({
    filePath: `org/${scope.organizationId}/mobile/${scope.userId}/invoice.pdf`,
    lineCount: 1,
    vendorName: 'Supply Co',
  });
  expect(upload).toHaveBeenCalledWith({
    byteSize: 4096,
    fileName: 'invoice.pdf',
    idempotencyKey: replayId,
    mime: 'application/pdf',
    privateFilePath: 'file:///private/invoice.pdf',
    scope,
    signal: undefined,
  });
  expect(transport.request).toHaveBeenCalledWith('/api/invoices/extract', {
    body: JSON.stringify({
      upload_key: 'org/key.pdf',
      file_name: 'invoice.pdf',
      mime: 'application/pdf',
    }),
    headers: { 'Content-Type': 'application/json' },
    method: 'POST',
    signal: undefined,
    timeoutMs: 300_000,
  });
  expect(lease.dispose).toHaveBeenCalledTimes(1);
});
