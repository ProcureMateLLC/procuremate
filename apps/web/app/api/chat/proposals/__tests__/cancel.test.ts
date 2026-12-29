import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import type { WriteProposal } from '@/lib/chat/types';

vi.mock('@/lib/auth/session', () => ({
  getSession: vi.fn().mockResolvedValue({
    userId: 'u-1',
    organizationId: 'org-1',
    organizationName: 'Acme',
    vertical: 'medical_clinic',
    role: 'owner',
    email: 't@t',
  }),
}));

vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { standard: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}));

const { serviceClient } = vi.hoisted(() => ({ serviceClient: vi.fn() }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: serviceClient }));

beforeEach(() => vi.clearAllMocks());

const MSG_ID = '11111111-1111-4111-8111-111111111111';

interface MockOpts {
  existingReceipts?: { id: string }[];
}

function buildMockClient(opts: MockOpts = {}) {
  const message = {
    id: MSG_ID,
    thread_id: 'thread-1',
    payload: {
      kind: 'turn',
      proposal: {
        tool: 'snooze-rec',
        recId: 'r-1',
        humanLabel: 'Bandages',
        until: '2026-12-01T00:00:00Z',
      } satisfies WriteProposal,
    },
  };
  const existingReceipts = opts.existingReceipts ?? [];

  const sb = {
    from: vi.fn((table: string) => {
      if (table === 'chat_messages') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({ data: message, error: null }),
                contains: vi
                  .fn()
                  .mockReturnValue(Promise.resolve({ data: existingReceipts, error: null })),
              }),
            }),
          })),
          insert: vi.fn(() => ({
            select: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({
                data: {
                  id: 'm-receipt',
                  role: 'assistant',
                  content: 'Cancelled.',
                  payload: { kind: 'receipt', proposalRef: MSG_ID, status: 'cancelled' },
                  created_at: '2026-05-23T00:00:00Z',
                },
                error: null,
              }),
            }),
          })),
        };
      }
      return {};
    }),
    rpc: vi.fn(),
  };
  serviceClient.mockReturnValue(sb);
  return sb;
}

function makeReq(): NextRequest {
  return new Request('http://test/api/chat/proposals/' + MSG_ID + '/cancel', {
    method: 'POST',
  }) as unknown as NextRequest;
}

describe('POST /api/chat/proposals/[messageId]/cancel', () => {
  it('returns 200 and writes a cancelled receipt on the happy path', async () => {
    const { POST } = await import('../[messageId]/cancel/route');
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    createClient.mockResolvedValueOnce(buildMockClient());

    const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      data: { payload: { status: string; proposalRef: string } };
    };
    expect(body.ok).toBe(true);
    expect(body.data.payload.status).toBe('cancelled');
    expect(body.data.payload.proposalRef).toBe(MSG_ID);
  });

  it('returns 409 when a receipt already exists for this proposal', async () => {
    const { POST } = await import('../[messageId]/cancel/route');
    const { createClient } = (await import('@/lib/supabase/server')) as unknown as {
      createClient: ReturnType<typeof vi.fn>;
    };
    createClient.mockResolvedValueOnce(
      buildMockClient({ existingReceipts: [{ id: 'r-existing' }] }),
    );

    const res = await POST(makeReq(), { params: Promise.resolve({ messageId: MSG_ID }) });
    expect(res.status).toBe(409);
  });
});
