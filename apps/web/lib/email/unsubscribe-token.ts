import { createHmac, timingSafeEqual } from 'node:crypto';
import { getEnv } from '@/lib/env';

/**
 * Signed one-click email-unsubscribe tokens (RFC 8058).
 *
 * A token binds a recipient (the org whose per-org notification prefs we flip,
 * plus optionally the specific user for the record) to a mail CATEGORY, so the
 * public, unauthenticated /api/unsubscribe route can turn the right preference
 * off without a login — the signature is the only authorization it has.
 *
 * The token is deterministic and NON-EXPIRING: an unsubscribe link must keep
 * working however long a message sits in an inbox (an expired List-Unsubscribe
 * is a deliverability liability). "Revocation" is by preference state — the token
 * always means "turn this category off"; re-enabling the pref on
 * /settings/notifications is what resumes the mail.
 */

// Single source of truth: the union is DERIVED from this array, so adding a
// category here updates the union, isCategory's runtime allow-list, and the
// route's exhaustive Record mappings together — a new category can never be
// minted by signUnsubscribeToken but then rejected by verify.
//
// One entry per stream that actually sends mail. A 'notifications' catch-all
// used to sit here and no sender ever minted it, so no such link could exist in
// anyone's inbox; it only widened what a forged token would silence. The one
// preference it uniquely covered, notify_review_queue, drives the in-app bell
// rather than email and so needs no unsubscribe path at all.
const CATEGORIES = ['low_stock', 'camera_offline', 'daily_summary'] as const;
export type UnsubscribeCategory = (typeof CATEGORIES)[number];

function isCategory(c: unknown): c is UnsubscribeCategory {
  return typeof c === 'string' && (CATEGORIES as readonly string[]).includes(c);
}

export interface UnsubscribePayload {
  orgId: string;
  userId?: string;
  category: UnsubscribeCategory;
}

/**
 * HMAC secret. Prefers a dedicated `UNSUBSCRIBE_TOKEN_SECRET`; falls back to
 * `CRON_SECRET` so one-click works on deployments that only set the cron secret
 * (both are inbound service secrets of the same trust level). In PRODUCTION a
 * real secret is required — without one we throw rather than sign/verify with a
 * public source literal, which would make tokens forgeable (any caller who knows
 * an orgId could opt that org out of mail via the public /api/unsubscribe route).
 * The dev-only literal is used ONLY outside production so local runs still work.
 */
function secret(): string {
  const env = getEnv();
  const real = env.UNSUBSCRIBE_TOKEN_SECRET ?? env.CRON_SECRET;
  if (real) return real;
  if (env.NODE_ENV === 'production') {
    throw new Error('UNSUBSCRIBE_TOKEN_SECRET or CRON_SECRET must be set in production');
  }
  return 'dev-unsubscribe-secret-do-not-use-in-prod';
}

function sign(bodyB64: string): string {
  return createHmac('sha256', secret()).update(bodyB64).digest('base64url');
}

export function signUnsubscribeToken(payload: UnsubscribePayload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function verifyUnsubscribeToken(
  token: string | undefined | null,
): UnsubscribePayload | null {
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot < 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = sign(body);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  // Length guard first — timingSafeEqual throws on a length mismatch.
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as UnsubscribePayload;
    if (!p.orgId || typeof p.orgId !== 'string' || !isCategory(p.category)) return null;
    return {
      orgId: p.orgId,
      category: p.category,
      ...(typeof p.userId === 'string' && p.userId ? { userId: p.userId } : {}),
    };
  } catch {
    return null;
  }
}
