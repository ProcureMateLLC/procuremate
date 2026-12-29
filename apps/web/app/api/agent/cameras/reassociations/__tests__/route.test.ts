import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
const { auth, rpc } = vi.hoisted(() => ({ auth: vi.fn(), rpc: vi.fn() }));
vi.mock('@/lib/agent/auth', () => ({ authenticateAgent: auth }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({ rpc }) }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
import { GET } from '../route';
const get = () => GET(new Request('http://test/api/agent/cameras/reassociations') as NextRequest);
beforeEach(() => {
  vi.clearAllMocks();
  auth.mockResolvedValue({ agentId: 'helper', organizationId: 'org' });
  rpc.mockResolvedValue({ data: [{ request_id: 'receipt' }], error: null });
});
describe('agent reconnect receipts', () => {
  it('derives scope from authentication and uses the atomic latest-receipt read', async () => {
    expect(await (await get()).json()).toMatchObject({
      data: { receipts: [{ request_id: 'receipt' }] },
    });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('agent_camera_reassociation_receipts', {
      p_agent_id: 'helper',
      p_organization_id: 'org',
    });
  });
  it('refuses an unlinked helper before reading receipts', async () => {
    auth.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });
  it('fails closed on database read failures', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'private failure' } });
    const response = await get();
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain('private failure');
  });
});
