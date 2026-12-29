import { emailFooter } from '@/lib/email/footer';
import { emailButton, emailCallout, emailShell, escapeHtml as escape } from '@/lib/email/shell';
import { autoRenewalDisclosure, type DisclosureSelection } from '@/lib/billing/disclosure';
import type { Email } from '@/lib/email/types';

function billingShell(appUrl: string, title: string, preview: string, bodyHtml: string): string {
  return emailShell({ appUrl, title, preview, eyebrow: 'Account update', bodyHtml });
}

/**
 * The live low-stock email: sent when a product goes short (the reorder engine
 * says to buy it), at most once a day per product. `headline` is the notice's own
 * sentence ("Listerine is running low in Main building"); the button is the same
 * link the person's bell row opens: the cart for those who can use Restock, the
 * item otherwise.
 */
export function lowStockEmail(opts: {
  organizationName: string;
  headline: string;
  items: {
    name: string;
    buildingNames: string[];
    on_hand: number;
    target: number;
    buy: number;
  }[];
  /** Absolute URL of this person's next step. */
  actionUrl: string;
  actionLabel: string;
  appUrl: string;
}): { subject: string; html: string; text: string } {
  const where = (names: readonly string[]) => (names.length > 0 ? names.join(', ') : '—');
  const rows = opts.items
    .map(
      (i) => `<tr>
        <td style="padding:6px 12px">${escape(i.name)}</td>
        <td style="padding:6px 12px">${escape(where(i.buildingNames))}</td>
        <td style="padding:6px 12px;text-align:right">${i.on_hand}</td>
        <td style="padding:6px 12px;text-align:right">${i.target}</td>
        <td style="padding:6px 12px;text-align:right">${i.buy}</td>
      </tr>`,
    )
    .join('');

  const footer = emailFooter(opts.appUrl, 'notification');
  return {
    subject: `${opts.headline} · ${opts.organizationName}`,
    html: emailShell({
      appUrl: opts.appUrl,
      title: opts.headline,
      preview: `Below target, and other rooms don't have enough spare to cover it. ${opts.actionLabel}.`,
      eyebrow: opts.organizationName,
      footerKind: 'notification',
      bodyHtml: `<p style="margin:0 0 18px;color:#425064">These are below their target, and other rooms in the building don't have enough spare to cover it. Buying is the next step.</p>
      <table width="100%" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:separate;border-spacing:0;border:1px solid #dfe7ea;border-radius:10px;overflow:hidden">
        <thead style="background:#f3f7f8"><tr>
          <th scope="col" style="padding:11px 12px;text-align:left;color:#425064;font-size:12px;line-height:17px">Item</th>
          <th scope="col" style="padding:11px 12px;text-align:left;color:#425064;font-size:12px;line-height:17px">Building</th>
          <th scope="col" style="padding:11px 12px;text-align:right;color:#425064;font-size:12px;line-height:17px">On hand</th>
          <th scope="col" style="padding:11px 12px;text-align:right;color:#425064;font-size:12px;line-height:17px">Target</th>
          <th scope="col" style="padding:11px 12px;text-align:right;color:#425064;font-size:12px;line-height:17px">To buy</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${emailButton(opts.actionUrl, opts.actionLabel)}
      <p style="margin:0;color:#687381;font-size:13px;line-height:20px">ProcureMate checks whether stock can be moved from another room before recommending a purchase.</p>`,
    }),
    text:
      `${opts.headline} (${opts.organizationName})\n\n` +
      opts.items
        .map(
          (i) =>
            `- ${i.name} (${where(i.buildingNames)}): ${i.on_hand} on hand, target ${i.target}, buy ${i.buy}`,
        )
        .join('\n') +
      `\n\n${opts.actionLabel}: ${opts.actionUrl}` +
      footer.text,
  };
}

export function cameraOfflineEmail(opts: {
  organizationName: string;
  cameraLabel: string;
  lastSeen: string;
  appUrl: string;
}): { subject: string; html: string; text: string } {
  const footer = emailFooter(opts.appUrl, 'notification');
  const lastSeen = formatEmailTimestamp(opts.lastSeen);
  return {
    subject: `Camera needs attention at ${opts.organizationName}`,
    html: emailShell({
      appUrl: opts.appUrl,
      title: 'Camera connection lost',
      preview: `${opts.cameraLabel} stopped reporting. Inventory tracking is paused.`,
      eyebrow: opts.organizationName,
      footerKind: 'notification',
      bodyHtml: `<p style="margin:0 0 18px;color:#425064">ProcureMate stopped receiving updates from <strong style="color:#222">${escape(opts.cameraLabel)}</strong>. Inventory tracking is paused until the connection returns.</p>
      ${emailCallout(`<strong>Last reported:</strong> ${escape(lastSeen)}`, 'warning')}
      ${emailButton(`${opts.appUrl}/camera`, 'Check camera connection')}
      <p style="margin:0;color:#687381;font-size:13px;line-height:20px">You’ll get one alert for this outage. ProcureMate won’t keep emailing while the same connection remains down.</p>`,
    }),
    text:
      `Camera connection lost at ${opts.organizationName}\n\n${opts.cameraLabel} stopped reporting. ` +
      `Inventory tracking is paused until the connection returns.\n\nLast reported: ${lastSeen}` +
      `\n\nCheck camera connection: ${opts.appUrl}/camera\n\nYou’ll receive one alert for this outage.` +
      footer.text,
  };
}

export function dailySummaryEmail(opts: {
  organizationName: string;
  date: string;
  totals: {
    eventsToday: number;
    pendingReview: number;
    lowStockCount: number;
    offlineCameras: number;
    /** Stock requests still waiting on somebody — a person is blocked. */
    requestsWaiting: number;
    /** What the camera did today; the line is left out when it did nothing. */
    camera?: { updatedCounts: number; addedProducts: number; needLook: number };
  };
  topInflows: { name: string; quantity: number; source: string }[];
  topOutflows: { name: string; quantity: number; source: string }[];
  appUrl: string;
}): { subject: string; html: string; text: string } {
  const inflowsRows = opts.topInflows
    .map(
      (i) => `<tr>
        <td style="padding:4px 8px">${escape(i.name)}</td>
        <td style="padding:4px 8px;text-align:right">+${i.quantity}</td>
        <td style="padding:4px 8px;color:#666">${escape(i.source)}</td>
      </tr>`,
    )
    .join('');
  const outflowsRows = opts.topOutflows
    .map(
      (i) => `<tr>
        <td style="padding:4px 8px">${escape(i.name)}</td>
        <td style="padding:4px 8px;text-align:right">-${i.quantity}</td>
        <td style="padding:4px 8px;color:#666">${escape(i.source)}</td>
      </tr>`,
    )
    .join('');

  const summaryStats =
    `Events today: ${opts.totals.eventsToday} · ` +
    `Pending review: ${opts.totals.pendingReview} · ` +
    `Low stock: ${opts.totals.lowStockCount} · ` +
    `Offline cameras: ${opts.totals.offlineCameras} · ` +
    `Requests waiting: ${opts.totals.requestsWaiting}`;

  // A waiting request means a person is blocked, so it gets its own line with
  // somewhere to go — the glance line alone states a problem and offers no move.
  const waitingLine =
    opts.totals.requestsWaiting > 0
      ? `<p style="margin:12px 0"><strong>${opts.totals.requestsWaiting} request(s)</strong> are
         waiting on someone. <a href="${opts.appUrl}/requests">Open requests →</a></p>`
      : '';

  const cameraSentence = cameraDigestLine(opts.totals.camera);
  const cameraLine = cameraSentence
    ? `<p style="margin:12px 0">${escape(cameraSentence)}${
        opts.totals.camera && opts.totals.camera.needLook > 0
          ? ` <a href="${opts.appUrl}/inventory/review">Review changes →</a>`
          : ''
      }</p>`
    : '';

  const footer = emailFooter(opts.appUrl, 'notification');
  return {
    subject: `${opts.organizationName} daily summary — ${opts.date}`,
    html: emailShell({
      appUrl: opts.appUrl,
      title: 'Your daily operations summary',
      preview: summaryStats,
      eyebrow: `${opts.organizationName} · ${opts.date}`,
      footerKind: 'notification',
      bodyHtml: `${emailCallout(`<strong>Today at a glance</strong><br />${escape(summaryStats)}`)}
      ${cameraLine}
      ${waitingLine}

      <h2 style="margin:26px 0 10px;color:#061a45;font-size:18px;line-height:24px">Top inflows</h2>
      ${
        opts.topInflows.length
          ? `<table style="border-collapse:collapse;width:100%"><tbody>${inflowsRows}</tbody></table>`
          : '<p style="color:#666">No inflows recorded.</p>'
      }

      <h2 style="margin:26px 0 10px;color:#061a45;font-size:18px;line-height:24px">Top outflows</h2>
      ${
        opts.topOutflows.length
          ? `<table style="border-collapse:collapse;width:100%"><tbody>${outflowsRows}</tbody></table>`
          : '<p style="color:#666">No outflows recorded.</p>'
      }
      ${emailButton(`${opts.appUrl}/dashboard`, 'Open operations dashboard')}`,
    }),
    text:
      `${opts.organizationName} — Daily summary (${opts.date})\n\n` +
      summaryStats +
      (cameraSentence ? `\n${cameraSentence}` : '') +
      `\n\nTop inflows:\n` +
      opts.topInflows.map((i) => `+${i.quantity} ${i.name} (${i.source})`).join('\n') +
      `\n\nTop outflows:\n` +
      opts.topOutflows.map((i) => `-${i.quantity} ${i.name} (${i.source})`).join('\n') +
      `\n\n${opts.appUrl}/dashboard` +
      footer.text,
  };
}

/**
 * "Camera updated 4 counts, added 1 product; 2 need a look", or null on a day the
 * camera did nothing and nothing waits. Plain words: a count it changed, a product a
 * person added from its reading, and the cards still waiting in Review changes.
 */
export function cameraDigestLine(
  camera: { updatedCounts: number; addedProducts: number; needLook: number } | undefined,
): string | null {
  if (!camera) return null;
  const { updatedCounts, addedProducts, needLook } = camera;
  if (updatedCounts + addedProducts + needLook === 0) return null;
  const counts = `${updatedCounts} ${updatedCounts === 1 ? 'count' : 'counts'}`;
  const products = `${addedProducts} ${addedProducts === 1 ? 'product' : 'products'}`;
  return `Camera updated ${counts}, added ${products}; ${needLook} ${needLook === 1 ? 'needs' : 'need'} a look`;
}

export function inviteEmail(opts: {
  organizationName: string;
  inviterName: string | null;
  acceptUrl: string;
  appUrl: string;
}): { subject: string; html: string; text: string } {
  const who = opts.inviterName
    ? `${escape(opts.inviterName)} invited you`
    : 'You have been invited';
  return {
    subject: `You're invited to ${opts.organizationName} on ProcureMate`,
    html: emailShell({
      appUrl: opts.appUrl,
      title: `Join ${opts.organizationName}`,
      preview: `${who} to join their ProcureMate workspace.`,
      eyebrow: 'Workspace invitation',
      bodyHtml: `<p style="margin:0 0 8px;color:#425064">${who} to join <strong style="color:#222">${escape(opts.organizationName)}</strong> on ProcureMate.</p>
      ${emailButton(opts.acceptUrl, 'Accept invitation')}
      ${emailCallout('This invitation expires in 7 days and can be used once.', 'neutral')}
      <p style="margin:0;color:#687381;font-size:13px;line-height:20px">If you weren’t expecting this invitation, you can safely ignore this email.</p>`,
    }),
    text:
      `${who} to join ${opts.organizationName} on ProcureMate.\n\n` +
      `Accept your invitation: ${opts.acceptUrl}\n\n` +
      `This invitation expires in 7 days and can be used once.`,
  };
}

function formatEmailTimestamp(value: string): string {
  if (value === 'never' || value === 'not reporting') return value;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
    timeZoneName: 'short',
  }).format(date);
}

// ─────────────────────────────────────────────────────────────────────────────
// Billing lifecycle emails
//
// One template per billing event. Amounts come from lib/billing/pricing and the
// auto-renewal disclosure from lib/billing/disclosure, so every surface agrees.
// Receipts, card-expiring notices, and the dunning cadence are handled natively
// by Stripe (Dashboard toggles) and intentionally have no template here.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How to cancel, as literal steps.
 *
 * The published Auto Renewal Disclosure promises "step by step cancellation
 * instructions" in a retainable form — so they must be IN the email, not behind
 * a link to a page that could move. Defined once and restated by every email
 * that makes the promise (card-added, annual reminder), because two sets of
 * instructions is how one of them silently goes stale after a UI change.
 */
const CANCELLATION_STEPS = [
  'Sign in to ProcureMate.',
  'Open Settings, then the Billing tab.',
  'Click “Manage subscription” to open your secure billing portal.',
  'Choose “Cancel plan” and confirm.',
];

function cancellationStepsHtml(appUrl: string): string {
  const items = CANCELLATION_STEPS.map((step) => `<li>${escape(step)}</li>`).join('');
  return `<h2 style="margin:24px 0 8px;color:#061a45;font-size:17px;line-height:23px">How to cancel</h2>
    <ol style="margin:0;padding-left:20px;font-size:13.5px;line-height:1.7;color:#374151">${items}</ol>
    <p style="margin-top:8px;font-size:13px;color:#6b7280">Cancelling stops all future charges and
    you keep access through the end of the month you have already paid for. Prefer we do it? Email
    <a href="mailto:support@procuremateai.com">support@procuremateai.com</a> and we will cancel for
    you. You can also go straight to <a href="${appUrl}/settings">your billing settings</a>.</p>`;
}

function cancellationStepsText(appUrl: string): string {
  return (
    `\n\nHow to cancel\n` +
    CANCELLATION_STEPS.map((step, i) => `${i + 1}. ${step}`).join('\n') +
    `\n\nCancelling stops all future charges and you keep access through the end of the month you ` +
    `have already paid for. Prefer we do it? Email support@procuremateai.com and we will cancel ` +
    `for you. Billing settings: ${appUrl}/settings`
  );
}

/** Org just created — free trial started, no card needed. */
export function billingTrialWelcomeEmail(opts: {
  organizationName: string;
  trialEndDate: string;
  billing?: DisclosureSelection;
  appUrl: string;
}): Email {
  const settings = `${opts.appUrl}/settings`;
  const disclosure = autoRenewalDisclosure(
    { kind: 'first_charge', date: opts.trialEndDate },
    opts.billing ?? null,
  );
  return {
    subject: `Welcome to ProcureMate — your first month is on us`,
    html: billingShell(
      opts.appUrl,
      'Welcome to ProcureMate',
      `${opts.organizationName} is ready. Your first month is free.`,
      `<p><strong>${escape(opts.organizationName)}</strong> is all set. Your first month is
      <strong>free</strong> — no credit card required to get started.</p>
      <p>Your free trial runs until <strong>${escape(opts.trialEndDate)}</strong>. Add a card
      before then to keep things running; we'll remind you a few days ahead.</p>
      ${emailButton(`${opts.appUrl}/dashboard`, 'Open your dashboard')}
      <p style="color:#666;font-size:13px">${escape(disclosure)} Manage your chosen plan in <a href="${settings}">Settings</a>.</p>`,
    ),
    text:
      `Welcome to ProcureMate\n\n${opts.organizationName} is all set. Your first month is free — ` +
      `no credit card required.\n\nYour free trial runs until ${opts.trialEndDate}. Add a card ` +
      `before then to keep things running.\n\nOpen your dashboard: ${opts.appUrl}/dashboard\n\n` +
      `${disclosure}` +
      emailFooter(opts.appUrl).text,
  };
}

/**
 * Card added during the trial — the retainable confirmation the Auto Renewal
 * Disclosure promises (PM-395). It must restate the auto-renewal terms, the
 * cancellation policy, AND the step-by-step cancellation instructions; an in-app
 * toast does not satisfy that, which is why this is a real email.
 */
export function billingCardAddedEmail(opts: {
  organizationName: string;
  firstChargeDate: string;
  billing?: DisclosureSelection;
  appUrl: string;
}): Email {
  const disclosure = autoRenewalDisclosure(
    { kind: 'first_charge', date: opts.firstChargeDate },
    opts.billing ?? null,
  );
  return {
    subject: `You're all set — payment method saved`,
    html: billingShell(
      opts.appUrl,
      'Payment method saved',
      `Your payment method for ${opts.organizationName} is ready.`,
      `<p>Thanks — a card is now on file for <strong>${escape(opts.organizationName)}</strong>.
      You won't be charged until your free trial ends.</p>
      ${emailCallout(escape(disclosure), 'neutral')}
      ${cancellationStepsHtml(opts.appUrl)}
      ${emailButton(`${opts.appUrl}/settings`, 'Manage billing')}
      <p style="color:#6b7280;font-size:12.5px">Keep this email for your records.</p>`,
    ),
    text:
      `Payment method saved\n\nA card is now on file for ${opts.organizationName}. You won't be ` +
      `charged until your free trial ends.\n\n${disclosure}` +
      cancellationStepsText(opts.appUrl) +
      `\n\nKeep this email for your records.` +
      emailFooter(opts.appUrl).text,
  };
}

/**
 * The annual auto-renewal reminder (PM-395). Sent at least once every 12 months
 * for as long as the subscription continues, restating the fee, the billing
 * frequency, and how to cancel — a commitment published on the Auto Renewal
 * Disclosure page and required by several state automatic-renewal laws.
 *
 * Scheduling lives in lib/billing/renewal-reminder.ts; this is only the wording.
 */
export function billingAnnualRenewalReminderEmail(opts: {
  organizationName: string;
  /** Formatted next billing date, when Stripe gives us one. */
  nextChargeDate: string | null;
  billing?: DisclosureSelection;
  appUrl: string;
}): Email {
  // `next_charge`, never `first_charge`: this reader has been paying for a year,
  // so "starting <date>" would be a false statement in a legal notice. And when
  // Stripe gives us no date the answer is `ongoing` — say nothing about timing —
  // NOT the empty default, which used to fall through to "when your free trial
  // ends" in a letter to someone whose trial ended twelve months ago.
  const disclosure = autoRenewalDisclosure(
    opts.nextChargeDate ? { kind: 'next_charge', date: opts.nextChargeDate } : { kind: 'ongoing' },
    opts.billing ?? null,
  );
  const nextLine = opts.nextChargeDate
    ? `Your next charge is on <strong>${escape(opts.nextChargeDate)}</strong>.`
    : `Your subscription renews monthly.`;
  const nextLineText = opts.nextChargeDate
    ? `Your next charge is on ${opts.nextChargeDate}.`
    : `Your subscription renews monthly.`;

  return {
    subject: `Your yearly ProcureMate subscription reminder`,
    html: billingShell(
      opts.appUrl,
      'Your subscription reminder',
      `A yearly summary of the ProcureMate plan for ${opts.organizationName}.`,
      `<p>This is the yearly reminder we promised when you subscribed — a summary of what
      <strong>${escape(opts.organizationName)}</strong> is paying, and how to change it. No action
      is needed if everything looks right.</p>
      <p>${nextLine}</p>
      ${emailCallout(escape(disclosure), 'neutral')}
      ${cancellationStepsHtml(opts.appUrl)}
      ${emailButton(`${opts.appUrl}/settings`, 'Review your plan')}`,
    ),
    text:
      `Your subscription reminder\n\nThis is the yearly reminder we promised when you subscribed — ` +
      `a summary of what ${opts.organizationName} is paying, and how to change it. No action is ` +
      `needed if everything looks right.\n\n${nextLineText}\n\n${disclosure}` +
      cancellationStepsText(opts.appUrl) +
      emailFooter(opts.appUrl).text,
  };
}

/** Trial ends in ~3 days and a card is still needed. */
export function billingTrialEndingEmail(opts: {
  organizationName: string;
  trialEndDate: string;
  billing?: DisclosureSelection;
  appUrl: string;
}): Email {
  // The trial is still running — this mail is what asks them to add a card.
  const disclosure = autoRenewalDisclosure({ kind: 'at_trial_end' }, opts.billing ?? null);
  return {
    subject: `Your ProcureMate trial ends ${opts.trialEndDate} — add a card to keep access`,
    html: billingShell(
      opts.appUrl,
      'Your free trial is ending',
      `Add a card before ${opts.trialEndDate} to keep ProcureMate running.`,
      `<p>Your trial for <strong>${escape(opts.organizationName)}</strong> ends on
      <strong>${escape(opts.trialEndDate)}</strong>. Add a card now so monitoring doesn't pause.</p>
      ${emailButton(`${opts.appUrl}/settings`, 'Add a card')}
      ${emailCallout(escape(disclosure), 'neutral')}`,
    ),
    text:
      `Your free trial is ending\n\nYour trial for ${opts.organizationName} ends on ` +
      `${opts.trialEndDate}. Add a card now so monitoring doesn't pause.\n\n` +
      `Add a card: ${opts.appUrl}/settings\n\n${disclosure}` +
      emailFooter(opts.appUrl).text,
  };
}

/** Trial ended with no card on file — workspace paused. */
export function billingAccessPausedEmail(opts: {
  organizationName: string;
  appUrl: string;
}): Email {
  return {
    subject: `Your ProcureMate access is paused — add a card to restore it`,
    html: billingShell(
      opts.appUrl,
      'Your access is paused',
      `Add a card to restore access for ${opts.organizationName}.`,
      `<p>The free trial for <strong>${escape(opts.organizationName)}</strong> has ended and we
      don't have a card on file, so access is paused. Add a card to pick up right where you left
      off — your data is safe.</p>
      ${emailButton(`${opts.appUrl}/billing/locked`, 'Restore access')}`,
    ),
    text:
      `Your access is paused\n\nThe free trial for ${opts.organizationName} has ended and we don't ` +
      `have a card on file, so access is paused. Add a card to restore it — your data is safe.\n\n` +
      `Restore access: ${opts.appUrl}/billing/locked` +
      emailFooter(opts.appUrl).text,
  };
}

/** A subscription payment failed. */
export function billingPaymentFailedEmail(opts: {
  organizationName: string;
  appUrl: string;
}): Email {
  return {
    subject: `Payment failed for ProcureMate — please update your card`,
    html: billingShell(
      opts.appUrl,
      `We couldn't process your payment`,
      `Update the payment method for ${opts.organizationName} to restore access.`,
      `<p>The latest payment for <strong>${escape(opts.organizationName)}</strong> didn't go
      through, so access is paused until it's resolved. We'll retry automatically over the next
      few days — updating your card now is the fastest way to restore access. Your data is safe.</p>
      ${emailButton(`${opts.appUrl}/settings`, 'Update payment method')}`,
    ),
    text:
      `We couldn't process your payment\n\nThe latest payment for ${opts.organizationName} didn't ` +
      `go through, so access is paused until it's resolved. We'll retry automatically over the ` +
      `next few days — updating your card now is the fastest way to restore access. Your data is ` +
      `safe.\n\nUpdate payment method: ${opts.appUrl}/settings` +
      emailFooter(opts.appUrl).text,
  };
}

/** A previously-failed payment was recovered. */
export function billingPaymentRecoveredEmail(opts: {
  organizationName: string;
  appUrl: string;
}): Email {
  return {
    subject: `You're all set — payment received`,
    html: billingShell(
      opts.appUrl,
      'Payment received',
      `The ProcureMate subscription for ${opts.organizationName} is active again.`,
      `<p>Good news — we successfully processed payment for
      <strong>${escape(opts.organizationName)}</strong>. Your subscription is active and access is
      fully restored. Nothing more to do.</p>
      ${emailButton(`${opts.appUrl}/dashboard`, 'Open your dashboard')}`,
    ),
    text:
      `Payment received\n\nWe successfully processed payment for ${opts.organizationName}. Your ` +
      `subscription is active and access is fully restored.\n\n${opts.appUrl}/dashboard` +
      emailFooter(opts.appUrl).text,
  };
}

/** Cancellation scheduled — access continues until period end. */
export function billingCancellationScheduledEmail(opts: {
  organizationName: string;
  accessUntilDate: string;
  appUrl: string;
}): Email {
  return {
    subject: `Your ProcureMate subscription is set to cancel`,
    html: billingShell(
      opts.appUrl,
      'Subscription cancellation scheduled',
      `Access for ${opts.organizationName} continues until ${opts.accessUntilDate}.`,
      `<p>Your subscription for <strong>${escape(opts.organizationName)}</strong> is scheduled to
      cancel. You'll keep full access until <strong>${escape(opts.accessUntilDate)}</strong>, and
      you won't be charged again.</p>
      <p>Changed your mind? You can resume anytime before then.</p>
      ${emailButton(`${opts.appUrl}/settings`, 'Manage subscription')}`,
    ),
    text:
      `Subscription cancellation scheduled\n\nYour subscription for ${opts.organizationName} is ` +
      `scheduled to cancel. You'll keep full access until ${opts.accessUntilDate}, and you won't ` +
      `be charged again. You can resume anytime before then.\n\nManage subscription: ${opts.appUrl}/settings` +
      emailFooter(opts.appUrl).text,
  };
}

/** A previously-scheduled cancellation was reversed — the org is staying. */
export function billingCancellationRevertedEmail(opts: {
  organizationName: string;
  appUrl: string;
}): Email {
  return {
    subject: `You're staying with ProcureMate`,
    html: billingShell(
      opts.appUrl,
      'Your subscription will continue',
      `The scheduled cancellation for ${opts.organizationName} has been called off.`,
      `<p>Good news — the scheduled cancellation for <strong>${escape(opts.organizationName)}</strong>
      has been called off. Your subscription will renew as normal and nothing changes. Thanks for
      staying with us.</p>
      ${emailButton(`${opts.appUrl}/dashboard`, 'Open your dashboard')}`,
    ),
    text:
      `Your subscription will continue\n\nThe scheduled cancellation for ${opts.organizationName} ` +
      `has been called off. Your subscription will renew as normal and nothing changes.\n\n` +
      `Open your dashboard: ${opts.appUrl}/dashboard` +
      emailFooter(opts.appUrl).text,
  };
}

/** An invoice needs additional authentication (SCA/3DS) before it can be charged. */
export function billingPaymentActionRequiredEmail(opts: {
  organizationName: string;
  appUrl: string;
}): Email {
  return {
    subject: `Action needed to confirm your ProcureMate payment`,
    html: billingShell(
      opts.appUrl,
      'Please confirm your payment',
      `Your bank needs one more step for the ${opts.organizationName} payment.`,
      `<p>Your bank needs you to confirm the latest payment for
      <strong>${escape(opts.organizationName)}</strong> before it can go through. Until it's
      confirmed, the charge is on hold. It only takes a moment.</p>
      ${emailButton(`${opts.appUrl}/settings`, 'Confirm payment')}`,
    ),
    text:
      `Please confirm your payment\n\nYour bank needs you to confirm the latest payment for ` +
      `${opts.organizationName} before it can go through. Until it's confirmed, the charge is on ` +
      `hold.\n\nConfirm payment: ${opts.appUrl}/settings` +
      emailFooter(opts.appUrl).text,
  };
}

/** Subscription fully ended — access removed. */
export function billingAccessEndedEmail(opts: { organizationName: string; appUrl: string }): Email {
  return {
    subject: `Your ProcureMate subscription has ended`,
    html: billingShell(
      opts.appUrl,
      'Your subscription has ended',
      `Access for ${opts.organizationName} is closed, but the workspace data is retained.`,
      `<p>The subscription for <strong>${escape(opts.organizationName)}</strong> has ended and
      access is now closed. Your data is retained — start a new subscription anytime to pick back
      up.</p>
      ${emailButton(`${opts.appUrl}/billing/locked`, 'Resubscribe')}`,
    ),
    text:
      `Your subscription has ended\n\nThe subscription for ${opts.organizationName} has ended and ` +
      `access is now closed. Your data is retained — start a new subscription anytime.\n\n` +
      `Resubscribe: ${opts.appUrl}/billing/locked` +
      emailFooter(opts.appUrl).text,
  };
}
