// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { storeInvoiceFile, safeInvoiceName } from '../store-file';

describe('safeInvoiceName', () => {
  it('strips unsafe chars, caps length, and normalizes HEIC to jpg', () => {
    expect(safeInvoiceName('My Invoice #3.pdf')).toBe('My_Invoice__3.pdf');
    expect(safeInvoiceName('photo.HEIC')).toBe('photo.jpg');
    expect(safeInvoiceName('')).toBe('invoice');
    expect(safeInvoiceName('a'.repeat(200)).length).toBe(120);
  });
});

function makeAdmin(uploadResult: { error: { message: string } | null }) {
  const upload = vi.fn().mockResolvedValue(uploadResult);
  const createSignedUrl = vi
    .fn()
    .mockResolvedValue({ data: { signedUrl: 'https://signed/url' }, error: null });
  return { client: { storage: { from: () => ({ upload, createSignedUrl }) } } as never, upload };
}

describe('storeInvoiceFile', () => {
  it('uploads under org/{orgId}/... and returns the path + signed url', async () => {
    const { client, upload } = makeAdmin({ error: null });
    const res = await storeInvoiceFile(client, {
      orgId: 'org-A',
      buffer: Buffer.from([1, 2, 3]),
      mime: 'application/pdf',
      fileName: 'inv.pdf',
    });
    expect(res.path).toMatch(/^org\/org-A\/\d+-[0-9a-f-]+-inv\.pdf$/);
    expect(res.signedUrl).toBe('https://signed/url');
    const [key, , opts] = upload.mock.calls[0]!;
    expect(key).toBe(res.path);
    expect(opts).toMatchObject({ contentType: 'application/pdf', upsert: false });
  });

  it('throws when the upload fails (caller decides fatal vs best-effort)', async () => {
    const { client } = makeAdmin({ error: { message: 'boom' } });
    await expect(
      storeInvoiceFile(client, {
        orgId: 'org-A',
        buffer: Buffer.from([1]),
        mime: 'application/pdf',
        fileName: 'inv.pdf',
      }),
    ).rejects.toMatchObject({ message: 'boom' });
  });
});
