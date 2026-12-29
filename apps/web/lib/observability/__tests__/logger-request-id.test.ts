import { AsyncResource } from 'node:async_hooks';
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

// Sentry stays uninitialised here on purpose: this file exists to prove stdout
// correlation works when Sentry contributes nothing. The Sentry-is-up case is
// `trace_id`, characterized in logger-trace.test.ts.
vi.mock('@sentry/nextjs', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  getTraceData: () => {
    throw new Error('Sentry not initialised');
  },
}));

import { logger } from '@/lib/logger';
import { enterRequestContext } from '@/lib/observability/request-context';

let spy: MockInstance<(...args: unknown[]) => void>;

/** An isolated async root, the way an inbound request runs. See request-context.test.ts. */
function inRequest<T>(fn: () => T): T {
  return new AsyncResource('test-request').runInAsyncScope(fn);
}

function entryAt(index: number): Record<string, unknown> {
  const raw = spy.mock.calls[index]?.[0];
  return JSON.parse(typeof raw === 'string' ? raw : '{}') as Record<string, unknown>;
}

function lastEntry(): Record<string, unknown> {
  return entryAt(spy.mock.calls.length - 1);
}

beforeEach(() => {
  spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => spy.mockRestore());

describe('logger — stdout request correlation', () => {
  it('stamps request_id on every line of a request without the call site passing it', () => {
    inRequest(() => {
      enterRequestContext('req-stdout-1');

      logger.info('first');
      logger.info('second');
    });

    expect(entryAt(0).request_id).toBe('req-stdout-1');
    expect(entryAt(1).request_id).toBe('req-stdout-1');
  });

  it('groups a request in stdout with Sentry down — the gap this closes', () => {
    // Before this, a line carried trace_id (read from Sentry's active span) or
    // nothing. With no DSN there was no way to tell one request's lines from
    // another's in the log drain at all.
    inRequest(() => {
      enterRequestContext('req-no-sentry');
      logger.info('correlated anyway');
    });

    const entry = lastEntry();
    expect(entry.trace_id).toBeUndefined();
    expect(entry.request_id).toBe('req-no-sentry');
  });

  it('omits request_id outside a request rather than inventing one', () => {
    // Cron ticks and boot-time lines have no correlation to claim.
    logger.info('no request');

    expect(lastEntry().request_id).toBeUndefined();
  });

  it('lets an explicit meta request_id win', () => {
    // Same contract as trace_id: a relayed upstream id must not be silently
    // replaced by the id of the request that received it.
    inRequest(() => {
      enterRequestContext('req-local');

      logger.info('relayed', { request_id: 'req-from-agent' });
    });

    expect(lastEntry().request_id).toBe('req-from-agent');
  });

  it('does not bleed one request id into the next request', () => {
    inRequest(() => {
      enterRequestContext('req-first');
      logger.info('inside');
    });

    inRequest(() => logger.info('a different request'));

    expect(lastEntry().request_id).toBeUndefined();
  });
});
