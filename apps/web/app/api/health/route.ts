import { NextResponse, type NextRequest } from 'next/server';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { logger } from '@/lib/logger';

/**
 * Liveness/readiness probe.
 *
 * Returns 200 `{ status: 'ok' }` when every check passes and 503
 * `{ status: 'degraded' }` when one fails, so an uptime monitor and the
 * post-deploy smoke test have something falsifiable to assert against.
 *
 * This endpoint used to return a hardcoded `status: 'ok'` with no DB call while
 * `docs/monitoring.md` documented it as reporting database connectivity and
 * paging on 503. That gap meant a total database outage would smoke-test green
 * and page nobody — the response shape below is the one the docs already
 * described.
 *
 * The probe is deliberately cheap and RLS-scoped: it uses the ordinary
 * cookie/anon client, not the service role. An unauthenticated caller simply
 * gets zero rows back, which still proves the database accepted and answered a
 * query. We assert on the absence of an error, never on row count.
 */
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Hard ceiling on the probe. A hung connection must not hang the probe. */
const DB_TIMEOUT_MS = 2_000;

interface DatabaseCheck {
  ok: boolean;
  durationMs: number;
  error?: string;
}

async function checkDatabase(): Promise<DatabaseCheck> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const supabase = await createClient();
    const query = supabase.from('canonical_items').select('id').limit(1);

    // Promise.race rather than an AbortController: postgrest-js's abort support
    // varies by version, and a timeout that itself throws is the failure mode
    // this endpoint exists to report, not to suffer.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`database probe exceeded ${DB_TIMEOUT_MS}ms`)),
        DB_TIMEOUT_MS,
      );
    });
    const { error } = await Promise.race([query, timeout]);

    if (error) {
      // The driver message can name relations, schemas and pooler hosts. This
      // endpoint is unauthenticated (middleware.ts exempts /api/* and there is
      // no session check here), so the detail goes to the log and a coarse code
      // goes on the wire. post-deploy-verify.yml only reads `.checks.database.ok`.
      logger.error('health: database probe returned an error', {
        error: error.message,
        durationMs: Date.now() - started,
      });
      return { ok: false, durationMs: Date.now() - started, error: 'query_error' };
    }
    return { ok: true, durationMs: Date.now() - started };
  } catch (e) {
    // Never rethrow: a 500 from the health endpoint is indistinguishable from
    // the app being down, which loses the signal we are trying to emit.
    const message = e instanceof Error ? e.message : 'unknown error';
    logger.error('health: database probe threw', {
      error: message,
      durationMs: Date.now() - started,
    });
    return {
      ok: false,
      durationMs: Date.now() - started,
      error: message.includes('exceeded') ? 'timeout' : 'probe_failed',
    };
  } finally {
    // Without this the losing timer stays pending for the full DB_TIMEOUT_MS on
    // every successful probe, keeping the serverless invocation's event loop
    // non-empty and delaying instance freeze.
    if (timer) clearTimeout(timer);
  }
}

export async function GET(req: NextRequest) {
  // Generous webhook tier (120/min/IP) so normal uptime polling never trips,
  // while still bounding floods. Probes faster than 2/sec should use HEAD/CDN.
  //
  // Guarded because `checkRateLimit` makes an HTTP call to Upstash and
  // lib/rate-limit.ts does not catch it: an Upstash outage would throw out of
  // GET, Next would return 500, and the whole point of this handler is that it
  // never 500s. A health probe has no abuse value worth failing closed for.
  try {
    const limited = await checkRateLimit(rateLimiters.webhook, `health:${getClientIp(req)}`);
    if (limited) return limited;
  } catch (e) {
    logger.warn('health: rate-limit check failed, continuing', {
      error: e instanceof Error ? e.message : 'unknown error',
    });
  }

  const checks = { database: await checkDatabase() };
  // Aggregate over the bag, not a named field. `checks` is plural by design and
  // meant to grow; `const healthy = checks.database.ok` would silently keep
  // ignoring a second check, shipping 200 while it was failing — the same shape
  // of bug this endpoint was rewritten to remove.
  const healthy = Object.values(checks).every((c) => c.ok);

  return NextResponse.json(
    {
      status: healthy ? 'ok' : 'degraded',
      checks,
      sha: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
      env: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? 'unknown',
      timestamp: new Date().toISOString(),
    },
    { status: healthy ? 200 : 503 },
  );
}
