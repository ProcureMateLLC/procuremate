import {
  BILLING_PLANS,
  CAMERA_MONTHLY_USD,
  formatUsd,
  monthlyPlanUsd,
  type BillingPlanId,
} from './pricing';

/**
 * Version stamp for the disclosure copy below.
 *
 * Recorded alongside the customer's acceptance (see `/api/stripe/checkout`, which
 * writes it into the Stripe Checkout Session and subscription metadata). Consent
 * is only defensible if we can say WHICH wording was agreed to — without this, a
 * later edit to the copy silently rewrites history for everyone who already
 * accepted. Bump this whenever any sentence below changes materially.
 */
export const AUTO_RENEWAL_DISCLOSURE_VERSION = '2026-09-13';

/**
 * Auto-renewal / negative-option disclosure copy.
 *
 * US law (FTC negative-option rule + state automatic-renewal laws, e.g. California
 * ARL) requires a CLEAR, conspicuous statement — at the moment a card is captured —
 * of the recurring charge, the renewal cadence, that it auto-renews until cancelled,
 * and how to cancel. This module is the single source of that wording: the same
 * sentences are shown at the card-entry step and restated in the billing emails, so
 * the legal surfaces can never disagree.
 *
 * Two shapes, ONE set of sentences. `autoRenewalDisclosureTerms` is the scannable
 * form used at the point of consent (where the law wants each term to stand out);
 * `autoRenewalDisclosure` is the prose form used in email and fine print. They are
 * built from the same strings so the two can never drift.
 */
/**
 * WHEN the money moves — the one fact this notice exists to state, so it is a
 * closed set rather than a bag of optional fields.
 *
 * It was three optional booleans/strings, and that shape shipped a false
 * disclosure: the Settings billing card omitted the "trial is over" case and
 * told a past-due org its first charge began on a date already in the past,
 * directly above a modal that correctly said "starting today". With a union the
 * caller cannot omit the question — it has to answer it — and there is no
 * precedence order to get wrong, because contradictory combinations no longer
 * typecheck.
 */
export type DisclosureTiming =
  /** Signing up mid-trial, end date not to hand. */
  | { kind: 'at_trial_end' }
  /** Signing up mid-trial, end date known — "starting <date>". */
  | { kind: 'first_charge'; date: string }
  /**
   * Already subscribed, next charge known — "with your next charge on <date>".
   * Distinct from `first_charge` because telling a customer a year into their
   * subscription that billing "starts" next month is simply false.
   */
  | { kind: 'next_charge'; date: string }
  /**
   * Already subscribed but Stripe gave us no date. Says nothing about timing
   * rather than guessing: the annual reminder used to fall through to "when
   * your free trial ends" here, addressed to someone who finished their trial
   * a year ago.
   */
  | { kind: 'ongoing' }
  /** The trial has already ended and the card is being added late. */
  | { kind: 'immediate' };

/** True for someone who already has a subscription, not someone starting one. */
function isExistingSubscriber(timing: DisclosureTiming): boolean {
  return timing.kind === 'next_charge' || timing.kind === 'ongoing';
}

function whenClause(timing: DisclosureTiming): string | null {
  switch (timing.kind) {
    case 'next_charge':
      return `with your next charge on ${timing.date}`;
    case 'immediate':
      return 'starting today';
    case 'first_charge':
      return `starting ${timing.date}`;
    case 'at_trial_end':
      return 'when your free trial ends';
    case 'ongoing':
      return null;
  }
}

/** Pass null for a billing email whose caller does not know the customer's selected plan. */
export interface DisclosureSelection {
  plan: BillingPlanId;
  extraCameras: number;
}

const DEFAULT_SELECTION: DisclosureSelection = { plan: 'starter', extraCameras: 0 };

function sentences(
  timing: DisclosureTiming,
  selection: DisclosureSelection | null,
): {
  fee: string;
  renewal: string;
  cancellation: string;
  changes: string;
  guarantee: string;
} {
  const when = whenClause(timing);
  let charge =
    'the monthly price of your chosen plan and any camera add-ons shown in Settings → Billing';
  if (selection) {
    const plan = BILLING_PLANS[selection.plan];
    const cameras = selection.extraCameras;
    const total = monthlyPlanUsd(selection.plan, cameras);
    charge = `${formatUsd(total)} per month for ${plan.name}`;
    if (cameras > 0) {
      charge += ` (${formatUsd(plan.monthlyUsd)} plan + ${cameras} additional camera${cameras === 1 ? '' : 's'} at ${formatUsd(CAMERA_MONTHLY_USD)}/month each)`;
    }
    if (plan.includedCameras > 0) {
      charge += `, including ${plan.includedCameras} camera${plan.includedCameras === 1 ? '' : 's'} in the plan`;
    }
  }
  return {
    fee:
      `You authorize ProcureMate to charge ${charge}${when ? `, ${when}` : ''}. ` +
      'Unlimited buildings, rooms, and users are included.',
    renewal: 'Your subscription renews automatically each month until you cancel.',
    cancellation:
      'You can cancel anytime in Settings → Billing; cancellation stops all future charges ' +
      'and you keep access until the end of the month you have already paid for.',
    changes:
      'Any change to your monthly price is shown before you confirm it. ' +
      'Adding buildings, rooms, or users does not change your subscription price.',
    guarantee:
      'Your subscription has a 60-day money-back guarantee. ' +
      'To request a refund, contact support@procuremateai.com; any hardware supplied by ProcureMate must be returned.',
  };
}

/**
 * Prose form — email bodies and fine print.
 *
 * The "By adding a card" lead-in is dropped for an existing subscriber, who is
 * not adding one: the annual reminder restates terms already agreed to, and
 * opening it as though they were signing up again is both wrong and alarming.
 */
export function autoRenewalDisclosure(
  timing: DisclosureTiming,
  selection: DisclosureSelection | null = DEFAULT_SELECTION,
): string {
  const s = sentences(timing, selection);
  const body = `${s.renewal} ${s.cancellation} ${s.changes} ${s.guarantee}`;
  if (isExistingSubscriber(timing)) return `${s.fee} ${body}`;
  return `By adding a card, ${lowerFirst(s.fee)} ${body}`;
}

/**
 * Scannable form — the point-of-consent surface. Each term is labelled so the
 * fee, the auto-renewal, the cancellation path, and the guarantee each read
 * as their own statement rather than dissolving into a paragraph of fine print.
 */
export function autoRenewalDisclosureTerms(
  timing: DisclosureTiming,
  selection: DisclosureSelection | null = DEFAULT_SELECTION,
): { label: string; detail: string }[] {
  const s = sentences(timing, selection);
  return [
    { label: 'What you pay', detail: s.fee },
    { label: 'It renews automatically', detail: s.renewal },
    { label: 'How to cancel', detail: s.cancellation },
    { label: 'If your plan or cameras change', detail: s.changes },
    { label: '60-day money-back guarantee', detail: s.guarantee },
  ];
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}
