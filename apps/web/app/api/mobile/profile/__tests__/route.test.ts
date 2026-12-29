import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import type { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({ session: vi.fn(), rpc: vi.fn(), limit: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => ({ rpc: mocks.rpc }) }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.limit,
  rateLimiters: { standard: {} },
}));
import { PATCH } from '../route';
const request = (body: unknown, version = String(MOBILE_API_VERSION)) =>
  new Request('https://www.procuremateai.com/api/mobile/profile', {
    method: 'PATCH',
    headers: { 'X-ProcureMate-Mobile-Version': version, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as NextRequest;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({ userId: 'self', organizationId: 'org', role: 'staff' });
  mocks.limit.mockResolvedValue(null);
  mocks.rpc.mockResolvedValue({ data: 'Alex Stone', error: null });
});
describe('self profile name', () => {
  it('rejects anonymous requests before version or write work', async () => {
    mocks.session.mockResolvedValue(null);
    expect((await PATCH(request({ name: 'Alex' }, '0'))).status).toBe(401);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('rejects incompatible clients before write work', async () => {
    expect((await PATCH(request({ name: 'Alex' }, '0'))).status).toBe(409);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it.each(['staff', 'manager', 'owner'])(
    'lets %s update only their own canonical name',
    async (role) => {
      mocks.session.mockResolvedValue({ userId: 'self', organizationId: 'org', role });
      const response = await PATCH(request({ name: '  Alex Stone  ' }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, data: { name: 'Alex Stone' } });
      expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('update_own_display_name', {
        p_name: 'Alex Stone',
      });
    },
  );
  it.each([
    { name: '' },
    { name: ' '.repeat(4) },
    { name: 'a'.repeat(121) },
    { name: 'Alex', role: 'owner' },
    { name: 'Alex', userId: 'other' },
    { name: 'Alex', organizationId: 'other' },
  ])('rejects invalid or privileged input %j', async (body) => {
    expect((await PATCH(request(body))).status).toBe(422);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('returns a removed-membership rejection without claiming a save', async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { message: 'forbidden: active workspace membership required' },
    });
    expect((await PATCH(request({ name: 'Alex' }))).status).toBe(403);
  });
});
