import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION, type MobileReviewExtras } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  getSession: vi.fn(),
  loadMobileReviewExtras: vi.fn(),
  client: { from: vi.fn(), storage: { from: vi.fn() } },
}));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve(mocks.client) }));
vi.mock('@/lib/mobile/review-extras-load', () => ({
  loadMobileReviewExtras: mocks.loadMobileReviewExtras,
}));

import { GET } from '../[source]/[id]/extras/route';

const RESULT_ID = '22222222-2222-4222-8222-222222222222';
const EXTRAS: MobileReviewExtras = {
  question: 'Listerine Cool Mint isn’t on Supply’s list.',
  add: {
    name: 'Listerine Cool Mint',
    packageType: 'bottle',
    unitOne: 'bottle',
    unitMany: 'bottles',
    primary: true,
    ask: 'confirm_added',
    shelfCount: 2,
  },
  unitSwitch: null,
};

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request(
    `https://api.procuremate.ai/api/mobile/review/inference_result/${RESULT_ID}/extras`,
    { headers: { 'X-ProcureMate-Mobile-Version': version } },
  ) as NextRequest;
}

function target(source = 'inference_result', id = RESULT_ID) {
  return { params: Promise.resolve({ source, id }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', role: 'staff' });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.loadMobileReviewExtras.mockResolvedValue(EXTRAS);
});

describe('GET /api/mobile/review/[source]/[id]/extras', () => {
  it('reads the card’s extras for the session’s organization', async () => {
    const response = await GET(request(), target());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: EXTRAS });
    expect(mocks.loadMobileReviewExtras).toHaveBeenCalledWith(mocks.client, 'org-1', RESULT_ID);
  });

  it('answers a record no longer waiting as a missing record', async () => {
    mocks.loadMobileReviewExtras.mockResolvedValue(null);

    const response = await GET(request(), target());

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'not_found' } });
  });

  it.each([
    ['camera_event', RESULT_ID],
    ['inference_result', 'nope'],
  ])('answers a %s / %s target as missing without reading', async (source, id) => {
    expect((await GET(request(), target(source, id))).status).toBe(404);
    expect(mocks.loadMobileReviewExtras).not.toHaveBeenCalled();
  });

  it('refuses without a session, and an incompatible app before the rate limit', async () => {
    expect((await GET(request('0'), target())).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    mocks.getSession.mockResolvedValue(null);
    expect((await GET(request(), target())).status).toBe(401);
    expect(mocks.loadMobileReviewExtras).not.toHaveBeenCalled();
  });

  it('answers the rate limit’s own refusal', async () => {
    mocks.checkRateLimit.mockResolvedValue(new Response(null, { status: 429 }));

    expect((await GET(request(), target())).status).toBe(429);
    expect(mocks.loadMobileReviewExtras).not.toHaveBeenCalled();
  });
});
