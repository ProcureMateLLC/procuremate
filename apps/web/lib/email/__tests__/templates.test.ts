import { describe, it, expect } from 'vitest';
import {
  billingAccessEndedEmail,
  billingAccessPausedEmail,
  billingAnnualRenewalReminderEmail,
  billingCancellationRevertedEmail,
  billingCancellationScheduledEmail,
  billingCardAddedEmail,
  billingPaymentActionRequiredEmail,
  billingPaymentFailedEmail,
  billingPaymentRecoveredEmail,
  billingTrialEndingEmail,
  billingTrialWelcomeEmail,
  cameraOfflineEmail,
  dailySummaryEmail,
  inviteEmail,
  lowStockEmail,
  cameraDigestLine,
} from '@/lib/email/templates';
import type { Email } from '@/lib/email/types';

/**
 * These two emails ARE the PM-395 commitment. The cron tests prove an email was
 * sent to the right address; nothing proved it said the things the published
 * Auto Renewal Disclosure promises it would say. Strip the cancellation steps
 * out of either template and every other test still passes while we ship a
 * "reminder" that breaks the commitment it exists to satisfy.
 */

const APP = 'https://www.procuremateai.com';

/** Both renderings must carry the terms — plenty of clients show only text. */
function bothParts(email: { html: string; text: string }): string[] {
  return [email.html, email.text];
}

describe('billingAnnualRenewalReminderEmail', () => {
  const email = billingAnnualRenewalReminderEmail({
    organizationName: 'Harbor Housing',
    nextChargeDate: 'September 20, 2026',
    billing: { plan: 'starter', extraCameras: 0 },
    appUrl: APP,
  });

  it('states the fee and the billing frequency in both renderings', () => {
    for (const part of bothParts(email)) {
      expect(part).toContain('$250');
      expect(part).toMatch(/per month|monthly/);
    }
  });

  it('gives step-by-step cancellation instructions, not just a link', () => {
    for (const part of bothParts(email)) {
      expect(part).toMatch(/Settings/);
      expect(part).toMatch(/Manage subscription/);
      expect(part).toMatch(/Cancel plan/);
    }
  });

  // The reader has been paying for a year. "starting <date>" would tell them
  // billing begins next month, which is false — and this is a legal notice.
  it('frames the date as the NEXT charge, never as billing starting', () => {
    for (const part of bothParts(email)) {
      expect(part).toContain('September 20, 2026');
      expect(part).not.toContain('starting September 20, 2026');
      expect(part).not.toContain('By adding a card');
    }
  });

  it('still states the cadence when Stripe gives us no date', () => {
    const undated = billingAnnualRenewalReminderEmail({
      organizationName: 'Harbor Housing',
      nextChargeDate: null,
      appUrl: APP,
    });
    for (const part of bothParts(undated)) {
      expect(part).toMatch(/renews monthly|per month/);
      expect(part).not.toContain('null');
    }
  });
});

describe('billingCardAddedEmail', () => {
  const email = billingCardAddedEmail({
    organizationName: 'Harbor Housing',
    firstChargeDate: 'July 30, 2026',
    billing: { plan: 'starter', extraCameras: 0 },
    appUrl: APP,
  });

  it('is retainable: restates the terms AND how to cancel', () => {
    for (const part of bothParts(email)) {
      expect(part).toContain('$250');
      expect(part).toContain('July 30, 2026');
      expect(part).toMatch(/Cancel plan/);
      expect(part).toMatch(/renews automatically/);
    }
  });
});

describe('billing emails preserve the chosen plan', () => {
  const common = { organizationName: 'Harbor Housing', appUrl: APP };

  it('does not tell an unknown-plan subscriber that they will pay the Starter price', () => {
    const emails = [
      billingTrialWelcomeEmail({ ...common, trialEndDate: 'October 1, 2026' }),
      billingCardAddedEmail({ ...common, firstChargeDate: 'October 1, 2026' }),
      billingAnnualRenewalReminderEmail({ ...common, nextChargeDate: 'October 1, 2026' }),
      billingTrialEndingEmail({ ...common, trialEndDate: 'October 1, 2026' }),
    ];
    for (const email of emails) {
      for (const part of bothParts(email)) {
        expect(part).toContain('monthly price of your chosen plan');
        expect(part).not.toContain('$250');
        expect(part).not.toContain('first location included');
        expect(part).toContain('Unlimited buildings, rooms, and users');
      }
    }
  });

  it('quotes Pro and camera add-ons when the selected plan is supplied', () => {
    const email = billingAnnualRenewalReminderEmail({
      ...common,
      nextChargeDate: 'October 1, 2026',
      billing: { plan: 'pro', extraCameras: 1 },
    });
    for (const part of bothParts(email)) {
      expect(part).toContain('$600 per month for Pro');
      expect(part).toContain('$500 plan + 1 additional camera at $100/month each');
      expect(part).toContain('60-day money-back guarantee');
      expect(part).toContain('hardware supplied by ProcureMate must be returned');
      expect(part).not.toContain('$250');
    }
  });
});

describe('the shared ProcureMate email system', () => {
  const org = 'Harbor Housing';
  const allEmails: Email[] = [
    lowStockEmail({
      organizationName: org,
      headline: 'Adult briefs is running low in Main building',
      items: [
        { name: 'Adult briefs', buildingNames: ['Main building'], on_hand: 4, target: 12, buy: 8 },
      ],
      actionUrl: `${APP}/buy?q=Adult%20briefs&cart=name%3Aadult%20briefs`,
      actionLabel: 'Restock it',
      appUrl: APP,
    }),
    cameraOfflineEmail({
      organizationName: org,
      cameraLabel: 'Main supply room',
      lastSeen: '2026-08-17T14:05:00.000Z',
      appUrl: APP,
    }),
    dailySummaryEmail({
      organizationName: org,
      date: 'August 17, 2026',
      totals: {
        eventsToday: 3,
        pendingReview: 1,
        lowStockCount: 1,
        offlineCameras: 0,
        requestsWaiting: 1,
      },
      topInflows: [{ name: 'Gloves', quantity: 8, source: 'delivery' }],
      topOutflows: [{ name: 'Water', quantity: 3, source: 'count' }],
      appUrl: APP,
    }),
    inviteEmail({
      organizationName: org,
      inviterName: 'Alex',
      acceptUrl: `${APP}/invite/accept?token=abc`,
      appUrl: APP,
    }),
    billingTrialWelcomeEmail({ organizationName: org, trialEndDate: 'Sep 17', appUrl: APP }),
    billingCardAddedEmail({ organizationName: org, firstChargeDate: 'Sep 17', appUrl: APP }),
    billingAnnualRenewalReminderEmail({
      organizationName: org,
      nextChargeDate: 'Sep 17',
      appUrl: APP,
    }),
    billingTrialEndingEmail({ organizationName: org, trialEndDate: 'Sep 17', appUrl: APP }),
    billingAccessPausedEmail({ organizationName: org, appUrl: APP }),
    billingPaymentFailedEmail({ organizationName: org, appUrl: APP }),
    billingPaymentRecoveredEmail({ organizationName: org, appUrl: APP }),
    billingCancellationScheduledEmail({
      organizationName: org,
      accessUntilDate: 'Sep 30',
      appUrl: APP,
    }),
    billingCancellationRevertedEmail({ organizationName: org, appUrl: APP }),
    billingPaymentActionRequiredEmail({ organizationName: org, appUrl: APP }),
    billingAccessEndedEmail({ organizationName: org, appUrl: APP }),
  ];

  it.each(allEmails.map((email, index) => [index, email] as const))(
    'renders template %s as branded, accessible HTML with a text fallback',
    (_index, email) => {
      expect(email.html).toContain('<!doctype html>');
      expect(email.html).toContain('<html lang="en" dir="ltr">');
      expect(email.html).toContain(`${APP}/brand/wordmark-ai-navy.png`);
      expect(email.html).toContain('alt="Open ProcureMate"');
      expect(email.html.match(/<h1\b/g)).toHaveLength(1);
      expect(email.text.trim().length).toBeGreaterThan(20);
    },
  );

  it('uses the action-first buy board for low stock', () => {
    const email = allEmails[0]!;
    expect(email.html).toContain(`${APP}/buy`);
    expect(email.text).toContain(`${APP}/buy`);
  });

  it('formats raw camera timestamps for a human reader', () => {
    const email = allEmails[1]!;
    expect(email.html).toContain('Aug 17, 2026');
    expect(email.html).not.toContain('2026-08-17T14:05:00.000Z');
  });
});

describe('the daily summary’s camera line', () => {
  it('says what the camera did and what waits, in plain words', () => {
    expect(cameraDigestLine({ updatedCounts: 4, addedProducts: 1, needLook: 2 })).toBe(
      'Camera updated 4 counts, added 1 product; 2 need a look',
    );
    expect(cameraDigestLine({ updatedCounts: 1, addedProducts: 0, needLook: 1 })).toBe(
      'Camera updated 1 count, added 0 products; 1 needs a look',
    );
  });

  it('is left out on a day the camera did nothing and nothing waits', () => {
    expect(cameraDigestLine({ updatedCounts: 0, addedProducts: 0, needLook: 0 })).toBeNull();
    expect(cameraDigestLine(undefined)).toBeNull();
  });

  it('appears in both renderings, with a way into Review when something waits', () => {
    const email = dailySummaryEmail({
      organizationName: 'Harbor Housing',
      date: 'October 23, 2026',
      totals: {
        eventsToday: 5,
        pendingReview: 2,
        lowStockCount: 1,
        offlineCameras: 0,
        requestsWaiting: 0,
        camera: { updatedCounts: 4, addedProducts: 1, needLook: 2 },
      },
      topInflows: [],
      topOutflows: [],
      appUrl: APP,
    });
    for (const part of bothParts(email)) {
      expect(part).toContain('Camera updated 4 counts, added 1 product; 2 need a look');
    }
    expect(email.html).toContain(`${APP}/inventory/review`);
  });
});
