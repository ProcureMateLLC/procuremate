import { describe, expect, it } from 'vitest';

import { isUpstreamQuotaError } from '@/lib/api/upstream-quota';

describe('isUpstreamQuotaError', () => {
  it('classifies observed exhausted-quota messages', () => {
    expect(isUpstreamQuotaError(new Error('Your request exceeds your plan usage limit'))).toBe(
      true,
    );
    expect(
      isUpstreamQuotaError(new Error('Your request exceeds your pay-as-you-go usage limit')),
    ).toBe(true);
  });

  // Tavily's wording in Production on 2026-10-21. It missed the pattern above, so
  // "Find a store" answered a generic 500 instead of the quota message.
  it('classifies the "plan\'s set usage limit" wording, straight or curly apostrophe', () => {
    expect(
      isUpstreamQuotaError(
        new Error(
          "This request exceeds your plan's set usage limit. Please upgrade your plan or contact support@tavily.com",
        ),
      ),
    ).toBe(true);
    expect(isUpstreamQuotaError(new Error('exceeds your plan’s set usage limit'))).toBe(true);
  });

  it('does not classify transient or unrelated errors as exhausted quota', () => {
    expect(isUpstreamQuotaError(new Error('429 rate limit exceeded'))).toBe(false);
    expect(isUpstreamQuotaError(new Error('socket closed'))).toBe(false);
  });
});
