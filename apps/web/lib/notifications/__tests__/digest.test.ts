import { describe, it, expect } from 'vitest';
import { dailyDigestHasContent, type DigestSignals } from '../digest';

const empty: DigestSignals = {
  eventsToday: 0,
  pendingReview: 0,
  lowStockCount: 0,
  offlineCameras: 0,
  inflowCount: 0,
  outflowCount: 0,
  requestsWaiting: 0,
};

describe('dailyDigestHasContent', () => {
  it('is false when every signal is zero (no contextless auto-send)', () => {
    expect(dailyDigestHasContent(empty)).toBe(false);
  });

  it.each([
    ['eventsToday', { eventsToday: 1 }],
    ['pendingReview', { pendingReview: 1 }],
    ['lowStockCount', { lowStockCount: 1 }],
    ['offlineCameras', { offlineCameras: 1 }],
    ['inflowCount', { inflowCount: 1 }],
    ['outflowCount', { outflowCount: 1 }],
    ['requestsWaiting', { requestsWaiting: 1 }],
  ] as const)('is true when %s is non-zero', (_label, over) => {
    expect(dailyDigestHasContent({ ...empty, ...over })).toBe(true);
  });

  it('counts someone waiting on the hub as worth saying', () => {
    // The only signal that is a person, not a number: they are stuck until the
    // hub answers. Never let a quiet day bury that.
    expect(dailyDigestHasContent({ ...empty, requestsWaiting: 2 })).toBe(true);
  });

  it('stays quiet when nobody is waiting', () => {
    expect(dailyDigestHasContent({ ...empty, requestsWaiting: 0 })).toBe(false);
  });

  // `requestsWaiting` is a REQUIRED field now. It was optional while the
  // requests table was landing, and the cron simply never passed it — so a day
  // whose only news was "people are blocked" counted as empty and no digest
  // went out. The type is what stops a caller quietly dropping it again.
  it('cannot be called without the waiting-requests signal', () => {
    const missing: Record<string, number> = { ...empty };
    delete missing.requestsWaiting;
    // @ts-expect-error requestsWaiting is required — omitting it must not compile.
    expect(dailyDigestHasContent(missing)).toBe(false);
  });
});
