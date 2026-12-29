import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import {
  AUTO_RENEWAL_DISCLOSURE_VERSION,
  autoRenewalDisclosure,
  autoRenewalDisclosureTerms,
  type DisclosureTiming,
} from '@/lib/billing/disclosure';

describe('billing/disclosure', () => {
  it('states the base amount, cadence, and cancellation path', () => {
    const copy = autoRenewalDisclosure({ kind: 'first_charge', date: 'July 30, 2026' });
    expect(copy).toContain('$250 per month');
    expect(copy).toContain('starting July 30, 2026');
    expect(copy).toContain('renews automatically');
    expect(copy).toContain('cancel anytime in Settings → Billing');
  });

  it('says "when your free trial ends" when the trial end date is unknown', () => {
    expect(autoRenewalDisclosure({ kind: 'at_trial_end' })).toContain('when your free trial ends');
  });

  it('makes clear that buildings, rooms, and users never add a charge', () => {
    const copy = autoRenewalDisclosure({ kind: 'at_trial_end' });
    expect(copy).toContain('Unlimited buildings, rooms, and users are included');
    expect(copy).toContain(
      'Adding buildings, rooms, or users does not change your subscription price',
    );
    expect(copy).not.toContain('additional location');
  });

  it('exposes the price, renewal, cancellation, changes, and guarantee in scannable form', () => {
    const terms = autoRenewalDisclosureTerms({ kind: 'first_charge', date: 'July 30, 2026' });
    expect(terms.map((t) => t.label)).toEqual([
      'What you pay',
      'It renews automatically',
      'How to cancel',
      'If your plan or cameras change',
      '60-day money-back guarantee',
    ]);
    expect(terms[0]?.detail).toContain('$250 per month');
    expect(terms[0]?.detail).toContain('starting July 30, 2026');
  });

  it('states the Pro total with its included camera and paid camera add-ons', () => {
    const copy = autoRenewalDisclosure({ kind: 'immediate' }, { plan: 'pro', extraCameras: 2 });
    expect(copy).toContain('$700 per month for Pro');
    expect(copy).toContain('$500 plan + 2 additional cameras at $100/month each');
    expect(copy).toContain('including 1 camera in the plan');
    expect(copy).toContain('starting today');
    expect(copy).not.toContain('$250');
  });

  it('keeps the Pro included camera in the $500 plan price', () => {
    const terms = autoRenewalDisclosureTerms({ kind: 'ongoing' }, { plan: 'pro', extraCameras: 0 });
    expect(terms[0]?.detail).toContain('$500 per month for Pro');
    expect(terms[0]?.detail).toContain('including 1 camera in the plan');
    expect(terms[0]?.detail).not.toContain('additional camera');
  });

  it('includes the guarantee and hardware-return condition', () => {
    const copy = autoRenewalDisclosure({ kind: 'ongoing' });
    expect(copy).toContain('60-day money-back guarantee');
    expect(copy).toContain('any hardware supplied by ProcureMate must be returned');
    expect(copy).toContain('support@procuremateai.com');
  });

  it('does not guess a plan price when the selected plan is unknown', () => {
    const copy = autoRenewalDisclosure({ kind: 'ongoing' }, null);
    expect(copy).toContain('the monthly price of your chosen plan');
    expect(copy).not.toMatch(/\$250|\$500|Starter|Pro plan/);
    expect(copy).toContain('renews automatically each month');
  });

  // The prose and scannable forms are two renderings of ONE set of sentences.
  // If they ever diverge, one legal surface is telling customers something the
  // other doesn't — which is the exact failure this module exists to prevent.
  // Run across EVERY timing, because the lead-in and the "when" clause both vary
  // by kind and a divergence could hide in any one of them.
  it.each<DisclosureTiming>([
    { kind: 'at_trial_end' },
    { kind: 'first_charge', date: 'July 30, 2026' },
    { kind: 'next_charge', date: 'September 20, 2026' },
    { kind: 'ongoing' },
    { kind: 'immediate' },
  ])('keeps the prose and scannable forms in lockstep for %o', (timing) => {
    const prose = autoRenewalDisclosure(timing);
    for (const term of autoRenewalDisclosureTerms(timing)) {
      // The fee sentence is lower-cased into the prose lead-in ("By adding a card, you…").
      const needle = term.detail.charAt(0).toLowerCase() + term.detail.slice(1);
      expect(prose.toLowerCase()).toContain(needle.toLowerCase());
    }
  });
});

/**
 * The timing clause is the only sentence in this notice that can be FALSE rather
 * than merely unhelpful, and it is the sentence the consent checkbox binds the
 * customer to. Each case below is a real surface.
 */
describe('billing/disclosure — when the money moves', () => {
  it('says "starting today" once the trial is over', () => {
    // /billing/locked and Settings for past_due / canceled / locked. This branch
    // had no test at all, and the surface that needed it had the bug.
    const copy = autoRenewalDisclosure({ kind: 'immediate' });
    expect(copy).toContain('starting today');
    expect(copy).not.toContain('free trial');
  });

  it('says "with your next charge on <date>" to an existing subscriber', () => {
    const copy = autoRenewalDisclosure({ kind: 'next_charge', date: 'September 20, 2026' });
    expect(copy).toContain('with your next charge on September 20, 2026');
  });

  it('never opens with "By adding a card" for someone already subscribed', () => {
    // The annual reminder is not a signup. Opening it that way is both wrong and
    // alarming to a customer who has been paying for a year.
    expect(autoRenewalDisclosure({ kind: 'next_charge', date: 'Sept 20, 2026' })).not.toContain(
      'By adding a card',
    );
    expect(autoRenewalDisclosure({ kind: 'ongoing' })).not.toContain('By adding a card');
  });

  it('still opens with "By adding a card" for someone starting out', () => {
    expect(autoRenewalDisclosure({ kind: 'at_trial_end' })).toContain('By adding a card');
    expect(autoRenewalDisclosure({ kind: 'immediate' })).toContain('By adding a card');
  });

  // The regression that motivated `ongoing`: with no next-charge date from
  // Stripe, the annual reminder fell through to the empty default and told a
  // twelve-month customer about their free trial.
  it('claims no timing at all when an existing subscriber has no known date', () => {
    const copy = autoRenewalDisclosure({ kind: 'ongoing' });
    expect(copy).not.toContain('free trial');
    expect(copy).not.toContain('starting');
    expect(copy).not.toContain('next charge on');
    // The fee sentence must still be a clean sentence, not a dangling comma.
    expect(copy).toContain('$250 per month for Starter.');
  });
});

describe('billing/disclosure — version stamp', () => {
  it('carries a version stamp so we can prove which wording was accepted', () => {
    expect(AUTO_RENEWAL_DISCLOSURE_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  /**
   * The version is only worth recording if it MOVES when the wording does.
   * Nothing coupled the two, so a copy edit silently rewrote what every past
   * customer is recorded as having agreed to. This digest is that coupling.
   *
   * Covers all five timings, since each renders a different fee sentence.
   *
   * Note the digest is over the CORPUS, so adding a timing moves it without any
   * customer-facing sentence changing — which is why `ongoing` was introduced
   * without bumping the version. Check which it is before you reach for the
   * constant: if every pre-existing kind renders byte-identical copy, no
   * accepted wording has changed and the version must stay put.
   */
  it('changes whenever the wording changes', () => {
    const corpus = (
      [
        { kind: 'at_trial_end' },
        { kind: 'first_charge', date: 'July 30, 2026' },
        { kind: 'next_charge', date: 'September 20, 2026' },
        { kind: 'ongoing' },
        { kind: 'immediate' },
      ] satisfies DisclosureTiming[]
    )
      .map((timing) => autoRenewalDisclosure(timing))
      .join('\n');
    const digest = createHash('sha256').update(corpus).digest('hex').slice(0, 16);

    expect(
      digest,
      'The auto-renewal disclosure copy changed. That is fine — but bump ' +
        'AUTO_RENEWAL_DISCLOSURE_VERSION in lib/billing/disclosure.ts and paste the new ' +
        'digest here, so we can still prove which wording each customer accepted.',
    ).toBe('68ef14c53ef43126');
  });
});
