import { type NextRequest } from 'next/server';
import type Stripe from 'stripe';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { ok } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { getStripe } from '@/lib/stripe/client';
import { resolveBillingRecipient } from '@/lib/billing/notify';
import {
  isAnnualReminderDue,
  isAnnualReminderOverdue,
  type ReminderClock,
} from '@/lib/billing/renewal-reminder';
import { sendEmail } from '@/lib/email/resend';
import { billingAnnualRenewalReminderEmail } from '@/lib/email/templates';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

/**
 * POST /api/cron/auto-renewal-reminder — daily.
 *
 * Sends the annual auto-renewal reminder the published Auto Renewal Disclosure
 * commits us to: at least once every 12 months, for as long as the subscription
 * continues, restating the fee, the billing frequency, and how to cancel
 * (PM-395). Runs daily and sends to whoever has crossed the ~11-month mark, so
 * the promise survives a run failing.
 *
 * WHERE THE STATE LIVES. "Last reminded" is a property of the SUBSCRIPTION, so
 * it is kept in Stripe subscription metadata rather than a column on
 * `organizations`. Stripe is already the system of record for what is charged
 * and when; putting the reminder clock beside it means the two cannot drift, an
 * org that resubscribes gets a correctly-reset clock for free, and this needed
 * no schema change.
 *
 * The stamp is written ONLY after the email actually sends. Stamping first would
 * turn one Resend outage into a silently-skipped year — the exact compliance
 * failure this job exists to prevent.
 *
 * Gated by CRON_SECRET. Schedule registered in vercel.json.
 */
export async function POST(req: NextRequest) {
  // Every sibling cron bounds unauthenticated probe volume before the secret
  // comparison; this route is also exported as GET, so a plain browser request
  // would otherwise walk every active Stripe subscription.
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-auto-renewal-reminder:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  return withCronMonitor('auto-renewal-reminder', async () => {
    if (!process.env.STRIPE_SECRET_KEY) return ok({ skipped: 'stripe not configured' });

    const stripe = getStripe();
    const sb = createServiceRoleClient();
    const now = new Date();

    const tally: Record<ReminderOutcome, number> = {
      skipped: 0,
      sent: 0,
      unreachable: 0,
      failed: 0,
    };
    let considered = 0;
    let overdue = 0;

    // `active` only: a trialing customer is inside the trial-email sequence and
    // has not been charged, and a canceled one is owed nothing. Auto-pagination —
    // the reminder must not silently stop at the first 100 subscribers.
    for await (const sub of stripe.subscriptions.list({ status: 'active', limit: 100 })) {
      considered += 1;
      // One bad subscriber must not end the run. Without this a throw here — a
      // Stripe 429 mid-pagination, one malformed record — aborts the whole sweep,
      // and since nothing downstream is stamped, every REMAINING subscriber is
      // skipped for the day. A deterministic fault would repeat that every day.
      try {
        const { outcome, wasOverdue } = await remindSubscriber(stripe, sb, sub, now);
        tally[outcome] += 1;
        if (wasOverdue) overdue += 1;
      } catch (err) {
        tally.failed += 1;
        // Pass the error itself, not `.message` — `serializeError` in lib/logger
        // keeps name/stack/cause, and a bare one-line string from a TypeError
        // gives no location to fix.
        logger.error('auto-renewal-reminder: subscriber threw; continuing with the rest', {
          subscriptionId: sub.id,
          error: err,
        });
        // A TypeError/RangeError/ReferenceError is never a delivery failure — it
        // is our bug, it will recur identically every run, and it is invisible
        // among ordinary Stripe/Resend flakiness unless it is called out.
        if (
          err instanceof TypeError ||
          err instanceof RangeError ||
          err instanceof ReferenceError
        ) {
          logger.alert('auto-renewal-reminder: crashed on a subscriber — this is a code defect', {
            subscriptionId: sub.id,
            error: err,
          });
        }
      }
    }

    // A run where NOTHING could be sent is not a healthy run, but every signal
    // said it was: 200 from here and an "ok" check-in from withCronMonitor. The
    // body distinguished it and nothing reads the body.
    if (considered > 0 && tally.sent === 0 && tally.failed > 0) {
      logger.alert('auto-renewal-reminder: no reminder could be sent this run', {
        considered,
        failed: tally.failed,
        unreachable: tally.unreachable,
      });
    }

    return ok({ considered, ...tally, overdue });
  });
}

type ReminderOutcome = 'skipped' | 'sent' | 'unreachable' | 'failed';

/**
 * One subscriber. Separated out so the loop above can contain a failure to the
 * single subscriber that caused it.
 *
 * `unreachable` is distinct from `failed` on purpose. A hard-bounced or
 * spam-complained billing address is a PERMANENT condition: retrying it daily
 * accomplishes nothing, and — because an unstamped subscriber keeps crossing the
 * overdue line — it would fire the 12-month compliance alarm every day forever,
 * drowning the real "this job has been broken for a month" signal it exists to
 * raise. So we stamp it (we did everything we can send-side) and report it once,
 * loudly, as a customer who needs contacting another way.
 */
async function remindSubscriber(
  stripe: Stripe,
  sb: ReturnType<typeof createServiceRoleClient>,
  sub: Stripe.Subscription,
  now: Date,
): Promise<{ outcome: ReminderOutcome; wasOverdue: boolean }> {
  const clock: ReminderClock = {
    now,
    subscriptionStartedAt: new Date(sub.start_date * 1000),
    lastRemindedAt: parseStamp(sub.metadata?.auto_renewal_reminder_sent_at),
  };
  if (!isAnnualReminderDue(clock)) return { outcome: 'skipped', wasOverdue: false };

  const wasOverdue = isAnnualReminderOverdue(clock);
  if (wasOverdue) {
    // Past the 12-month promise means this job has been failing for a month.
    // That is a compliance breach, not a missed email — say so loudly.
    logger.alert('auto-renewal-reminder: subscriber is past the 12-month reminder promise', {
      subscriptionId: sub.id,
      lastRemindedAt: sub.metadata?.auto_renewal_reminder_sent_at ?? null,
    });
  }

  const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer.id;
  const lookup = await resolveBillingRecipient(sb, { customerId });

  // A lookup that can never succeed is the same situation as a hard-bounced
  // address, and gets the same treatment: alert once, then stamp. Reading it as
  // `failed` left the subscriber unstamped, permanently past the overdue line,
  // re-firing the compliance alarm every day forever.
  if (lookup.kind === 'no_contact') {
    logger.alert('auto-renewal-reminder: billing contact cannot be resolved — reminder owed', {
      subscriptionId: sub.id,
      customerId,
      reason: lookup.reason,
    });
    return { outcome: await stamp(stripe, sub, now, 'unreachable'), wasOverdue };
  }
  if (lookup.kind === 'lookup_failed') {
    // Retryable, so deliberately NOT stamped.
    logger.error('auto-renewal-reminder: could not resolve a recipient; will retry next run', {
      subscriptionId: sub.id,
      customerId,
      reason: lookup.reason,
    });
    return { outcome: 'failed', wasOverdue };
  }
  const recipient = lookup.recipient;

  const email = billingAnnualRenewalReminderEmail({
    organizationName: recipient.organizationName,
    nextChargeDate: formatNextCharge(sub),
    appUrl: recipient.appUrl,
  });
  const result = await sendEmail({
    to: recipient.email,
    subject: email.subject,
    html: email.html,
    text: email.text,
  });

  if (!result.ok && !result.suppressed) {
    // Transient — Resend down, no API key. Deliberately NOT stamped, so
    // tomorrow's run retries rather than waiting another year.
    logger.error('auto-renewal-reminder: send failed; will retry on the next run', {
      subscriptionId: sub.id,
      reason: result.error,
    });
    return { outcome: 'failed', wasOverdue };
  }

  if (!result.ok && result.suppressed) {
    logger.alert('auto-renewal-reminder: billing contact is undeliverable — reminder owed', {
      subscriptionId: sub.id,
      customerId,
    });
  }

  return {
    outcome: await stamp(stripe, sub, now, result.suppressed ? 'unreachable' : 'sent'),
    wasOverdue,
  };
}

/**
 * Record that this subscriber's yearly clock has been serviced, and report what
 * the outcome actually was.
 *
 * Returns `failed` if the stamp could not be written, because an unstamped
 * subscriber is due again tomorrow — the caller must not claim success for a
 * cycle it cannot prove it closed.
 */
async function stamp(
  stripe: Stripe,
  sub: Stripe.Subscription,
  now: Date,
  outcome: Extract<ReminderOutcome, 'sent' | 'unreachable'>,
): Promise<ReminderOutcome> {
  try {
    await stripe.subscriptions.update(sub.id, {
      // Spread rather than replace. Stripe merges metadata by default, so this
      // is belt-and-braces about preserving organization_id and the consent
      // stamp rather than a fix for a clobber that would otherwise happen.
      metadata: { ...sub.metadata, auto_renewal_reminder_sent_at: now.toISOString() },
    });
    return outcome;
  } catch (err) {
    // The customer HAS been reminded; we just failed to record it. A transient
    // failure costs one duplicate tomorrow. A STRUCTURAL one (a restricted key
    // without subscriptions:write, metadata limits) would re-mail every
    // subscriber daily forever, so this is an error, not a warning.
    logger.error('auto-renewal-reminder: sent but could not record the stamp', {
      subscriptionId: sub.id,
      error: err,
    });
    return 'failed';
  }
}

/**
 * A malformed stamp must read as "never reminded", not as "reminded at NaN".
 *
 * A FUTURE stamp is treated the same way. A clock-skewed or bad write would
 * otherwise make `daysSinceLastReminder` negative — never due, never overdue —
 * so the customer is silently never reminded again and the alarm built to catch
 * that never fires either.
 */
function parseStamp(raw: string | undefined): Date | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (Number.isNaN(ms) || ms > Date.now()) return null;
  return new Date(ms);
}

/**
 * The next billing date, when Stripe gives us one. The period now lives on the
 * subscription ITEM (it moved off the subscription in a recent API version), so
 * read it from the first item and treat its absence as "just say monthly".
 */
function formatNextCharge(sub: Stripe.Subscription): string | null {
  const periodEnd = sub.items.data[0]?.current_period_end;
  if (!periodEnd) {
    // It moved once already. If it moves again every subscriber quietly loses
    // the concrete date from a legally-required notice, so make that visible.
    logger.warn('auto-renewal-reminder: no current_period_end on the subscription item', {
      subscriptionId: sub.id,
    });
    return null;
  }
  return new Date(periodEnd * 1000).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

// Vercel Cron invokes scheduled paths with GET.
export { POST as GET };
