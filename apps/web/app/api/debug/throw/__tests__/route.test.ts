import { describe, expect, it, vi, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';

const req = () => new Request('http://test/api/debug/throw') as unknown as NextRequest;

describe('/api/debug/throw', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('returns 404 in production', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    const { GET } = await import('@/app/api/debug/throw/route');
    const res = await GET(req());
    expect(res.status).toBe(404);
  });

  it('throws outside production (so capture can be verified)', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview');
    const { GET } = await import('@/app/api/debug/throw/route');
    await expect(GET(req())).rejects.toThrow('observability verification');
  });
});
