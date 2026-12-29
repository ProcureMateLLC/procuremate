import { describe, expect, it } from 'vitest';
import {
  agentCountersFromHeartbeat,
  buildLifecycle,
  clampCounterMap,
  readCameraCounters,
  readPreviousExit,
  readQueuedResults,
  readRunId,
  readStopReason,
} from '../heartbeat-telemetry';

describe('readStopReason', () => {
  it.each(['app_quit', 'update', 'restart', 'system_shutdown', 'user_logoff', 'signal', 'unknown'])(
    'preserves the allowed reason %s',
    (reason) => {
      expect(readStopReason(reason)).toBe(reason);
    },
  );

  it.each([
    ['an unrecognized string', 'evil'],
    ['an empty string', ''],
    ['a differently cased reason', 'App_Quit'],
    ['a padded reason', ' app_quit '],
    ['a missing value', undefined],
    ['null', null],
    ['a number', 42],
    ['a boolean', true],
    ['an object', { reason: 'app_quit' }],
    ['an array', ['app_quit']],
  ])('returns unknown for %s', (_label, value) => {
    expect(readStopReason(value)).toBe('unknown');
  });
});

const camera = '11111111-1111-4111-a111-111111111111';
const runId = '22222222-2222-4222-a222-222222222222';

describe('camera counter reader', () => {
  it('rejects two spellings of the same camera rather than duplicating its counters', () => {
    expect(
      readCameraCounters({ [camera]: { frames: 2 }, [camera.toUpperCase()]: { frames: 3 } }),
    ).toEqual({ kind: 'malformed' });
  });
  it('distinguishes absence from malformed input and removes empty counters', () => {
    expect(readCameraCounters(undefined)).toEqual({ kind: 'absent' });
    expect(readCameraCounters(null)).toEqual({ kind: 'malformed' });
    expect(
      readCameraCounters({ [camera]: { frames: 0, reads: 2 }, [runId]: { frames: 0 } }),
    ).toEqual({ kind: 'counted', byCamera: { [camera]: { reads: 2 } } });
  });
  it.each([
    { Frames: 1 },
    { frames: -1 },
    { frames: 1.5 },
    { frames: 10_000_001 },
    Object.fromEntries(Array.from({ length: 65 }, (_, i) => ['key_' + i, 1])),
  ])('rejects invalid maps: %j', (map) => {
    expect(readCameraCounters({ [camera]: map })).toEqual({ kind: 'malformed' });
  });
  it('caps camera ids at 25 and requires UUID keys', () => {
    expect(readCameraCounters({ invalid: { frames: 1 } })).toEqual({ kind: 'malformed' });
    expect(
      readCameraCounters(
        Object.fromEntries(
          Array.from({ length: 26 }, (_, i) => [
            'aa000000-0000-4000-8000-' + String(i).padStart(12, '0'),
            { frames: 1 },
          ]),
        ),
      ),
    ).toEqual({ kind: 'malformed' });
  });
});

describe('previous exit reader', () => {
  it('accepts Windows unsigned native exit codes and the exact supervisor shape', () => {
    const exit = {
      kind: 'crash',
      exit_code: 3221225477,
      signal: null,
      consecutive_crashes: 3,
      gave_up: { kind: 'crash', at: '2026-10-19T12:00:00Z' },
    };
    expect(readPreviousExit(exit)).toEqual(exit);
    expect(
      readPreviousExit({ kind: 'clean', reason: 'app_quit', exit_code: 0, gave_up: null }),
    ).toEqual({ kind: 'clean', reason: 'app_quit', exit_code: 0, gave_up: null });
  });
  it.each([
    { kind: 'crash', v: 1 },
    { kind: 'crash', gave_up: { kind: 'crash', at: '2026-10-19T12:00:00Z', attempts: 3 } },
    { kind: 'crash', exit_code: 4294967296 },
    { kind: 'crash', exit_code: -2147483649 },
    { kind: 'crash', exit_code: 1.5 },
    { kind: 'crash', signal: 'sigkill' },
    { kind: 'crash', consecutive_crashes: 101 },
    { kind: 'crash', gave_up: { kind: 'watchdog', at: 'not a date' } },
    { kind: 'other' },
    undefined,
    null,
  ])('rejects malformed or extra exit data: %j', (value) =>
    expect(readPreviousExit(value)).toBeNull(),
  );
});

describe('bounded heartbeat fields', () => {
  it('accepts only a UUID run id and a bounded whole queue length', () => {
    expect(readRunId(runId)).toBe(runId);
    expect(readRunId('private arbitrary text')).toBeNull();
    expect(readQueuedResults(1_000_000)).toBe(1_000_000);
    for (const value of [undefined, null, -1, 1.5, 1_000_001, '2'])
      expect(readQueuedResults(value)).toBeNull();
  });
  it('always counts a heartbeat and takes delta counters, never totals', () => {
    expect(
      agentCountersFromHeartbeat({
        silentLosses: {
          kind: 'counted',
          newSinceReport: { held_to_lens: { since_report: 2, total: 19 } },
        },
        questions: {
          kind: 'counted',
          newSinceReport: { read_failed: { since_report: 3, total: 40 } },
        },
        droppedSinceReport: 4,
        queuedResults: 7,
        recognitionReady: false,
      }),
    ).toEqual({
      heartbeats: 1,
      loss_held_to_lens: 2,
      question_read_failed: 3,
      dropped_results: 4,
      queued_results_max: 7,
      not_ready_heartbeats: 1,
    });
  });
  it.each([undefined, true])(
    'never mistakes unknown readiness for a failure: %s',
    (recognitionReady) => {
      expect(
        agentCountersFromHeartbeat({
          silentLosses: { kind: 'malformed' },
          questions: { kind: 'absent' },
          droppedSinceReport: 0,
          queuedResults: 0,
          recognitionReady,
        }),
      ).toEqual({ heartbeats: 1 });
    },
  );
  it('retains priority counters before lexically sorted causes and caps values', () => {
    const counters = {
      ...Object.fromEntries(
        Array.from({ length: 32 }, (_, i) => ['question_' + String(i).padStart(2, '0'), 1]),
      ),
      ...Object.fromEntries(
        Array.from({ length: 32 }, (_, i) => ['loss_' + String(i).padStart(2, '0'), 1]),
      ),
      not_ready_heartbeats: 1,
      queued_results_max: 20_000_000,
      dropped_results: 1,
      heartbeats: 1,
    };
    const result = clampCounterMap(counters);
    expect(Object.keys(result.counters)).toEqual([
      'heartbeats',
      'dropped_results',
      'queued_results_max',
      'not_ready_heartbeats',
      ...Array.from({ length: 32 }, (_, i) => 'loss_' + String(i).padStart(2, '0')),
      ...Array.from({ length: 28 }, (_, i) => 'question_' + String(i).padStart(2, '0')),
    ]);
    expect(result.dropped).toBe(4);
    expect(result.counters.queued_results_max).toBe(10_000_000);
  });
  it('drops invalid keys, noninteger or negative values and unrelated keys', () => {
    expect(
      clampCounterMap({
        heartbeats: 1,
        Frames: 1,
        loss_bad: -1,
        loss_fraction: 1.5,
        loss_infinite: Infinity,
        other: 1,
      }),
    ).toEqual({ counters: { heartbeats: 1 }, dropped: 5 });
  });
});

describe('lifecycle event builder', () => {
  it('records offline with a known reason and a stable reported run id', () => {
    expect(
      buildLifecycle({
        offline: true,
        stopReason: 'system_shutdown',
        runId,
        previousExit: null,
        agentVersion: '0.3.18',
      }),
    ).toEqual({
      kind: 'stopped',
      run_id: runId,
      reason: 'system_shutdown',
      agent_version: '0.3.18',
    });
  });
  it('gives a legacy offline event a UUID and omits an unbounded version', () => {
    const value = buildLifecycle({
      offline: true,
      stopReason: 'unknown',
      runId: null,
      previousExit: null,
      agentVersion: 'x'.repeat(33),
    });
    expect(value?.kind).toBe('stopped');
    expect(readRunId(value?.run_id)).toBeTruthy();
    expect(value).not.toHaveProperty('agent_version');
  });
  it('reports a previous exit once per new run and otherwise sends no lifecycle event', () => {
    const previousExit = { kind: 'unclean' as const };
    expect(
      buildLifecycle({
        offline: false,
        stopReason: 'unknown',
        runId,
        previousExit,
        agentVersion: '0.3.18',
      }),
    ).toEqual({
      kind: 'started',
      run_id: runId,
      previous_exit: previousExit,
      agent_version: '0.3.18',
    });
    expect(
      buildLifecycle({
        offline: false,
        stopReason: 'unknown',
        runId: null,
        previousExit,
        agentVersion: undefined,
      }),
    ).toBeNull();
    expect(
      buildLifecycle({
        offline: false,
        stopReason: 'unknown',
        runId,
        previousExit: null,
        agentVersion: undefined,
      }),
    ).toBeNull();
  });
});
