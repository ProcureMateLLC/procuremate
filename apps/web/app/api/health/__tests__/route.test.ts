import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

/** What the probe's `.limit(1)` resolves to — mirrors postgrest's shape. */
interface ProbeResult {
  data: unknown[] | null;
  error: { message: string } | null;
}

const select = vi.fn<() => Promise<ProbeResult>>();
vi.mock('@/lib/supabase/server', () => ({
  createClient: () =>
    Promise.resolve({
      from: () => ({ select: () => ({ limit: () => select() }) }),
    }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  getClientIp: () => '127.0.0.1',
  rateLimiters: { webhook: {} },
}));

import { GET } from '../route';

/** The endpoint's response contract — asserted against, so it is typed here. */
interface HealthBody {
  status: 'ok' | 'degraded';
  checks: { database: { ok: boolean; durationMs: number; error?: string } };
  sha: string | null;
  env: string;
  timestamp: string;
}

const req = { headers: new Headers() } as unknown as NextRequest;

async function body(res: Response): Promise<HealthBody> {
  const json: unknown = await res.json();
  return json as HealthBody;
}

beforeEach(() => {
  select.mockReset();
});

describe('GET /api/health — database check', () => {
  // This is the guard. Against the previous handler — which returned a
  // hardcoded `status: 'ok'` and never touched the database — this test fails:
  // the status was 200 and `checks` did not exist. A total DB outage smoke-tested
  // green and paged nobody.
  it('returns 503 and status "degraded" when the database query errors', async () => {
    select.mockResolvedValue({ data: null, error: { message: 'connection refused' } });

    const res = await GET(req);
    const b = await body(res);

    expect(res.status).toBe(503);
    expect(b.status).toBe('degraded');
    expect(b.checks.database.ok).toBe(false);
    // A coarse code, not the driver string — this endpoint is unauthenticated,
    // so the detail goes to the log. See the disclosure test below.
    expect(b.checks.database.error).toBe('query_error');
  });

  it('returns 503 when the database probe throws rather than returning an error', async () => {
    select.mockRejectedValue(new Error('ECONNRESET'));

    const res = await GET(req);
    const b = await body(res);

    expect(res.status).toBe(503);
    expect(b.status).toBe('degraded');
    expect(b.checks.database.ok).toBe(false);
    // The endpoint must never 500 — a 500 is indistinguishable from the app
    // being down, which loses the signal.
    expect(res.status).not.toBe(500);
  });

  it('returns 200 with a timed database check when the query succeeds', async () => {
    select.mockResolvedValue({ data: [], error: null });

    const res = await GET(req);
    const b = await body(res);

    expect(res.status).toBe(200);
    expect(b.status).toBe('ok');
    expect(b.checks.database.ok).toBe(true);
    expect(typeof b.checks.database.durationMs).toBe('number');
    expect(b.checks.database.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('still reports build metadata alongside the checks', async () => {
    select.mockResolvedValue({ data: [], error: null });

    const b = await body(await GET(req));

    expect(b).toHaveProperty('sha');
    expect(b).toHaveProperty('env');
    expect(b).toHaveProperty('timestamp');
  });

  // Zero rows is the expected result for an unauthenticated caller under RLS.
  // Connectivity is proven by the absence of an error, never by row count —
  // asserting on rows would make the probe fail whenever RLS is working.
  it('treats an empty RLS-filtered result as healthy', async () => {
    select.mockResolvedValue({ data: [], error: null });

    const res = await GET(req);

    expect(res.status).toBe(200);
  });
});

// ── Regressions found by the PR review ──
describe('GET /api/health — timeout, aggregation, disclosure', () => {
  it('returns 503 when the probe hangs past the 2s ceiling', async () => {
    vi.useFakeTimers();
    // Never resolves: a hung connection (pool exhaustion, network partition) is
    // a more common outage shape than a refused one, and it is the only path
    // where the endpoint could fail to emit a signal at all — without the
    // Promise.race the function would run to Vercel's timeout and return 504,
    // so the monitor sees "unreachable" rather than "degraded, database".
    select.mockReturnValue(new Promise<ProbeResult>(() => undefined));

    const promise = GET(req);
    await vi.advanceTimersByTimeAsync(2_100);
    const res = await promise;
    const b = await body(res);

    expect(res.status).toBe(503);
    expect(b.checks.database.ok).toBe(false);
    expect(b.checks.database.error).toBe('timeout');
    vi.useRealTimers();
  });

  it('derives health from the whole checks bag, not a named field', async () => {
    select.mockResolvedValue({ data: [], error: null });

    const b = await body(await GET(req));

    // Guards the aggregation against a second check being added and silently
    // ignored: Object.values(checks).every(...) must cover every key present.
    expect(Object.keys(b.checks).length).toBeGreaterThan(0);
    expect(b.status).toBe(Object.values(b.checks).every((c) => c.ok) ? 'ok' : 'degraded');
  });

  it('never returns the raw driver message to an unauthenticated caller', async () => {
    select.mockResolvedValue({
      data: null,
      error: { message: 'relation "public.canonical_items" does not exist on host db-xyz' },
    });

    const b = await body(await GET(req));

    // /api/health is public (middleware exempts /api/* and there is no session
    // check), so schema/relation/host detail must go to the log, not the wire.
    expect(b.checks.database.error).toBe('query_error');
    expect(JSON.stringify(b)).not.toContain('canonical_items');
    expect(JSON.stringify(b)).not.toContain('db-xyz');
  });
});
