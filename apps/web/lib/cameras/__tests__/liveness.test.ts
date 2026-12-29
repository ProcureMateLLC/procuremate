import { describe, it, expect } from 'vitest';
import {
  CAMERA_STALE_WINDOW_MS,
  cameraStaleCutoff,
  hasCameraCaptureFailure,
  hasUsableCameraVideo,
  isCameraSeenRecently,
  isCameraAwaitingResumeFrame,
  isMonitoringResumeTimestamp,
} from '../liveness';

const NOW = new Date('2026-08-21T15:00:00.000Z');

describe('camera liveness window', () => {
  it('treats a frame inside the window as seen and one past it as stale', () => {
    const inside = new Date(NOW.getTime() - CAMERA_STALE_WINDOW_MS + 1_000).toISOString();
    const edge = new Date(NOW.getTime() - CAMERA_STALE_WINDOW_MS).toISOString();
    const outside = new Date(NOW.getTime() - CAMERA_STALE_WINDOW_MS - 1_000).toISOString();
    expect(isCameraSeenRecently(inside, NOW)).toBe(true);
    expect(isCameraSeenRecently(edge, NOW)).toBe(true);
    expect(isCameraSeenRecently(outside, NOW)).toBe(false);
  });

  it('never counts a missing or unparseable timestamp as seen', () => {
    expect(isCameraSeenRecently(null, NOW)).toBe(false);
    expect(isCameraSeenRecently(undefined, NOW)).toBe(false);
    expect(isCameraSeenRecently('', NOW)).toBe(false);
    expect(isCameraSeenRecently('not a date', NOW)).toBe(false);
  });

  it('cutoff and predicate agree on the boundary, so query and code never disagree', () => {
    const cutoff = cameraStaleCutoff(NOW);
    expect(cutoff).toBe(new Date(NOW.getTime() - CAMERA_STALE_WINDOW_MS).toISOString());
    // Anything strictly before the cutoff is stale; the cutoff itself is seen.
    expect(isCameraSeenRecently(cutoff, NOW)).toBe(true);
    expect(isCameraSeenRecently(new Date(Date.parse(cutoff) - 1).toISOString(), NOW)).toBe(false);
  });
});

describe('resume freshness', () => {
  const resumed = '2026-08-21T14:59:00.000Z';
  it.each(['2026-08-21T14:58:59.999Z', resumed])(
    'does not carry a failure at or before resume into the new attempt: %s',
    (failure) => {
      const frame = '2026-08-21T14:58:00.000Z';
      expect(hasCameraCaptureFailure(frame, failure, resumed)).toBe(false);
      expect(hasUsableCameraVideo(frame, failure, NOW, resumed)).toBe(false);
      expect(hasCameraCaptureFailure(frame, failure)).toBe(true);
    },
  );
  it('keeps a new failure until a strictly newer post-resume frame', () => {
    const failure = '2026-08-21T14:59:00.001Z';
    expect(hasCameraCaptureFailure(resumed, failure, resumed)).toBe(true);
    expect(hasUsableCameraVideo(failure, failure, NOW, resumed)).toBe(false);
    expect(hasUsableCameraVideo('2026-08-21T14:59:00.002Z', failure, NOW, resumed)).toBe(true);
  });
  it.each([null, undefined, '', 'not a date', '2026-08-21T14:58:59Z', resumed])(
    'requires a strictly newer valid frame: %s',
    (frame) => {
      expect(isCameraAwaitingResumeFrame(frame, resumed)).toBe(true);
      expect(hasUsableCameraVideo(frame, null, NOW, resumed)).toBe(false);
    },
  );
  it.each(['', 'not a date', '1', '2026-08-21', '2026-02-30T12:00:00Z'])(
    'fails closed for a malformed stored resume: %s',
    (marker) => {
      expect(hasUsableCameraVideo('2026-08-21T14:59:01Z', null, NOW, marker)).toBe(false);
      expect(hasCameraCaptureFailure('2026-08-21T14:59:01Z', NOW.toISOString(), marker)).toBe(
        false,
      );
      expect(hasUsableCameraVideo('2026-08-21T14:59:01Z', NOW.toISOString(), NOW, marker)).toBe(
        false,
      );
    },
  );
  it.each(['2026-08-21T14:59:00.123456+00:00', '2026-08-21T14:59:00Z'])(
    'accepts the server ISO marker without normalizing its generation token: %s',
    (marker) => {
      expect(isMonitoringResumeTimestamp(marker)).toBe(true);
    },
  );
  it('recovers after newer proof without changing the ownership predicate', () => {
    expect(isCameraSeenRecently(resumed, NOW)).toBe(true);
    expect(hasUsableCameraVideo('2026-08-21T14:59:00.001Z', null, NOW, resumed)).toBe(true);
    expect(hasUsableCameraVideo(resumed, null, NOW)).toBe(true);
  });
});

describe('camera capture health', () => {
  const frame = '2026-08-21T14:59:00.000Z';

  it.each([null, undefined, '', 'not a date'])(
    'preserves frame liveness without a valid failure: %s',
    (failure) => {
      expect(hasCameraCaptureFailure(frame, failure)).toBe(false);
      expect(hasUsableCameraVideo(frame, failure, NOW)).toBe(true);
    },
  );

  it.each([null, undefined, '', 'not a date'])(
    'keeps an explicit failure when there is no valid decoded frame: %s',
    (seen) => {
      expect(hasCameraCaptureFailure(seen, frame)).toBe(true);
      expect(hasUsableCameraVideo(seen, frame, NOW)).toBe(false);
    },
  );

  it('requires a strictly newer decoded frame to clear a reported failure', () => {
    const failure = '2026-08-21T14:59:00.001Z';
    const recovery = '2026-08-21T14:59:00.002Z';
    expect(hasUsableCameraVideo(frame, failure, NOW)).toBe(false);
    expect(hasUsableCameraVideo(failure, failure, NOW)).toBe(false);
    expect(hasCameraCaptureFailure(recovery, failure)).toBe(false);
    expect(hasUsableCameraVideo(recovery, failure, NOW)).toBe(true);
    // Explicit capture failure does not change the ownership liveness window.
    expect(isCameraSeenRecently(frame, NOW)).toBe(true);
  });

  it('still requires recovery to be inside the unchanged 15-minute frame window', () => {
    const edge = cameraStaleCutoff(NOW);
    const earlier = new Date(Date.parse(edge) - 1).toISOString();
    expect(hasUsableCameraVideo(edge, earlier, NOW)).toBe(true);
    expect(hasUsableCameraVideo(earlier, null, NOW)).toBe(false);
  });
});
