// @vitest-environment node
//
// Node, not jsdom, for the same reason as logger-sentry-mirror: `captureIssue`
// is guarded by `typeof window === 'undefined'`, so under this project's default
// jsdom environment every assertion here would pass vacuously.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { sentryLogger, captureMessage } = vi.hoisted(() => ({
  sentryLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  captureMessage: vi.fn(),
}));
vi.mock('@sentry/nextjs', () => ({
  logger: sentryLogger,
  captureMessage,
  getTraceData: () => ({}),
}));

import { logger } from '@/lib/logger';

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('logger.alert', () => {
  // The gap this exists to close: Sentry LOGS do not create issues, and this
  // project's alert rules fire on issue lifecycle events — so `logger.error`
  // reaches a dashboard nobody is watching at 04:00.
  it('creates a Sentry ISSUE, which logger.error does not', () => {
    logger.error('a thing failed', { orgId: 'org-1' });
    expect(captureMessage).not.toHaveBeenCalled();

    logger.alert('a thing failed and somebody must act', { orgId: 'org-1' });
    expect(captureMessage).toHaveBeenCalledTimes(1);
    expect(captureMessage).toHaveBeenCalledWith(
      'a thing failed and somebody must act',
      expect.objectContaining({ level: 'error' }),
    );
  });

  it('still writes the ordinary error line and log mirror', () => {
    logger.alert('site went dark', { orgId: 'org-9' });
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(sentryLogger.error).toHaveBeenCalledTimes(1);
  });

  it('carries the meta through as issue context', () => {
    logger.alert('reminder owed', { subscriptionId: 'sub_1' });
    expect(captureMessage.mock.calls[0]?.[1]).toMatchObject({
      extra: expect.objectContaining({ subscriptionId: 'sub_1' }),
    });
  });

  it('forwards an explicit fingerprint to the Sentry issue without adding it to log metadata', () => {
    const fingerprint = ['camera-health', 'reads_failing', 'org-1'];
    logger.alert(
      'camera health: reads failing [org-1]',
      { organization_id: 'org-1' },
      { fingerprint },
    );
    expect(captureMessage).toHaveBeenCalledExactlyOnceWith('camera health: reads failing [org-1]', {
      level: 'error',
      fingerprint,
      extra: { organization_id: 'org-1' },
    });
    expect(sentryLogger.error).toHaveBeenCalledExactlyOnceWith(
      'camera health: reads failing [org-1]',
      { organization_id: 'org-1' },
    );
  });

  it('keeps default Sentry grouping when no fingerprint is requested', () => {
    logger.alert('reminder owed', { subscriptionId: 'sub_1' });
    expect(captureMessage.mock.calls[0]?.[1]).not.toHaveProperty('fingerprint');
  });

  // An issue is just another place a secret passed in meta would land in the
  // clear, so it goes through the same scrubbing as the stdout sink.
  it('scrubs secrets out of the issue context', () => {
    logger.alert('bad', { authorization: 'Bearer super-secret-token' });
    const extra = (captureMessage.mock.calls[0]?.[1] as { extra: Record<string, unknown> }).extra;
    expect(JSON.stringify(extra)).not.toContain('super-secret-token');
  });

  it('never lets a telemetry failure break the caller', () => {
    captureMessage.mockImplementation(() => {
      throw new Error('sentry down');
    });
    expect(() => logger.alert('still fine', {})).not.toThrow();
  });
});
