import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import { ShelfParseEmptyError, ShelfParseIncompleteError } from '@/lib/vision/shelf-parse';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  resolveUpload: vi.fn(),
  archiveScanImage: vi.fn(),
  identifyShelfItems: vi.fn(),
  getIdempotent: vi.fn(),
  putIdempotent: vi.fn(),
  idempotencyKey: vi.fn(),
  assertAiCredit: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/uploads/server', () => ({ resolveUpload: mocks.resolveUpload }));
vi.mock('@/lib/storage/archive-scan', () => ({ archiveScanImage: mocks.archiveScanImage }));
vi.mock('@/lib/vision/shelf-scan', () => ({ identifyShelfItems: mocks.identifyShelfItems }));
vi.mock('@/lib/api/idempotency', () => ({
  getIdempotent: mocks.getIdempotent,
  putIdempotent: mocks.putIdempotent,
  idempotencyKey: mocks.idempotencyKey,
}));
vi.mock('@/lib/ai-credit/gate', () => ({ assertAiCredit: mocks.assertAiCredit }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { ai: limiter },
}));

import { POST } from '../route';

function request(version = String(MOBILE_API_VERSION), roomId?: string): NextRequest {
  return new Request(`http://test/api/mobile/scan/analyze${roomId ? `?room_id=${roomId}` : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-ProcureMate-Mobile-Version': version },
    body: JSON.stringify({ upload_key: 'org-1/user-1/scans/shelf.jpg' }),
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'staff',
    vertical: 'homeless_shelter',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.assertAiCredit.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.idempotencyKey.mockReturnValue(null);
  mocks.getIdempotent.mockResolvedValue(null);
  mocks.putIdempotent.mockResolvedValue(undefined);
  mocks.archiveScanImage.mockResolvedValue(undefined);
  mocks.resolveUpload.mockResolvedValue({
    ok: true,
    upload: { mime: 'image/jpeg', bytes: Buffer.from('photo') },
  });
  mocks.identifyShelfItems.mockResolvedValue({
    engine: 'claude',
    items: [
      {
        name: 'Nitrile gloves',
        quantity: 4,
        unit: 'each',
        brand: null,
        visible_codes: ['012345678905'],
        suggestion: null,
        count_confidence: 'high',
      },
    ],
  });
});

describe('POST /api/mobile/scan/analyze', () => {
  it('authenticates and versions before spending an inference call', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await POST(request('0'))).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    expect((await POST(request('0'))).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.identifyShelfItems).not.toHaveBeenCalled();
  });

  it('returns the shared Claude reading without changing mobile fields', async () => {
    const response = await POST(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: {
        engine: 'claude',
        items: [
          {
            name: 'Nitrile gloves',
            quantity: 4,
            unit: 'each',
            brand: null,
            codes: ['012345678905'],
            countConfidence: 'high',
            suggestion: null,
          },
        ],
      },
    });
    expect(mocks.identifyShelfItems).toHaveBeenCalledWith(
      client,
      expect.objectContaining({
        mime: 'image/jpeg',
        caller: 'mobile:scan-analyze',
        organizationId: 'org-1',
        vertical: 'homeless_shelter',
      }),
    );
  });

  it('preserves an unknown count as null rather than guessing a number', async () => {
    mocks.identifyShelfItems.mockResolvedValue({
      engine: 'claude',
      items: [
        {
          name: 'Bandages',
          quantity: null,
          unit: 'each',
          brand: null,
          visible_codes: [],
          suggestion: null,
          count_confidence: 'low',
        },
      ],
    });

    const response = await POST(request());

    await expect(response.json()).resolves.toMatchObject({
      data: { items: [{ quantity: null, countConfidence: 'low' }] },
    });
  });

  it('threads a valid selected room into catalog matching and keeps alias replies compatible', async () => {
    const roomId = '01234567-89ab-4def-8123-456789abcdef';
    mocks.identifyShelfItems.mockResolvedValueOnce({
      engine: 'claude',
      items: [
        {
          name: 'Gloves',
          quantity: 2,
          unit: 'box',
          count_confidence: 'high',
          suggestion: { id: 'item-1', name: 'Nitrile Gloves', score: 0.95, via: 'alias' },
        },
      ],
    });
    const response = await POST(request(undefined, roomId));
    expect(mocks.identifyShelfItems).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ roomId }),
    );
    await expect(response.json()).resolves.toMatchObject({
      data: {
        items: [
          {
            suggestion: { id: 'item-1', via: 'name' },
          },
        ],
      },
    });
  });

  it('refuses invalid room ids and exhausted credit before resolving an upload', async () => {
    expect((await POST(request(undefined, 'not-a-room'))).status).toBe(422);
    expect(mocks.resolveUpload).not.toHaveBeenCalled();
    mocks.assertAiCredit.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await POST(request())).status).toBe(402);
    expect(mocks.identifyShelfItems).not.toHaveBeenCalled();
  });

  it.each([new ShelfParseEmptyError(), new ShelfParseIncompleteError()])(
    'returns a actionable failure without a second inference when the reader fails',
    async (error) => {
      mocks.identifyShelfItems.mockRejectedValueOnce(error);
      const response = await POST(request());
      expect(response.status).toBe(502);
      expect(mocks.identifyShelfItems).toHaveBeenCalledTimes(1);
      expect(mocks.archiveScanImage).toHaveBeenCalledTimes(1);
      expect(mocks.putIdempotent).not.toHaveBeenCalled();
    },
  );

  it('replays a historical queued reading without requiring new credit or inference', async () => {
    mocks.idempotencyKey.mockReturnValue('pm-shelf-upload-v1.abc.10.jpeg');
    mocks.getIdempotent.mockResolvedValue({ engine: 'roboflow', items: [] });

    const response = await POST(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { engine: 'roboflow', items: [] },
    });
    expect(mocks.identifyShelfItems).not.toHaveBeenCalled();
    expect(mocks.assertAiCredit).not.toHaveBeenCalled();
    expect(mocks.getIdempotent).toHaveBeenCalledWith(
      'org-1',
      'mobile-scan:pm-shelf-upload-v1.abc.10.jpeg',
    );
  });

  it('rejects an unsupported image type and honors rate limiting', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(request())).status).toBe(429);
    expect(mocks.resolveUpload).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValue(null);
    mocks.resolveUpload.mockResolvedValue({
      ok: true,
      upload: { mime: 'application/pdf', bytes: Buffer.from('pdf') },
    });
    const response = await POST(request());
    expect(response.status).toBe(415);
    expect(mocks.identifyShelfItems).not.toHaveBeenCalled();
  });
});
