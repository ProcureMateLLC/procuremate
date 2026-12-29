import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  loadMobileInvoiceDetail: vi.fn(),
  checkRateLimit: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/invoices-load', () => ({
  loadMobileInvoiceDetail: mocks.loadMobileInvoiceDetail,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));

import { GET } from '../route';

const id = '11111111-1111-4111-8111-111111111111';

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request(`http://test/api/mobile/invoices/${id}`, {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}

function context(invoiceId = id) {
  return { params: Promise.resolve({ id: invoiceId }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    organizationName: 'Harbor Housing',
    vertical: 'nursing_home',
    role: 'staff',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.loadMobileInvoiceDetail.mockResolvedValue({ invoice: { id }, lines: [] });
});

describe('GET /api/mobile/invoices/[id]', () => {
  it('authenticates and versions before rate limiting or reads', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await GET(request('0'), context())).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.getSession.mockResolvedValue({
      userId: 'user-1',
      organizationId: 'org-1',
      organizationName: 'Harbor Housing',
      role: 'staff',
    });
    expect((await GET(request('0'), context())).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('passes only session scope and the validated id to the loader', async () => {
    const response = await GET(request(), context());

    expect(response.status).toBe(200);
    expect(mocks.loadMobileInvoiceDetail).toHaveBeenCalledWith(
      client,
      'org-1',
      'Harbor Housing',
      'nursing_home',
      id,
    );
  });

  it('returns the same 404 for malformed, missing, and foreign ids', async () => {
    expect((await GET(request(), context('not-a-uuid'))).status).toBe(404);
    expect(mocks.createClient).not.toHaveBeenCalled();

    mocks.loadMobileInvoiceDetail.mockResolvedValueOnce(null);
    const missing = await GET(request(), context());
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Invoice not found', code: 'not_found' },
    });
  });

  it('honors rate limiting before validating ids or creating a client', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));

    expect((await GET(request(), context('not-a-uuid'))).status).toBe(429);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it('returns the standard safe error envelope', async () => {
    mocks.loadMobileInvoiceDetail.mockRejectedValueOnce(new Error('database host'));

    const response = await GET(request(), context());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });
});
