import { describe, expect, it, vi, beforeEach } from 'vitest';

const captureCheckIn = vi.fn((..._a: unknown[]) => 'check-in-id');
const flush = vi.fn((..._a: unknown[]) => Promise.resolve(true));
vi.mock('@sentry/nextjs', () => ({
  captureCheckIn: (...a: unknown[]) => captureCheckIn(...a),
  flush: (...a: unknown[]) => flush(...a),
}));

import { withCronMonitor } from '@/lib/observability/cron';

describe('withCronMonitor', () => {
  beforeEach(() => {
    captureCheckIn.mockClear();
    flush.mockClear();
  });

  it('reports ok and returns the handler result on success', async () => {
    const out = await withCronMonitor('urgency-sweep', () => Promise.resolve(42));
    expect(out).toBe(42);
    expect(captureCheckIn).toHaveBeenCalledTimes(2);
    expect(captureCheckIn.mock.calls[0]?.[0]).toMatchObject({
      monitorSlug: 'urgency-sweep',
      status: 'in_progress',
    });
    expect(captureCheckIn.mock.calls[1]?.[0]).toMatchObject({ status: 'ok' });
    // Must flush so the terminal check-in is delivered before Vercel freezes the
    // function (otherwise Sentry raises a false timeout — PM-234/PM-236).
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('upserts the monitor schedule for a known cron slug', async () => {
    await withCronMonitor('urgency-sweep', () => Promise.resolve(null));
    // The in_progress check-in carries the crontab config so a missed run alerts.
    expect(captureCheckIn.mock.calls[0]?.[1]).toMatchObject({
      schedule: { type: 'crontab', value: '*/30 * * * *' },
    });
  });

  it('omits monitor config for an unknown slug', async () => {
    await withCronMonitor('x', () => Promise.resolve(null));
    expect(captureCheckIn.mock.calls[0]?.[1]).toBeUndefined();
  });

  it('reports error and re-throws on failure', async () => {
    await expect(withCronMonitor('x', () => Promise.reject(new Error('fail')))).rejects.toThrow(
      'fail',
    );
    expect(captureCheckIn.mock.calls[1]?.[0]).toMatchObject({ status: 'error' });
    // The error check-in must also be flushed before the function suspends.
    expect(flush).toHaveBeenCalledTimes(1);
  });
});
