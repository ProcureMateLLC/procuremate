import { describe, expect, it, vi } from 'vitest';

vi.mock('electron-log', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import { buildPreviousExitEnv, type HelperExit, type HelperGiveUp } from '../src/helper-supervisor';

const exit: HelperExit = { kind: 'crash', code: 1, signal: null };
const giveUp: HelperGiveUp = {
  kind: 'watchdog',
  at: '2026-10-19T15:30:00.000Z',
  attempts: 3,
};

describe('buildPreviousExitEnv', () => {
  it('omits a fresh supervisor report even with a retained crash count', () => {
    expect(
      buildPreviousExitEnv({
        lastExit: null,
        consecutiveCrashes: 7,
        giveUp: null,
      }),
    ).toBeUndefined();
  });

  it('reports only the strict Helper contract fields', () => {
    const input = {
      lastExit: { ...exit, internalDiagnostic: 'private' },
      consecutiveCrashes: 4,
      giveUp: { ...giveUp, privateContext: 'private' },
    };
    const value = buildPreviousExitEnv(input);
    expect(value).toBeDefined();
    expect(JSON.parse(value!)).toEqual({
      kind: 'crash',
      exit_code: 1,
      signal: null,
      consecutive_crashes: 4,
      gave_up: { kind: 'watchdog', at: giveUp.at },
    });
    expect(value).not.toContain('attempts');
    expect(value).not.toContain('"v"');
    expect(value).not.toContain('private');
  });

  it.each(['crash', 'forced', 'watchdog'] as const)(
    'keeps the observed %s exit attribution',
    (kind) => {
      expect(
        JSON.parse(
          buildPreviousExitEnv({
            lastExit: { kind, code: null, signal: 'SIGKILL' },
            consecutiveCrashes: 2,
            giveUp: null,
          })!,
        ),
      ).toEqual({
        kind,
        exit_code: null,
        signal: 'SIGKILL',
        consecutive_crashes: 2,
        gave_up: null,
      });
    },
  );

  it.each([0, -2147483648, 3221225477, 4294967295])(
    'preserves signed POSIX and unsigned Windows exit code %s',
    (code) => {
      expect(
        JSON.parse(
          buildPreviousExitEnv({
            lastExit: { ...exit, code },
            consecutiveCrashes: 1,
            giveUp: null,
          })!,
        ),
      ).toMatchObject({ exit_code: code });
    },
  );

  it('reports a watchdog give-up before an exit code is available', () => {
    expect(
      JSON.parse(
        buildPreviousExitEnv({
          lastExit: null,
          consecutiveCrashes: 0,
          giveUp,
        })!,
      ),
    ).toEqual({
      kind: 'watchdog',
      exit_code: null,
      signal: null,
      consecutive_crashes: 0,
      gave_up: { kind: 'watchdog', at: giveUp.at },
    });
  });

  it('bounds indefinite retries to the Helper parser ceiling', () => {
    expect(
      JSON.parse(
        buildPreviousExitEnv({
          lastExit: exit,
          consecutiveCrashes: 101,
          giveUp: null,
        })!,
      ),
    ).toMatchObject({ consecutive_crashes: 100 });
  });

  it('does not mutate the supervisor state while building a report', () => {
    const input = Object.freeze({
      lastExit: Object.freeze({ ...exit }),
      consecutiveCrashes: 3,
      giveUp: Object.freeze({ ...giveUp }),
    });
    expect(buildPreviousExitEnv(input)).toBeDefined();
    expect(input.giveUp.attempts).toBe(3);
    expect(input.lastExit).toEqual(exit);
  });
});
