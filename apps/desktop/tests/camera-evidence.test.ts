import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CameraEvidence,
  validEvidenceRequest,
  type CameraEvidenceRuntime,
} from '../src/camera-evidence';
import type { CameraEvidencePair } from '../src/contracts';

const agentId = '11111111-1111-4111-8111-111111111111';
const requestId = 'event-1';
const ASSERTION = 'signed-cloud-assertion';
const SESSION = 'helper-event-session';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const UNAVAILABLE = { state: 'unavailable' };
// Every path the class may read: the grant exchange and this event's own routes.
const ALLOWED_PATH =
  /^\/evidence-authorize$|^\/evidence\/event-1\/(meta|[0-3]\/(before|after)\.jpg)\?session=helper-event-session$/;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function jpeg(bytes: BodyInit = JPEG, headers: Record<string, string> = {}): Response {
  return new Response(bytes, { headers: { 'content-type': 'image/jpeg', ...headers } });
}

type Reader = (path: string, signal: AbortSignal) => Response | Promise<Response>;

function helperReader(overrides: { exchange?: Reader; meta?: Reader; picture?: Reader } = {}) {
  return (path: string, signal: AbortSignal): Promise<Response> =>
    Promise.resolve(
      path === '/evidence-authorize'
        ? (overrides.exchange?.(path, signal) ?? json({ ok: true, session: SESSION }))
        : path.includes('/meta?')
          ? (overrides.meta?.(path, signal) ?? json({ ok: true, pairs: 2 }))
          : (overrides.picture?.(path, signal) ?? jpeg()),
    );
}

/** Like fetch: never answers, and rejects once its signal aborts. */
function hangUntilAborted(_path: string, signal: AbortSignal): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
}

function setup(reader: ReturnType<typeof helperReader> = helperReader()) {
  let runtime: CameraEvidenceRuntime | null = { agentId, generation: {} };
  const authorize = vi.fn(
    (_agentId: string, _requestId: string, _signal: AbortSignal): Promise<unknown> =>
      Promise.resolve({ ok: true, data: { assertion: ASSERTION } }),
  );
  const read = vi.fn((path: string, signal: AbortSignal, _body?: object) => reader(path, signal));
  const service = new CameraEvidence({ getRuntime: () => runtime, authorize, read });
  return {
    service,
    authorize,
    read,
    setRuntime: (next: CameraEvidenceRuntime | null) => {
      runtime = next;
    },
    paths: () => read.mock.calls.map(([path]) => path),
  };
}

function expectNoSecrets(result: CameraEvidencePair): void {
  const text = JSON.stringify(result);
  expect(text).not.toContain(ASSERTION);
  expect(text).not.toContain(SESSION);
  expect(text).not.toContain('127.0.0.1');
}

afterEach(() => {
  vi.useRealTimers();
});

describe('local review pictures', () => {
  it('exchanges an event grant and returns just the requested pair', async () => {
    const { service, authorize, read, paths } = setup();
    const result = await service.getPair(agentId, requestId, 1);
    expect(result).toEqual({
      state: 'ready',
      pairs: 2,
      before: 'data:image/jpeg;base64,/9j/2Q==',
      after: 'data:image/jpeg;base64,/9j/2Q==',
    });
    expect(authorize).toHaveBeenCalledWith(agentId, requestId, expect.any(AbortSignal));
    expect(paths()).toEqual([
      '/evidence-authorize',
      '/evidence/event-1/meta?session=helper-event-session',
      '/evidence/event-1/1/before.jpg?session=helper-event-session',
      '/evidence/event-1/1/after.jpg?session=helper-event-session',
    ]);
    // The cloud assertion travels only in the exchange body, never in a URL.
    expect(read.mock.calls[0]?.[2]).toEqual({ assertion: ASSERTION, agent_request_id: requestId });
    expect(read.mock.calls.slice(1).every(([, , body]) => body === undefined)).toBe(true);
    expectNoSecrets(result);
  });

  it("reads only the grant exchange and that event's own routes, for every pair slot", async () => {
    const { service, paths } = setup(helperReader({ meta: () => json({ ok: true, pairs: 4 }) }));
    for (const index of [0, 1, 2, 3])
      expect((await service.getPair(agentId, requestId, index)).state).toBe('ready');
    expect(paths()).toHaveLength(16);
    for (const path of paths()) expect(path).toMatch(ALLOWED_PATH);
  });

  it('reports a pair the Helper no longer has as missing, not as an error', async () => {
    const pastEnd = setup(helperReader({ meta: () => json({ ok: true, pairs: 0 }) }));
    expect(await pastEnd.service.getPair(agentId, requestId, 0)).toEqual({ state: 'missing' });
    expect(pastEnd.paths()).toHaveLength(2);

    const removed = setup(helperReader({ picture: () => new Response(null, { status: 404 }) }));
    expect(await removed.service.getPair(agentId, requestId, 0)).toEqual({ state: 'missing' });
  });
});

describe('refusals before any network call', () => {
  const invalid: [string, unknown, unknown, unknown][] = [
    ['agent id that is not a UUID', 'agent', requestId, 0],
    ['numeric agent id', 42, requestId, 0],
    ['truncated agent id', agentId.slice(0, -1), requestId, 0],
    ['parent-directory event id', agentId, '../secret', 0],
    ['nested path event id', agentId, 'event/../../keys', 0],
    ['dot event id', agentId, '..', 0],
    ['percent-encoded traversal', agentId, '%2e%2e', 0],
    ['backslash path', agentId, '..\\secret', 0],
    ['absolute Windows path', agentId, 'C:\\Users', 0],
    ['query injection', agentId, 'event-1?session=x', 0],
    ['empty event id', agentId, '', 0],
    ['overlong event id', agentId, 'x'.repeat(65), 0],
    ['non-ASCII event id', agentId, 'évent', 0],
    ['numeric event id', agentId, 7, 0],
    ['negative index', agentId, requestId, -1],
    ['index past the four stored pairs', agentId, requestId, 4],
    ['fractional index', agentId, requestId, 1.5],
    ['NaN index', agentId, requestId, Number.NaN],
    ['infinite index', agentId, requestId, Number.POSITIVE_INFINITY],
    ['string index', agentId, requestId, '0'],
    ['missing index', agentId, requestId, undefined],
  ];

  it.each(invalid)('refuses a %s', async (_label, agent, event, index) => {
    const { service, authorize, read } = setup();
    expect(validEvidenceRequest(agent, event, index)).toBe(false);
    expect(await service.getPair(agent as string, event as string, index as number)).toEqual(
      UNAVAILABLE,
    );
    expect(authorize).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('accepts exactly the shared event-id rule and the four stored pair slots', () => {
    for (const index of [0, 1, 2, 3])
      expect(validEvidenceRequest(agentId.toUpperCase(), 'A_z-9', index)).toBe(true);
    expect(validEvidenceRequest(agentId, 'x'.repeat(64), 0)).toBe(true);
  });

  it('asks nobody when Desktop has no running, paired Helper of its own', async () => {
    const { service, authorize, read, setRuntime } = setup();
    setRuntime(null);
    expect(await service.getPair(agentId, requestId, 0)).toEqual(UNAVAILABLE);
    setRuntime({ agentId: 'not-paired', generation: {} });
    expect(await service.getPair(agentId, requestId, 0)).toEqual(UNAVAILABLE);
    expect(authorize).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});

describe('refusals from the cloud and the Helper', () => {
  it.each([
    ['refused', { ok: false, error: { message: 'forbidden', code: 'forbidden' } }],
    ['malformed', 'grant'],
    ['without data', { ok: true }],
    ['with an empty assertion', { ok: true, data: { assertion: '' } }],
    ['with a non-string assertion', { ok: true, data: { assertion: 7 } }],
    ['with an oversized assertion', { ok: true, data: { assertion: 'a'.repeat(4097) } }],
  ])('never contacts the Helper after a %s cloud grant', async (_label, grant) => {
    const { service, authorize, read } = setup();
    authorize.mockResolvedValue(grant);
    expect(await service.getPair(agentId, requestId, 0)).toEqual(UNAVAILABLE);
    expect(read).not.toHaveBeenCalled();
  });

  it('never contacts the Helper when the cloud request fails', async () => {
    const { service, authorize, read } = setup();
    authorize.mockRejectedValue(new Error(`network failure ${ASSERTION}`));
    const result = await service.getPair(agentId, requestId, 0);
    expect(result).toEqual(UNAVAILABLE);
    expect(read).not.toHaveBeenCalled();
    expectNoSecrets(result);
  });

  it('stops cleanly at a Helper too old to exchange evidence grants', async () => {
    const { service, paths } = setup(
      helperReader({ exchange: () => json({ error: 'not_found' }, 404) }),
    );
    expect(await service.getPair(agentId, requestId, 0)).toEqual(UNAVAILABLE);
    expect(paths()).toEqual(['/evidence-authorize']);
  });

  it('stops cleanly when the Helper belongs to another workspace', async () => {
    // The Helper re-verifies the grant with the cloud for its own identity.
    const { service, paths } = setup(
      helperReader({ exchange: () => json({ ok: false, error: 'authorization_rejected' }, 403) }),
    );
    expect(await service.getPair(agentId, requestId, 0)).toEqual(UNAVAILABLE);
    expect(paths()).toEqual(['/evidence-authorize']);
  });

  it.each([
    ['not paired', json({ ok: false, error: 'helper_not_paired' }, 409)],
    ['without a session', json({ ok: true })],
    ['with an oversized session', json({ ok: true, session: 's'.repeat(4097) })],
    ['with an oversized reply', json({ ok: true, session: SESSION, pad: 'x'.repeat(40_000) })],
  ])('stops when the Helper exchange is %s', async (_label, response) => {
    const { service, paths } = setup(helperReader({ exchange: () => response }));
    expect(await service.getPair(agentId, requestId, 0)).toEqual(UNAVAILABLE);
    expect(paths()).toEqual(['/evidence-authorize']);
  });

  it.each([
    ['more pairs than the store keeps', { ok: true, pairs: 5 }],
    ['a negative count', { ok: true, pairs: -1 }],
    ['a fractional count', { ok: true, pairs: 1.5 }],
    ['a string count', { ok: true, pairs: '2' }],
    ['no count', { ok: true }],
    ['a refusal', { error: 'bad_token' }],
  ])('reads no picture after metadata with %s', async (_label, meta) => {
    const { service, paths } = setup(helperReader({ meta: () => json(meta) }));
    expect(await service.getPair(agentId, requestId, 0)).toEqual(UNAVAILABLE);
    expect(paths()).toHaveLength(2);
  });

  it('refuses an expired event session', async () => {
    const { service } = setup(helperReader({ picture: () => json({ error: 'bad_token' }, 403) }));
    expect(await service.getPair(agentId, requestId, 0)).toEqual(UNAVAILABLE);
  });

  it.each([
    ['a non-JPEG content type', () => new Response('<html>error</html>')],
    ['HTML labelled as JPEG', () => jpeg('<html>error</html>')],
    ['an empty JPEG', () => jpeg(new Uint8Array())],
    ['a declared size over 2 MiB', () => jpeg(JPEG, { 'content-length': String(3 * 1024 * 1024) })],
  ])('refuses %s', async (_label, picture) => {
    const { service } = setup(helperReader({ picture }));
    expect(await service.getPair(agentId, requestId, 0)).toEqual(UNAVAILABLE);
  });

  it('stops reading a picture that streams past 2 MiB', async () => {
    let pulled = 0;
    const cancel = vi.fn();
    const stream = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          const chunk = new Uint8Array(1024 * 1024);
          chunk.set([0xff, 0xd8]);
          controller.enqueue(chunk);
        },
        cancel,
      });
    const { service } = setup(helperReader({ picture: () => jpeg(stream()) }));
    expect(await service.getPair(agentId, requestId, 0)).toEqual(UNAVAILABLE);
    expect(cancel).toHaveBeenCalled();
    expect(pulled).toBeLessThan(10);
  });
});

describe('lifetime and load', () => {
  function heldGrant(authorize: ReturnType<typeof setup>['authorize']) {
    const releases: (() => void)[] = [];
    authorize.mockImplementation(
      () =>
        new Promise((resolve) => {
          releases.push(() => resolve({ ok: true, data: { assertion: ASSERTION } }));
        }),
    );
    return releases;
  }

  it('discards in-flight pictures when the workspace or helper changes', async () => {
    const { service, authorize, read, setRuntime } = setup();
    const releases = heldGrant(authorize);
    const pending = service.getPair(agentId, requestId, 0);
    setRuntime(null);
    service.invalidate();
    releases[0]?.();
    expect(await pending).toEqual(UNAVAILABLE);
    expect(read).not.toHaveBeenCalled();
  });

  it('discards a read that finishes after the Helper restarted', async () => {
    const { service, authorize, read, setRuntime } = setup();
    const releases = heldGrant(authorize);
    const pending = service.getPair(agentId, requestId, 0);
    setRuntime({ agentId, generation: {} });
    releases[0]?.();
    expect(await pending).toEqual(UNAVAILABLE);
    expect(read).not.toHaveBeenCalled();
  });

  it('discards a read that finishes after the Helper was linked as another Helper', async () => {
    const generation = {};
    const { service, authorize, read, setRuntime } = setup();
    setRuntime({ agentId, generation });
    const releases = heldGrant(authorize);
    const pending = service.getPair(agentId, requestId, 0);
    setRuntime({ agentId: '22222222-2222-4222-8222-222222222222', generation });
    releases[0]?.();
    expect(await pending).toEqual(UNAVAILABLE);
    expect(read).not.toHaveBeenCalled();
  });

  it('ends a held read on invalidate() alone, with the same Helper still running', async () => {
    const { service, authorize, read } = setup();
    const releases = heldGrant(authorize);
    const pending = service.getPair(agentId, requestId, 0);
    service.invalidate();
    releases[0]?.();
    expect(await pending).toEqual(UNAVAILABLE);
    expect(read).not.toHaveBeenCalled();
  });

  describe('a Helper restart at a later step discards the read', () => {
    function restartDuring(step: 'exchange' | 'meta' | 'picture') {
      let restart: () => void = () => undefined;
      const then =
        (response: () => Response): Reader =>
        () => {
          restart();
          return response();
        };
      const harness = setup(
        helperReader({
          exchange:
            step === 'exchange' ? then(() => json({ ok: true, session: SESSION })) : undefined,
          meta: step === 'meta' ? then(() => json({ ok: true, pairs: 2 })) : undefined,
          picture: step === 'picture' ? then(() => jpeg()) : undefined,
        }),
      );
      restart = () => harness.setRuntime({ agentId, generation: {} });
      return harness;
    }

    it('after the exchange, before reading metadata', async () => {
      const { service, paths } = restartDuring('exchange');
      expect(await service.getPair(agentId, requestId, 0)).toEqual(UNAVAILABLE);
      expect(paths()).toEqual(['/evidence-authorize']);
    });

    it('after metadata, before reading pictures', async () => {
      const { service, paths } = restartDuring('meta');
      expect(await service.getPair(agentId, requestId, 0)).toEqual(UNAVAILABLE);
      expect(paths()).toHaveLength(2);
    });

    it('while the pictures are read', async () => {
      const { service, paths } = restartDuring('picture');
      expect(await service.getPair(agentId, requestId, 0)).toEqual(UNAVAILABLE);
      expect(paths()).toHaveLength(4);
    });
  });

  it('starts a fresh read for an identical request made after invalidate()', async () => {
    const { service, authorize } = setup();
    const releases = heldGrant(authorize);
    const first = service.getPair(agentId, requestId, 0);
    service.invalidate();
    const second = service.getPair(agentId, requestId, 0);
    expect(second).not.toBe(first);
    expect(authorize).toHaveBeenCalledTimes(2);
    for (const release of releases) release();
    expect(await first).toEqual(UNAVAILABLE);
    expect((await second).state).toBe('ready');
  });

  it('lets a cancelled read finish without dropping the read that replaced it', async () => {
    const { service, authorize } = setup();
    const releases = heldGrant(authorize);
    const first = service.getPair(agentId, requestId, 0);
    service.invalidate();
    const second = service.getPair(agentId, requestId, 0);
    // The cancelled read's cleanup runs here; it must leave the newer read registered.
    expect(await first).toEqual(UNAVAILABLE);
    const third = service.getPair(agentId, requestId, 0);
    expect(third).toBe(second);
    expect(authorize).toHaveBeenCalledTimes(2);
    for (const release of releases) release();
    expect((await second).state).toBe('ready');
  });

  it('forgets an evicted read at once, so asking for it again starts fresh within the limit', async () => {
    const { service, authorize } = setup();
    const releases = heldGrant(authorize);
    const pendingReads = () =>
      (service as unknown as { pending: Map<string, unknown> }).pending.size;
    const a = service.getPair(agentId, 'event-a', 0);
    const b = service.getPair(agentId, 'event-b', 0);
    const c = service.getPair(agentId, requestId, 0);
    expect(pendingReads()).toBe(2);
    // Same tick: A's cleanup has not run yet.
    const aAgain = service.getPair(agentId, 'event-a', 0);
    expect(aAgain).not.toBe(a);
    expect(authorize).toHaveBeenCalledTimes(4);
    expect(pendingReads()).toBe(2);
    for (const release of releases) release();
    expect(await a).toEqual(UNAVAILABLE);
    expect(await b).toEqual(UNAVAILABLE);
    expect((await c).state).toBe('ready');
    expect((await aAgain).state).toBe('ready');
  });

  it('gives up on a stalled Helper after 15 seconds and aborts its request', async () => {
    vi.useFakeTimers();
    const { service, authorize } = setup();
    let signal: AbortSignal | undefined;
    authorize.mockImplementation((_agent, _event, received) => {
      signal = received;
      return new Promise(() => undefined);
    });
    const pending = service.getPair(agentId, requestId, 0);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual(UNAVAILABLE);
    expect(signal?.aborted).toBe(true);
  });

  it('shares one read between identical requests', async () => {
    const { service, authorize } = setup();
    const [first, second] = await Promise.all([
      service.getPair(agentId, requestId, 0),
      service.getPair(agentId.toUpperCase(), requestId, 0),
    ]);
    expect(first).toEqual(second);
    expect(first.state).toBe('ready');
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it('lets the newest event win when two earlier reads are still running', async () => {
    const { service, authorize } = setup();
    const releases = heldGrant(authorize);
    const oldest = service.getPair(agentId, 'event-a', 0);
    const older = service.getPair(agentId, 'event-b', 0);
    const newest = service.getPair(agentId, requestId, 0);
    expect(await oldest).toEqual(UNAVAILABLE);
    for (const release of releases) release();
    expect((await older).state).toBe('ready');
    expect((await newest).state).toBe('ready');
  });
});

describe('a stalled Helper read', () => {
  function useRequestTimers() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  }

  it.each(['exchange', 'meta'] as const)(
    'times out while the %s read hangs, then an identical request starts fresh',
    async (step) => {
      useRequestTimers();
      let hang = true;
      const reply: Reader = (requestPath, signal) =>
        hang
          ? hangUntilAborted(requestPath, signal)
          : step === 'exchange'
            ? json({ ok: true, session: SESSION })
            : json({ ok: true, pairs: 2 });
      const { service, authorize, read } = setup(
        helperReader(step === 'exchange' ? { exchange: reply } : { meta: reply }),
      );
      const pending = service.getPair(agentId, requestId, 0);
      await vi.advanceTimersByTimeAsync(14_999);
      const signal = read.mock.calls.at(-1)?.[1];
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual(UNAVAILABLE);
      expect(signal?.aborted).toBe(true);

      hang = false;
      const again = service.getPair(agentId, requestId, 0);
      expect(again).not.toBe(pending);
      expect((await again).state).toBe('ready');
      expect(authorize).toHaveBeenCalledTimes(2);
    },
  );

  it('times out while a picture body stalls, cancels its stream, then starts fresh', async () => {
    useRequestTimers();
    let stall = true;
    const cancel = vi.fn();
    const stalledBody = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0xff, 0xd8]));
        },
        pull: () => new Promise<void>(() => undefined),
        cancel,
      });
    const { service, authorize } = setup(
      helperReader({ picture: () => (stall ? jpeg(stalledBody()) : jpeg()) }),
    );
    const pending = service.getPair(agentId, requestId, 0);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual(UNAVAILABLE);
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());

    stall = false;
    expect((await service.getPair(agentId, requestId, 0)).state).toBe('ready');
    expect(authorize).toHaveBeenCalledTimes(2);
  });
});

describe('Desktop wiring for review pictures', () => {
  const mainSource = readFileSync(path.resolve(__dirname, '../src/main.ts'), 'utf8').replace(
    /\r\n/g,
    '\n',
  );
  const moduleSource = readFileSync(path.resolve(__dirname, '../src/camera-evidence.ts'), 'utf8');

  it('checks the sender, then every argument, before reading anything', () => {
    const handler = mainSource.indexOf("'camera:evidence'");
    const end = mainSource.indexOf('ipcMain.handle(', handler);
    const block = mainSource.slice(handler, end);
    expect(handler).toBeGreaterThanOrEqual(0);
    expect(block.indexOf('authorize(event);')).toBeGreaterThan(0);
    expect(block.indexOf('validEvidenceRequest(agentId, requestId, index)')).toBeGreaterThan(
      block.indexOf('authorize(event);'),
    );
    expect(block.indexOf('cameraEvidence.getPair(')).toBeGreaterThan(
      block.indexOf('validEvidenceRequest('),
    );
  });

  it('reads only the fixed loopback bridge and the signed-in cloud route, never redirected', () => {
    const start = mainSource.indexOf('const cameraEvidence = new CameraEvidence({');
    const block = mainSource.slice(start, mainSource.indexOf('function resetLiveFrames', start));
    expect(block).toContain('fetch(`http://127.0.0.1:${BRIDGE_PORT}${pathname}`');
    expect(block).toContain('fetch(`${APP_ORIGIN}/api/ui/cameras/evidence-session`');
    expect(block).toContain(".fromPartition('persist:procuremate')");
    expect(block.match(/redirect: 'error'/g)).toHaveLength(2);
    // Both requests carry the read's signal, so a timeout or reset aborts them.
    const loopback = block.slice(block.indexOf('fetch(`http://127.0.0.1:'));
    expect(loopback.slice(0, loopback.indexOf("redirect: 'error'"))).toMatch(/\n\s+signal,\n/);
    const cloud = block.slice(
      block.indexOf('fetch(`${APP_ORIGIN}/api/ui/cameras/evidence-session`'),
    );
    expect(cloud.slice(0, cloud.indexOf('body: JSON.stringify'))).toMatch(/\n\s+signal,\n/);
  });

  it('gates pictures on the evidence source, not the live-frame source', () => {
    expect(mainSource).toContain('getRuntime: () => helper?.evidenceSource() ?? null');
  });

  it('cancels picture reads on navigation, sign-in, power and Helper identity changes only', () => {
    const body = (name: string) => {
      const start = mainSource.indexOf(`function ${name}(): void {`);
      return mainSource.slice(start, mainSource.indexOf('\n}', start));
    };
    expect(body('resetCameraViews')).toContain('cameraEvidence.invalidate();');
    expect(body('resetCameraViews')).toContain('resetLiveFrames();');
    // A monitoring fault resets live frames; it must not cancel picture reads.
    expect(body('resetLiveFrames')).not.toContain('cameraEvidence');
    expect(mainSource).toContain("embeddedHelper.on('live-reset', resetLiveFrames);");
    expect(mainSource).toContain("embeddedHelper.on('evidence-reset', resetCameraEvidence);");
    for (const site of [
      "window.on('closed', () => {\n    resetCameraViews();",
      'getURL())) resetCameraViews();',
      'test(cookie.name)) resetCameraViews();',
      "powerMonitor.on('suspend', () => {\n          resetCameraViews();",
      "powerMonitor.on('resume', () => {\n          resetCameraViews();",
    ])
      expect(mainSource).toContain(site);
  });

  it('tells the page when the picture gate changes, without resetting live frames', () => {
    const body = (name: string) => {
      const start = mainSource.indexOf(`function ${name}(): void {`);
      return mainSource.slice(start, mainSource.indexOf('\n}', start));
    };
    // A faulted Helper never changes live frames; this is the page's only cue to ask again.
    expect(body('resetCameraEvidence')).toContain('cameraEvidence.invalidate();');
    expect(body('resetCameraEvidence')).toContain('notifyCameraReset();');
    expect(body('resetCameraEvidence')).not.toContain('liveFrames');
    expect(body('resetLiveFrames')).toContain('notifyCameraReset();');
    const notify = body('notifyCameraReset');
    expect(notify).toContain('mainWindow && !mainWindow.isDestroyed()');
    expect(notify).toContain("mainWindow.webContents.send('camera:live-reset');");
    // No feedback loop: answering a page read never resets or notifies.
    const handler = mainSource.slice(
      mainSource.indexOf("'camera:evidence'"),
      mainSource.indexOf('ipcMain.handle(', mainSource.indexOf("'camera:evidence'")),
    );
    expect(handler).not.toMatch(/reset|invalidate|notify|send\(/i);
    expect(moduleSource).not.toMatch(/\bemit\(|live-reset|\.send\(/);
  });

  it('has no filesystem access and writes no logs', () => {
    expect(moduleSource).not.toMatch(/from 'node:fs'|from 'fs'|require\(/);
    expect(moduleSource).not.toMatch(/\bconsole\.|\blog\.|electron-log/);
  });
});
