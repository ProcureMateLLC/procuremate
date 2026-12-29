import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getSessionMock, maybeSingleMock, createSignedUrlMock } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  maybeSingleMock: vi.fn(),
  createSignedUrlMock: vi.fn(),
}));

function query() {
  const builder = {
    select: vi.fn(),
    eq: vi.fn(),
    maybeSingle: maybeSingleMock,
  };
  builder.select.mockReturnValue(builder);
  builder.eq.mockReturnValue(builder);
  return builder;
}

vi.mock('@/lib/auth/session', () => ({ getSession: getSessionMock }));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ SUPABASE_STORAGE_BUCKET: 'snapshots' }) }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () =>
    Promise.resolve({
      from: () => query(),
      storage: { from: () => ({ createSignedUrl: createSignedUrlMock }) },
    }),
}));

import { GET } from '../route';

const RESULT_ID = '22222222-2222-4222-8222-222222222222';

function get(id = RESULT_ID) {
  return GET(new Request(`http://test/api/inference-results/${id}/thumbnail`), {
    params: Promise.resolve({ id }),
  });
}

beforeEach(() => {
  getSessionMock.mockReset();
  maybeSingleMock.mockReset();
  createSignedUrlMock.mockReset();
  getSessionMock.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
});

describe('GET /api/inference-results/[id]/thumbnail', () => {
  it('requires a session', async () => {
    getSessionMock.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
  });

  it('returns 404 when RLS/org scoping hides the result', async () => {
    maybeSingleMock.mockResolvedValue({ data: null, error: null });
    expect((await get()).status).toBe(404);
    expect(createSignedUrlMock).not.toHaveBeenCalled();
  });

  it('mints a short-lived signed URL from the durable object path', async () => {
    maybeSingleMock.mockResolvedValue({
      data: { thumbnail_path: 'org/org-1/camera-1/frame.jpg' },
      error: null,
    });
    createSignedUrlMock.mockResolvedValue({
      data: { signedUrl: 'https://signed.example/frame.jpg' },
      error: null,
    });
    const response = await get();
    expect(response.status).toBe(200);
    expect(createSignedUrlMock).toHaveBeenCalledWith('org/org-1/camera-1/frame.jpg', 3600);
    expect(await response.json()).toEqual({
      ok: true,
      data: { url: 'https://signed.example/frame.jpg' },
    });
  });

  it('rejects invalid ids before querying', async () => {
    expect((await get('not-a-uuid')).status).toBe(404);
    expect(maybeSingleMock).not.toHaveBeenCalled();
  });
});
