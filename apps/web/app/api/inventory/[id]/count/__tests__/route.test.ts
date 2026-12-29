// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import type * as ItemCountModule from '@/lib/inventory/item-count';

const {
  assertSameOriginMock,
  countItemMock,
  createClientMock,
  getSessionMock,
  requireUnlockedWorkspaceMock,
} = vi.hoisted(() => ({
  assertSameOriginMock: vi.fn(),
  countItemMock: vi.fn(),
  createClientMock: vi.fn(),
  getSessionMock: vi.fn(),
  requireUnlockedWorkspaceMock: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ getSession: getSessionMock }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: requireUnlockedWorkspaceMock }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: assertSameOriginMock }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: createClientMock }));
vi.mock('@/lib/inventory/item-count', async (importOriginal) => ({
  ...(await importOriginal<typeof ItemCountModule>()),
  countItem: countItemMock,
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

import { POST } from '../route';
import { ItemCountError, ITEM_COUNT_NOT_FOUND_MESSAGE } from '@/lib/inventory/item-count';
import { ScanCommitError } from '@/lib/inventory/scan-commit-command';

const ITEM = '11111111-1111-4111-8111-111111111111';
const REQUEST = '22222222-2222-4222-8222-222222222222';
const context = (id = ITEM) => ({ params: Promise.resolve({ id }) });
const client = { tag: 'rls-client' };

function post(body: unknown): NextRequest {
  return new Request(`http://test/api/inventory/${ITEM}/count`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  assertSameOriginMock.mockReturnValue(null);
  getSessionMock.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', role: 'staff' });
  requireUnlockedWorkspaceMock.mockResolvedValue(null);
  createClientMock.mockResolvedValue(client);
  countItemMock.mockResolvedValue({ quantityOnHand: 7, replayed: false });
});

describe('POST /api/inventory/[id]/count', () => {
  it('counts the item on the person’s own client and answers the count', async () => {
    const res = await POST(post({ counted_quantity: 7, request_id: REQUEST }), context());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      ok: true,
      data: { quantity_on_hand: 7, replayed: false },
    });
    expect(countItemMock).toHaveBeenCalledWith(client, {
      organizationId: 'org-1',
      itemId: ITEM,
      countedQuantity: 7,
      requestId: REQUEST,
    });
  });

  it('refuses before anything is read without a session, from another site, or when locked', async () => {
    getSessionMock.mockResolvedValueOnce(null);
    expect((await POST(post({ counted_quantity: 1, request_id: REQUEST }), context())).status).toBe(
      401,
    );
    assertSameOriginMock.mockReturnValueOnce(new Response(null, { status: 403 }));
    expect((await POST(post({ counted_quantity: 1, request_id: REQUEST }), context())).status).toBe(
      403,
    );
    requireUnlockedWorkspaceMock.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await POST(post({ counted_quantity: 1, request_id: REQUEST }), context())).status).toBe(
      402,
    );
    expect(countItemMock).not.toHaveBeenCalled();
  });

  it('answers 404 for an id that is not one, and 422 for a body that is not a count', async () => {
    expect(
      (await POST(post({ counted_quantity: 1, request_id: REQUEST }), context('nope'))).status,
    ).toBe(404);
    expect(
      (await POST(post({ counted_quantity: -1, request_id: REQUEST }), context())).status,
    ).toBe(422);
    expect(countItemMock).not.toHaveBeenCalled();
  });

  it('words the command’s and the database’s refusals', async () => {
    countItemMock.mockRejectedValueOnce(
      new ItemCountError(404, 'not_found', ITEM_COUNT_NOT_FOUND_MESSAGE),
    );
    const gone = await POST(post({ counted_quantity: 1, request_id: REQUEST }), context());
    expect(gone.status).toBe(404);
    await expect(gone.json()).resolves.toMatchObject({
      ok: false,
      error: { message: ITEM_COUNT_NOT_FOUND_MESSAGE, code: 'not_found' },
    });
    countItemMock.mockRejectedValueOnce(new ScanCommitError('forbidden: capability'));
    const refused = await POST(post({ counted_quantity: 1, request_id: REQUEST }), context());
    expect(refused.status).toBe(403);
  });
});
