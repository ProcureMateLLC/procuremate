import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
}));
const standardLimiter = vi.hoisted(() => ({}));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: standardLimiter },
}));

import { GET, PATCH } from '../route';

const THREAD_ID = '11111111-1111-4111-8111-111111111111';
const context = { params: Promise.resolve({ id: THREAD_ID }) };

function request(
  method: 'GET' | 'PATCH',
  version?: string,
  body: Record<string, unknown> = { pinned: true },
): NextRequest {
  return new Request(`http://test/api/chat/threads/${THREAD_ID}`, {
    method,
    headers: version === undefined ? undefined : { 'X-ProcureMate-Mobile-Version': version },
    ...(method === 'PATCH' ? { body: JSON.stringify(body) } : {}),
  }) as NextRequest;
}

function detailClient(
  threadResult: { data: unknown; error: { message: string } | null },
  messagesResult: { data: unknown; error: { message: string } | null },
) {
  return {
    from: vi.fn((table: string) => {
      if (table === 'chat_threads') {
        const chain = {
          eq: vi.fn(),
          maybeSingle: vi.fn().mockResolvedValue(threadResult),
        };
        chain.eq.mockReturnValue(chain);
        return { select: vi.fn().mockReturnValue(chain) };
      }
      const messagesChain = {
        eq: vi.fn(),
        order: vi.fn(),
        limit: vi.fn().mockResolvedValue(messagesResult),
      };
      messagesChain.eq.mockReturnValue(messagesChain);
      messagesChain.order.mockReturnValue(messagesChain);
      return { select: vi.fn().mockReturnValue(messagesChain) };
    }),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
  mocks.checkRateLimit.mockResolvedValue(null);
});

describe('/api/chat/threads/[id] mobile version compatibility', () => {
  it.each([
    ['GET', (req: NextRequest) => GET(req, context)],
    ['PATCH', (req: NextRequest) => PATCH(req, context)],
  ] as const)('rejects an incompatible mobile %s before rate limiting', async (method, call) => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 418 }));

    const response = await call(request(method, '0'));

    expect(response.status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', (req: NextRequest) => GET(req, context)],
    ['PATCH', (req: NextRequest) => PATCH(req, context)],
  ] as const)(
    'keeps browser %s requests without a mobile version header available',
    async (method, call) => {
      mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));

      const response = await call(request(method));

      expect(response.status).toBe(429);
      expect(mocks.checkRateLimit).toHaveBeenCalledWith(standardLimiter, 'user-1');
    },
  );
});

describe('PATCH /api/chat/threads/[id] accepted fields', () => {
  // No client renames a thread, so `title` left the schema: a body carrying
  // only it has nothing to update and never reaches the database.
  it('rejects a title-only patch without touching the database', async () => {
    const response = await PATCH(request('PATCH', undefined, { title: 'Renamed' }), context);

    expect(response.status).toBe(400);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });
});

describe('GET /api/chat/threads/[id] database failures', () => {
  it('returns a safe 500 instead of disguising a thread read failure as not found', async () => {
    mocks.createClient.mockResolvedValueOnce(
      detailClient(
        { data: null, error: { message: 'thread read failed' } },
        { data: [], error: null },
      ),
    );

    const response = await GET(request('GET'), context);

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });

  it('returns a safe 500 instead of presenting a failed message read as empty history', async () => {
    mocks.createClient.mockResolvedValueOnce(
      detailClient(
        {
          data: {
            id: THREAD_ID,
            title: 'Inventory',
            pinned: false,
            archived: false,
            last_message_preview: null,
            last_message_at: null,
            created_at: '2026-08-01T00:00:00.000Z',
          },
          error: null,
        },
        { data: null, error: { message: 'message read failed' } },
      ),
    );

    const response = await GET(request('GET'), context);

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });
});
