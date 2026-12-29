import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import type * as AddToRoomCommandModule from '@/lib/review/add-to-room-command';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  getSession: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  addReadingToRoom: vi.fn(),
  scheduleRefresh: vi.fn(),
  capabilities: { review_decision: true },
  client: { from: vi.fn(), rpc: vi.fn() },
  service: { from: vi.fn() },
}));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve(mocks.client) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => mocks.service }));
vi.mock('@/lib/mobile/bootstrap', () => ({ MOBILE_SERVER_CAPABILITIES: mocks.capabilities }));
vi.mock('@/lib/notifications/review-alert', () => ({
  scheduleReviewNoticeRefresh: mocks.scheduleRefresh,
}));
// Only the command's entry point is faked: its error class and the body schema
// stay real, so a drift between the phone's body and the web's fails here.
vi.mock('@/lib/review/add-to-room-command', async (importOriginal) => ({
  ...(await importOriginal<typeof AddToRoomCommandModule>()),
  addReadingToRoom: mocks.addReadingToRoom,
}));

import { AddToRoomError } from '@/lib/review/add-to-room-command';
import { ReviewDecisionError } from '@/lib/review/decide';
import { POST } from '../[source]/[id]/add-to-room/route';

const RESULT_ID = '22222222-2222-4222-8222-222222222222';
const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const BODY = { display_name: 'Listerine Cool Mint', quantity_on_shelf: 2, count_from_camera: true };

function request(body: unknown, version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request(
    `https://api.procuremate.ai/api/mobile/review/inference_result/${RESULT_ID}/add-to-room`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-ProcureMate-Mobile-Version': version },
      body: JSON.stringify(body),
    },
  ) as NextRequest;
}

function target(source = 'inference_result', id = RESULT_ID) {
  return { params: Promise.resolve({ source, id }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.capabilities.review_decision = true;
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    vertical: 'nursing_home',
    role: 'staff',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.addReadingToRoom.mockResolvedValue({
    outcome: 'added',
    inventory_item_id: ITEM_ID,
    display_name: 'Listerine Cool Mint',
    quantity_on_hand: 2,
    replayed: false,
  });
});

describe('POST /api/mobile/review/[source]/[id]/add-to-room', () => {
  it('hands the answer to the web’s own add, with the session, and answers in the phone’s shape', async () => {
    const response = await POST(request(BODY), target());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: {
        outcome: 'added',
        inventoryItemId: ITEM_ID,
        displayName: 'Listerine Cool Mint',
        quantityOnHand: 2,
        replayed: false,
      },
    });
    expect(mocks.addReadingToRoom).toHaveBeenCalledWith(mocks.client, mocks.service, {
      organizationId: 'org-1',
      vertical: 'nursing_home',
      userId: 'user-1',
      resultId: RESULT_ID,
      displayName: 'Listerine Cool Mint',
      quantityOnShelf: 2,
      countFromCamera: true,
    });
  });

  // Staff hold every capability the add checks, as they do on the web card:
  // the shared command decides who may add, never a role check in this route.
  it('lets staff add, as the web card does', async () => {
    const response = await POST(request({ ...BODY, count_from_camera: undefined }), target());

    expect(response.status).toBe(200);
    expect(mocks.addReadingToRoom).toHaveBeenCalledWith(
      mocks.client,
      mocks.service,
      expect.objectContaining({ countFromCamera: false }),
    );
  });

  it('carries an already-listed answer as a 200 that wrote nothing', async () => {
    mocks.addReadingToRoom.mockResolvedValue({
      outcome: 'already_on_list',
      inventory_item_id: ITEM_ID,
      display_name: 'Rinse',
      added_after_reading: false,
      message: 'Rinse is already on Supply’s list. Pick it in the list below.',
    });

    const response = await POST(request(BODY), target());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: {
        outcome: 'already_on_list',
        inventoryItemId: ITEM_ID,
        displayName: 'Rinse',
        addedAfterReading: false,
        message: 'Rinse is already on Supply’s list. Pick it in the list below.',
      },
    });
  });

  it('refuses without a session', async () => {
    mocks.getSession.mockResolvedValue(null);

    expect((await POST(request(BODY), target())).status).toBe(401);
    expect(mocks.addReadingToRoom).not.toHaveBeenCalled();
  });

  it('refuses an incompatible app before spending the rate limit', async () => {
    const response = await POST(request(BODY, '0'), target());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'mobile_version' } });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('answers the rate limit’s own refusal', async () => {
    mocks.checkRateLimit.mockResolvedValue(new Response(null, { status: 429 }));

    expect((await POST(request(BODY), target())).status).toBe(429);
    expect(mocks.addReadingToRoom).not.toHaveBeenCalled();
  });

  it('is turned off with the review decision release valve', async () => {
    mocks.capabilities.review_decision = false;

    const response = await POST(request(BODY), target());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'capability_disabled' },
    });
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();
  });

  it('returns a locked workspace’s own answer before any work', async () => {
    mocks.requireUnlockedWorkspace.mockResolvedValue(new Response(null, { status: 402 }));

    expect((await POST(request(BODY), target())).status).toBe(402);
    expect(mocks.addReadingToRoom).not.toHaveBeenCalled();
  });

  it.each([
    ['camera_event', RESULT_ID],
    ['unknown', RESULT_ID],
    ['inference_result', 'not-a-uuid'],
  ])('answers a %s / %s target as a missing record', async (source, id) => {
    const response = await POST(request(BODY), target(source, id));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'not_found' } });
    expect(mocks.addReadingToRoom).not.toHaveBeenCalled();
  });

  it.each([
    { display_name: 'Rinse', quantity_on_shelf: -1 },
    { display_name: '', quantity_on_shelf: 1 },
    { display_name: 'Rinse', quantity_on_shelf: 1.5 },
    { display_name: 'Rinse', quantity_on_shelf: 1, source_index: 0 },
  ])('refuses the body %o with a 422', async (body) => {
    expect((await POST(request(body), target())).status).toBe(422);
    expect(mocks.addReadingToRoom).not.toHaveBeenCalled();
  });

  it.each([
    [
      new AddToRoomError(409, 'count_needed', 'Count what is on the shelf now.'),
      409,
      'count_needed',
    ],
    [new AddToRoomError(503, 'not_available', 'Not available yet.'), 503, 'not_available'],
    [new AddToRoomError(404, 'not_found', 'Detection not found'), 404, 'not_found'],
    [new ReviewDecisionError('already_reviewed', 'Already reviewed'), 409, 'already_reviewed'],
  ])('answers the command’s refusal %#', async (error, status, code) => {
    mocks.addReadingToRoom.mockRejectedValue(error);

    const response = await POST(request(BODY), target());

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toMatchObject({ ok: false, error: { code } });
  });

  it('answers an RPC refusal through the shared prefix table', async () => {
    mocks.addReadingToRoom.mockRejectedValue(
      new ReviewDecisionError('rpc', 'forbidden: capability'),
    );

    expect((await POST(request(BODY), target())).status).toBe(403);
  });
});

describe('the review notice after an add from the phone', () => {
  it('is refreshed once for the session organization when the product was added', async () => {
    const response = await POST(request(BODY), target());
    expect(response.status).toBe(200);
    expect(mocks.scheduleRefresh).toHaveBeenCalledExactlyOnceWith('org-1');
  });

  it('is left alone when the product was already on the list and nothing was written', async () => {
    mocks.addReadingToRoom.mockResolvedValue({
      outcome: 'already_on_list',
      inventory_item_id: ITEM_ID,
      display_name: 'Rinse',
      added_after_reading: false,
      message: 'Rinse is already on Supply’s list. Pick it in the list below.',
    });
    const response = await POST(request(BODY), target());
    expect(response.status).toBe(200);
    expect(mocks.scheduleRefresh).not.toHaveBeenCalled();
  });

  it.each([
    ['already reviewed', new ReviewDecisionError('already_reviewed', 'Already reviewed'), 409],
    ['a count it cannot vouch for', new AddToRoomError(409, 'count_needed', 'Count it.'), 409],
  ])('is left alone when the add is refused (%s)', async (_label, error, status) => {
    mocks.addReadingToRoom.mockRejectedValue(error);
    const response = await POST(request(BODY), target());
    expect(response.status).toBe(status);
    expect(mocks.scheduleRefresh).not.toHaveBeenCalled();
  });

  it('is left alone when the body is refused', async () => {
    const response = await POST(request({ display_name: '', quantity_on_shelf: 1 }), target());
    expect(response.status).toBe(422);
    expect(mocks.scheduleRefresh).not.toHaveBeenCalled();
  });
});
