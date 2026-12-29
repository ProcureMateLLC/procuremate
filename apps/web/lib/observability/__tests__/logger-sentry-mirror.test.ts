// @vitest-environment node
//
// Required, not cosmetic. The Sentry mirror is guarded by
// `typeof window === 'undefined'`, and this project's default vitest
// environment is jsdom (it renders React) — so under the default the mirror
// never executes and every assertion here would pass vacuously against an
// unused mock. That is the most likely reason this sink had no coverage.
import { AsyncResource } from 'node:async_hooks';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// `vi.hoisted` because vi.mock is lifted above plain const declarations — the
// pattern the repo already uses (app/api/inventory/conflicts/__tests__).
const sentryLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@sentry/nextjs', () => ({
  logger: sentryLogger,
  getTraceData: () => ({}),
}));

import { logger } from '@/lib/logger';
import { enterRequestContext } from '@/lib/observability/request-context';

/** An isolated async root, the way an inbound request runs. */
function inRequest<T>(fn: () => T): T {
  return new AsyncResource('test-request').runInAsyncScope(fn);
}

function lastAttrs(level: 'info' | 'warn' | 'error'): Record<string, unknown> {
  const calls = sentryLogger[level].mock.calls;
  return (calls[calls.length - 1]?.[1] ?? {}) as Record<string, unknown>;
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  sentryLogger.info.mockReset();
  sentryLogger.warn.mockReset();
  sentryLogger.error.mockReset();
  sentryLogger.debug.mockReset();
});

/**
 * The stdout half of correlation was covered; this sink was not, and that gap
 * was the whole reason Sentry felt unusable for "find this one request".
 *
 * The mirror forwarded `normalizedMeta` only, so `request_id` never became a
 * filterable field in Sentry Logs — you could search error EVENTS by the
 * `request_id` tag, then pivot to the trace, then read its logs. Two hops for
 * the one question support asks. These tests pin the single hop.
 */
describe('logger — Sentry Logs mirror carries the correlation id', () => {
  it('sends request_id as a Sentry log attribute, not just to stdout', () => {
    inRequest(() => {
      enterRequestContext('req-sentry-1');
      logger.info('mirrored');
    });

    expect(lastAttrs('info').request_id).toBe('req-sentry-1');
  });

  it('carries it on warn and error too', () => {
    inRequest(() => {
      enterRequestContext('req-sentry-2');
      logger.warn('careful');
      logger.error('broken');
    });

    expect(lastAttrs('warn').request_id).toBe('req-sentry-2');
    expect(lastAttrs('error').request_id).toBe('req-sentry-2');
  });

  it('still forwards the call site meta alongside it', () => {
    // The id must be additive — dropping meta to make room would trade one
    // blind spot for another.
    inRequest(() => {
      enterRequestContext('req-sentry-3');
      logger.info('with meta', { organization_id: 'org-9', item_count: 4 });
    });

    const attrs = lastAttrs('info');
    expect(attrs.request_id).toBe('req-sentry-3');
    expect(attrs.organization_id).toBe('org-9');
    expect(attrs.item_count).toBe(4);
  });

  it('lets an explicit meta request_id win, matching stdout precedence', () => {
    inRequest(() => {
      enterRequestContext('req-local');
      logger.info('relayed', { request_id: 'req-from-agent' });
    });

    expect(lastAttrs('info').request_id).toBe('req-from-agent');
  });

  it('omits the field entirely outside a request', () => {
    logger.info('no request');

    expect(lastAttrs('info').request_id).toBeUndefined();
  });

  it('keeps debug out of Sentry to bound log volume', () => {
    inRequest(() => {
      enterRequestContext('req-debug');
      logger.debug('noisy');
    });

    expect(sentryLogger.debug).not.toHaveBeenCalled();
  });
});
