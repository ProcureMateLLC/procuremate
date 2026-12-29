import type { NextRequest } from 'next/server';
import type * as ApproveModule from '@/lib/invoices/mobile-approve';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  approveInvoiceFromHandheld: vi.fn(),
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  capabilities: { invoice_approval: true },
}));
const limiter = vi.hoisted(() => ({}));
const rejectResult = vi.hoisted(() => ({
  current: { data: [] as { id: string }[], error: null as { message: string } | null },
}));
const client = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  update: vi.fn(),
  eq: vi.fn(),
  select: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/api/idempotency', () => ({
  idempotencyKey: (request: Request) => request.headers.get('x-client-request-id'),
}));
vi.mock('@/lib/mobile/bootstrap', () => ({ MOBILE_SERVER_CAPABILITIES: mocks.capabilities }));
vi.mock('@/lib/invoices/mobile-approve', async () => {
  const actual = await vi.importActual<typeof ApproveModule>('@/lib/invoices/mobile-approve');
  return { ...actual, approveInvoiceFromHandheld: mocks.approveInvoiceFromHandheld };
});

import { MobileInvoiceApproveError } from '@/lib/invoices/mobile-approve';
import { POST as APPROVE } from '../approve/route';
import { POST as REJECT } from '../reject/route';

const INVOICE_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = '33333333-3333-4333-8333-333333333333';

const lines = [{ mode: 'existing', inventory_item_id: ITEM_ID, quantity: 2, unit_price: 5 }];

function request(
  body: unknown = { lines },
  version = String(MOBILE_API_VERSION),
  requestId: string | null = REQUEST_ID,
): NextRequest {
  return new Request('https://api.procuremate.ai/api/mobile/invoices/x/approve', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-ProcureMate-Mobile-Version': version,
      ...(requestId === null ? {} : { 'X-Client-Request-Id': requestId }),
    },
    body: JSON.stringify(body),
  }) as NextRequest;
}

function session(role: 'manager' | 'staff' = 'manager') {
  return {
    userId: 'user-1',
    organizationId: 'org-1',
    organizationName: 'Maple Park',
    role,
    vertical: 'nursing_home',
  };
}

const invoice = { params: Promise.resolve({ id: INVOICE_ID }) };
const malformed = { params: Promise.resolve({ id: 'nope' }) };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.capabilities.invoice_approval = true;
  mocks.getSession.mockResolvedValue(session());
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.approveInvoiceFromHandheld.mockResolvedValue({
    approved: true,
    linesStocked: 1,
    unmatched: [],
  });
  rejectResult.current = { data: [{ id: INVOICE_ID }], error: null };
  client.select.mockImplementation(() => Promise.resolve(rejectResult.current));
  client.eq.mockImplementation(() => ({ eq: client.eq, select: client.select }));
  client.update.mockImplementation(() => ({ eq: client.eq }));
  client.from.mockImplementation(() => ({ update: client.update }));
});

describe('POST /api/mobile/invoices/[id]/approve', () => {
  it('approves through the ledger-claimed seam and returns the receipt', async () => {
    const response = await APPROVE(request(), invoice);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { approved: true, linesStocked: 1, unmatched: [] },
    });
    expect(mocks.approveInvoiceFromHandheld).toHaveBeenCalledWith(client, {
      organizationId: 'org-1',
      vertical: 'nursing_home',
      invoiceId: INVOICE_ID,
      lines,
      requestId: REQUEST_ID,
      // The vendor-universe growth the seam runs is attributed to the person.
      userId: 'user-1',
    });
  });

  it('refuses an unnamed request rather than risk stocking twice', async () => {
    const response = await APPROVE(request({ lines }, String(MOBILE_API_VERSION), null), invoice);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'request_id_required' },
    });
    expect(mocks.approveInvoiceFromHandheld).not.toHaveBeenCalled();
  });

  it('maps the seam refusals onto the envelope', async () => {
    mocks.approveInvoiceFromHandheld.mockRejectedValue(
      new MobileInvoiceApproveError('not_pending', 'invoice is approved'),
    );
    const decided = await APPROVE(request(), invoice);
    expect(decided.status).toBe(409);
    await expect(decided.json()).resolves.toMatchObject({ error: { code: 'not_pending' } });

    mocks.approveInvoiceFromHandheld.mockRejectedValue(
      new MobileInvoiceApproveError('not_found', 'invoice not found'),
    );
    expect((await APPROVE(request(), invoice)).status).toBe(404);

    mocks.approveInvoiceFromHandheld.mockRejectedValue(
      new MobileInvoiceApproveError('conflict', 'conflict: command in flight'),
    );
    const conflict = await APPROVE(request(), invoice);
    expect(conflict.status).toBe(409);
    await expect(conflict.json()).resolves.toMatchObject({
      error: {
        code: 'conflict',
        message: 'This approval did not finish. Open the invoice to check before trying again.',
      },
    });
  });

  it('refuses staff, a disabled capability, and an old client', async () => {
    mocks.getSession.mockResolvedValue(session('staff'));
    const staff = await APPROVE(request(), invoice);
    expect(staff.status).toBe(403);
    await expect(staff.json()).resolves.toMatchObject({ error: { code: 'forbidden' } });

    mocks.getSession.mockResolvedValue(session());
    mocks.capabilities.invoice_approval = false;
    const off = await APPROVE(request(), invoice);
    expect(off.status).toBe(403);
    await expect(off.json()).resolves.toMatchObject({ error: { code: 'capability_disabled' } });

    mocks.capabilities.invoice_approval = true;
    const stale = await APPROVE(request({ lines }, '0'), invoice);
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({ error: { code: 'mobile_version' } });

    expect(mocks.approveInvoiceFromHandheld).not.toHaveBeenCalled();
  });

  it('refuses a malformed id and an empty line list without calling the seam', async () => {
    expect((await APPROVE(request(), malformed)).status).toBe(404);
    expect((await APPROVE(request({ lines: [] }), invoice)).status).toBe(422);
    expect(mocks.approveInvoiceFromHandheld).not.toHaveBeenCalled();
  });
});

describe('POST /api/mobile/invoices/[id]/reject', () => {
  it('closes a pending invoice with a conditional transition', async () => {
    const response = await REJECT(request({}), invoice);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { id: INVOICE_ID, reviewStatus: 'rejected' },
    });
    expect(client.from).toHaveBeenCalledWith('invoices');
    expect(client.update).toHaveBeenCalledWith({ review_status: 'rejected' });
    expect(client.eq).toHaveBeenCalledWith('organization_id', 'org-1');
    expect(client.eq).toHaveBeenCalledWith('id', INVOICE_ID);
    expect(client.eq).toHaveBeenCalledWith('review_status', 'pending');
  });

  // A replay finds nothing pending to close, which reads as "already decided"
  // rather than as a failure.
  it('reports an invoice that was already decided', async () => {
    rejectResult.current = { data: [], error: null };
    const response = await REJECT(request({}), invoice);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'not_pending' } });
  });

  it('refuses staff and a malformed id', async () => {
    mocks.getSession.mockResolvedValue(session('staff'));
    expect((await REJECT(request({}), invoice)).status).toBe(403);

    mocks.getSession.mockResolvedValue(session());
    expect((await REJECT(request({}), malformed)).status).toBe(404);
    expect(client.update).not.toHaveBeenCalled();
  });
});
