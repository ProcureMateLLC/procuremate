import { describe, expect, it } from 'vitest';
import {
  autoInstallDeferralReason,
  HelperQuietPeriod,
  shouldAutoInstall,
} from '../src/auto-install-policy';
import type { CameraRuntimeDiagnostics } from '../src/contracts';

const hour = 60 * 60 * 1_000;
const ready = {
  downloadedAtMs: 0,
  nowMs: 2 * hour,
  idleSeconds: 1_800,
  localHour: 1,
  lastAutoAttemptMs: null,
  sessionEnding: false,
  helperQuietSeconds: 120,
};
describe('idle update installation policy', () => {
  it.each([
    ['before grace', { nowMs: 2 * hour - 1 }, false],
    ['active computer', { idleSeconds: 1_799 }, false],
    ['quiet and idle', {}, true],
    ['daytime', { localHour: 14 }, false],
    ['three days waiting', { localHour: 14, nowMs: 72 * hour }, true],
    ['still active after three days', { localHour: 14, nowMs: 72 * hour, idleSeconds: 0 }, false],
    ['recent failed attempt', { nowMs: 80 * hour, lastAutoAttemptMs: 57 * hour }, false],
    ['backoff complete', { nowMs: 80 * hour, lastAutoAttemptMs: 56 * hour }, true],
    ['midnight', { localHour: 0 }, false],
    ['1 AM', { localHour: 1 }, true],
    ['4 AM', { localHour: 4 }, true],
    ['5 AM', { localHour: 5 }, false],
    ['clock moved back', { nowMs: -hour }, false],
    ['Windows session is ending', { sessionEnding: true }, false],
    ['Helper has work in flight', { helperQuietSeconds: null }, false],
    ['Helper just produced a result', { helperQuietSeconds: 119.999 }, false],
  ])('%s', (_name, input, expected) => {
    expect(shouldAutoInstall({ ...ready, ...input })).toBe(expected);
  });

  it('gives one reason when several conditions defer the same tick', () => {
    expect(
      autoInstallDeferralReason({
        ...ready,
        sessionEnding: true,
        helperQuietSeconds: null,
        idleSeconds: 0,
      }),
    ).toBe('Windows session is ending');
    expect(autoInstallDeferralReason(ready)).toBeNull();
  });
});

const events = {
  queued: 0,
  retainedBytes: 0,
  dropped: 0,
  replaced: 0,
  completed: 1,
  failed: 0,
  oldestSeconds: null,
  activeSeconds: null,
  lastDropSecondsAgo: null,
};
const diagnostics: CameraRuntimeDiagnostics = {
  cameras: [],
  frames: events,
  events,
  resultCount: 1,
  lastResultSeconds: 300,
  p95ResultSeconds: 300,
  maxResultSeconds: 300,
  warning: null,
};
const helper = {
  agentId: 'linked-helper',
  phase: 'running' as const,
  restartCount: 0,
  diagnostics,
};

describe('Helper quiet period', () => {
  it('requires observed quiet time instead of treating result processing latency as age', () => {
    const quiet = new HelperQuietPeriod();
    expect(quiet.observe(helper, 0)).toBe(0);
    expect(quiet.observe(helper, 119_999)).toBe(119.999);
    expect(quiet.observe(helper, 120_000)).toBe(120);
    expect(
      quiet.observe({ ...helper, diagnostics: { ...diagnostics, resultCount: 2 } }, 121_000),
    ).toBe(0);
  });

  it.each([
    ['queued event', { ...events, queued: 1 }],
    ['active event just started', { ...events, activeSeconds: 0 }],
    ['active event', { ...events, activeSeconds: 10 }],
  ])('starts a new quiet interval after %s drains', (_label, busy) => {
    const quiet = new HelperQuietPeriod();
    quiet.observe(helper, 0);
    expect(
      quiet.observe({ ...helper, diagnostics: { ...diagnostics, events: busy } }, 120_000),
    ).toBeNull();
    expect(quiet.observe(helper, 121_000)).toBe(0);
    expect(quiet.observe(helper, 241_000)).toBe(120);
  });

  it('waits while a running Helper is still recording a reach', () => {
    const quiet = new HelperQuietPeriod();
    quiet.observe(helper, 0);
    const recording = { ...helper, diagnostics: { ...diagnostics, pipelineClips: 1 } };
    expect(quiet.observe(recording, 120_000)).toBeNull();
    expect(
      quiet.observe({ ...helper, diagnostics: { ...diagnostics, pipelineClips: 0 } }, 121_000),
    ).toBe(0);
    expect(quiet.observe(helper, 241_000)).toBe(120);
  });

  it.each(['starting', 'degraded', 'stopped'] as const)(
    'ignores a recording count a %s Helper left behind',
    (phase) => {
      const quiet = new HelperQuietPeriod();
      quiet.observe(helper, 0);
      expect(
        quiet.observe(
          { ...helper, phase, diagnostics: { ...diagnostics, pipelineClips: 1 } },
          120_000,
        ),
      ).toBe(120);
    },
  );

  it('lets a recording count frozen for ten minutes through after three days', () => {
    const quiet = new HelperQuietPeriod();
    const stuck = { ...helper, diagnostics: { ...diagnostics, pipelineClips: 1 } };
    expect(quiet.observe(stuck, 72 * hour, 72 * hour)).toBeNull();
    expect(quiet.observe(stuck, 72 * hour + 600_000, 72 * hour + 600_000)).toBe(600);
  });

  it.each(['starting', 'running', 'degraded', 'stopped'] as const)(
    'uses available diagnostics in the %s phase',
    (phase) => {
      const quiet = new HelperQuietPeriod();
      quiet.observe(helper, 0);
      expect(quiet.observe({ ...helper, phase }, 120_000)).toBe(120);
      expect(
        quiet.observe(
          { ...helper, phase, diagnostics: { ...diagnostics, resultCount: 2 } },
          121_000,
        ),
      ).toBe(0);
      expect(quiet.observe({ ...helper, phase, diagnostics }, 122_000)).toBe(0);
    },
  );

  it.each([
    ['missing diagnostics', { ...helper, diagnostics: null }],
    ['absent diagnostics', { ...helper, diagnostics: undefined }],
    ['no Helper', null],
  ])('does not invent work in flight for %s', (_label, unavailable) => {
    const quiet = new HelperQuietPeriod();
    expect(quiet.observe(unavailable, 0)).toBe(Infinity);
    expect(
      shouldAutoInstall({
        ...ready,
        nowMs: 72 * hour,
        localHour: 14,
        helperQuietSeconds: quiet.observe(unavailable, 0),
      }),
    ).toBe(true);
  });

  it('remembers a known recent result while diagnostics are temporarily unavailable', () => {
    const quiet = new HelperQuietPeriod();
    quiet.observe(helper, 0);
    const changed = { ...helper, diagnostics: { ...diagnostics, resultCount: 2 } };
    expect(quiet.observe(changed, 120_000)).toBe(0);
    expect(quiet.observe({ ...helper, diagnostics: null }, 121_000)).toBe(1);
    expect(quiet.observe(null, 240_000)).toBe(120);
    expect(quiet.observe(changed, 241_000)).toBe(121);
  });

  it('uses result-count changes even when the event queue diagnostics are unavailable', () => {
    const quiet = new HelperQuietPeriod();
    quiet.observe(helper, 0);
    const changed = {
      ...helper,
      phase: 'degraded' as const,
      diagnostics: { ...diagnostics, events: null, resultCount: 2 },
    };
    expect(quiet.observe(changed, 120_000)).toBe(0);
    expect(quiet.observe(changed, 240_000)).toBe(120);
  });

  it.each(['starting', 'running', 'degraded', 'stopped'] as const)(
    'defers live queued or active events in the %s phase after three days',
    (phase) => {
      for (const busy of [
        { ...events, queued: 1, oldestSeconds: 0 },
        { ...events, activeSeconds: 0 },
      ]) {
        const quiet = new HelperQuietPeriod();
        const seconds = quiet.observe(
          { ...helper, phase, diagnostics: { ...diagnostics, events: busy } },
          72 * hour,
          72 * hour,
        );
        expect(seconds).toBeNull();
        expect(
          shouldAutoInstall({
            ...ready,
            nowMs: 72 * hour,
            localHour: 14,
            helperQuietSeconds: seconds,
          }),
        ).toBe(false);
        const advancing = {
          ...busy,
          oldestSeconds: busy.queued ? 600 : null,
          activeSeconds: busy.activeSeconds === null ? null : 600,
        };
        expect(
          quiet.observe(
            { ...helper, phase, diagnostics: { ...diagnostics, events: advancing } },
            72 * hour + 600_000,
            72 * hour + 600_000,
          ),
        ).toBeNull();
      }
    },
  );

  it.each([
    ['queued', { ...events, queued: 1, oldestSeconds: 10 }],
    ['active', { ...events, activeSeconds: 10 }],
  ])(
    'permits a dead or hung %s snapshot only after three days and ten unchanged minutes',
    (_label, busy) => {
      const quiet = new HelperQuietPeriod();
      const stopped = {
        ...helper,
        phase: 'degraded' as const,
        diagnostics: { ...diagnostics, events: busy },
      };
      const first = 72 * hour - 600_000;
      expect(quiet.observe(stopped, first, first)).toBeNull();
      expect(quiet.observe(stopped, first + 599_999, first + 599_999)).toBeNull();
      // Status publication without an update age must not restart the stagnation clock.
      expect(quiet.observe(stopped, 72 * hour)).toBeNull();
      expect(quiet.observe(stopped, 72 * hour, 72 * hour - 1)).toBeNull();
      const seconds = quiet.observe(stopped, 72 * hour, 72 * hour);
      expect(seconds).toBe(600);
      expect(
        shouldAutoInstall({
          ...ready,
          nowMs: 72 * hour,
          localHour: 14,
          helperQuietSeconds: seconds,
        }),
      ).toBe(true);
    },
  );

  it('does not treat the first busy snapshot at the three-day limit as stale', () => {
    const quiet = new HelperQuietPeriod();
    const busy = {
      ...helper,
      diagnostics: { ...diagnostics, events: { ...events, activeSeconds: 20 } },
    };
    expect(quiet.observe(busy, 72 * hour, 72 * hour)).toBeNull();
    expect(quiet.observe(busy, 72 * hour + 599_999, 72 * hour + 599_999)).toBeNull();
  });

  it.each([
    ['Helper restart', { restartCount: 1 }],
    ['workspace switch', { agentId: 'different-helper' }],
    [
      'result arrives',
      { diagnostics: { ...diagnostics, resultCount: 2, events: { ...events, activeSeconds: 10 } } },
    ],
    [
      'queue changes',
      { diagnostics: { ...diagnostics, events: { ...events, queued: 1, activeSeconds: 10 } } },
    ],
    [
      'active age resets',
      { diagnostics: { ...diagnostics, events: { ...events, activeSeconds: 0 } } },
    ],
  ])('restarts the unchanged-busy interval when %s', (_label, change) => {
    const quiet = new HelperQuietPeriod();
    const busy = {
      ...helper,
      diagnostics: { ...diagnostics, events: { ...events, activeSeconds: 10 } },
    };
    quiet.observe(busy, 0, 72 * hour);
    expect(quiet.observe({ ...busy, ...change }, 600_000, 72 * hour)).toBeNull();
  });

  it('restarts the unchanged-busy interval after a backward clock step or missing snapshot', () => {
    const quiet = new HelperQuietPeriod();
    const busy = {
      ...helper,
      diagnostics: { ...diagnostics, events: { ...events, activeSeconds: 10 } },
    };
    quiet.observe(busy, 600_000, 72 * hour);
    expect(quiet.observe(busy, 500_000, 72 * hour)).toBeNull();
    expect(quiet.observe(busy, 1_099_999, 72 * hour)).toBeNull();
    quiet.observe(null, 1_100_000, 72 * hour);
    expect(quiet.observe(busy, 1_200_000, 72 * hour)).toBeNull();
  });

  it.each([
    ['Helper restart', { ...helper, restartCount: 1 }],
    ['workspace switch', { ...helper, agentId: 'different-helper' }],
    ['reset result counter', { ...helper, diagnostics: { ...diagnostics, resultCount: 0 } }],
  ])('restarts the quiet period after %s', (_label, changed) => {
    const quiet = new HelperQuietPeriod();
    quiet.observe(helper, 0);
    expect(quiet.observe(changed, 120_000)).toBe(0);
  });

  it('restarts the quiet period after a backward clock step', () => {
    const quiet = new HelperQuietPeriod();
    quiet.observe(helper, 120_000);
    expect(quiet.observe(helper, 119_000)).toBe(0);
    expect(quiet.observe(helper, 239_000)).toBe(120);
  });
});
