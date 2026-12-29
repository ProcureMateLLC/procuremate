import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { getStripe } from '@/lib/stripe/client';
import { sendEmail } from '@/lib/email/resend';
import type { Email } from '@/lib/email/types';
import { getEnv } from '@/lib/env';
import { logger } from '@/lib/logger';
import { withTransientRetry } from '@/lib/supabase/transient-retry';

export interface BillingRecipient {
  organizationId: string;
  organizationName: string;
  email: string;
  appUrl: string;
}

/**
 * Exactly one of these identifies the org to notify: an organization id
 * (subscription events) or a Stripe customer id (invoice events). A discriminated
 * union so "neither" and "both" are unrepresentable.
 */
export type BillingLookup = { organizationId: string } | { customerId: string };

/**
 * Why a lookup produced no recipient — and crucially, whether trying again could
 * ever help.
 *
 * This used to be a bare `null` covering six causes at once, and the annual
 * reminder cron read all six as "transient, retry tomorrow". For a customer that
 * can NEVER resolve — a deleted Stripe customer, an org row that no longer
 * exists — that meant never stamping, so the subscriber stayed past the 12-month
 * line and fired a Sentry issue every single day, forever, drowning the real
 * "this job has been broken for a month" signal the alarm exists to raise.
 */
interface OrgBillingRow {
  id: string;
  name: string | null;
  stripe_customer_id: string | null;
}

export type RecipientLookup =
  | { kind: 'ok'; recipient: BillingRecipient }
  /** PERMANENT. Retrying changes nothing; a human has to make contact. */
  | { kind: 'no_contact'; reason: string }
  /** TRANSIENT or fixable — a DB blip, a Stripe outage, missing config. Retry. */
  | { kind: 'lookup_failed'; reason: string };

/**
 * Resolve the org name + owner email for a billing notification, from either an
 * organization id (subscription events) or a Stripe customer id (invoice events).
 *
 * The owner email comes from the Stripe customer we created at signup (its `email`
 * was set to the owner's address) — this keeps billing email decoupled from the
 * membership schema.
 */
export async function resolveBillingRecipient(
  sb: SupabaseClient<Database>,
  opts: BillingLookup,
): Promise<RecipientLookup> {
  const appUrl = getEnv().NEXT_PUBLIC_APP_URL;
  // Config, not customer data: this fails for EVERY subscriber at once, so it
  // must stay retryable. Stamping these would skip a year of reminders across
  // the whole book on one bad deploy.
  if (!appUrl) return { kind: 'lookup_failed', reason: 'NEXT_PUBLIC_APP_URL not set' };
  if (!process.env.STRIPE_SECRET_KEY) {
    return { kind: 'lookup_failed', reason: 'STRIPE_SECRET_KEY not set' };
  }

  const byOrg = 'organizationId' in opts;
  const column = byOrg ? 'id' : 'stripe_customer_id';
  const value = byOrg ? opts.organizationId : opts.customerId;

  // `error` was previously discarded, so a transient PostgREST fault returned
  // `data: null` and was indistinguishable from "no such org" — a DB blip
  // silently cancelled a payment-failed notice.
  // The generic is explicit because `maybeSingle()`'s own response is already a
  // union, and inferring T from it collapses the success arm to `never`.
  const { data: org, error } = await withTransientRetry<OrgBillingRow | null>(() =>
    sb.from('organizations').select('id, name, stripe_customer_id').eq(column, value).maybeSingle(),
  );
  if (error) {
    return { kind: 'lookup_failed', reason: `organizations read failed — ${error.message}` };
  }
  if (!org) return { kind: 'no_contact', reason: 'no organization row for this billing identity' };

  const customerId = byOrg ? org.stripe_customer_id : opts.customerId;
  if (!customerId) return { kind: 'no_contact', reason: 'organization has no stripe_customer_id' };

  let email: string | null = null;
  try {
    const cust = await getStripe().customers.retrieve(customerId);
    // retrieve() returns Customer | DeletedCustomer; only the live one has an email.
    if ('deleted' in cust && cust.deleted) {
      return { kind: 'no_contact', reason: 'Stripe customer is deleted' };
    }
    email = 'email' in cust ? cust.email : null;
  } catch (err) {
    return {
      kind: 'lookup_failed',
      reason: `Stripe customer retrieve failed — ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!email) return { kind: 'no_contact', reason: 'Stripe customer has no email address' };

  return {
    kind: 'ok',
    recipient: {
      organizationId: org.id,
      organizationName: org.name ?? 'your organization',
      email,
      appUrl,
    },
  };
}

/**
 * Send a billing email built from the resolved recipient. Fire-and-forget: never
 * throws, no-ops when the recipient can't be resolved or Resend isn't configured.
 */
export async function sendBillingEmail(
  sb: SupabaseClient<Database>,
  opts: BillingLookup,
  build: (r: BillingRecipient) => Email,
): Promise<void> {
  try {
    const lookup = await resolveBillingRecipient(sb, opts);
    if (lookup.kind !== 'ok') {
      // Previously a bare `return` — so a DB fault or a Stripe outage cancelled a
      // payment-failed or dispute notice with no log line anywhere. Say which
      // kind it was: one needs fixing, the other needs a human to make contact.
      logger[lookup.kind === 'lookup_failed' ? 'error' : 'warn'](
        'billing email not sent — no recipient',
        { kind: lookup.kind, reason: lookup.reason },
      );
      return;
    }
    const r = lookup.recipient;
    const email = build(r);
    const res = await sendEmail({
      to: r.email,
      subject: email.subject,
      html: email.html,
      text: email.text,
    });
    // Best-effort, but a genuine send failure on a billing email is worth surfacing.
    if (!res.ok) {
      logger.warn('billing email send failed', { subject: email.subject, error: res.error });
    }
  } catch (err) {
    // Billing notifications are best-effort; a failed send must never fail the webhook.
    logger.warn('billing email threw', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
