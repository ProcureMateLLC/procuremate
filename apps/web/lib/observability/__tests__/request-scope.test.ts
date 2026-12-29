import { describe, it, expect, vi, beforeEach } from 'vitest';

const setTag = vi.fn();
vi.mock('@sentry/nextjs', () => ({
  setTag: (...a: unknown[]) => setTag(...a),
}));

import { setRequestScope } from '@/lib/observability/request-id';

beforeEach(() => setTag.mockClear());

describe('setRequestScope', () => {
  it('tags the Sentry scope so the client-visible id is searchable', () => {
    setRequestScope('agent-run-abc_123');

    expect(setTag).toHaveBeenCalledWith('request_id', 'agent-run-abc_123');
  });

  it('does nothing when there is no id', () => {
    setRequestScope(null);
    setRequestScope(undefined);
    setRequestScope('');

    expect(setTag).not.toHaveBeenCalled();
  });

  it('fails open when Sentry throws, and still attempts the tag', () => {
    // `mockImplementationOnce`, not `mockImplementation`: a persistent throwing
    // implementation outlives the test and vitest then surfaces it as an
    // unhandled failure even though the code under test catches it. That cost
    // an hour of misdiagnosis — the trigger is implementation persistence, not
    // the beforeEach.
    setTag.mockImplementationOnce(() => {
      throw new Error('Sentry not initialised');
    });

    let threw = false;
    try {
      setRequestScope('abc');
    } catch {
      threw = true;
    }

    expect(threw).toBe(false);
    // Also assert the attempt happened, so this cannot pass against an empty
    // function body — "caught the throw" and "never called Sentry" are
    // different outcomes and only one of them is the contract.
    expect(setTag).toHaveBeenCalledWith('request_id', 'abc');
  });
});
