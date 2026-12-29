import type { NextRequest } from 'next/server';
import { getEnv } from '@/lib/env';
import { fail, ok } from '@/lib/api/respond';
import { PayloadTooLargeError, readBoundedBody } from '@/lib/api/read-bounded-body';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { verifySquareSignature } from '@/lib/pos/square/signature';
import { acceptSquareEvent } from '@/lib/pos/square/events';

export const dynamic = 'force-dynamic';
export async function POST(request: NextRequest) {
  const env = getEnv();
  // Keep revocation notifications operable while capture is disabled; unknown
  // accounts cannot create connections, consent, grants or stock authority.
  if (
    !env.SQUARE_ENVIRONMENT ||
    !env.SQUARE_CLIENT_ID ||
    !env.SQUARE_WEBHOOK_URL ||
    !env.SQUARE_WEBHOOK_SIGNATURE_KEY
  )
    return fail('Square notifications are not configured.', 503, 'not_configured');
  const limited = await checkRateLimit(rateLimiters.webhook, `square:${getClientIp(request)}`);
  if (limited) return limited;
  try {
    const raw = await readBoundedBody(request, 1048576);
    if (
      !verifySquareSignature(raw, request.headers.get('x-square-hmacsha256-signature'), {
        notificationUrl: env.SQUARE_WEBHOOK_URL,
        signatureKey: env.SQUARE_WEBHOOK_SIGNATURE_KEY,
      })
    )
      return fail('Invalid notification signature.', 401, 'unauthorized');
    let input: unknown;
    try {
      input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as unknown;
    } catch {
      return fail('Invalid notification.', 422, 'invalid');
    }
    const { parseSquareEvent } = await import('@/lib/pos/square/events');
    let parsed: ReturnType<typeof parseSquareEvent>;
    try {
      parsed = parseSquareEvent(input);
    } catch {
      return fail('Unsupported notification shape.', 422, 'invalid');
    }
    if (!parsed) return ok({ state: 'unsupported' });
    if (
      !parsed.revokedAt &&
      (env.SQUARE_SOURCE_ENABLED !== 'true' || env.SQUARE_CAPTURE_ENABLED !== 'true')
    )
      return fail('Capture is not enabled.', 503, 'unavailable');
    const result = await acceptSquareEvent(
      createServiceRoleClient(),
      { environment: env.SQUARE_ENVIRONMENT, clientId: env.SQUARE_CLIENT_ID },
      input,
    );
    return ok(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof PayloadTooLargeError)
      return fail('Notification is too large.', 413, 'too_large');
    return fail('Notification was not accepted. Retry later.', 503, 'unavailable');
  }
}
