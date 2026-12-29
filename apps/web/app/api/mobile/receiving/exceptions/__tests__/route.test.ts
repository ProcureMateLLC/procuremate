import type { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  locked: vi.fn(),
  limited: vi.fn(),
  rpc: vi.fn(),
  from: vi.fn(),
}));
const capabilities = vi.hoisted(() => ({ atomic_receiving: true }));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: mocks.locked }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.limited,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: mocks.rpc, from: mocks.from }),
}));
vi.mock('@/lib/api/idempotency', () => ({
  idempotencyKey: (request: Request) => request.headers.get('x-client-request-id'),
}));
vi.mock('@/lib/mobile/bootstrap', () => ({ MOBILE_SERVER_CAPABILITIES: capabilities }));
import { GET, POST, PATCH } from '../route';
const id = '11111111-1111-4111-8111-111111111111';
const input = {
  recommendationId: id,
  kind: 'partial',
  usableQuantity: 7,
  rejectedQuantity: 0,
  notes: 'Three missing',
};
function request(
  body: unknown = input,
  version = String(MOBILE_API_VERSION),
  key = 'delivery-123',
) {
  return new Request('https://test/api/mobile/receiving/exceptions', {
    method: 'POST',
    headers: {
      'X-ProcureMate-Mobile-Version': version,
      'X-Client-Request-Id': key,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  }) as NextRequest;
}
beforeEach(() => {
  vi.clearAllMocks();
  capabilities.atomic_receiving = true;
  mocks.session.mockResolvedValue({ userId: 'user', organizationId: 'org', role: 'manager' });
  mocks.locked.mockResolvedValue(null);
  mocks.limited.mockResolvedValue(null);
  mocks.rpc.mockResolvedValue({ data: { exception_id: id }, error: null });
});
it('applies auth, version, rate, capability, billing and staff guards before RPC', async () => {
  mocks.session.mockResolvedValueOnce(null);
  expect((await POST(request())).status).toBe(401);
  expect((await POST(request(input, '0'))).status).toBe(409);
  mocks.limited.mockResolvedValueOnce(new Response(null, { status: 429 }));
  expect((await POST(request())).status).toBe(429);
  capabilities.atomic_receiving = false;
  expect((await POST(request())).status).toBe(403);
  capabilities.atomic_receiving = true;
  mocks.locked.mockResolvedValueOnce(new Response(null, { status: 402 }));
  expect((await POST(request())).status).toBe(402);
  mocks.session.mockResolvedValueOnce({ role: 'staff' });
  expect((await POST(request())).status).toBe(403);
  expect(mocks.rpc).not.toHaveBeenCalled();
});
it('requires bounded quantities and a stable key before executing the atomic receipt RPC', async () => {
  expect((await POST(request({ ...input, usableQuantity: -1 }))).status).toBe(422);
  expect((await POST(request(input, String(MOBILE_API_VERSION), ''))).status).toBe(400);
  expect(mocks.rpc).not.toHaveBeenCalled();
  expect((await POST(request())).status).toBe(200);
  expect(mocks.rpc).toHaveBeenCalledWith('receive_delivery_exception', {
    p_recommendation: id,
    p_kind: 'partial',
    p_usable_quantity: 7,
    p_rejected_quantity: 0,
    p_notes: 'Three missing',
    p_request_id: 'delivery-123',
  });
});
it('preserves retry conflict status from the transaction', async () => {
  mocks.rpc.mockResolvedValue({ data: null, error: { message: 'conflict: already received' } });
  expect((await POST(request())).status).toBe(409);
});
it('resolves an exception through its guarded RPC with a nonempty note', async () => {
  expect((await PATCH(request({ id, note: ' ' }))).status).toBe(422);
  expect((await PATCH(request({ id, note: 'Refund received' }))).status).toBe(200);
  expect(mocks.rpc).toHaveBeenCalledWith('resolve_delivery_exception', {
    p_exception: id,
    p_note: 'Refund received',
  });
});
it('scopes open exception reads to the session organization', async () => {
  const builder = {
    select: vi.fn(),
    eq: vi.fn(),
    is: vi.fn(),
    order: vi.fn(),
    limit: vi.fn().mockResolvedValue({ data: [], error: null }),
  };
  builder.select.mockReturnValue(builder);
  builder.eq.mockReturnValue(builder);
  builder.is.mockReturnValue(builder);
  builder.order.mockReturnValue(builder);
  mocks.from.mockReturnValue(builder);
  expect((await GET(request())).status).toBe(200);
  expect(builder.eq).toHaveBeenCalledWith('organization_id', 'org');
  expect(builder.is).toHaveBeenCalledWith('resolved_at', null);
});
