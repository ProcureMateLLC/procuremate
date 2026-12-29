import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { missingOrderingEnv, zincApiKey, zincWebhookSecret } from '@/lib/ordering/config';
import { verifyZincSignature, webhookDedupeId, zincWebhookSchema } from '@/lib/ordering/webhook';
import { applyZincEvent } from '@/lib/ordering/webhook-apply';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

/**
 * POST /api/webhooks/zinc
 *
 * Receives order lifecycle events from Zinc. Order of operations mirrors the
 * Stripe receiver exactly, because the same failure modes apply to money:
 *   1. burst rate limit (amplification guard; the signature is the real defense)
 *   2. header + secret presence
 *   3. read the RAW body and verify HMAC-SHA256 BEFORE parsing any JSON
 *   4. dedupe against zinc_events; reprocess a seen-but-unfinished event
 *   5. apply, then stamp processed_at
 *
 * Never echoes a raw error to the caller; Zinc only needs a non-2xx to retry.
 */
export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(rateLimiters.webhook, `zinc-webhook:${getClientIp(req)}`);
  if (limited) return limited;

  const signature = req.headers.get('x-webhook-signature');
  if (!signature) return new Response('missing signature', { status: 400 });

  if (missingOrderingEnv()) {
    logger.error('zinc webhook: ordering not configured', { subsystem: 'web:ordering' });
    return new Response('not configured', { status: 500 });
  }

  // Raw body FIRST — signature verification needs the exact bytes, and we do not
  // parse JSON until the signature proves the payload is from Zinc.
  const rawBody = await req.text();
  if (!verifyZincSignature(rawBody, signature, zincWebhookSecret())) {
    logger.warn('zinc webhook: signature verification failed', { subsystem: 'web:ordering' });
    return new Response('invalid signature', { status: 400 });
  }

  // A signed-but-malformed body is not something a retry fixes, so parse defensively
  // and return 200 "ignored" rather than letting JSON.parse throw into a 500 (which
  // would make Zinc retry a payload that will never parse).
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    logger.warn('zinc webhook: unparseable body', { subsystem: 'web:ordering' });
    return new Response('ignored', { status: 200 });
  }
  const parsed = zincWebhookSchema.safeParse(json);
  if (!parsed.success) {
    logger.warn('zinc webhook: unrecognised payload', { subsystem: 'web:ordering' });
    return new Response('ignored', { status: 200 });
  }
  const payload = parsed.data;
  const eventId = webhookDedupeId(payload);

  const sb = createServiceRoleClient();

  // Idempotency guard — record receipt before processing. On a duplicate,
  // distinguish "already fully processed" (skip) from "seen but never finished"
  // (reprocess), so a Zinc retry can never drop an event's side effects.
  const { error: idemErr } = await sb
    .from('zinc_events')
    .insert({ id: eventId, event: payload.event });
  if (idemErr) {
    const isDuplicate = idemErr.code === '23505' || /duplicate/i.test(idemErr.message ?? '');
    if (!isDuplicate) {
      logger.error('zinc webhook idempotency insert failed', {
        subsystem: 'web:ordering',
        error: idemErr.message,
      });
      return new Response('internal error', { status: 500 });
    }
    const { data: existing, error: readErr } = await sb
      .from('zinc_events')
      .select('processed_at')
      .eq('id', eventId)
      .maybeSingle();
    if (readErr) {
      logger.error('zinc webhook idempotency read failed', {
        subsystem: 'web:ordering',
        error: readErr.message,
      });
      return new Response('internal error', { status: 500 });
    }
    if (existing?.processed_at) return new Response('ok', { status: 200 });
    logger.warn('zinc webhook: reprocessing an unfinished event', {
      subsystem: 'web:ordering',
      event: payload.event,
    });
  }

  try {
    await applyZincEvent(sb, payload, {
      apiKey: zincApiKey(),
      externalRef: null,
    });

    await sb
      .from('zinc_events')
      .update({ processed_at: new Date().toISOString() })
      .eq('id', eventId);

    return new Response('ok', { status: 200 });
  } catch (err) {
    // Leave processed_at null so a Zinc retry reprocesses. Log the real error;
    // return a generic non-2xx.
    logger.error('zinc webhook: handler failed', {
      subsystem: 'web:ordering',
      event: payload.event,
      error: err instanceof Error ? err.message : String(err),
    });
    return new Response('internal error', { status: 500 });
  }
}
