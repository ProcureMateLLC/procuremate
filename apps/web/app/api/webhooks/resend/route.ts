import crypto from 'node:crypto';
import { type NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

/**
 * PUBLIC, UNAUTHENTICATED Resend webhook receiver — the second half of one-click
 * unsubscribe (the List-Unsubscribe header is the first half). Resend signs
 * deliveries with Svix-style headers (`svix-id`, `svix-timestamp`,
 * `svix-signature`); the signature IS the authorization here (no session, no
 * CSRF). On a HARD `email.bounced` and on `email.complained` we upsert the
 * recipient into `email_suppressions` (a global, per-address list — a hard bounce
 * is undeliverable everywhere), which the notifications cron consults before send.
 *
 * Fails CLOSED: if `RESEND_WEBHOOK_SECRET` is unset we 401 rather than process
 * unsigned input. All other event types are acknowledged (200) and ignored.
 * Rate-limited per IP via the webhook limiter; the signature check is the real
 * defense. Nothing internal is ever leaked to the caller — detail goes to logger.
 */

export const dynamic = 'force-dynamic';

// Replay window for the signed timestamp. Svix signs a unix-seconds timestamp
// into the payload; reject anything more than 5 minutes off our clock.
const TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;

interface ResendBounce {
  // AWS SES / Resend bounce classification: 'Permanent' (hard, undeliverable
  // forever), 'Transient' (soft — mailbox full, greylisted), 'Undetermined'.
  type?: string;
  subType?: string;
}
interface ResendEventData {
  to?: string | string[];
  bounce?: ResendBounce;
}
interface ResendEvent {
  type?: string;
  data?: ResendEventData;
}

/**
 * Verify a Svix-style signature (Resend uses Svix under the hood). The signed
 * content is `${id}.${timestamp}.${rawBody}`; the key is the `whsec_`-stripped,
 * base64-decoded secret; the expected signature is base64(HMAC-SHA256). The
 * header carries a space-separated list of `v1,<base64sig>` entries (Svix can
 * send several during a secret rotation) — accept if ANY matches, constant-time.
 */
function verifySignature(
  secret: string,
  id: string,
  timestamp: string,
  body: string,
  signatureHeader: string,
): boolean {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  if (key.length === 0) return false;
  const expected = crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest();

  for (const part of signatureHeader.split(' ')) {
    const comma = part.indexOf(',');
    if (comma === -1) continue;
    const version = part.slice(0, comma);
    const sig = part.slice(comma + 1);
    if (version !== 'v1' || !sig) continue;
    const provided = Buffer.from(sig, 'base64');
    // timingSafeEqual throws on length mismatch — length-gate first, and a wrong
    // length is a non-match regardless.
    if (provided.length === expected.length && crypto.timingSafeEqual(provided, expected)) {
      return true;
    }
  }
  return false;
}

function normalizeRecipients(to: string | string[] | undefined): string[] {
  const arr = Array.isArray(to) ? to : to ? [to] : [];
  return arr.map((e) => e.trim().toLowerCase()).filter(Boolean);
}

/** A HARD bounce is permanent/undeliverable. Transient (soft) bounces must NOT suppress. */
function isHardBounce(data: ResendEventData | undefined): boolean {
  const type = data?.bounce?.type?.toLowerCase();
  return type === 'permanent' || type === 'hard' || type === 'hardbounce';
}

/** Which addresses (if any) this event should suppress, and why. */
function suppressionFor(
  event: ResendEvent,
): { emails: string[]; reason: 'bounce' | 'complaint' } | null {
  if (event.type === 'email.complained') {
    const emails = normalizeRecipients(event.data?.to);
    return emails.length > 0 ? { emails, reason: 'complaint' } : null;
  }
  if (event.type === 'email.bounced' && isHardBounce(event.data)) {
    const emails = normalizeRecipients(event.data?.to);
    return emails.length > 0 ? { emails, reason: 'bounce' } : null;
  }
  return null;
}

export async function POST(req: NextRequest): Promise<Response> {
  // Burst guard against amplification; the signature check below is the real gate.
  const limited = await checkRateLimit(rateLimiters.webhook, `resend-webhook:${getClientIp(req)}`);
  if (limited) return limited;

  const secret = process.env.RESEND_WEBHOOK_SECRET;
  if (!secret) {
    // Fail closed — never process unsigned inbound. Mirrors the Stripe receiver.
    logger.error('resend webhook: RESEND_WEBHOOK_SECRET not configured');
    return new Response('webhook secret not configured', { status: 401 });
  }

  const svixId = req.headers.get('svix-id');
  const svixTimestamp = req.headers.get('svix-timestamp');
  const svixSignature = req.headers.get('svix-signature');
  if (!svixId || !svixTimestamp || !svixSignature) {
    logger.warn('resend webhook: missing svix signature headers');
    return new Response('missing signature', { status: 401 });
  }

  // Timestamp tolerance (±5 min) to blunt replay of a captured, valid payload.
  const tsSeconds = Number(svixTimestamp);
  if (
    !Number.isFinite(tsSeconds) ||
    Math.abs(Date.now() - tsSeconds * 1000) > TIMESTAMP_TOLERANCE_MS
  ) {
    logger.warn('resend webhook: timestamp outside tolerance');
    return new Response('invalid signature', { status: 401 });
  }

  // Raw body is required for signature verification — read it as text, verify,
  // and only then parse.
  const body = await req.text();
  if (!verifySignature(secret, svixId, svixTimestamp, body, svixSignature)) {
    logger.warn('resend webhook: signature verification failed');
    return new Response('invalid signature', { status: 401 });
  }

  let event: ResendEvent;
  try {
    event = JSON.parse(body) as ResendEvent;
  } catch {
    // Signed but unparseable — a bad request, not a server fault.
    logger.warn('resend webhook: malformed JSON body');
    return new Response('bad request', { status: 400 });
  }

  const suppression = suppressionFor(event);
  if (!suppression) {
    // Delivered / opened / clicked / soft bounces / anything else — ack + ignore.
    return new Response('ok', { status: 200 });
  }

  // email_suppressions types land with the post-migration `db:types` regen —
  // until then query via an untyped client. Suppression is global (per-address),
  // so a service-role write (which bypasses RLS) is correct here.
  const admin = createServiceRoleClient() as unknown as SupabaseClient;
  const rows = suppression.emails.map((email) => ({ email, reason: suppression.reason }));
  const { error } = await admin.from('email_suppressions').upsert(rows, { onConflict: 'email' });
  if (error) {
    // Non-2xx so Resend retries — the upsert is idempotent. Log the detail; never
    // echo a raw DB message back out.
    logger.error('resend webhook: suppression upsert failed', {
      reason: suppression.reason,
      error: error.message,
    });
    return new Response('internal error', { status: 500 });
  }
  logger.info('resend webhook: address(es) suppressed', {
    reason: suppression.reason,
    count: rows.length,
  });
  return new Response('ok', { status: 200 });
}
