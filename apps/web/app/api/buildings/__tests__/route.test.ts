import { NextRequest } from 'next/server';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const rpc = vi.fn();
const supabase = { rpc };
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve(supabase) }));

// Building changes must work with no Stripe configuration or billing service client.
const getStripe = vi.fn(() => {
  throw new Error('Stripe is not configured');
});
vi.mock('@/lib/stripe/client', () => ({ getStripe: () => getStripe() }));
const createServiceRoleClient = vi.fn(() => {
  throw new Error('Building changes must use the authenticated client');
});
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => createServiceRoleClient(),
}));

const audit = vi.fn<(...args: unknown[]) => Promise<void>>();
vi.mock('@/lib/audit/log', () => ({ audit: (...a: unknown[]) => audit(...a) }));
vi.mock('@/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
const getSession = vi.fn<() => Promise<typeof ADMIN | null>>();
vi.mock('@/lib/auth/session', () => ({ getSession: () => getSession() }));
const checkRateLimit = vi.fn<(...args: unknown[]) => Promise<Response | null>>();
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: (...a: unknown[]) => checkRateLimit(...a),
  rateLimiters: { standard: {} },
}));

import { POST } from '../route';
import { DELETE } from '../[id]/route';

function req(body: unknown = { name: 'Warehouse' }, origin = 'https://app.example.com') {
  return new NextRequest('https://app.example.com/api/buildings', {
    method: 'POST',
    headers: { origin, host: 'app.example.com', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
const ADMIN = { userId: 'u-1', organizationId: 'o-1', role: 'owner' };
const params = () => ({ params: Promise.resolve({ id: 'b-1' }) });

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue(ADMIN);
  checkRateLimit.mockResolvedValue(null);
  rpc.mockResolvedValue({ data: 'b-new', error: null });
});

describe('POST /api/buildings — unlimited buildings without billing changes', () => {
  it('401s with no session', async () => {
    getSession.mockResolvedValue(null);
    expect((await POST(req())).status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('403s for staff', async () => {
    getSession.mockResolvedValue({ ...ADMIN, role: 'staff' });
    expect((await POST(req())).status).toBe(403);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('rejects cross-origin requests before writing', async () => {
    expect((await POST(req({ name: 'Warehouse' }, 'https://attacker.example'))).status).toBe(403);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('preserves the rate limit', async () => {
    checkRateLimit.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await POST(req())).status).toBe(429);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('validates the building name before writing', async () => {
    expect((await POST(req({ name: '' }))).status).toBe(422);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('creates additional buildings through the authenticated RPC without Stripe', async () => {
    for (const name of ['Main Building', 'Warehouse', 'Second Site']) {
      const res = await POST(req({ name, address: '123 Main St' }));
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ ok: true, data: { id: 'b-new', name } });
      expect(rpc).toHaveBeenLastCalledWith('create_building', {
        p_name: name,
        p_address: '123 Main St',
      });
      expect(audit).toHaveBeenLastCalledWith(ADMIN, 'building_created', {
        target_type: 'building',
        target_id: 'b-new',
        metadata: { name },
      });
    }
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(getStripe).not.toHaveBeenCalled();
    expect(createServiceRoleClient).not.toHaveBeenCalled();
  });

  it('returns a create failure without billing side effects or a success audit', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'duplicate name' } });
    expect((await POST(req())).status).toBeGreaterThanOrEqual(400);
    expect(audit).not.toHaveBeenCalled();
    expect(getStripe).not.toHaveBeenCalled();
    expect(createServiceRoleClient).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/buildings/[id] — no billing changes', () => {
  it('deletes through the authenticated RPC without touching Stripe', async () => {
    const res = await DELETE(req(), params());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { id: 'b-1' } });
    expect(rpc).toHaveBeenCalledWith('delete_building', { p_id: 'b-1' });
    expect(audit).toHaveBeenCalledWith(ADMIN, 'building_deleted', {
      target_type: 'building',
      target_id: 'b-1',
    });
    expect(getStripe).not.toHaveBeenCalled();
    expect(createServiceRoleClient).not.toHaveBeenCalled();
  });

  it('keeps staff from deleting buildings', async () => {
    getSession.mockResolvedValue({ ...ADMIN, role: 'staff' });
    expect((await DELETE(req(), params())).status).toBe(403);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('preserves database rejection when a building still has rooms', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'building still has rooms' } });
    expect((await DELETE(req(), params())).status).toBeGreaterThanOrEqual(400);
    expect(audit).not.toHaveBeenCalled();
    expect(getStripe).not.toHaveBeenCalled();
  });
});
