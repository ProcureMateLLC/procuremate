import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseLastSweptAt,
  planResearchSweep,
  researchSkipReason,
  type ResearchSweepOrg,
} from '../research-sweep-orgs';

const NOW = new Date('2026-10-31T12:00:00.000Z');
const DAY_MS = 86_400_000;
const PAST = new Date(NOW.getTime() - 30 * DAY_MS).toISOString();
const FUTURE = new Date(NOW.getTime() + 30 * DAY_MS).toISOString();

const NOT_ENFORCED = { billingEnforced: false };
const ENFORCED = { billingEnforced: true };

function org(overrides: Partial<ResearchSweepOrg> = {}): ResearchSweepOrg {
  return {
    id: 'org-a',
    deletedAt: null,
    billingStatus: 'active',
    trialEndsAt: PAST,
    hasPaymentMethod: false,
    activeMembers: 1,
    lastSweptAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  // isWorkspaceLocked compares the trial end with the clock.
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('researchSkipReason', () => {
  it('researches a paying workspace that has a member', () => {
    expect(researchSkipReason(org(), NOT_ENFORCED)).toBeNull();
    expect(researchSkipReason(org(), ENFORCED)).toBeNull();
  });

  it('skips a soft-deleted workspace', () => {
    expect(researchSkipReason(org({ deletedAt: PAST }), NOT_ENFORCED)).toBe('deleted');
  });

  it.each(['canceled', 'locked'])(
    'skips a workspace whose billing is %s, whether or not billing is enforced',
    (status) => {
      expect(researchSkipReason(org({ billingStatus: status }), NOT_ENFORCED)).toBe(
        'billingLocked',
      );
      expect(researchSkipReason(org({ billingStatus: status }), ENFORCED)).toBe('billingLocked');
    },
  );

  it('keeps an expired trial and a failed payment while billing is not enforced, as the app does', () => {
    const expiredTrial = org({ billingStatus: 'trialing', trialEndsAt: PAST });
    expect(researchSkipReason(expiredTrial, NOT_ENFORCED)).toBeNull();
    expect(researchSkipReason(org({ billingStatus: 'past_due' }), NOT_ENFORCED)).toBeNull();
  });

  it('skips every workspace the app locks once billing is enforced', () => {
    const expiredTrial = org({ billingStatus: 'trialing', trialEndsAt: PAST });
    expect(researchSkipReason(expiredTrial, ENFORCED)).toBe('billingLocked');
    expect(researchSkipReason(org({ billingStatus: 'past_due' }), ENFORCED)).toBe('billingLocked');
  });

  it('keeps a current trial, or an expired one with a card on file, when billing is enforced', () => {
    const currentTrial = org({ billingStatus: 'trialing', trialEndsAt: FUTURE });
    const cardOnFile = org({
      billingStatus: 'trialing',
      trialEndsAt: PAST,
      hasPaymentMethod: true,
    });
    expect(researchSkipReason(currentTrial, ENFORCED)).toBeNull();
    expect(researchSkipReason(cardOnFile, ENFORCED)).toBeNull();
  });

  it('skips a workspace with no active member', () => {
    expect(researchSkipReason(org({ activeMembers: 0 }), NOT_ENFORCED)).toBe('noMembers');
  });

  it('gives one reason per workspace: deleted first, then billing, then members', () => {
    const everything = org({ deletedAt: PAST, billingStatus: 'canceled', activeMembers: 0 });
    expect(researchSkipReason(everything, NOT_ENFORCED)).toBe('deleted');
    const churned = org({ billingStatus: 'canceled', activeMembers: 0 });
    expect(researchSkipReason(churned, NOT_ENFORCED)).toBe('billingLocked');
  });
});

describe('planResearchSweep', () => {
  it('queues only the workspaces in use and counts each skip once under its reason', () => {
    const plan = planResearchSweep(
      [
        org({ id: 'live' }),
        org({ id: 'gone', deletedAt: PAST }),
        org({ id: 'churned', billingStatus: 'canceled' }),
        org({ id: 'shut', billingStatus: 'locked' }),
        org({ id: 'empty', activeMembers: 0 }),
      ],
      NOT_ENFORCED,
    );
    expect(plan.queue).toEqual(['live']);
    expect(plan.skipped).toEqual({ deleted: 1, billingLocked: 2, noMembers: 1 });
  });

  it('keeps both CI workspaces in the research rotation', () => {
    // Production on 2026-10-28: the E2E seed keeps QA Automation Org's trial
    // current, while QA Test Facility's trial ended on 2026-08-13. Billing is not
    // enforced, so the app does not lock it and neither does research.
    const qaAutomation = org({
      id: 'qa-automation-org',
      billingStatus: 'trialing',
      trialEndsAt: FUTURE,
      activeMembers: 2,
    });
    const qaFacility = org({
      id: 'qa-test-facility',
      billingStatus: 'trialing',
      trialEndsAt: '2026-08-13T00:00:00.000Z',
      activeMembers: 1,
    });
    expect(planResearchSweep([qaFacility, qaAutomation], NOT_ENFORCED).queue).toEqual([
      'qa-automation-org',
      'qa-test-facility',
    ]);
  });

  it('puts never-swept workspaces first, then the least recently swept', () => {
    const plan = planResearchSweep(
      [
        org({ id: 'recent', lastSweptAt: NOW.getTime() - DAY_MS }),
        org({ id: 'never' }),
        org({ id: 'oldest', lastSweptAt: NOW.getTime() - 9 * DAY_MS }),
        org({ id: 'older', lastSweptAt: NOW.getTime() - 3 * DAY_MS }),
      ],
      NOT_ENFORCED,
    );
    expect(plan.queue).toEqual(['never', 'oldest', 'older', 'recent']);
  });

  it('breaks ties by id, so the order does not depend on how the rows arrived', () => {
    const sameTime = NOW.getTime() - DAY_MS;
    const orgs = [
      org({ id: 'c', lastSweptAt: sameTime }),
      org({ id: 'never-b' }),
      org({ id: 'a', lastSweptAt: sameTime }),
      org({ id: 'never-a' }),
    ];
    const expected = ['never-a', 'never-b', 'a', 'c'];
    expect(planResearchSweep(orgs, NOT_ENFORCED).queue).toEqual(expected);
    expect(planResearchSweep([...orgs].reverse(), NOT_ENFORCED).queue).toEqual(expected);
  });

  it('returns an empty queue when no workspace qualifies', () => {
    expect(planResearchSweep([], NOT_ENFORCED)).toEqual({
      queue: [],
      skipped: { deleted: 0, billingLocked: 0, noMembers: 0 },
    });
  });
});

describe('parseLastSweptAt', () => {
  it('reads the ISO stamp the sweeps write', () => {
    expect(parseLastSweptAt('2026-10-30T06:00:00.000Z')).toBe(
      Date.parse('2026-10-30T06:00:00.000Z'),
    );
  });

  it('treats a missing or unreadable stamp as never swept, as the sweeps do', () => {
    expect(parseLastSweptAt(undefined)).toBeNull();
    expect(parseLastSweptAt(null)).toBeNull();
    expect(parseLastSweptAt(1_730_000_000_000)).toBeNull();
    expect(parseLastSweptAt('not a date')).toBeNull();
  });
});
