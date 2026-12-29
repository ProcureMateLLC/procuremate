/**
 * Application-layer rate limiting backed by Upstash Redis.
 *
 * Local dev and CI pass through when Redis is unconfigured. In production,
 * ordinary traffic uses bounded per-instance limits while Redis is unavailable;
 * authentication and money-spending routes fail closed. This fallback cannot
 * enforce a global ceiling across serverless instances. Cloudflare's planned
 * edge rate-limit rule is not active.
 *
 * Usage in a route handler:
 *
 *     export async function POST(req: NextRequest) {
 *       const session = await getSession();
 *       if (!session) return fail('Unauthorized', 401);
 *       const limited = await checkRateLimit(rateLimiters.ai, session.userId);
 *       if (limited) return limited;
 *       // … rest of handler
 *     }
 */

import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { NextResponse } from 'next/server';
import { logger } from '@/lib/logger';

const url = process.env.UPSTASH_REDIS_REST_URL;
const token = process.env.UPSTASH_REDIS_REST_TOKEN;

const enabled = Boolean(url && token);

if (!enabled && process.env.NODE_ENV === 'production' && process.env.VERCEL_ENV === 'production') {
  // Loud one-time warning at module load — production should always have these.
  logger.error('rate-limit: UPSTASH_REDIS_REST_URL/TOKEN unset in production', {});
}

const redis = enabled ? new Redis({ url: url!, token: token! }) : null;
const REDIS_RETRY_MS = 30_000;
const MAX_FALLBACK_IDENTIFIERS = 1_000;
let redisRetryAt = 0;
// Whether this instance is currently in the outage policy. The Sentry issue
// fires on the way IN, not on every 30-second re-check: during the 2026-09-20
// Upstash quota exhaustion each instance re-alerted twice a minute for days
// under one already-acknowledged issue (PM-536), which is volume, not signal.
let redisOutage = false;

interface LimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  reset: number;
  unavailable?: boolean;
}

interface Limiter {
  limit(identifier: string): Promise<LimitResult>;
}

function buildLimiter(
  name: string,
  requests: number,
  window: '1 m' | '15 m' | '1 h',
  opts?: { failClosed?: boolean },
): Limiter {
  const production =
    process.env.NODE_ENV === 'production' && process.env.VERCEL_ENV === 'production';
  if (!redis && !production) {
    return {
      limit() {
        return Promise.resolve({
          success: true,
          limit: requests,
          remaining: requests,
          reset: Date.now() + 60_000,
        });
      },
    };
  }

  const buckets = new Map<string, { used: number; reset: number }>();
  const windowMs = { '1 m': 60_000, '15 m': 900_000, '1 h': 3_600_000 }[window];
  function fallback(identifier: string): LimitResult {
    const now = Date.now();
    const unavailable: LimitResult = {
      success: false,
      limit: requests,
      remaining: 0,
      reset: Math.max(redisRetryAt, now + REDIS_RETRY_MS),
      unavailable: true,
    };
    if (opts?.failClosed) return unavailable;

    let bucket = buckets.get(identifier);
    if (!bucket || bucket.reset <= now) {
      if (buckets.size >= MAX_FALLBACK_IDENTIFIERS) {
        for (const [key, value] of buckets) if (value.reset <= now) buckets.delete(key);
        // Do not evict active buckets: rotating keys must not reset their limits.
        if (buckets.size >= MAX_FALLBACK_IDENTIFIERS) return unavailable;
      }
      bucket = { used: 0, reset: now + windowMs };
      buckets.set(identifier, bucket);
    }
    const success = bucket.used < requests;
    if (success) bucket.used++;
    return { success, limit: requests, remaining: requests - bucket.used, reset: bucket.reset };
  }

  const limiter = redis
    ? new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(requests, window),
        // Optional dashboard writes consume the same quota as real checks.
        analytics: false,
        prefix: `rl:${name}`,
      })
    : null;
  return {
    async limit(identifier) {
      if (!limiter || Date.now() < redisRetryAt) return fallback(identifier);
      try {
        const result = await limiter.limit(identifier);
        // The SDK reports timeouts as success. They cannot authorize paid or
        // authentication actions when no distributed check actually completed.
        if (result.reason !== 'timeout') {
          if (redisOutage) {
            redisOutage = false;
            logger.info('rate-limit: Redis recovered; distributed limits restored', {
              limiter: name,
            });
          }
          return result;
        }
        throw new Error('Redis rate-limit check timed out');
      } catch (error) {
        if (Date.now() >= redisRetryAt) {
          redisRetryAt = Date.now() + REDIS_RETRY_MS;
          if (redisOutage) {
            // Still down. The issue already paged on the transition; keep the
            // record without re-raising it every re-check.
            logger.warn('rate-limit: Redis still unavailable; outage policy continues', {
              limiter: name,
              error,
            });
          } else {
            redisOutage = true;
            logger.alert('rate-limit: Redis unavailable; using outage policy', {
              limiter: name,
              error,
            });
          }
        }
        return fallback(identifier);
      }
    },
  };
}

export const rateLimiters = {
  // Standard authenticated API — 60/min/user. Plenty for normal usage; cuts
  // off scraping or compromised tokens before they exhaust DB / Supabase quota.
  standard: buildLimiter('standard', 60, '1 m'),

  // Persistent diagnostic-write failures page once per agent/code window;
  // intervening heartbeats keep warning without creating another Sentry issue.
  agentTelemetryAlert: buildLimiter('agent-telemetry-alert', 1, '15 m'),

  // AI-call routes (chat parse, invoice OCR, vision) — much tighter because
  // each call costs us real money at Anthropic. Deny when Upstash is unavailable.
  ai: buildLimiter('ai', 20, '1 m', { failClosed: true }),

  // Order placement — spends REAL money at a retailer. failClosed for the same
  // reason as `ai`: DENY rather than allow uncapped spending when Redis fails.
  // 10/min/user is far above any real
  // purchasing cadence and well below a runaway loop.
  ordering: buildLimiter('ordering', 10, '1 m', { failClosed: true }),

  // Product-image proxy — one lookup per product card the user actually scrolls
  // past, so a single Restock board can legitimately ask for dozens in a burst.
  // On `standard` (60/min) a large board's pictures alone could exhaust the
  // user's entire API budget for a minute and start 429-ing the rest of the app.
  // A high ceiling is cheap here: the route hits an in-process resolve cache and
  // serves a 24h-cacheable image, so repeat views cost nothing and a miss is a
  // scrape, not a DB or model call.
  productImage: buildLimiter('product-image', 300, '1 m'),

  // Auth routes — limited by IP, not user. 10/min/IP makes credential-stuffing
  // harder. Used by device-pairing flows; never rely on a local fallback here.
  auth: buildLimiter('auth', 10, '1 m', { failClosed: true }),

  // User-authentication routes (login callback, invite-token submission) — a
  // hard 5 attempts / 15 min / IP to throttle credential stuffing and token
  // brute-forcing. NOTE: password login/signup/reset run client-side straight
  // to Supabase Auth, so THOSE must be capped in Supabase's own rate-limit
  // settings — this limiter only covers the auth routes the app server owns.
  login: buildLimiter('login', 5, '15 m', { failClosed: true }),

  // Webhook routes (Stripe etc.) — generous because legitimate vendors retry
  // aggressively. The signature check is the real defense; this is just a
  // burst guard against amplification attacks.
  webhook: buildLimiter('webhook', 120, '1 m'),
};

/**
 * Apply a rate limiter to a request. Returns a 429 NextResponse if the limit
 * is exceeded, a 503 when a protected check is unavailable, or null to proceed.
 *
 * Identifier should be a stable per-actor string:
 *   - For authenticated routes, use `session.userId`
 *   - For auth / anonymous routes, use the request IP (helper below)
 */
export async function checkRateLimit(
  limiter: Limiter,
  identifier: string,
): Promise<NextResponse | null> {
  const { success, limit, remaining, reset, unavailable } = await limiter.limit(identifier);

  if (success) return null;

  const retryAfter = Math.max(1, Math.ceil((reset - Date.now()) / 1000));
  if (unavailable) {
    return NextResponse.json(
      {
        ok: false,
        error: {
          message: 'This action is temporarily unavailable. Please try again shortly.',
          code: 'rate_limit_unavailable',
        },
      },
      { status: 503, headers: { 'Retry-After': String(retryAfter) } },
    );
  }
  return NextResponse.json(
    {
      ok: false,
      error: { message: 'Too many requests', code: 'rate_limited' },
    },
    {
      status: 429,
      headers: {
        'X-RateLimit-Limit': String(limit),
        'X-RateLimit-Remaining': String(remaining),
        'X-RateLimit-Reset': String(reset),
        'Retry-After': String(retryAfter),
      },
    },
  );
}

/**
 * Extract the originating client IP for rate-limit keying.
 *
 * Prefer headers Vercel sets and overwrites. `cf-connecting-ip` is untrusted:
 * clients reaching the Vercel origin directly can supply it themselves. We do
 * NOT trust the left-most `x-forwarded-for` entry — that's the client-supplied
 * value, so keying on it lets an attacker rotate it to dodge the limit or pin a
 * victim's IP to lock them out. Plain `x-forwarded-for` is a last resort for
 * local/dev where no edge header exists.
 */
export function getClientIp(req: Request): string {
  const vercel = req.headers.get('x-vercel-forwarded-for');
  if (vercel) return vercel.split(',')[0]!.trim();
  const xRealIp = req.headers.get('x-real-ip');
  if (xRealIp) return xRealIp.trim();
  // A missing platform header must not fall back to an attacker-chosen key.
  if (process.env.NODE_ENV === 'production') return 'unknown';
  const xff = req.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0]!.trim();
  return 'unknown';
}
