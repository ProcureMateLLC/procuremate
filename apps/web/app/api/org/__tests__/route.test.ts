import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const rpcMock = vi.hoisted(() => vi.fn());
const sessionMock = vi.hoisted(() => vi.fn());
const auditMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () => sessionMock(),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/audit/log', () => ({
  audit: () => auditMock(),
}));
const lowStockRefreshMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/notifications/low-stock-alert', () => ({
  scheduleLowStockRefresh: lowStockRefreshMock,
}));

import { PATCH } from '../route';
import { PATCH as patchMobilePreferences } from '../../mobile/notification-rules/route';

beforeEach(() => {
  rpcMock.mockReset().mockResolvedValue({ data: { id: 'o-1', name: 'New Name' }, error: null });
  auditMock.mockReset();
  lowStockRefreshMock.mockReset();
  sessionMock.mockReturnValue(
    Promise.resolve({ userId: 'u-1', organizationId: 'o-1', role: 'owner' }),
  );
});

function patchReq(body: unknown): NextRequest {
  return new Request('http://test/api/org', {
    method: 'PATCH',
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

describe('PATCH /api/org', () => {
  it('persists workspace contact fields (name, address, tax_id, capacity)', async () => {
    const res = await PATCH(
      patchReq({ name: 'New Name', address: '1 Main St', tax_id: 'TX-9', capacity: 120 }),
    );
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('update_organization_settings', {
      p_patch: {
        name: 'New Name',
        address: '1 Main St',
        tax_id: 'TX-9',
        capacity: 120,
      },
    });
  });

  it('accepts capacity of 0', async () => {
    const res = await PATCH(patchReq({ name: 'X', capacity: 0 }));
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('update_organization_settings', {
      p_patch: { name: 'X', capacity: 0 },
    });
  });

  it('rejects a negative capacity with 422', async () => {
    const res = await PATCH(patchReq({ capacity: -5 }));
    expect(res.status).toBe(422);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('allows managers to update the org (manager == owner)', async () => {
    sessionMock.mockReturnValue(
      Promise.resolve({ userId: 'u-2', organizationId: 'o-1', role: 'manager' }),
    );
    const res = await PATCH(patchReq({ name: 'New Name' }));
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('update_organization_settings', {
      p_patch: { name: 'New Name' },
    });
  });

  it('forbids staff from updating the org', async () => {
    sessionMock.mockReturnValue(
      Promise.resolve({ userId: 'u-3', organizationId: 'o-1', role: 'staff' }),
    );
    const res = await PATCH(patchReq({ name: 'Nope' }));
    expect(res.status).toBe(403);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('does not accept billing fields or a tenant supplied by the caller', async () => {
    for (const field of ['plan', 'billing_status', 'organization_id', 'ai_model_tier']) {
      expect((await PATCH(patchReq({ name: 'X', [field]: 'forged' }))).status).toBe(422);
    }
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('preserves explicit nulls and false values when clearing optional settings', async () => {
    const patch = { capacity: null, hub_location_id: null, monitoring_paused: false };
    expect((await PATCH(patchReq(patch))).status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('update_organization_settings', { p_patch: patch });
  });

  it.each([
    ['invalid: That building is not in your organization', 422],
    ['forbidden: Only managers can change organization settings', 403],
    ['not found: Organization not found', 404],
  ])('returns controlled RPC rejections without claiming success: %s', async (message, status) => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { message } });
    expect((await PATCH(patchReq({ name: 'X' }))).status).toBe(status);
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('returns only the persisted preferences through the mobile endpoint', async () => {
    const preferences = {
      notify_low_stock: false,
      notify_camera_offline: true,
      notify_review_queue: true,
      notify_daily_summary: false,
    };
    rpcMock.mockResolvedValueOnce({ data: { id: 'o-1', ...preferences }, error: null });
    const request = patchReq(preferences);
    request.headers.set('X-ProcureMate-Mobile-Version', String(MOBILE_API_VERSION));
    const response = await patchMobilePreferences(request);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: preferences });
    expect(rpcMock).toHaveBeenCalledWith('update_organization_settings', { p_patch: preferences });
    // Turning the alert off clears everyone's row now, not at the next count change.
    expect(lowStockRefreshMock).toHaveBeenCalledWith('o-1');
  });

  it('refreshes the low-stock alert only when its switch changes', async () => {
    expect((await PATCH(patchReq({ name: 'X' }))).status).toBe(200);
    expect(lowStockRefreshMock).not.toHaveBeenCalled();
    expect((await PATCH(patchReq({ notify_low_stock: true }))).status).toBe(200);
    expect(lowStockRefreshMock).toHaveBeenCalledWith('o-1');
  });

  it('does not refresh the alert when the save is refused', async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { message: 'forbidden: no' } });
    expect((await PATCH(patchReq({ notify_low_stock: false }))).status).toBe(403);
    expect(lowStockRefreshMock).not.toHaveBeenCalled();
  });
});
