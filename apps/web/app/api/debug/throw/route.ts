import { NextResponse, type NextRequest } from 'next/server';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

/**
 * Verification-only: throws so we can confirm Sentry capture + alerting end to
 * end. Disabled in production (returns 404) so it can never be abused.
 */
export async function GET(req: NextRequest) {
  const limited = await checkRateLimit(rateLimiters.standard, `debug-throw:${getClientIp(req)}`);
  if (limited) return limited;
  if ((process.env.VERCEL_ENV ?? process.env.NODE_ENV) === 'production') {
    return NextResponse.json({ ok: false, error: { message: 'Not found' } }, { status: 404 });
  }
  throw new Error('observability verification: intentional throw');
}
