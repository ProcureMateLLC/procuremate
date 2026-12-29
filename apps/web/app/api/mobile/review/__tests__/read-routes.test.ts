import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import type * as ReviewLoadModule from '@/lib/review/load';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  loadMobileReviewPage: vi.fn(),
  loadMobileReviewItem: vi.fn(),
}));
const client = vi.hoisted(() => ({ from: vi.fn(), storage: { from: vi.fn() } }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
// Kept mocked though these GETs no longer call it: reads are open, writes are
// guarded, and the decision POST landing in this route group will use it.
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/review/load', async (importOriginal) => ({
  ...(await importOriginal<typeof ReviewLoadModule>()),
  loadMobileReviewPage: mocks.loadMobileReviewPage,
  loadMobileReviewItem: mocks.loadMobileReviewItem,
}));

import { ReviewQueueUnavailableError } from '@/lib/review/load';
import { GET as LIST } from '../route';
import { GET as DETAIL } from '../[source]/[id]/route';

const REVIEW_ID = '11111111-1111-4111-8111-111111111111';
const page = { items: [], nextCursor: null, total: 0 };
const item = { id: REVIEW_ID, source: 'inference_result', changes: [] };

function request(url: string, version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request(`https://api.procuremate.ai${url}`, {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}

function target(source: string, id: string) {
  return { params: Promise.resolve({ source, id }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'manager',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.loadMobileReviewPage.mockResolvedValue(page);
  mocks.loadMobileReviewItem.mockResolvedValue(item);
});

describe('GET /api/mobile/review', () => {
  it('returns a temporary failure when the inference queue could not load', async () => {
    mocks.loadMobileReviewPage.mockRejectedValue(new ReviewQueueUnavailableError());

    const response = await LIST(request('/api/mobile/review'));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: {
        code: 'review_unavailable',
        message: 'Camera changes could not load. Try again in a minute.',
      },
    });
  });

  it('serves the queue at the requested cursor', async () => {
    const response = await LIST(request('/api/mobile/review?cursor=3'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: page });
    expect(mocks.loadMobileReviewPage).toHaveBeenCalledWith(client, 'org-1', 3);
  });

  it('starts at the first page when no cursor is given', async () => {
    await LIST(request('/api/mobile/review'));

    expect(mocks.loadMobileReviewPage).toHaveBeenCalledWith(client, 'org-1', 1);
  });

  it('refuses a cursor that is not a positive whole number', async () => {
    for (const cursor of ['abc', '0', '-2', '1.5']) {
      const response = await LIST(request(`/api/mobile/review?cursor=${cursor}`));
      expect(response.status).toBe(422);
      await expect(response.json()).resolves.toMatchObject({
        ok: false,
        error: { code: 'validation_error' },
      });
    }
    expect(mocks.loadMobileReviewPage).not.toHaveBeenCalled();
  });

  it('refuses an unauthenticated or out-of-date caller', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await LIST(request('/api/mobile/review'))).status).toBe(401);
    mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
    expect((await LIST(request('/api/mobile/review', '0'))).status).toBe(409);
    expect(mocks.loadMobileReviewPage).not.toHaveBeenCalled();
  });

  it('does not billing-guard a read', async () => {
    await LIST(request('/api/mobile/review'));

    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();
  });
});

describe('GET /api/mobile/review/[source]/[id]', () => {
  it('serves one record for a known source', async () => {
    const response = await DETAIL(
      request(`/api/mobile/review/inference_result/${REVIEW_ID}`),
      target('inference_result', REVIEW_ID),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: item });
    expect(mocks.loadMobileReviewItem).toHaveBeenCalledWith(
      client,
      'org-1',
      'inference_result',
      REVIEW_ID,
    );
  });

  it('reads the webcam source too', async () => {
    await DETAIL(
      request(`/api/mobile/review/camera_event/${REVIEW_ID}`),
      target('camera_event', REVIEW_ID),
    );

    expect(mocks.loadMobileReviewItem).toHaveBeenCalledWith(
      client,
      'org-1',
      'camera_event',
      REVIEW_ID,
    );
  });

  it('answers 404 for an unknown source or a malformed id without reading', async () => {
    const badSource = await DETAIL(
      request(`/api/mobile/review/invoice/${REVIEW_ID}`),
      target('invoice', REVIEW_ID),
    );
    expect(badSource.status).toBe(404);
    await expect(badSource.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    const badId = await DETAIL(
      request('/api/mobile/review/camera_event/nope'),
      target('camera_event', 'nope'),
    );
    expect(badId.status).toBe(404);
    expect(mocks.loadMobileReviewItem).not.toHaveBeenCalled();
  });

  it('answers 404 when the record is gone or no longer awaiting review', async () => {
    mocks.loadMobileReviewItem.mockResolvedValue(null);

    const response = await DETAIL(
      request(`/api/mobile/review/inference_result/${REVIEW_ID}`),
      target('inference_result', REVIEW_ID),
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  });

  it('refuses an unauthenticated or out-of-date caller, and does not billing-guard a read', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect(
      (
        await DETAIL(
          request(`/api/mobile/review/inference_result/${REVIEW_ID}`),
          target('inference_result', REVIEW_ID),
        )
      ).status,
    ).toBe(401);
    mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
    expect(
      (
        await DETAIL(
          request(`/api/mobile/review/inference_result/${REVIEW_ID}`, '0'),
          target('inference_result', REVIEW_ID),
        )
      ).status,
    ).toBe(409);
    expect(mocks.loadMobileReviewItem).not.toHaveBeenCalled();
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();
  });
});
