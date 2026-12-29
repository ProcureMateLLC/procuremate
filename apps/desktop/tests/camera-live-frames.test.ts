import { afterEach, describe, expect, it, vi } from 'vitest';

const log = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock('electron-log', () => ({ default: log }));

import { CameraLiveFrames, readLiveAccessResponse } from '../src/camera-live-frames';
import type { CameraLiveFrame } from '../src/contracts';

const AGENT = '11111111-1111-4111-8111-111111111111';
const CAMERA = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function fixture() {
  const frame: CameraLiveFrame = {
    cameraId: CAMERA,
    state: 'live',
    dataUrl: 'data:image/jpeg;base64,/9j/2Q==',
    capturedAt: new Date().toISOString(),
  };
  const readFrame = vi.fn().mockResolvedValue(frame);
  const runtime = { agentId: AGENT, generation: {}, readFrame };
  const getRuntime = vi.fn(() => runtime);
  const authorize = vi.fn().mockResolvedValue({
    ok: true,
    data: { agentId: AGENT, cameraIds: [CAMERA, OTHER] },
  });
  const reader = new CameraLiveFrames({ getRuntime, authorize });
  return { reader, runtime, getRuntime, authorize, readFrame, frame };
}

afterEach(() => {
  vi.useRealTimers();
  log.info.mockClear();
  log.warn.mockClear();
});

describe('local camera frames', () => {
  it('checks the signed-in workspace before reading a frame and shares the bounded access read', async () => {
    const f = fixture();
    const access = deferred<unknown>();
    f.authorize.mockReturnValue(access.promise);
    const first = f.reader.getFrame(CAMERA);
    const second = f.reader.getFrame(OTHER);
    expect(f.readFrame).not.toHaveBeenCalled();
    access.resolve({ ok: true, data: { agentId: AGENT, cameraIds: [CAMERA] } });
    expect(await first).toEqual(f.frame);
    expect(await second).toEqual({ cameraId: OTHER, state: 'unavailable' });
    expect(f.authorize).toHaveBeenCalledTimes(1);
    expect(f.readFrame).toHaveBeenCalledTimes(1);
  });

  it.each(['../desktop/state', 'not-a-camera', '', 'x'.repeat(10000)])(
    'rejects malformed camera input before any cloud or local request',
    async (cameraId) => {
      const f = fixture();
      expect(await f.reader.getFrame(cameraId)).toEqual({ cameraId, state: 'unavailable' });
      expect(f.authorize).not.toHaveBeenCalled();
      expect(f.readFrame).not.toHaveBeenCalled();
    },
  );

  it.each([
    { ok: false },
    { ok: true, data: { agentId: OTHER, cameraIds: [CAMERA] } },
    { ok: true, data: { agentId: AGENT, cameraIds: ['invalid', CAMERA] } },
    { ok: true, data: { agentId: AGENT, cameraIds: Array(251).fill(CAMERA) } },
  ])('fails closed on invalid authorization', async (access) => {
    const f = fixture();
    f.authorize.mockResolvedValue(access);
    expect(await f.reader.getFrame(CAMERA)).toEqual({ cameraId: CAMERA, state: 'unavailable' });
    expect(f.readFrame).not.toHaveBeenCalled();
  });

  it('expires authorization within five seconds instead of polling the cloud per picture', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.reader.getFrame(CAMERA);
    await vi.advanceTimersByTimeAsync(4999);
    await f.reader.getFrame(CAMERA);
    expect(f.authorize).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    f.authorize.mockResolvedValue({ ok: true, data: { agentId: AGENT, cameraIds: [] } });
    expect(await f.reader.getFrame(CAMERA)).toEqual({ cameraId: CAMERA, state: 'unavailable' });
    expect(f.authorize).toHaveBeenCalledTimes(2);
  });

  it.each(['access', 'frame'])(
    'drops a late %s reply after session invalidation',
    async (stage) => {
      const f = fixture();
      const pending = deferred<unknown>();
      if (stage === 'access') f.authorize.mockReturnValue(pending.promise);
      else f.readFrame.mockReturnValue(pending.promise);
      const result = f.reader.getFrame(CAMERA);
      await Promise.resolve();
      await Promise.resolve();
      f.reader.invalidate();
      pending.resolve(
        stage === 'access' ? { ok: true, data: { agentId: AGENT, cameraIds: [CAMERA] } } : f.frame,
      );
      expect(await result).toEqual({ cameraId: CAMERA, state: 'unavailable' });
      if (stage === 'access') expect(f.readFrame).not.toHaveBeenCalled();
    },
  );

  it('discards a frame if the Helper generation changes during the read', async () => {
    const f = fixture();
    const pending = deferred<CameraLiveFrame>();
    f.readFrame.mockReturnValue(pending.promise);
    const result = f.reader.getFrame(CAMERA);
    await Promise.resolve();
    await Promise.resolve();
    f.runtime.generation = {};
    pending.resolve(f.frame);
    expect(await result).toEqual({ cameraId: CAMERA, state: 'unavailable' });
  });

  it('bounds concurrent requests and releases a stuck request at the total deadline', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const ids = Array.from(
      { length: 7 },
      (_, i) => `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`,
    );
    f.authorize.mockResolvedValue({ ok: true, data: { agentId: AGENT, cameraIds: ids } });
    f.readFrame.mockReturnValue(new Promise(() => undefined));
    const pending = ids.slice(0, 6).map((id) => f.reader.getFrame(id));
    expect(await f.reader.getFrame(ids[6]!)).toEqual({ cameraId: ids[6], state: 'unavailable' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await Promise.all(pending)).toEqual(
      ids.slice(0, 6).map((cameraId) => ({ cameraId, state: 'offline' })),
    );
  });

  it.each([
    { cameraId: OTHER },
    { capturedAt: new Date(Date.now() - 10000).toISOString() },
    { capturedAt: new Date(Date.now() + 10000).toISOString() },
    { dataUrl: 'data:text/html;base64,PHNjcmlwdD4=' },
    { dataUrl: `data:image/jpeg;base64,${'a'.repeat(3_000_000)}` },
  ])('never presents invalid or stale frames as live', async (change) => {
    const f = fixture();
    f.readFrame.mockResolvedValue({ ...f.frame, ...change });
    expect(await f.reader.getFrame(CAMERA)).toEqual({ cameraId: CAMERA, state: 'offline' });
  });
});

describe('live view outage log (PM-644)', () => {
  type Fixture = ReturnType<typeof fixture>;
  /** Ask for a picture every second for `ms`, as an open tile does while it waits. */
  async function poll(f: Fixture, ms: number, cameraId = CAMERA) {
    for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
      const answer = f.reader.getFrame(cameraId);
      await vi.advanceTimersByTimeAsync(1_000);
      await answer;
    }
  }
  const freshFrames = (f: Fixture) =>
    f.readFrame.mockImplementation((cameraId: string) =>
      Promise.resolve({ ...f.frame, cameraId, capturedAt: new Date().toISOString() }),
    );
  /** One picture in this run, then let its five-second cloud grant expire. */
  async function shownOnce(f: Fixture, cameraId = CAMERA) {
    freshFrames(f);
    expect((await f.reader.getFrame(cameraId)).state).toBe('live');
    await vi.advanceTimersByTimeAsync(5_000);
  }

  it.each<[string, (f: Fixture) => void]>([
    ['runtime_not_ready', (f) => f.getRuntime.mockReturnValue(null as never)],
    ['access_failed', (f) => f.authorize.mockRejectedValue(new Error('offline'))],
    [
      'not_authorized',
      (f) => f.authorize.mockResolvedValue({ ok: true, data: { agentId: AGENT, cameraIds: [] } }),
    ],
    ['bridge_error', (f) => f.readFrame.mockRejectedValue(new Error('ECONNREFUSED'))],
    ['invalid_frame', (f) => f.readFrame.mockResolvedValue({ ...f.frame, cameraId: OTHER })],
    [
      'helper_starting',
      (f) => f.readFrame.mockResolvedValue({ cameraId: CAMERA, state: 'starting' }),
    ],
    [
      'helper_offline',
      (f) => f.readFrame.mockResolvedValue({ cameraId: CAMERA, state: 'offline' }),
    ],
    [
      'helper_unavailable',
      (f) => f.readFrame.mockResolvedValue({ cameraId: CAMERA, state: 'unavailable' }),
    ],
  ])('names %s once a missing picture lasts ten seconds', async (reason, fail) => {
    vi.useFakeTimers();
    const f = fixture();
    await shownOnce(f);
    fail(f);
    await poll(f, 10_000);
    expect(log.warn).not.toHaveBeenCalled();
    await poll(f, 1_000);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      `[camera] live view ${CAMERA}: no fresh picture for 10 s (${reason})`,
    );
  });

  it('names a timed-out read once, not also as a Helper error', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await shownOnce(f);
    // The real Helper request rejects when the deadline aborts it.
    f.readFrame.mockImplementation(
      (_cameraId: string, signal: AbortSignal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    );
    for (let i = 0; i < 3; i++) {
      const answer = f.reader.getFrame(CAMERA);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await answer).toEqual({ cameraId: CAMERA, state: 'offline' });
    }
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      `[camera] live view ${CAMERA}: no fresh picture for 10 s (timed_out)`,
    );
  });

  it('names a camera refused because too many are already being read', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const ids = Array.from(
      { length: 7 },
      (_, i) => `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`,
    );
    f.authorize.mockResolvedValue({ ok: true, data: { agentId: AGENT, cameraIds: ids } });
    freshFrames(f);
    expect((await f.reader.getFrame(ids[6]!)).state).toBe('live');
    f.readFrame.mockReturnValue(new Promise(() => undefined));
    const busy = () => ids.slice(0, 6).forEach((id) => void f.reader.getFrame(id));
    busy();
    await f.reader.getFrame(ids[6]!);
    await vi.advanceTimersByTimeAsync(6_000);
    busy();
    await vi.advanceTimersByTimeAsync(4_500);
    expect(await f.reader.getFrame(ids[6]!)).toEqual({ cameraId: ids[6], state: 'unavailable' });
    expect(log.warn).toHaveBeenCalledWith(
      `[camera] live view ${ids[6]}: no fresh picture for 11 s (too_many_cameras)`,
    );
  });

  it('logs a lasting outage once, every ten minutes after, and when pictures return', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await shownOnce(f);
    f.readFrame.mockResolvedValue({ cameraId: CAMERA, state: 'offline' });
    await poll(f, 11_000);
    await poll(f, 9 * 60_000);
    expect(log.warn).toHaveBeenCalledOnce();
    f.readFrame.mockRejectedValue(new Error('ECONNRESET'));
    await poll(f, 60_000);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenLastCalledWith(
      `[camera] live view ${CAMERA}: no fresh picture for 610 s (helper_offline, bridge_error)`,
    );
    freshFrames(f);
    await poll(f, 1_000);
    expect(log.info).toHaveBeenCalledExactlyOnceWith(
      `[camera] live view ${CAMERA}: fresh pictures again after 611 s (helper_offline, bridge_error)`,
    );
  });

  it('never logs a camera that showed no picture in this run', async () => {
    vi.useFakeTimers();
    const f = fixture();
    // Another computer's camera: the cloud grant leaves it out every time.
    f.authorize.mockResolvedValue({ ok: true, data: { agentId: AGENT, cameraIds: [] } });
    await poll(f, 60_000);
    // A computer with no linked runtime answers the same for every camera.
    f.getRuntime.mockReturnValue(null as never);
    await poll(f, 60_000);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('stays quiet for a short gap, a session reset, or an outage nobody kept watching', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await shownOnce(f);
    f.readFrame.mockResolvedValue({ cameraId: CAMERA, state: 'offline' });
    await poll(f, 9_000);
    freshFrames(f);
    await poll(f, 1_000);
    expect(log.warn).not.toHaveBeenCalled();
    const pending = deferred<CameraLiveFrame>();
    f.readFrame.mockReturnValue(pending.promise);
    const cancelled = f.reader.getFrame(CAMERA);
    await vi.advanceTimersByTimeAsync(0);
    f.reader.invalidate();
    expect(await cancelled).toEqual({ cameraId: CAMERA, state: 'unavailable' });
    f.readFrame.mockResolvedValue({ cameraId: CAMERA, state: 'offline' });
    await poll(f, 11_000);
    expect(log.warn).toHaveBeenCalledOnce();
    // The page stopped asking (hidden or closed); its next picture is not a recovery.
    await vi.advanceTimersByTimeAsync(60_000);
    freshFrames(f);
    await poll(f, 1_000);
    expect(log.info).not.toHaveBeenCalled();
  });
});

describe('bounded authorization response', () => {
  it('rejects a failed response and cancels an oversized body', async () => {
    await expect(
      readLiveAccessResponse(new Response('{}', { status: 401 }), new AbortController().signal),
    ).rejects.toThrow();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(new Uint8Array(33 * 1024));
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    await expect(
      readLiveAccessResponse(new Response(body), new AbortController().signal),
    ).rejects.toThrow();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels a stalled body when session access is invalidated', async () => {
    const cancel = vi.fn();
    const controller = new AbortController();
    const pending = readLiveAccessResponse(
      new Response(new ReadableStream({ cancel })),
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
