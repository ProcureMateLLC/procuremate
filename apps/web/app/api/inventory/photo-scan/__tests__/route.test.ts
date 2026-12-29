// @vitest-environment node
// The route reads multipart formData; under jsdom, a jsdom-realm File fails
// undici's webidl File check inside req.formData() (cross-realm mismatch). Node
// env keeps File/FormData/Request all on undici, so formData() resolves.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import type * as ShelfParseModule from '@/lib/vision/shelf-parse';
import { ShelfParseIncompleteError } from '@/lib/vision/shelf-parse';

const {
  getSessionMock,
  checkRateLimitMock,
  parseShelfItemsMock,
  rpcMock,
  archiveScanImageMock,
  assertAiCreditMock,
} = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  parseShelfItemsMock: vi.fn(),
  rpcMock: vi.fn(),
  archiveScanImageMock: vi.fn(),
  assertAiCreditMock: vi.fn(),
}));

vi.mock('@/lib/ai-credit/gate', () => ({ assertAiCredit: assertAiCreditMock }));
vi.mock('@/lib/storage/archive-scan', () => ({ archiveScanImage: archiveScanImageMock }));
vi.mock('@/lib/auth/session', () => ({ getSession: getSessionMock }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { ai: {}, standard: {}, webhook: {} },
  checkRateLimit: checkRateLimitMock,
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ rpc: rpcMock }),
}));
vi.mock('@/lib/vision/shelf-parse', async () => {
  const actual = await vi.importActual<typeof ShelfParseModule>('@/lib/vision/shelf-parse');
  return { ...actual, parseShelfItems: parseShelfItemsMock };
});

import { POST } from '../route';

function makeReq(file?: File): NextRequest {
  const form = new FormData();
  if (file) form.append('file', file);
  return new Request('http://test/api/inventory/photo-scan', {
    method: 'POST',
    body: form,
  }) as unknown as NextRequest;
}

const pngFile = () => new File([new Uint8Array([1, 2, 3])], 'shelf.png', { type: 'image/png' });

beforeEach(() => {
  vi.clearAllMocks();
  getSessionMock.mockResolvedValue({ userId: 'u1', organizationId: 'org1', vertical: 'other' });
  checkRateLimitMock.mockResolvedValue(null);
  rpcMock.mockResolvedValue({ data: [], error: null });
  archiveScanImageMock.mockResolvedValue({ key: 'org1/u1/scans/hash.png' });
  assertAiCreditMock.mockResolvedValue(null);
  parseShelfItemsMock.mockResolvedValue({ items: [], engine: 'claude' });
});

describe('POST /api/inventory/photo-scan credit', () => {
  it('402 before any vision call when the org has no AI credit left', async () => {
    assertAiCreditMock.mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error: { code: 'ai_credit_exhausted' } }), {
        status: 402,
      }),
    );
    const res = await POST(makeReq(pngFile()));
    expect(res.status).toBe(402);
    expect(assertAiCreditMock).toHaveBeenCalledWith('org1');
    expect(parseShelfItemsMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/inventory/photo-scan', () => {
  it('401 without a session', async () => {
    getSessionMock.mockResolvedValue(null);
    const res = await POST(makeReq(pngFile()));
    expect(res.status).toBe(401);
  });

  it('rejects a truncated reading without exposing partial inventory', async () => {
    parseShelfItemsMock.mockRejectedValueOnce(new ShelfParseIncompleteError());
    const res = await POST(makeReq(pngFile()));
    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'vision_incomplete' },
    });
    expect(parseShelfItemsMock).toHaveBeenCalledTimes(1);
    expect(archiveScanImageMock).toHaveBeenCalledTimes(1);
  });

  it('422 when the file is missing', async () => {
    const res = await POST(makeReq());
    expect(res.status).toBe(422);
  });

  it('identifies products and attaches a catalog suggestion above threshold', async () => {
    parseShelfItemsMock.mockResolvedValue({
      items: [
        {
          name: 'Coke 12pk',
          brand: 'Coca-Cola',
          quantity: 2,
          visible_codes: [],
          confidence: 0.9,
          count_confidence: 'low',
        },
      ],
      engine: 'claude',
    });
    rpcMock.mockResolvedValue({
      data: [{ id: 'item-1', display_name: 'Coke 12 Pack', score: 0.82 }],
      error: null,
    });

    const res = await POST(makeReq(pngFile()));
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      data: {
        engine: string;
        items: {
          name: string;
          count_confidence: string;
          suggestion: { id: string; score: number } | null;
        }[];
      };
    };
    expect(json.data.engine).toBe('claude');
    expect(parseShelfItemsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        mime: 'image/png',
        organizationId: 'org1',
        vertical: 'other',
        caller: 'web:photo-scan',
      }),
    );
    expect(json.data.items[0]!.name).toBe('Coke 12pk');
    // The review flag this PR exists to surface must survive the route.
    expect(json.data.items[0]!.count_confidence).toBe('low');
    expect(json.data.items[0]!.suggestion).toEqual({
      id: 'item-1',
      name: 'Coke 12 Pack',
      // Containment, not the 0.82 trigram score: "Coke 12pk" and "Coke 12 Pack"
      // both reduce to the identity word "coke" once pack sizes are stripped.
      score: 0.9,
      via: 'name',
    });
  });

  it('drops a weak catalog suggestion (below threshold) to null', async () => {
    parseShelfItemsMock.mockResolvedValue({
      items: [{ name: 'Mystery', brand: null, quantity: 1, visible_codes: [], confidence: 0.5 }],
      engine: 'claude',
    });
    rpcMock.mockResolvedValue({
      data: [{ id: 'x', display_name: 'Unrelated', score: 0.1 }],
      error: null,
    });

    const res = await POST(makeReq(pngFile()));
    const json = (await res.json()) as { data: { items: { suggestion: unknown }[] } };
    expect(json.data.items[0]!.suggestion).toBeNull();
  });

  it('keeps the count regions without returning stale appearance boxes or enrollment', async () => {
    parseShelfItemsMock.mockResolvedValue({
      items: [
        {
          name: 'Beans',
          brand: null,
          quantity: 2,
          visible_codes: [],
          confidence: 0.9,
          count_confidence: 'high',
          region_box: [10, 20, 300, 400],
          appearance_box: [100, 200, 300, 400],
        },
        {
          name: 'Rice',
          brand: null,
          quantity: 1,
          visible_codes: [],
          confidence: 0.8,
          count_confidence: 'high',
          region_box: [400, 400, 500, 500],
        },
        {
          name: 'Flour',
          brand: null,
          quantity: 2,
          visible_codes: [],
          confidence: 0.8,
          count_confidence: 'high',
          region_box: [400, 400, 700, 700],
        },
      ],
      engine: 'claude',
    });
    rpcMock.mockResolvedValue({ data: [], error: null });

    const res = await POST(makeReq(pngFile()));
    const json = (await res.json()) as {
      data: { items: Record<string, unknown>[] };
    };
    expect(json.data.items).toHaveLength(3);
    expect(json.data.items).toMatchObject([
      { name: 'Beans', quantity: 2, count_confidence: 'high', region_box: [10, 20, 300, 400] },
      { name: 'Rice', quantity: 1, count_confidence: 'high', region_box: [400, 400, 500, 500] },
      { name: 'Flour', quantity: 2, count_confidence: 'high', region_box: [400, 400, 700, 700] },
    ]);
    for (const item of json.data.items) {
      expect(item).not.toHaveProperty('appearance');
      expect(item).not.toHaveProperty('appearance_box');
    }
    expect(archiveScanImageMock).toHaveBeenCalledTimes(1);
  });

  it('archives the uploaded image server-side, keyed from the session', async () => {
    parseShelfItemsMock.mockResolvedValue({ items: [], engine: 'claude' });
    const res = await POST(makeReq(pngFile()));
    expect(res.status).toBe(200);
    expect(archiveScanImageMock).toHaveBeenCalledTimes(1);
    const args = archiveScanImageMock.mock.calls[0]?.[1] as
      | {
          orgId: string;
          userId: string;
          mime: string;
          source: string;
          bytes: unknown;
        }
      | undefined;
    expect(args).toMatchObject({
      orgId: 'org1',
      userId: 'u1',
      mime: 'image/png',
      source: 'image_upload',
    });
    expect(Buffer.isBuffer(args?.bytes)).toBe(true);
  });

  it('archives the image EVEN WHEN identification errors (the guarantee)', async () => {
    parseShelfItemsMock.mockRejectedValue(new Error('reader down'));
    const res = await POST(makeReq(pngFile()));
    // scan failed, but the picture was still archived (finally block).
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(archiveScanImageMock).toHaveBeenCalledTimes(1);
  });

  it('a failed fuzzy lookup never fails the scan (suggestion null)', async () => {
    parseShelfItemsMock.mockResolvedValue({
      items: [{ name: 'Z', brand: null, quantity: 1, visible_codes: [], confidence: 0.9 }],
      engine: 'claude',
    });
    rpcMock.mockResolvedValue({ data: null, error: { message: 'boom' } });
    const res = await POST(makeReq(pngFile()));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { items: { suggestion: unknown }[] } };
    expect(json.data.items[0]!.suggestion).toBeNull();
  });
});
