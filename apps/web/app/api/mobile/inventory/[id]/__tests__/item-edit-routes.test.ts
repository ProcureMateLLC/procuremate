import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  hasCapability: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  softRemoveInventoryItem: vi.fn(),
  updateInventoryMetadata: vi.fn(),
  restoreInventoryItem: vi.fn(),
  undoInventoryChange: vi.fn(),
  scheduleLowStockRefresh: vi.fn(),
  capabilities: { item_edit: true },
}));
const client = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: mocks.hasCapability }));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/bootstrap', () => ({ MOBILE_SERVER_CAPABILITIES: mocks.capabilities }));
vi.mock('@/lib/inventory/writes', () => ({
  softRemoveInventoryItem: mocks.softRemoveInventoryItem,
  updateInventoryMetadata: mocks.updateInventoryMetadata,
  restoreInventoryItem: mocks.restoreInventoryItem,
  undoInventoryChange: mocks.undoInventoryChange,
}));
vi.mock('@/lib/notifications/low-stock-alert', () => ({
  scheduleLowStockRefresh: mocks.scheduleLowStockRefresh,
}));

import { DELETE, PATCH } from '../route';
import { POST as RESTORE } from '../restore/route';
import { POST as UNDO } from '../../changes/[id]/undo/route';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const CHANGE_ID = '22222222-2222-4222-8222-222222222222';
const CORRECTION_ID = '33333333-3333-4333-8333-333333333333';

function request(method: 'DELETE' | 'POST', version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('https://api.procuremate.ai/api/mobile/inventory/x', {
    method,
    headers: { 'content-type': 'application/json', 'X-ProcureMate-Mobile-Version': version },
    ...(method === 'POST' ? { body: '{}' } : {}),
  }) as NextRequest;
}
const item = { params: Promise.resolve({ id: ITEM_ID }) };
const change = { params: Promise.resolve({ id: CHANGE_ID }) };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.capabilities.item_edit = true;
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'manager',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.hasCapability.mockResolvedValue(true);
  mocks.createClient.mockResolvedValue(client);
  mocks.softRemoveInventoryItem.mockResolvedValue(undefined);
  mocks.restoreInventoryItem.mockResolvedValue(undefined);
  mocks.undoInventoryChange.mockResolvedValue(CORRECTION_ID);
});

describe('PATCH stock limit', () => {
  function patchRequest(body: unknown, version = String(MOBILE_API_VERSION)) {
    return new Request('https://api.procuremate.ai/api/mobile/inventory/x', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'X-ProcureMate-Mobile-Version': version },
      body: JSON.stringify(body),
    }) as NextRequest;
  }
  it('sets a limit through the shared RPC without changing quantity', async () => {
    expect((await PATCH(patchRequest({ reorder_point: 12 }), item)).status).toBe(200);
    expect(mocks.updateInventoryMetadata).toHaveBeenCalledWith(client, {
      itemId: ITEM_ID,
      reorderPoint: 12,
    });
  });
  it('uses explicit clearing for an unset limit', async () => {
    await PATCH(patchRequest({ reorder_point: null }), item);
    expect(mocks.updateInventoryMetadata).toHaveBeenCalledWith(client, {
      itemId: ITEM_ID,
      reorderPoint: null,
      clear: ['reorder_point'],
    });
  });
  it.each([-1, 1.5, 2147483648, '12'])('rejects invalid limit %s', async (value) => {
    expect((await PATCH(patchRequest({ reorder_point: value }), item)).status).toBe(422);
    expect(mocks.updateInventoryMetadata).not.toHaveBeenCalled();
  });
  it('refuses unrelated metadata and count writes', async () => {
    expect(
      (await PATCH(patchRequest({ reorder_point: 12, quantity_on_hand: 4 }), item)).status,
    ).toBe(422);
  });
  it('checks the version and manager permission', async () => {
    expect((await PATCH(patchRequest({ reorder_point: 12 }, '0'), item)).status).toBe(409);
    mocks.getSession.mockResolvedValue({ userId: 'user-1', role: 'staff' });
    expect((await PATCH(patchRequest({ reorder_point: 12 }), item)).status).toBe(403);
    expect(mocks.updateInventoryMetadata).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/mobile/inventory/[id]', () => {
  it('soft-removes through the shared wrapper and returns the id', async () => {
    const response = await DELETE(request('DELETE'), item);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: { id: ITEM_ID } });
    expect(mocks.softRemoveInventoryItem).toHaveBeenCalledWith(client, {
      itemId: ITEM_ID,
      reason: null,
    });
    // A removal writes no count, so the low-stock alert is refreshed directly.
    expect(mocks.scheduleLowStockRefresh).toHaveBeenCalledWith('org-1');
  });

  it('reports a replay as already removed, not as a failure', async () => {
    mocks.softRemoveInventoryItem.mockRejectedValue(
      new Error('forbidden: item not found in org or already removed'),
    );
    const response = await DELETE(request('DELETE'), item);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'already_removed' },
    });
    expect(mocks.scheduleLowStockRefresh).not.toHaveBeenCalled();
  });

  it('refuses without the item_edit capability, the permission, or a compatible version', async () => {
    mocks.capabilities.item_edit = false;
    expect((await DELETE(request('DELETE'), item)).status).toBe(403);
    mocks.capabilities.item_edit = true;
    mocks.hasCapability.mockResolvedValue(false);
    expect((await DELETE(request('DELETE'), item)).status).toBe(403);
    mocks.hasCapability.mockResolvedValue(true);
    expect((await DELETE(request('DELETE', '0'), item)).status).toBe(409);
    expect(mocks.softRemoveInventoryItem).not.toHaveBeenCalled();
  });
});

describe('POST /api/mobile/inventory/[id]/restore', () => {
  it('restores through the shared wrapper', async () => {
    const response = await RESTORE(request('POST'), item);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: { id: ITEM_ID } });
    expect(mocks.restoreInventoryItem).toHaveBeenCalledWith(client, { itemId: ITEM_ID });
    expect(mocks.scheduleLowStockRefresh).toHaveBeenCalledWith('org-1');
  });

  it('reports a replay as not removed', async () => {
    mocks.restoreInventoryItem.mockRejectedValue(
      new Error('forbidden: item not found in org or not removed'),
    );
    const response = await RESTORE(request('POST'), item);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'not_removed' },
    });
  });
});

describe('POST /api/mobile/inventory/changes/[id]/undo', () => {
  it('undoes through the shared wrapper and returns the correction id', async () => {
    const response = await UNDO(request('POST'), change);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { correction_change_id: CORRECTION_ID },
    });
    expect(mocks.undoInventoryChange).toHaveBeenCalledWith(client, { changeId: CHANGE_ID });
  });

  it('maps the RPC refusals onto the envelope', async () => {
    mocks.undoInventoryChange.mockRejectedValue(new Error('conflict: change already undone'));
    const replayed = await UNDO(request('POST'), change);
    expect(replayed.status).toBe(409);
    await expect(replayed.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'conflict', message: 'Change already undone' },
    });
    mocks.undoInventoryChange.mockRejectedValue(
      new Error('not found: change x does not exist in this organization'),
    );
    expect((await UNDO(request('POST'), change)).status).toBe(404);
  });

  it('refuses a malformed change id without calling the wrapper', async () => {
    const response = await UNDO(request('POST'), { params: Promise.resolve({ id: 'nope' }) });
    expect(response.status).toBe(404);
    expect(mocks.undoInventoryChange).not.toHaveBeenCalled();
  });
});
