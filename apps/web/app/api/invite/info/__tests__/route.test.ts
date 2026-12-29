import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { INTERNAL_ERROR_MESSAGE } from '@/lib/api/respond';

const query = vi.hoisted(() => ({
  from: vi.fn(),
  select: vi.fn(),
  eq: vi.fn(),
  maybeSingle: vi.fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => query }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  getClientIp: () => '127.0.0.1',
  rateLimiters: { login: {} },
}));

import { GET } from '../route';

const request = () => new NextRequest('http://test/api/invite/info?token=test-invite');

beforeEach(() => {
  vi.clearAllMocks();
  query.from.mockReturnValue(query);
  query.select.mockReturnValue(query);
  query.eq.mockReturnValue(query);
  query.maybeSingle.mockResolvedValue({ data: null, error: null });
});

describe('GET /api/invite/info', () => {
  it.each(['response', 'transport'] as const)(
    'returns a retryable server error for a lookup %s failure',
    async (failure) => {
      if (failure === 'response') {
        query.maybeSingle.mockResolvedValue({
          data: null,
          error: { message: 'private database detail', code: '08006', details: '', hint: '' },
        });
      } else {
        query.maybeSingle.mockRejectedValue(new Error('private transport detail'));
      }

      const response = await GET(request());

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({
        ok: false,
        error: { message: INTERNAL_ERROR_MESSAGE, code: 'internal' },
      });
    },
  );

  it('keeps a successful lookup with no invitation as found false', async () => {
    const response = await GET(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: { found: false } });
  });

  it('preserves the display-safe invitation response', async () => {
    query.maybeSingle.mockResolvedValue({
      data: {
        email: 'alex@example.com',
        status: 'pending',
        expires_at: '2099-01-01T00:00:00Z',
        organizations: { name: 'Harbor' },
      },
      error: null,
    });

    const response = await GET(request());

    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: {
        found: true,
        email: 'alex@example.com',
        organizationName: 'Harbor',
        status: 'pending',
        expired: false,
      },
    });
    expect(query.eq).toHaveBeenCalledWith('token', 'test-invite');
  });
});
