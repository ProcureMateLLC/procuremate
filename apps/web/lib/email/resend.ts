import { Resend } from 'resend';
import { getEnv } from '@/lib/env';
import { logger } from '@/lib/logger';
import { signUnsubscribeToken, type UnsubscribeCategory } from '@/lib/email/unsubscribe-token';
import { loadSuppressed, partitionSuppressed } from '@/lib/email/suppression';

let _client: Resend | null = null;

function getResend(): Resend | null {
  if (!process.env.RESEND_API_KEY) return null;
  _client ??= new Resend(process.env.RESEND_API_KEY);
  return _client;
}

const DEFAULT_FROM = 'ProcureMate <support@procuremateai.com>';

export function resolveFromEmail(configured = process.env.RESEND_FROM_EMAIL): string {
  const value = configured?.trim();
  if (!value) return DEFAULT_FROM;
  // Production historically pinned the old noreply address in Vercel, which
  // would otherwise override the safer new default forever. Preserve custom
  // senders, but retire ProcureMate's known dead-end sender explicitly.
  const normalized = value.toLowerCase();
  if (
    normalized === 'noreply@procuremateai.com' ||
    normalized.includes('<noreply@procuremateai.com>')
  ) {
    return DEFAULT_FROM;
  }
  return value;
}

const FROM = resolveFromEmail();
const REPLY_TO =
  process.env.RESEND_REPLY_TO_EMAIL ?? 'ProcureMate Support <support@procuremateai.com>';

/**
 * Recipient identity for a per-recipient one-click unsubscribe link. Supplied by
 * recurring/notification callers (the notifications cron); absent on transactional
 * mail, which keeps the plain settings-page opt-out.
 */
export interface UnsubscribeTarget {
  orgId?: string;
  userId?: string;
  category: UnsubscribeCategory;
}

/**
 * List-Unsubscribe header(s) for a message.
 *
 * When the caller identifies the recipient org (`unsub`), recurring/notification
 * mail gets a signed one-click token per RFC 8058: `List-Unsubscribe` points at
 * the public /api/unsubscribe route and `List-Unsubscribe-Post` opts the message
 * into one-click (Gmail/Apple Mail render a native "Unsubscribe" affordance).
 * Transactional/security mail deliberately gets no unsubscribe header: password,
 * invite, and billing-state messages are account operations, not subscriptions.
 */
export function unsubscribeHeaders(
  appUrl: string | undefined,
  unsub: UnsubscribeTarget | undefined,
): Record<string, string> | undefined {
  if (!appUrl || !unsub?.orgId) return undefined;
  const token = signUnsubscribeToken({
    orgId: unsub.orgId,
    category: unsub.category,
    ...(unsub.userId ? { userId: unsub.userId } : {}),
  });
  const url = `${appUrl}/api/unsubscribe?token=${encodeURIComponent(token)}`;
  return {
    'List-Unsubscribe': `<${url}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

export async function sendEmail(opts: {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  /**
   * Recipient identity for recurring/notification mail. When set (and an org id
   * is present), the message carries an RFC 8058 one-click List-Unsubscribe that
   * flips the matching per-org notify pref off. Leave unset for transactional /
   * critical mail (security, invites) — those keep the settings-page opt-out.
   */
  unsubscribe?: UnsubscribeTarget;
  /** Deterministic business-event key used by Resend to make retries exactly once. */
  idempotencyKey?: string;
}): Promise<{
  ok: boolean;
  id?: string;
  error?: string;
  /**
   * Every recipient was on the suppression list. PERMANENT — retrying achieves
   * nothing, unlike a Resend outage. Callers that retry on failure must check
   * this, or they will retry a hard bounce forever.
   */
  suppressed?: boolean;
  /**
   * How many addresses were actually mailed, after suppression. Callers report
   * reach from this rather than from the length of the list they asked for —
   * the two differ whenever one recipient is suppressed.
   */
  delivered: number;
}> {
  const resend = getResend();
  if (!resend) return { ok: false, error: 'RESEND_API_KEY not configured', delivered: 0 };

  // Hard bounces and spam complaints are dropped HERE, so every sender honours
  // them. The daily digest and the camera-offline sweep each had their own copy
  // of this check and the other senders — billing notices, team invites, the
  // invoice issue report, onboarding welcome — had none, so they kept mailing
  // addresses that had already bounced or complained. Fails open; see
  // loadSuppressed.
  const recipients = Array.isArray(opts.to) ? opts.to : [opts.to];
  const { deliverable, blocked } = partitionSuppressed(
    recipients,
    await loadSuppressed(recipients),
  );
  if (blocked.length > 0) {
    logger.warn('email suppressed for one or more recipients', {
      blocked: blocked.length,
      subject: opts.subject,
    });
  }
  if (deliverable.length === 0) {
    // Reported as a failure, not a quiet success: if an org's only owner has
    // hard-bounced, that org now receives nothing and somebody needs to know.
    return {
      ok: false,
      suppressed: true,
      error: 'all recipients are suppressed',
      delivered: 0,
    };
  }

  const appUrl = getEnv().NEXT_PUBLIC_APP_URL;
  let headers: Record<string, string> | undefined;
  try {
    headers = unsubscribeHeaders(appUrl, opts.unsubscribe);
  } catch (e) {
    // Degrade to sending WITHOUT the one-click header rather than dropping the
    // message — a missing List-Unsubscribe is a deliverability nit; a lost
    // notification is a lost alert. (Token minting throws if no prod secret.)
    logger.warn('unsubscribe header build failed; sending without it', {
      error: e instanceof Error ? e.message : String(e),
    });
  }
  const { data, error } = await resend.emails.send(
    {
      from: FROM,
      replyTo: REPLY_TO,
      to: deliverable,
      subject: opts.subject,
      html: opts.html,
      text: opts.text,
      ...(headers ? { headers } : {}),
    },
    opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : undefined,
  );
  if (error) return { ok: false, error: error.message, delivered: 0 };
  return { ok: true, id: data?.id, delivered: deliverable.length };
}
