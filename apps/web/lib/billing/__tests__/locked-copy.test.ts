import { describe, it, expect } from 'vitest';
import { lockedHeadline } from '../locked-copy';

describe('lockedHeadline', () => {
  it('never tells a paying org its trial ended', () => {
    expect(lockedHeadline('past_due')).toMatch(/payment didn’t go through/);
    expect(lockedHeadline('canceled')).toMatch(/subscription has ended/);
  });
  it('says trial ended for trial-derived locks (trialing past expiry, paused → locked)', () => {
    expect(lockedHeadline('trialing')).toMatch(/free trial has ended/);
    expect(lockedHeadline('locked')).toMatch(/free trial has ended/);
    // An 'active' org never reaches the paywall; the default copy is still coherent.
    expect(lockedHeadline('active')).toMatch(/free trial has ended/);
  });
});
