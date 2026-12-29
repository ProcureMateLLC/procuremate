/**
 * Optional request idempotency for capture routes, backed by Upstash Redis.
 *
 * The mobile offline scan queue (apps/mobile) attaches a stable client-generated
 * id as `X-Client-Request-Id`. If a flush is retried after the response was lost,
 * the route returns the cached result instead of re-running the (paid) vision
 * analysis. This is purely ADDITIVE: with no header — or no Redis configured —
 * every helper is a no-op and the route behaves byte-identically to before.
 *
 * Deliberately a Redis cache, NOT a DB column/constraint: no schema change.
 */
import { Redis } from '@upstash/redis';

const url = process.env.UPSTASH_REDIS_REST_URL;
const token = process.env.UPSTASH_REDIS_REST_TOKEN;
const redis = url && token ? new Redis({ url, token }) : null;

const HEADER = 'x-client-request-id';
const TTL_SECONDS = 60 * 60; // 1h — long enough for a queued capture to sync post-reconnect.

/** The client idempotency key for this request, or null (absent / malformed). */
export function idempotencyKey(req: Request): string | null {
  const raw = req.headers.get(HEADER);
  if (!raw) return null;
  const key = raw.trim();
  if (key.length === 0 || key.length > 200) return null;
  return key;
}

/** A previously-cached result for (org, key), or null. No-op without Redis. */
export async function getIdempotent<T>(org: string, key: string): Promise<T | null> {
  if (!redis) return null;
  return (await redis.get<T>(`idem:${org}:${key}`)) ?? null;
}

/** Cache a result for (org, key) with a short TTL. No-op without Redis. */
export async function putIdempotent<T>(org: string, key: string, value: T): Promise<void> {
  if (!redis) return;
  await redis.set(`idem:${org}:${key}`, value, { ex: TTL_SECONDS });
}
