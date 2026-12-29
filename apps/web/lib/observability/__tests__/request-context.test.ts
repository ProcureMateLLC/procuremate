import { AsyncResource } from 'node:async_hooks';
import { describe, it, expect } from 'vitest';

import { enterRequestContext, getRequestId } from '@/lib/observability/request-context';

/**
 * Run `fn` in its own async root, the way an inbound HTTP request runs.
 *
 * This is not test scaffolding for its own sake — it is the isolation boundary
 * the module depends on. `enterWith` mutates the *current* async context, so
 * without a fresh root every test would inherit the previous one's id (and a
 * plain `Promise.resolve().then()` is not a fresh root: it propagates back to
 * the awaiting parent). Verified against a real `http.createServer` with three
 * overlapping requests: each handler kept its own id, none saw another's.
 */
function inRequest<T>(fn: () => T): T {
  return new AsyncResource('test-request').runInAsyncScope(fn);
}

describe('request context', () => {
  it('has no id outside a request', () => {
    expect(getRequestId()).toBeUndefined();
  });

  it('reads back the id entered for this request', () => {
    inRequest(() => {
      enterRequestContext('req-abc');
      expect(getRequestId()).toBe('req-abc');
    });
  });

  it('survives awaits inside the same request', async () => {
    await inRequest(async () => {
      enterRequestContext('req-async');
      await new Promise((r) => setTimeout(r, 5));
      expect(getRequestId()).toBe('req-async');
    });

    // Awaiting from outside does not drag the id back out with it.
    expect(getRequestId()).toBeUndefined();
  });

  it('does not escape the request that entered it', () => {
    inRequest(() => enterRequestContext('req-inner'));

    expect(getRequestId()).toBeUndefined();
  });

  it('keeps concurrent requests separate', async () => {
    // The property the whole design rests on: one request's id must never
    // appear on another's log lines.
    const seen: string[] = [];
    const request = (id: string, delay: number) =>
      inRequest(async () => {
        enterRequestContext(id);
        await new Promise((r) => setTimeout(r, delay));
        seen.push(getRequestId() ?? 'none');
      });

    await Promise.all([request('req-1', 10), request('req-2', 1), request('req-3', 5)]);

    expect(seen.sort()).toEqual(['req-1', 'req-2', 'req-3']);
  });

  it('ignores a missing id rather than clearing an existing one', () => {
    // The seams call this with a header value that may be absent. A null must
    // not blank out correlation something upstream already established.
    inRequest(() => {
      enterRequestContext('req-keep');
      enterRequestContext(null);
      enterRequestContext(undefined);
      enterRequestContext('');

      expect(getRequestId()).toBe('req-keep');
    });
  });

  it('never throws', () => {
    // Correlation is telemetry. It must not be why a request fails.
    expect(() => enterRequestContext('x')).not.toThrow();
    expect(() => getRequestId()).not.toThrow();
  });
});
