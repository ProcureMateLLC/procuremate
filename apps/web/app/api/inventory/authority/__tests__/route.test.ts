import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type * as StockAuthorityLoad from '@/lib/inventory/stock-authority-load';
const m = vi.hoisted(() => ({
  session: vi.fn(),
  csrf: vi.fn(),
  limit: vi.fn(),
  gate: vi.fn(),
  locked: vi.fn(),
  env: vi.fn(),
  load: vi.fn(),
  save: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: m.session }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: m.csrf }));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => ({}) }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: m.limit, rateLimiters: { standard: {} } }));
vi.mock('@/lib/buy/restock-preview-access', () => ({ requireRestockAccess: m.gate }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: m.locked }));
vi.mock('@/lib/env', () => ({ getEnv: m.env }));
vi.mock('@/lib/inventory/stock-authority-load', async (importOriginal) => ({
  ...(await importOriginal<typeof StockAuthorityLoad>()),
  loadStockAuthorityControls: m.load,
  saveStockAuthority: m.save,
}));
import { GET, POST } from '../route';
import { StockAuthorityError } from '@/lib/inventory/stock-authority-load';
const id = '11111111-1111-4111-8111-111111111111';
const body = {
  operation: 'control',
  input: {
    requestId: id,
    connectionId: id,
    itemId: id,
    mode: 'movement_derived',
    action: 'activate',
    quantity: '30',
    asOf: '2026-10-20T00:00:00Z',
    watermark: 'selected',
    evidence: 'Whole pool verified',
  },
};
const request = (data: unknown = body) =>
  new NextRequest('http://localhost/api/inventory/authority', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
beforeEach(() => {
  vi.resetAllMocks();
  m.session.mockResolvedValue({ userId: id, role: 'owner' });
  m.env.mockReturnValue({ POS_STOCK_ACTIVATION_ENABLED: 'false' });
  m.load.mockResolvedValue({ items: [] });
  m.save.mockResolvedValue({ state: 'live' });
});
describe('stock authority HTTP boundary', () => {
  it('reads real controls without allowing activation by default', async () => {
    expect((await GET(request())).status).toBe(200);
    expect((await POST(request())).status).toBe(503);
    expect(m.save).not.toHaveBeenCalled();
  });
  it('preserves auth, role, CSRF, billing and Restock gates', async () => {
    m.session.mockResolvedValueOnce(null);
    expect((await POST(request())).status).toBe(401);
    m.session.mockResolvedValueOnce({ role: 'staff' });
    expect((await POST(request())).status).toBe(403);
    m.csrf.mockReturnValueOnce(new Response(null, { status: 403 }));
    expect((await POST(request())).status).toBe(403);
    m.locked.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await POST(request())).status).toBe(402);
    m.gate.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await POST(request())).status).toBe(503);
    expect(m.save).not.toHaveBeenCalled();
  });
  it('never forwards caller tenant/worker/quantity deltas to SQL', async () => {
    m.env.mockReturnValue({ POS_STOCK_ACTIVATION_ENABLED: 'true' });
    expect((await POST(request({ ...body, organizationId: id }))).status).toBe(422);
    expect((await POST(request({ ...body, input: { ...body.input, delta: -25 } }))).status).toBe(
      422,
    );
    expect(m.save).not.toHaveBeenCalled();
    expect((await POST(request())).status).toBe(200);
    expect(m.save).toHaveBeenCalledWith({}, body);
  });
  it('allows pausing while activation is off and preserves truthful conflicts', async () => {
    const pause = {
      operation: 'control',
      input: {
        requestId: id,
        connectionId: id,
        itemId: id,
        mode: 'movement_derived',
        action: 'pause',
      },
    };
    expect((await POST(request(pause))).status).toBe(200);
    m.save.mockRejectedValueOnce(new StockAuthorityError('23505', 'conflict: Recount required'));
    expect((await POST(request(pause))).status).toBe(409);
  });
});
