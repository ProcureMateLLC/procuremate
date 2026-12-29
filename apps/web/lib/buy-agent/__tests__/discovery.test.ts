import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { runDiscoverySweep } from '../discovery';
import { resetEnvCache } from '@/lib/env';

const NOW = 1_700_000_000_000;
const okEnv = () => null;

describe('runDiscoverySweep — killswitch (flag off)', () => {
  const original = process.env.PRICE_DISCOVERY_ENABLED;
  beforeEach(() => {
    process.env.PRICE_DISCOVERY_ENABLED = 'false';
    resetEnvCache();
  });
  afterEach(() => {
    if (original === undefined) delete process.env.PRICE_DISCOVERY_ENABLED;
    else process.env.PRICE_DISCOVERY_ENABLED = original;
    resetEnvCache();
  });

  it('does NOTHING when the flag is off — never researches', async () => {
    const runSweep = vi.fn();
    const markSwept = vi.fn();
    const res = await runDiscoverySweep({} as never, 'org-1', {
      runSweep,
      markSwept,
      missingEnv: okEnv,
    });
    expect(res.ran).toBe(false);
    expect(res.reason).toBe('disabled');
    expect(runSweep).not.toHaveBeenCalled();
    expect(markSwept).not.toHaveBeenCalled();
  });
});

describe('runDiscoverySweep — flag on', () => {
  const original = process.env.PRICE_DISCOVERY_ENABLED;
  beforeEach(() => {
    process.env.PRICE_DISCOVERY_ENABLED = 'true';
    process.env.PRICE_DISCOVERY_MIN_INTERVAL_HOURS = '24';
    resetEnvCache();
  });
  afterEach(() => {
    if (original === undefined) delete process.env.PRICE_DISCOVERY_ENABLED;
    else process.env.PRICE_DISCOVERY_ENABLED = original;
    delete process.env.PRICE_DISCOVERY_MIN_INTERVAL_HOURS;
    resetEnvCache();
  });

  it('refuses to run (loud) when research env is missing — no silent no-op', async () => {
    const runSweep = vi.fn();
    const markSwept = vi.fn();
    const res = await runDiscoverySweep({} as never, 'org-1', {
      runSweep,
      markSwept,
      missingEnv: () => 'TAVILY_API_KEY',
    });
    expect(res.ran).toBe(false);
    expect(res.reason).toBe('missing_env');
    expect(runSweep).not.toHaveBeenCalled();
    expect(markSwept).not.toHaveBeenCalled();
  });

  it('skips when the minimum interval has not elapsed', async () => {
    const runSweep = vi.fn();
    const markSwept = vi.fn();
    const res = await runDiscoverySweep({} as never, 'org-1', {
      runSweep,
      markSwept,
      missingEnv: okEnv,
      now: NOW,
      // last swept 1h ago — well within the 24h interval.
      getLastSweepAt: () => Promise.resolve(NOW - 3_600_000),
    });
    expect(res.ran).toBe(false);
    expect(res.reason).toBe('too_soon');
    expect(runSweep).not.toHaveBeenCalled();
    expect(markSwept).not.toHaveBeenCalled();
  });

  it('researches and marks the sweep when never run before', async () => {
    const runSweep = vi.fn().mockResolvedValue({ researched: 5, created: 2 });
    const markSwept = vi.fn().mockResolvedValue(undefined);
    const res = await runDiscoverySweep({} as never, 'org-1', {
      runSweep,
      markSwept,
      missingEnv: okEnv,
      now: NOW,
      getLastSweepAt: () => Promise.resolve(0),
    });
    expect(res.ran).toBe(true);
    expect(res.researched).toBe(5);
    expect(res.created).toBe(2);
    expect(runSweep).toHaveBeenCalledOnce();
    expect(markSwept).toHaveBeenCalledWith(expect.anything(), 'org-1', NOW);
  });

  it('runs again once the interval has elapsed', async () => {
    const runSweep = vi.fn().mockResolvedValue({ researched: 1, created: 0 });
    const res = await runDiscoverySweep({} as never, 'org-1', {
      runSweep,
      markSwept: () => Promise.resolve(),
      missingEnv: okEnv,
      now: NOW,
      // last swept 25h ago — past the 24h interval (even with slack).
      getLastSweepAt: () => Promise.resolve(NOW - 25 * 3_600_000),
    });
    expect(res.ran).toBe(true);
    expect(runSweep).toHaveBeenCalledOnce();
  });
});
