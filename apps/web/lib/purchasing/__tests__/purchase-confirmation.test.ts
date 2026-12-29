import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
const resolveUpload = vi.hoisted(() => vi.fn());
vi.mock('@/lib/uploads/server', () => ({ resolveUpload }));
import { confirmPurchaseInvoice, purchaseConfirmationSchema } from '../purchase-confirmation';

const id = '00000000-0000-4000-8000-000000000001';
const command = { version: 'purchase-confirmation-v1', invoiceId: id, action: 'hold' };
function client(filePath: string | null = null) {
  const query = {
    select: vi.fn(),
    eq: vi.fn(),
    maybeSingle: vi.fn().mockResolvedValue({ data: { id, file_url: filePath }, error: null }),
  };
  query.select.mockReturnValue(query);
  query.eq.mockReturnValue(query);
  const rpc = vi
    .fn()
    .mockResolvedValue({ data: { version: 1, invoiceId: id, state: 'held' }, error: null });
  const from = vi.fn().mockReturnValue(query);
  return { sb: { from, rpc } as unknown as SupabaseClient<Database>, from, rpc, query };
}
beforeEach(() => vi.clearAllMocks());

describe('purchase-only service (explicit storage/RPC test doubles)', () => {
  it('uses the authenticated org and one atomic RPC, with no stock/payment action', async () => {
    const db = client();
    expect(await confirmPurchaseInvoice(db.sb, 'org-a', command)).toEqual({
      ok: true,
      data: { version: 1, invoiceId: id, state: 'held' },
    });
    expect(db.query.eq.mock.calls).toEqual([
      ['organization_id', 'org-a'],
      ['id', id],
    ]);
    expect(db.rpc).toHaveBeenCalledExactlyOnceWith('confirm_purchase_invoice_v1', {
      p_input: { command, sourceHash: null, expectedFilePath: null },
    });
    expect(resolveUpload).not.toHaveBeenCalled();
  });
  it.each([
    { ...command, organizationId: 'other' },
    { ...command, sourceHash: 'forged' },
    { ...command, authority: 'verified' },
    { ...command, action: 'buy' },
  ])('refuses unauthorized extra fields before IO', async (input) => {
    const db = client();
    await expect(confirmPurchaseInvoice(db.sb, 'org-a', input)).rejects.toThrow();
    expect(db.from).not.toHaveBeenCalled();
  });
  it('hashes the owned original bytes and binds the file path to the transaction', async () => {
    const file = 'org/org-a/source.pdf';
    const db = client(file);
    const input = {
      version: 'purchase-confirmation-v1',
      invoiceId: id,
      action: 'link',
      claimId: id,
      documentType: 'receipt',
      identity: {
        supplier: 'Vendor',
        reference: 'R1',
        businessDate: '2025-02-28',
        currency: 'USD',
        exponent: 2,
        grossMinor: '100',
      },
      lines: [
        {
          eventId: id,
          lineId: '1',
          amountMinor: '100',
          quantity: null,
          inventoryChangeId: null,
          orderLineId: null,
        },
      ],
    };
    resolveUpload.mockResolvedValue({
      ok: true,
      upload: { bytes: Buffer.from('sanitized original PDF fixture') },
    });
    db.rpc.mockResolvedValue({
      data: { version: 1, invoiceId: id, state: 'linked', claimId: id, evidenceId: id },
      error: null,
    });
    await confirmPurchaseInvoice(db.sb, 'org-a', input);
    expect(resolveUpload).toHaveBeenCalledWith(expect.any(Request), {
      resource: 'invoice',
      orgId: 'org-a',
    });
    const req = resolveUpload.mock.calls[0]?.[0] as Request;
    await expect(req.json()).resolves.toEqual({ upload_key: file });
    expect(db.rpc.mock.calls[0]?.[1]).toEqual({
      p_input: {
        command: input,
        expectedFilePath: file,
        sourceHash: createHash('sha256').update('sanitized original PDF fixture').digest('hex'),
      },
    });
  });
  it('does not post when the owned source file cannot be read', async () => {
    const db = client('org/other/private.pdf');
    resolveUpload.mockResolvedValue({ ok: false, response: new Response(null, { status: 404 }) });
    const input = {
      version: 'purchase-confirmation-v1',
      invoiceId: id,
      action: 'link',
      claimId: id,
      documentType: 'receipt',
      identity: {
        supplier: 'Vendor',
        reference: null,
        businessDate: '2025-02-28',
        currency: 'USD',
        exponent: 2,
        grossMinor: '100',
      },
      lines: [
        {
          eventId: id,
          lineId: '1',
          amountMinor: '100',
          quantity: null,
          inventoryChangeId: null,
          orderLineId: null,
        },
      ],
    };
    const result = await confirmPurchaseInvoice(db.sb, 'org-a', input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(404);
    expect(db.rpc).not.toHaveBeenCalled();
  });
  it.each([
    ['22023', 422],
    ['23505', 409],
    ['22P02', 422],
  ])('returns controlled %s errors without exposing internal details', async (code, status) => {
    const db = client();
    db.rpc.mockResolvedValue({
      data: null,
      error: { code, message: 'sensitive server detail', hint: null, details: null },
    });
    const result = await confirmPurchaseInvoice(db.sb, 'org-a', command);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(status);
      expect(await result.response.text()).not.toContain('sensitive');
    }
  });
  it('requires an actual complete receipt before reporting success', async () => {
    const db = client();
    db.rpc.mockResolvedValue({
      data: { version: 1, invoiceId: id, state: 'confirmed' },
      error: null,
    });
    await expect(confirmPurchaseInvoice(db.sb, 'org-a', command)).rejects.toThrow('Incomplete');
  });
  it('requires explicit economic match choices and canonical money', () => {
    expect(
      purchaseConfirmationSchema.safeParse({ ...command, action: 'link', claimId: id }).success,
    ).toBe(false);
    expect(
      purchaseConfirmationSchema.safeParse({
        ...command,
        action: 'preview',
        identity: {
          supplier: 'V',
          reference: null,
          businessDate: '2025-02-30',
          currency: 'USD',
          exponent: 2,
          grossMinor: 100,
        },
      }).success,
    ).toBe(false);
  });
});
