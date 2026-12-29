import { describe, expect, it } from 'vitest';
import {
  nextFailureMemory,
  RECENT_FAILURE_WINDOW_MS,
  summarizeDiagnostics,
  type FailureMemory,
} from '../src/camera-diagnostics';
import { summarizeRuntimeState } from '../src/helper-supervisor';

const queue = {
  queued: 0,
  retained_bytes: 0,
  dropped: 0,
  replaced: 0,
  completed: 0,
  failed: 0,
  oldest_seconds: null,
  active_seconds: null,
  last_drop_seconds_ago: null,
};
const snapshot = {
  cameras: [
    {
      camera_id: 'b9400000-0000-4000-8000-000000000001',
      state: 'live',
      frame_age_seconds: 0.1,
      decoded_frames: 40,
      capture_failures: 0,
    },
  ],
  frames: queue,
  events: queue,
  result_latency: {
    results: 0,
    sample_count: 0,
    last_seconds: null,
    p95_seconds: null,
    max_seconds: null,
  },
};

describe('local camera diagnostics', () => {
  it('keeps old helpers compatible without inventing measurements', () => {
    expect(summarizeDiagnostics(undefined)).toBeNull();
    expect(summarizeDiagnostics(snapshot)?.lastResultSeconds).toBeNull();
    expect(summarizeDiagnostics(snapshot)?.pipelineClips).toBeNull();
  });

  it.each([
    [2, 2],
    [0, 0],
    [-1, null],
    [1.5, null],
    ['2', null],
  ])('reads the clips still recording (%s) without failing the snapshot', (value, expected) => {
    const result = summarizeDiagnostics({ ...snapshot, pipeline_clips: value });
    expect(result?.warning).toBeNull();
    expect(result?.pipelineClips).toBe(expected);
  });

  it('does not mistake model readiness or a heartbeat for a live frame', () => {
    const result = summarizeRuntimeState(
      {
        paired: true,
        monitoring_worker_ready: true,
        recognition_ready: true,
        diagnostics: {
          ...snapshot,
          cameras: [{ ...snapshot.cameras[0], state: 'stalled', frame_age_seconds: 15 }],
        },
      },
      0,
    );
    expect(result.diagnostics?.warning).toBe('stalled');
    expect(result.diagnostics?.cameras[0]?.state).toBe('stalled');
  });

  it('tells a refused camera login apart from interrupted video (PM-573)', () => {
    const result = summarizeDiagnostics({
      ...snapshot,
      cameras: [
        {
          ...snapshot.cameras[0],
          state: 'stalled',
          frame_age_seconds: null,
          reason: 'login_rejected',
          retry_count: 3,
          next_retry_in_seconds: 540,
        },
      ],
    });
    expect(result?.warning).toBe('login');
    expect(result?.cameras[0]).toEqual({
      cameraId: 'b9400000-0000-4000-8000-000000000001',
      state: 'stalled',
      frameAgeSeconds: null,
      decodedFrames: 40,
      captureFailures: 0,
      loginNeeded: true,
    });
    const offline = summarizeDiagnostics({
      ...snapshot,
      cameras: [{ ...snapshot.cameras[0], state: 'stalled', reason: 'stream_unavailable' }],
    });
    expect(offline?.warning).toBe('stalled');
    expect(offline?.cameras[0]?.loginNeeded).toBe(false);
  });

  it('shows capacity rejection and delays, but allows normal latest-frame replacement', () => {
    expect(
      summarizeDiagnostics({ ...snapshot, frames: { ...queue, dropped: 4, replaced: 4 } })?.warning,
    ).toBeNull();
    expect(
      summarizeDiagnostics({
        ...snapshot,
        events: { ...queue, dropped: 1, last_drop_seconds_ago: 0 },
      })?.warning,
    ).toBe('overloaded');
    expect(
      summarizeDiagnostics({ ...snapshot, events: { ...queue, oldest_seconds: 121 } })?.warning,
    ).toBe('delayed');
    expect(
      summarizeDiagnostics({ ...snapshot, frames: { ...queue, oldest_seconds: 3 } })?.warning,
    ).toBe('overloaded');
    expect(
      summarizeDiagnostics({
        ...snapshot,
        events: { ...queue, dropped: 1, last_drop_seconds_ago: 61 },
      })?.warning,
    ).toBeNull();
  });

  it('rejects malformed diagnostics and never forwards arbitrary local data', () => {
    expect(summarizeDiagnostics({ ...snapshot, frames: { ...queue, queued: NaN } })?.warning).toBe(
      'unavailable',
    );
    expect(summarizeDiagnostics({ unavailable: true })?.warning).toBe('unavailable');
    const result = summarizeDiagnostics({
      ...snapshot,
      rtsp: 'private',
      bridge_token: 'private',
      pixels: 'private',
    });
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it.each(['rtsp://private:secret@camera/live', 'private-token', 'not-a-camera-id'])(
    'refuses non-UUID camera identities: %s',
    (cameraId) => {
      const result = summarizeDiagnostics({
        ...snapshot,
        cameras: [{ ...snapshot.cameras[0], camera_id: cameraId }],
      });
      expect(result?.warning).toBe('unavailable');
      expect(JSON.stringify(result)).not.toContain(cameraId);
    },
  );
});

describe('recent processing failures', () => {
  const start = 1_000_000;

  it.each(['frames', 'events'] as const)(
    'clears unchanged %s failures and warns again when the count increases',
    (stage) => {
      const baseline = nextFailureMemory(summarizeDiagnostics(snapshot), undefined, start);
      const failed = { ...snapshot, [stage]: { ...queue, failed: 1 } };
      const first = summarizeDiagnostics(failed, baseline, start + 1);
      expect(first?.warning).toBe('failed');
      const memory = nextFailureMemory(first, baseline, start + 1);
      const expiredAt = start + 11 * 60_000;
      const unchanged = summarizeDiagnostics(failed, memory, expiredAt);
      expect(unchanged?.warning).toBeNull();
      expect(unchanged?.[stage]?.failed).toBe(1);
      const unchangedMemory = nextFailureMemory(unchanged, memory, expiredAt);
      expect(unchangedMemory?.lastIncreaseAt).toBe(start + 1);
      expect(
        summarizeDiagnostics(
          { ...snapshot, [stage]: { ...queue, failed: 2 } },
          unchangedMemory,
          expiredAt + 1,
        )?.warning,
      ).toBe('failed');
    },
  );

  it('expires exactly ten minutes after the last increase rather than after the last poll', () => {
    const failed = { ...snapshot, frames: { ...queue, failed: 1 } };
    const first = summarizeDiagnostics(failed, undefined, start);
    const memory = nextFailureMemory(first, undefined, start);
    expect(summarizeDiagnostics(failed, memory, start + 10 * 60_000 - 1)?.warning).toBe('failed');
    expect(
      summarizeDiagnostics(failed, memory, start + RECENT_FAILURE_WINDOW_MS)?.warning,
    ).toBeNull();
  });

  it('preserves first-poll cumulative behavior without exposing its memory on IPC', () => {
    const result = summarizeDiagnostics(
      { ...snapshot, events: { ...queue, failed: 5 } },
      undefined,
      start,
    );
    expect(result?.warning).toBe('failed');
    expect(nextFailureMemory(result, undefined, start)).toEqual({
      framesFailed: 0,
      eventsFailed: 5,
      lastIncreaseAt: start,
    });
    expect(result).not.toHaveProperty('lastIncreaseAt');
    expect(nextFailureMemory(summarizeDiagnostics(snapshot), undefined, start)).toEqual({
      framesFailed: 0,
      eventsFailed: 0,
      lastIncreaseAt: null,
    });
  });

  it.each([
    ['login', { cameras: [{ ...snapshot.cameras[0], reason: 'login_rejected' }] }],
    ['stalled', { cameras: [{ ...snapshot.cameras[0], state: 'stalled' }] }],
    ['overloaded', { frames: { ...queue, failed: 1, oldest_seconds: 3 } }],
    ['delayed', { events: { ...queue, oldest_seconds: 121 } }],
  ])('keeps %s ahead of a recent processing failure', (warning, overrides) => {
    const memory: FailureMemory = { framesFailed: 0, eventsFailed: 0, lastIncreaseAt: null };
    expect(
      summarizeDiagnostics(
        { ...snapshot, frames: { ...queue, failed: 1 }, ...overrides },
        memory,
        start,
      )?.warning,
    ).toBe(warning);
  });

  it('does not turn a lower counter into a fresh failure or mutate the prior sample', () => {
    const memory = Object.freeze({ framesFailed: 3, eventsFailed: 2, lastIncreaseAt: start });
    const now = start + 11 * 60_000;
    const result = summarizeDiagnostics(snapshot, memory, now);
    expect(result?.warning).toBeNull();
    expect(nextFailureMemory(result, memory, now)).toEqual({
      framesFailed: 0,
      eventsFailed: 0,
      lastIncreaseAt: start,
    });
    expect(memory).toEqual({ framesFailed: 3, eventsFailed: 2, lastIncreaseAt: start });
  });

  it.each([undefined, null, {}, { ...snapshot, events: { ...queue, failed: NaN } }])(
    'preserves failure memory across missing or unavailable diagnostics',
    (value) => {
      const memory: FailureMemory = { framesFailed: 1, eventsFailed: 0, lastIncreaseAt: start };
      const now = start + 11 * 60_000;
      const result = summarizeDiagnostics(value, memory, now);
      expect(nextFailureMemory(result, memory, now)).toBe(memory);
      expect(nextFailureMemory(result, undefined, now)).toBeUndefined();
      expect(
        summarizeDiagnostics({ ...snapshot, frames: { ...queue, failed: 1 } }, memory, now)
          ?.warning,
      ).toBeNull();
    },
  );
});
