import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import type * as ShelfParseModule from '@/lib/vision/shelf-parse';
import { ShelfParseIncompleteError } from '@/lib/vision/shelf-parse';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  rpc: vi.fn(),
  checkRateLimit: vi.fn(),
  parseShelfItems: vi.fn(),
  archiveScanImage: vi.fn(),
  assertAiCredit: vi.fn(),
}));
vi.mock('@/lib/ai-credit/gate', () => ({ assertAiCredit: mocks.assertAiCredit }));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => ({ rpc: mocks.rpc }) }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { ai: {} },
  checkRateLimit: mocks.checkRateLimit,
}));
vi.mock('@/lib/vision/shelf-parse', async () => ({
  ...(await vi.importActual<typeof ShelfParseModule>('@/lib/vision/shelf-parse')),
  parseShelfItems: mocks.parseShelfItems,
}));
vi.mock('@/lib/storage/archive-scan', () => ({ archiveScanImage: mocks.archiveScanImage }));

import { POST } from '../route';

const SESSION = { userId: 'u1', organizationId: 'org1', role: 'owner', vertical: 'medical_clinic' };
const item = (name: string, quantity: number | null = 1) => ({
  name,
  quantity,
  unit: 'box',
  visible_codes: [],
  count_confidence: 'high' as const,
});
function makeReq(body: unknown) {
  return new Request('http://test/api/inventory/batch-scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as NextRequest;
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSession.mockResolvedValue(SESSION);
  mocks.rpc.mockResolvedValue({ data: [], error: null });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.parseShelfItems.mockResolvedValue({ engine: 'claude', items: [] });
  mocks.archiveScanImage.mockResolvedValue({ key: 'org1/u1/scans/hash.jpg' });
  mocks.assertAiCredit.mockResolvedValue(null);
});

describe('POST /api/inventory/batch-scan', () => {
  it('authenticates before any paid read', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await POST(makeReq({ images: [{ image_base64: 'a' }] }))).status).toBe(401);
    expect(mocks.parseShelfItems).not.toHaveBeenCalled();
  });
  it('rejects empty frames and unsupported image types before inference', async () => {
    expect((await POST(makeReq({ images: [] }))).status).toBe(422);
    expect(
      (await POST(makeReq({ images: [{ image_base64: 'a', mime: 'application/pdf' }] }))).status,
    ).toBe(422);
    expect(mocks.parseShelfItems).not.toHaveBeenCalled();
  });
  it('groups frames and preserves MIME, unit, vertical, org attribution and literal codes', async () => {
    mocks.parseShelfItems
      .mockResolvedValueOnce({
        engine: 'claude',
        items: [{ ...item('A'), visible_codes: ['012345678905'] }],
      })
      .mockResolvedValueOnce({ engine: 'claude', items: [item('B', 2), item('C')] });
    const response = await POST(
      makeReq({
        images: [
          { image_base64: 'f1', frame_time_ms: 0, mime: 'image/png' },
          { image_base64: 'f2', frame_time_ms: 2000 },
        ],
        source: 'video_upload',
      }),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      data: {
        engine: 'claude',
        image_count: 2,
        item_count: 3,
        source: 'video_upload',
        items: [
          {
            product_name: 'A',
            image_index: 1,
            unit_name: 'box',
            canonical_codes: ['012345678905'],
          },
          { product_name: 'B', image_index: 2 },
          { product_name: 'C', image_index: 2 },
        ],
        scans: [
          { image_index: 1, items: [expect.anything()] },
          { image_index: 2, frame_time_ms: 2000, items: [expect.anything(), expect.anything()] },
        ],
      },
    });
    expect(mocks.parseShelfItems).toHaveBeenNthCalledWith(1, {
      base64: 'f1',
      mime: 'image/png',
      organizationId: 'org1',
      vertical: 'medical_clinic',
      caller: 'web:batch-scan',
    });
    expect(mocks.parseShelfItems).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ base64: 'f2', mime: 'image/jpeg' }),
    );
    expect(mocks.archiveScanImage).not.toHaveBeenCalled();
  });
  it('archives the actual still image MIME without attaching enrollment provenance', async () => {
    mocks.parseShelfItems.mockResolvedValue({
      engine: 'claude',
      items: [
        { ...item('A'), region_box: [10, 20, 300, 400], appearance_box: [100, 200, 300, 400] },
        item('B'),
      ],
    });
    const response = await POST(
      makeReq({ images: [{ image_base64: 'Zg==', mime: 'image/webp' }] }),
    );
    expect(mocks.archiveScanImage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ mime: 'image/webp', source: 'image_batch_upload' }),
    );
    const json = (await response.json()) as {
      data: {
        items: Record<string, unknown>[];
        scans: { items: Record<string, unknown>[] }[];
      };
    };
    expect(json.data.items).toHaveLength(2);
    expect(json.data.items[0]).toMatchObject({
      product_name: 'A',
      quantity: 1,
      count_confidence: 'high',
      region_box: [10, 20, 300, 400],
    });
    for (const item of [...json.data.items, ...json.data.scans.flatMap((scan) => scan.items)]) {
      expect(item).not.toHaveProperty('appearance');
      expect(item).not.toHaveProperty('appearance_box');
    }
  });
  it('deduplicates video counts by max while preserving wholly unknown counts', async () => {
    mocks.parseShelfItems
      .mockResolvedValueOnce({ items: [item('A', 2), item('B', null)] })
      .mockResolvedValueOnce({ items: [item('A', 3), item('B', null)] });
    const response = await POST(
      makeReq({ images: [{ image_base64: 'a' }, { image_base64: 'b' }], source: 'video_upload' }),
    );
    await expect(response.json()).resolves.toMatchObject({
      data: {
        items: [
          { product_name: 'A', quantity: 3, count_confidence: 'low' },
          { product_name: 'B', quantity: null, count_confidence: 'low' },
        ],
        item_count: 2,
      },
    });
  });
  it('does not merge deliberate photos of different shelves', async () => {
    mocks.parseShelfItems.mockResolvedValue({ items: [item('A', 2)] });
    const response = await POST(
      makeReq({ images: [{ image_base64: 'a' }, { image_base64: 'b' }] }),
    );
    await expect(response.json()).resolves.toMatchObject({
      data: { item_count: 2, items: [{ quantity: 2 }, { quantity: 2 }] },
    });
  });
  it('never silently drops products beyond the catalog lookup limit', async () => {
    mocks.parseShelfItems.mockResolvedValue({
      items: Array.from({ length: 61 }, (_, i) => item(`Product ${i}`)),
    });
    const response = await POST(makeReq({ images: [{ image_base64: 'a' }] }));
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'vision_incomplete' } });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('returns an actionable incomplete-response error without rereading', async () => {
    mocks.parseShelfItems.mockRejectedValue(new ShelfParseIncompleteError());
    const response = await POST(makeReq({ images: [{ image_base64: 'a' }] }));
    expect(response.status).toBe(502);
    expect(mocks.parseShelfItems).toHaveBeenCalledTimes(1);
    expect(mocks.archiveScanImage).toHaveBeenCalledTimes(1);
  });
  it('bounds paid calls to four concurrent frames', async () => {
    const releases: (() => void)[] = [];
    let active = 0;
    let peak = 0;
    mocks.parseShelfItems.mockImplementation(async () => {
      active += 1;
      peak = Math.max(active, peak);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return { items: [] };
    });
    const pending = POST(
      makeReq({
        images: Array.from({ length: 7 }, (_, i) => ({ image_base64: String(i) })),
        source: 'video_upload',
      }),
    );
    await vi.waitFor(() => expect(releases).toHaveLength(4));
    releases.splice(0).forEach((release) => release());
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    releases.splice(0).forEach((release) => release());
    expect((await pending).status).toBe(200);
    expect(peak).toBe(4);
    expect(mocks.parseShelfItems).toHaveBeenCalledTimes(7);
  });
  it('stops scheduling after a failure and waits for reads already in flight', async () => {
    let rejectFirst: ((reason: Error) => void) | undefined;
    const releases: (() => void)[] = [];
    mocks.parseShelfItems.mockImplementation(async ({ base64 }: { base64: string }) => {
      if (base64 === '0')
        await new Promise<void>((_, reject) => {
          rejectFirst = reject;
        });
      else await new Promise<void>((resolve) => releases.push(resolve));
      return { items: [] };
    });
    let finished = false;
    const pending = POST(
      makeReq({
        images: Array.from({ length: 6 }, (_, i) => ({ image_base64: String(i) })),
        source: 'video_upload',
      }),
    ).then((response) => {
      finished = true;
      return response;
    });
    await vi.waitFor(() => expect(mocks.parseShelfItems).toHaveBeenCalledTimes(4));
    rejectFirst?.(new ShelfParseIncompleteError());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(finished).toBe(false);
    releases.forEach((release) => release());
    expect((await pending).status).toBe(502);
    expect(mocks.parseShelfItems).toHaveBeenCalledTimes(4);
  });
  it('honors rate limits and AI credit before inference', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(makeReq({ images: [{ image_base64: 'a' }] }))).status).toBe(429);
    mocks.assertAiCredit.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await POST(makeReq({ images: [{ image_base64: 'a' }] }))).status).toBe(402);
    expect(mocks.assertAiCredit).toHaveBeenCalledWith('org1');
    expect(mocks.parseShelfItems).not.toHaveBeenCalled();
  });
});
