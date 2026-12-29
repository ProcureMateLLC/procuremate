import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  limit: vi.fn(),
  config: vi.fn(),
  alert: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock('@upstash/redis', () => ({ Redis: class {} }));
vi.mock('@upstash/ratelimit', () => ({
  Ratelimit: class {
    static slidingWindow = vi.fn();
    limit = mocks.limit;
    constructor(config: unknown) {
      mocks.config(config);
    }
  },
}));
vi.mock('@/lib/logger', () => ({
  logger: { alert: mocks.alert, error: vi.fn(), warn: mocks.warn, info: mocks.info },
}));

const now = Date.UTC(2026, 8, 20, 17, 7);
const allowed = { success: true, limit: 60, remaining: 59, reset: now + 60_000 };

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.example.com');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-token');
  mocks.limit.mockResolvedValue(allowed);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('configured Redis rate limiters', () => {
  it('ignores forged Cloudflare headers on the direct Vercel origin', async () => {
    const { getClientIp } = await import('../rate-limit');
    const request = (cf: string) =>
      new Request('https://app.vercel.app/api/auth/login', {
        headers: { 'cf-connecting-ip': cf, 'x-vercel-forwarded-for': '203.0.113.9' },
      });
    expect(getClientIp(request('198.51.100.1'))).toBe('203.0.113.9');
    expect(getClientIp(request('198.51.100.2'))).toBe('203.0.113.9');
    expect(
      getClientIp(
        new Request('https://app.vercel.app/', {
          headers: { 'cf-connecting-ip': '198.51.100.1', 'x-forwarded-for': '198.51.100.2' },
        }),
      ),
    ).toBe('unknown');
  });

  it('preserves a successful distributed check', async () => {
    const { checkRateLimit, rateLimiters } = await import('../rate-limit');
    await expect(checkRateLimit(rateLimiters.standard, 'user-1')).resolves.toBeNull();
    expect(mocks.limit).toHaveBeenCalledWith('user-1');
  });

  it('preserves a real denial and the mobile-compatible error envelope', async () => {
    mocks.limit.mockResolvedValue({ ...allowed, success: false, remaining: 0 });
    const { checkRateLimit, rateLimiters } = await import('../rate-limit');
    const response = await checkRateLimit(rateLimiters.standard, 'user-1');
    expect(response?.status).toBe(429);
    expect(response?.headers.get('Retry-After')).toBe('60');
    expect(response?.headers.get('X-RateLimit-Limit')).toBe('60');
    await expect(response?.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Too many requests', code: 'rate_limited' },
    });
  });

  it('keeps ordinary traffic available but bounded when the Redis quota is exhausted', async () => {
    mocks.limit.mockRejectedValue(new Error('ERR max requests limit exceeded. Limit: 500000'));
    const { checkRateLimit, rateLimiters } = await import('../rate-limit');
    for (let count = 0; count < 60; count++) {
      await expect(checkRateLimit(rateLimiters.standard, 'user-1')).resolves.toBeNull();
    }
    expect((await checkRateLimit(rateLimiters.standard, 'user-1'))?.status).toBe(429);
    await expect(checkRateLimit(rateLimiters.standard, 'user-2')).resolves.toBeNull();
    expect(mocks.limit).toHaveBeenCalledTimes(1);
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.alert.mock.calls)).not.toContain('user-1');
  });

  it('bounds ordinary traffic when the SDK reports an allowed timeout', async () => {
    mocks.limit.mockResolvedValue({ ...allowed, reason: 'timeout', limit: 0, reset: 0 });
    const { checkRateLimit, rateLimiters } = await import('../rate-limit');
    for (let count = 0; count < 60; count++) {
      await expect(checkRateLimit(rateLimiters.standard, 'user-1')).resolves.toBeNull();
    }
    expect((await checkRateLimit(rateLimiters.standard, 'user-1'))?.status).toBe(429);
  });

  it.each(['ai', 'ordering', 'auth', 'login'] as const)(
    'denies %s on a Redis error without leaking provider details',
    async (name) => {
      mocks.limit.mockRejectedValue(new Error('private-provider-detail'));
      const { checkRateLimit, rateLimiters } = await import('../rate-limit');
      const response = await checkRateLimit(rateLimiters[name], 'private-identifier');
      expect(response?.status).toBe(503);
      expect(Number(response?.headers.get('Retry-After'))).toBeGreaterThan(0);
      expect(await response?.text()).not.toMatch(/private-provider-detail|private-identifier/);
    },
  );

  it.each(['ai', 'ordering', 'auth', 'login'] as const)(
    'does not let the SDK timeout bypass the %s guard',
    async (name) => {
      mocks.limit.mockResolvedValue({ ...allowed, reason: 'timeout', limit: 0, reset: 0 });
      const { checkRateLimit, rateLimiters } = await import('../rate-limit');
      expect((await checkRateLimit(rateLimiters[name], 'user-1'))?.status).toBe(503);
    },
  );

  it('keeps strict tiers closed when an ordinary tier has already detected the outage', async () => {
    mocks.limit.mockRejectedValue(new Error('quota exhausted'));
    const { checkRateLimit, rateLimiters } = await import('../rate-limit');
    await expect(checkRateLimit(rateLimiters.standard, 'user-1')).resolves.toBeNull();
    expect((await checkRateLimit(rateLimiters.ordering, 'user-1'))?.status).toBe(503);
    expect(mocks.limit).toHaveBeenCalledTimes(1);
  });

  it('rechecks Redis and resumes its real decisions after the outage cooldown', async () => {
    mocks.limit.mockRejectedValueOnce(new Error('quota exhausted'));
    const { checkRateLimit, rateLimiters } = await import('../rate-limit');
    await checkRateLimit(rateLimiters.standard, 'user-1');
    vi.advanceTimersByTime(29_999);
    await expect(checkRateLimit(rateLimiters.standard, 'user-1')).resolves.toBeNull();
    expect(mocks.limit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    mocks.limit.mockResolvedValue({
      ...allowed,
      success: false,
      remaining: 0,
      reset: now + 90_000,
    });
    expect((await checkRateLimit(rateLimiters.standard, 'user-1'))?.status).toBe(429);
    expect(mocks.limit).toHaveBeenCalledTimes(2);
  });

  // PM-536: during the 2026-09-20 quota outage each instance raised the same
  // Sentry issue twice a minute for days. The alert is for the transition into
  // the outage; a continuing outage is a warn line, and recovery is an info line.
  it('alerts once when Redis goes down and only warns while the outage continues', async () => {
    mocks.limit.mockRejectedValue(new Error('quota exhausted'));
    const { checkRateLimit, rateLimiters } = await import('../rate-limit');
    await checkRateLimit(rateLimiters.standard, 'user-1');
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    for (let recheck = 0; recheck < 3; recheck++) {
      vi.advanceTimersByTime(30_000);
      await checkRateLimit(rateLimiters.standard, 'user-1');
    }
    expect(mocks.limit).toHaveBeenCalledTimes(4);
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    expect(mocks.warn).toHaveBeenCalledTimes(3);
    expect(mocks.warn.mock.calls[0]![0]).toMatch(/still unavailable/);
    expect(mocks.info).not.toHaveBeenCalled();
  });

  it('logs the recovery, then alerts again for a NEW outage', async () => {
    mocks.limit.mockRejectedValueOnce(new Error('quota exhausted'));
    const { checkRateLimit, rateLimiters } = await import('../rate-limit');
    await checkRateLimit(rateLimiters.standard, 'user-1');
    expect(mocks.alert).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(30_000);
    mocks.limit.mockResolvedValueOnce(allowed);
    await expect(checkRateLimit(rateLimiters.standard, 'user-1')).resolves.toBeNull();
    expect(mocks.info).toHaveBeenCalledTimes(1);
    expect(mocks.info.mock.calls[0]![0]).toMatch(/Redis recovered/);

    mocks.limit.mockRejectedValue(new Error('quota exhausted again'));
    await checkRateLimit(rateLimiters.standard, 'user-1');
    expect(mocks.alert).toHaveBeenCalledTimes(2);
  });

  it('resets an expired fallback window during a continuing outage', async () => {
    mocks.limit.mockRejectedValue(new Error('quota exhausted'));
    const { checkRateLimit, rateLimiters } = await import('../rate-limit');
    for (let count = 0; count < 60; count++) await checkRateLimit(rateLimiters.standard, 'user-1');
    vi.advanceTimersByTime(60_000);
    await expect(checkRateLimit(rateLimiters.standard, 'user-1')).resolves.toBeNull();
  });

  it('does not grow the fallback key store without a bound', async () => {
    mocks.limit.mockRejectedValue(new Error('quota exhausted'));
    const { checkRateLimit, rateLimiters } = await import('../rate-limit');
    for (let count = 0; count < 1_000; count++) {
      await expect(checkRateLimit(rateLimiters.standard, `user-${count}`)).resolves.toBeNull();
    }
    expect((await checkRateLimit(rateLimiters.standard, 'overflow'))?.status).toBe(503);
    await expect(checkRateLimit(rateLimiters.standard, 'user-0')).resolves.toBeNull();
    vi.advanceTimersByTime(60_000);
    await expect(checkRateLimit(rateLimiters.standard, 'overflow')).resolves.toBeNull();
  });

  it('does not spend Redis commands on optional rate-limit analytics', async () => {
    await import('../rate-limit');
    for (const [config] of mocks.config.mock.calls) {
      expect(config).toMatchObject({ analytics: false });
    }
  });
});

describe('missing Redis configuration', () => {
  it('bounds telemetry alerts per agent and code for fifteen minutes during a Redis outage', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', '');
    const { rateLimiters } = await import('../rate-limit');
    const limiter = rateLimiters.agentTelemetryAlert;

    expect((await limiter.limit('agent-1:XX000')).success).toBe(true);
    vi.advanceTimersByTime(30_000);
    expect((await limiter.limit('agent-1:XX000')).success).toBe(false);
    expect((await limiter.limit('agent-2:XX000')).success).toBe(true);
    expect((await limiter.limit('agent-1:42703')).success).toBe(true);
    vi.advanceTimersByTime(15 * 60_000 - 30_001);
    expect((await limiter.limit('agent-1:XX000')).success).toBe(false);
    vi.advanceTimersByTime(1);
    expect((await limiter.limit('agent-1:XX000')).success).toBe(true);
  });

  it('keeps local development and CI usable', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', '');
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('VERCEL_ENV', '');
    const { checkRateLimit, rateLimiters } = await import('../rate-limit');
    for (const limiter of Object.values(rateLimiters)) {
      await expect(checkRateLimit(limiter, 'user-1')).resolves.toBeNull();
    }
  });

  it('does not allow protected production actions without Redis configuration', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', '');
    const { checkRateLimit, rateLimiters } = await import('../rate-limit');
    for (const name of ['ai', 'ordering', 'auth', 'login'] as const) {
      expect((await checkRateLimit(rateLimiters[name], 'user-1'))?.status).toBe(503);
    }
  });
});
