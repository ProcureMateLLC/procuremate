import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import {
  loadPurchaseReview,
  loadPurchaseReviewSource,
  writePurchaseReview,
} from '../purchase-review-load';
import { reviewFixture } from '@/tests/fixtures/purchase-review';
const mocks = vi.hoisted(() => ({ resolveUpload: vi.fn(), hasCapability: vi.fn() }));
vi.mock('@/lib/uploads/server', () => ({ resolveUpload: mocks.resolveUpload }));
vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: mocks.hasCapability }));
const fixture = reviewFixture(),
  id = '65700000-0000-4000-8000-000000000001';
const bytes = Buffer.from('%PDF-synthetic-only');
const draft = {
  id,
  revision: 1,
  state: 'pending',
  sourcePath: 'org/fixture/invoice.pdf',
  sourceHash: createHash('sha256').update(bytes).digest('hex'),
  original: fixture.document,
  document: fixture.document,
  choices: [],
  checkedSource: false,
  result: null,
  updatedAt: '2026-10-25T00:00:00Z',
};
const context = {
  mappings: fixture.mappings,
  products: fixture.products,
  draft,
  moreProducts: false,
};
const rpc = vi.fn();
const sb = { rpc } as unknown as SupabaseClient<Database>;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.hasCapability.mockResolvedValue(true);
  mocks.resolveUpload.mockResolvedValue({ ok: true, upload: { bytes, mime: 'application/pdf' } });
});
describe('purchase review thin IO', () => {
  it('uses the real purpose RPC without replaying capture or confirming financial facts', async () => {
    rpc.mockResolvedValueOnce({
      data: { ...draft, state: 'confirmed', personalization: { enabled: true, available: true } },
      error: null,
    });
    const result = await writePurchaseReview(sb, 'org', 'user', {
      action: 'personalization',
      requestId: id,
      id,
      enabled: true,
      expectedEnabled: false,
    });
    expect(result.ok).toBe(true);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('set_purchase_review_personalization_v1', {
      p_review: id,
      p_enabled: true,
      p_expected: false,
      p_request: id,
    });
    expect(mocks.resolveUpload).not.toHaveBeenCalled();
  });
  it('cannot bypass the operator capability on a recommendation permission write', async () => {
    mocks.hasCapability.mockResolvedValueOnce(false);
    const result = await writePurchaseReview(sb, 'org', 'user', {
      action: 'personalization',
      requestId: id,
      id,
      enabled: true,
      expectedEnabled: false,
    });
    expect(result.ok).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('checks actual source bytes and original order before sending a non-financial shipment link', async () => {
    const document = structuredClone(fixture.document);
    document.document_type = 'unknown';
    document.invoice_date = null;
    document.currency = null;
    document.currency_exponent = null;
    document.amounts = { subtotal: null, gross: null, paid_amount: null, balance_due: null };
    document.lines = [{ ...document.lines[0]!, amount: null, quantity: null, unit_price: null }];
    document.completeness.declared_line_count = 1;
    const choices = [
      {
        lineId: document.lines[0]!.id,
        inventoryItemId: null,
        numerator: '',
        denominator: '',
        financialEventId: id,
      },
    ];
    const shipment = { ...draft, document, purpose: 'shipment', choices };
    const original = {
      id,
      measureKind: 'order_commitment',
      amountMinor: '15000',
      currency: 'USD',
      exponent: 2,
      supplier: document.vendor_name,
      businessDate: '2025-02-28',
      reference: 'ORDER-1',
      inventoryItemId: null,
      itemName: null,
      category: null,
      unit: null,
      buyerUserId: null,
      allocations: [],
    };
    rpc
      .mockResolvedValueOnce({ data: { ...context, draft: shipment }, error: null })
      .mockResolvedValueOnce({ data: { targets: [original], next: null }, error: null })
      .mockResolvedValueOnce({ data: { ...shipment, state: 'linked', revision: 2 }, error: null });
    const result = await writePurchaseReview(sb, 'org', 'user', {
      action: 'confirm',
      id,
      requestId: id,
      revision: 1,
      document,
      choices,
      checkedSource: true,
      purpose: 'shipment',
      distinctPurchase: false,
      linkClaimId: null,
    });
    expect(result.ok).toBe(true);
    expect(mocks.resolveUpload).toHaveBeenCalledOnce();
    expect(rpc.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      'load_invoice_capture_v2',
      'load_purchase_review_targets_v1',
      'write_invoice_capture_v2',
    ]);
    const payload = rpc.mock.calls[2]?.[1] as { p_input: Record<string, unknown> };
    expect(payload.p_input).toMatchObject({
      purpose: 'shipment',
      choices,
      sourceHash: draft.sourceHash,
      document: { invoice_date: null, currency: null, amounts: { gross: null } },
    });
    expect(payload.p_input).not.toHaveProperty('confirmation');
    expect(payload.p_input).not.toHaveProperty('distinctPurchase');
  });
  it('loads exact original targets through the same authorized reader', async () => {
    rpc.mockResolvedValue({ data: { targets: [], next: null }, error: null });
    expect(
      (await loadPurchaseReview(sb, { id, targetKind: 'verified_purchase', targetIds: id })).ok,
    ).toBe(true);
    expect(rpc).toHaveBeenCalledWith('load_purchase_review_targets_v1', {
      p_review: id,
      p_kind: 'verified_purchase',
      p_query: '',
      p_after: undefined,
      p_ids: [id],
    });
    rpc.mockResolvedValue({ data: null, error: { message: 'forbidden: Review unavailable' } });
    const denied = await loadPurchaseReview(sb, {
      id,
      targetKind: 'verified_purchase',
      targetIds: id,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.response.status).toBe(403);
  });
  it('rejects malformed or ambiguous exact lookups before IO', async () => {
    for (const extra of [
      { targetIds: 'not-an-id' },
      { targetIds: id, query: 'supplier' },
      { targetIds: id, after: id },
      { targetIds: Array(101).fill(id).join(',') },
    ]) {
      await expect(
        loadPurchaseReview(sb, { id, targetKind: 'verified_purchase', ...extra }),
      ).rejects.toThrow();
    }
    await expect(loadPurchaseReview(sb, { id, targetIds: id })).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
  });
  it('denies capability before reading any source bytes', async () => {
    mocks.hasCapability.mockResolvedValue(false);
    const result = await writePurchaseReview(sb, 'org', 'user', {
      action: 'create',
      id,
      requestId: id,
      revision: 0,
      sourcePath: draft.sourcePath,
      document: fixture.document,
    });
    expect(result.ok).toBe(false);
    expect(mocks.resolveUpload).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });
  it('uses the tenant-checked upload path and recomputes source hash', async () => {
    rpc.mockResolvedValue({ data: draft, error: null });
    expect(
      (
        await writePurchaseReview(sb, 'org', 'user', {
          action: 'create',
          id,
          requestId: id,
          revision: 0,
          sourcePath: draft.sourcePath,
          document: fixture.document,
        })
      ).ok,
    ).toBe(true);
    expect(mocks.resolveUpload).toHaveBeenCalledWith(expect.any(Request), {
      resource: 'invoice',
      orgId: 'org',
    });
    expect(rpc.mock.calls[0]?.[0]).toBe('write_invoice_capture_v2');
    const payload: unknown = rpc.mock.calls[0]?.[1];
    expect(payload).toMatchObject({ p_input: { sourceHash: draft.sourceHash } });
  });
  it('does not save when source access failed or source changed', async () => {
    rpc.mockResolvedValue({ data: context, error: null });
    mocks.resolveUpload.mockResolvedValueOnce({
      ok: false,
      response: new Response(null, { status: 404 }),
    });
    const result = await writePurchaseReview(sb, 'org', 'user', {
      action: 'create',
      id,
      requestId: id,
      revision: 0,
      sourcePath: draft.sourcePath,
      document: fixture.document,
    });
    expect(result.ok).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
    mocks.resolveUpload.mockResolvedValue({ ok: true, upload: { bytes: Buffer.from('replaced') } });
    const changed = await writePurchaseReview(sb, 'org', 'user', {
      action: 'confirm',
      id,
      requestId: id,
      revision: 1,
      document: fixture.document,
      choices: [],
      checkedSource: true,
      distinctPurchase: false,
      linkClaimId: null,
    });
    expect(changed.ok).toBe(false);
    if (!changed.ok) expect(changed.response.status).toBe(409);
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  it('requires authorized draft access before source download', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'forbidden: Review unavailable' } });
    expect((await loadPurchaseReviewSource(sb, 'org', id)).status).toBe(403);
    expect(mocks.resolveUpload).not.toHaveBeenCalled();
  });
  it('serves a private sandboxed PDF and refuses active HTML despite its claimed MIME', async () => {
    rpc.mockResolvedValue({ data: context, error: null });
    const response = await loadPurchaseReviewSource(sb, 'org', id);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
    const html = Buffer.from('<svg onload="alert(1)"></svg>');
    rpc.mockResolvedValue({
      data: {
        ...context,
        draft: { ...draft, sourceHash: createHash('sha256').update(html).digest('hex') },
      },
      error: null,
    });
    mocks.resolveUpload.mockResolvedValue({ ok: true, upload: { bytes: html, mime: 'image/png' } });
    expect((await loadPurchaseReviewSource(sb, 'org', id)).status).toBe(415);
  });
  it('rejects malformed DB results instead of reporting saved or an empty inbox', async () => {
    rpc.mockResolvedValue({ data: {}, error: null });
    await expect(loadPurchaseReview(sb, {})).rejects.toThrow('Invalid purchase review response');
  });
});
