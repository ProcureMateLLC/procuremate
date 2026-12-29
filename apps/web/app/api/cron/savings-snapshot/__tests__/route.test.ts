import { describe, it, expect, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { POST } from '../route';

const ORIGINAL = process.env.CRON_SECRET;
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = ORIGINAL;
});

describe('POST /api/cron/savings-snapshot — auth gate', () => {
  it('returns 401 when the bearer token is missing/wrong', async () => {
    process.env.CRON_SECRET = 'secret';
    const req = new Request('http://test/api/cron/savings-snapshot', { method: 'POST' });
    const res = await POST(req as unknown as NextRequest);
    expect(res.status).toBe(401);
  });

  it('returns 500 when CRON_SECRET is not configured', async () => {
    delete process.env.CRON_SECRET;
    const req = new Request('http://test/api/cron/savings-snapshot', { method: 'POST' });
    const res = await POST(req as unknown as NextRequest);
    expect(res.status).toBe(500);
  });
});
