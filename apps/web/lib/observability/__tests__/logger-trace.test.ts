import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

const getTraceData = vi.fn();
vi.mock('@sentry/nextjs', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  getTraceData: () => getTraceData() as unknown,
}));

import { logger } from '@/lib/logger';

let spy: MockInstance<(...args: unknown[]) => void>;

function lastEntry(): Record<string, unknown> {
  const calls = spy.mock.calls;
  const first = calls[calls.length - 1]?.[0];
  return JSON.parse(typeof first === 'string' ? first : '{}') as Record<string, unknown>;
}

beforeEach(() => {
  getTraceData.mockReset();
  spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => spy.mockRestore());

describe('logger — automatic trace correlation', () => {
  it('adds trace_id and span_id from the active Sentry trace', () => {
    getTraceData.mockReturnValue({
      'sentry-trace': '0123456789abcdef0123456789abcdef-fedcba9876543210-1',
    });

    logger.info('correlated');

    const e = lastEntry();
    expect(e.trace_id).toBe('0123456789abcdef0123456789abcdef');
    expect(e.span_id).toBe('fedcba9876543210');
  });

  it('emits the line normally when Sentry is uninitialised', () => {
    // The normal state in unit tests and in local dev without a DSN.
    // getTraceData() throws there; enrichment must never break a log line.
    getTraceData.mockImplementation(() => {
      throw new Error('Sentry not initialised');
    });

    expect(() => logger.info('no sentry')).not.toThrow();

    const e = lastEntry();
    expect(e.message).toBe('no sentry');
    expect(e.trace_id).toBeUndefined();
  });

  it('tolerates a malformed sentry-trace without emitting junk', () => {
    getTraceData.mockReturnValue({ 'sentry-trace': '' });

    logger.info('empty trace');

    expect(lastEntry().trace_id).toBeUndefined();
  });

  it('lets an explicit meta trace_id win over this process own', () => {
    // The agent ingestion path relays an upstream trace; it must not be
    // silently overwritten by the trace of the request that received it.
    getTraceData.mockReturnValue({
      'sentry-trace': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-1',
    });

    logger.info('relayed', { trace_id: 'upstream-trace-from-agent' });

    expect(lastEntry().trace_id).toBe('upstream-trace-from-agent');
  });
});
