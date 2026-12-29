import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

const log = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock('electron-log', () => ({ default: log }));

import {
  DESKTOP_HELPER_CONFLICT_EXIT_CODE,
  FORCED_SHUTDOWN_CLOSE_MS,
  HelperSupervisor,
  SHUTDOWN_CONTROL_TIMEOUT_MS,
  SHUTDOWN_GRACE_MS,
  WorkspaceSwitchRefusalError,
  safeWorkspaceSwitchRefusalReason,
  summarizeRuntimeState,
  stoppedHelperStatus,
  type HelperSupervisorOptions,
  type WorkspaceSwitchRefusalReason,
} from '../src/helper-supervisor';
import type { CameraHelperStatus } from '../src/contracts';
import { CameraEvidence } from '../src/camera-evidence';
import { QuitDrainCoordinator } from '../src/lifecycle';

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdout = new PassThrough();
  private closed = false;
  private exitEmitted = false;

  constructor(private readonly closeOnKill = true) {
    super();
  }

  readonly unref = vi.fn();
  readonly kill = vi.fn((signal?: NodeJS.Signals | number) => {
    const exitSignal = typeof signal === 'string' ? signal : 'SIGTERM';
    if (this.closeOnKill) queueMicrotask(() => this.completeSignalExit(exitSignal));
    return true;
  });

  emitExit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.exitEmitted) return;
    this.exitEmitted = true;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }

  emitClose(code: number | null = this.exitCode, signal: NodeJS.Signals | null = null): void {
    if (this.closed) return;
    this.closed = true;
    this.signalCode = signal;
    this.stdout.end();
    this.emit('close', code, signal);
  }

  completeExit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.emitExit(code, signal);
    this.emitClose(code, signal);
  }

  private completeSignalExit(signal: NodeJS.Signals): void {
    if (!this.exitEmitted) {
      this.exitEmitted = true;
      this.signalCode = signal;
      this.emit('exit', null, signal);
    }
    this.emitClose(null, signal);
  }

  emitReadiness(token: string): void {
    const proof = createHmac('sha256', token)
      .update('procuremate-desktop-ready-v1')
      .digest('base64url');
    this.stdout.write(`PROCUREMATE_DESKTOP_READY_V1:${proof}\n`);
  }

  emitOutput(line: string): void {
    this.stdout.write(`${line}\n`);
  }

  asChildProcess(): ChildProcess {
    return this as unknown as ChildProcess;
  }
}

function runtimeSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: '1.4.0',
    paired: true,
    cameras: [],
    monitoring_worker_ready: true,
    monitoring_fault: null,
    recognition_ready: true,
    recognition_fault: null,
    cloud_error: null,
    ...overrides,
  };
}

it('reads live frames only from the authenticated paired generation and drops a sleeping read', async () => {
  const agentId = '11111111-1111-4111-8111-111111111111';
  const cameraId = '22222222-2222-4222-8222-222222222222';
  const pending = deferred<Record<string, unknown>>();
  const { supervisor, request } = fakeSupervisor({
    requestJson: async (_port, requestPath) =>
      requestPath.startsWith('/desktop/live-frame/')
        ? pending.promise
        : runtimeSnapshot({ agent_id: agentId }),
  });
  expect(supervisor.liveFrameSource()).toBeNull();
  supervisor.start();
  await supervisor.waitUntilHealthy(2000);
  const source = supervisor.liveFrameSource();
  expect(source?.agentId).toBe(agentId);
  const result = source!.readFrame(cameraId, new AbortController().signal);
  await supervisor.handlePowerEvent(true);
  expect(supervisor.liveFrameSource()).toBeNull();
  pending.resolve({
    cameraId,
    state: 'live',
    dataUrl: 'data:image/jpeg;base64,/9j/2Q==',
    capturedAt: new Date().toISOString(),
  });
  expect(await result).toEqual({ cameraId, state: 'unavailable' });
  expect(
    request.mock.calls.some(
      (call) => call[1] === `/desktop/live-frame/${cameraId}?agentId=${agentId}`,
    ),
  ).toBe(true);
  await supervisor.stop();
});

it('forgets live-view identity as soon as the runtime is unpaired', async () => {
  let paired = true;
  const { supervisor } = fakeSupervisor({
    requestJson: () =>
      Promise.resolve(
        runtimeSnapshot({
          paired,
          agent_id: paired ? '11111111-1111-4111-8111-111111111111' : null,
        }),
      ),
  });
  supervisor.start();
  await supervisor.waitUntilHealthy(2000);
  expect(supervisor.liveFrameSource()).not.toBeNull();
  paired = false;
  await vi.waitFor(() => expect(supervisor.liveFrameSource()).toBeNull());
  await supervisor.stop();
});

describe('saved review picture gate', () => {
  const agentId = '11111111-1111-4111-8111-111111111111';

  it('keeps pictures readable on a paired Helper whose monitoring is faulted, without live frames', async () => {
    const { supervisor } = fakeSupervisor({
      unhealthyPollLimit: 1_000,
      requestJson: () =>
        Promise.resolve(
          runtimeSnapshot({
            agent_id: agentId,
            monitoring_worker_ready: false,
            monitoring_fault: 'Close the other Camera Helper window.',
          }),
        ),
    });
    expect(supervisor.evidenceSource()).toBeNull();
    supervisor.start();
    await vi.waitFor(() => expect(supervisor.evidenceSource()?.agentId).toBe(agentId));
    expect(supervisor.liveFrameSource()).toBeNull();
    await supervisor.stop();
  });

  it('tells the page when pictures reopen on a faulted Helper, and its next read loads', async () => {
    const faulted = runtimeSnapshot({
      agent_id: agentId,
      monitoring_worker_ready: false,
      monitoring_fault: 'Close the other Camera Helper window.',
    });
    const { supervisor } = fakeSupervisor({
      unhealthyPollLimit: 1_000,
      requestJson: () => Promise.resolve(faulted),
    });
    const evidence = new CameraEvidence({
      getRuntime: () => supervisor.evidenceSource(),
      authorize: () => Promise.resolve({ ok: true, data: { assertion: 'grant' } }),
      read: (requestPath) =>
        Promise.resolve(
          requestPath === '/evidence-authorize'
            ? Response.json({ ok: true, session: 'session' })
            : requestPath.includes('/meta?')
              ? Response.json({ ok: true, pairs: 1 })
              : new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
                  headers: { 'content-type': 'image/jpeg' },
                }),
        ),
    });
    // Wired as main.ts wires it: cancel reads, then tell the page.
    const pageNotified = vi.fn();
    const liveResets = vi.fn();
    supervisor.on('evidence-reset', () => {
      evidence.invalidate();
      pageNotified();
    });
    supervisor.on('live-reset', liveResets);
    supervisor.start();
    await vi.waitFor(() => expect(supervisor.evidenceSource()).not.toBeNull());

    const asleep = supervisor.handlePowerEvent(true);
    expect(await evidence.getPair(agentId, 'event-1', 0)).toEqual({ state: 'unavailable' });
    await asleep;
    pageNotified.mockClear();
    liveResets.mockClear();
    await supervisor.handlePowerEvent(false);
    await vi.waitFor(() => expect(pageNotified).toHaveBeenCalled());
    // Live frames stay closed on a faulted Helper, so their reset never fires.
    expect(liveResets).not.toHaveBeenCalled();
    const notices = pageNotified.mock.calls.length;
    expect((await evidence.getPair(agentId, 'event-1', 0)).state).toBe('ready');
    // No feedback loop: answering the page caused no further notice.
    expect(pageNotified).toHaveBeenCalledTimes(notices);
    await supervisor.stop();
  });

  it('clears pictures after a failed state poll and gives the recovered Helper a new generation', async () => {
    let failing = false;
    const { supervisor } = fakeSupervisor({
      unhealthyPollLimit: 1_000,
      requestJson: (_port, requestPath) =>
        failing && requestPath === '/desktop/state'
          ? Promise.reject(new Error('no answer'))
          : Promise.resolve(runtimeSnapshot({ agent_id: agentId })),
    });
    supervisor.start();
    await supervisor.waitUntilHealthy(2000);
    const before = supervisor.evidenceSource()?.generation;
    expect(before).toBeDefined();
    failing = true;
    await vi.waitFor(() => expect(supervisor.evidenceSource()).toBeNull());
    failing = false;
    await vi.waitFor(() => expect(supervisor.evidenceSource()?.agentId).toBe(agentId));
    expect(supervisor.evidenceSource()?.generation).not.toBe(before);
    await supervisor.stop();
  });

  it('clears pictures when the Helper exits unexpectedly and gives its replacement a new generation', async () => {
    vi.useFakeTimers();
    const { children, supervisor } = fakeSupervisor({
      requestJson: () => Promise.resolve(runtimeSnapshot({ agent_id: agentId })),
    });
    const resets = vi.fn();
    supervisor.on('evidence-reset', resets);
    supervisor.start();
    await vi.advanceTimersByTimeAsync(50);
    const before = supervisor.evidenceSource()?.generation;
    expect(before).toBeDefined();
    resets.mockClear();
    children[0]?.completeExit(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.evidenceSource()).toBeNull();
    expect(resets).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(children).toHaveLength(2);
    expect(supervisor.evidenceSource()?.agentId).toBe(agentId);
    expect(supervisor.evidenceSource()?.generation).not.toBe(before);
    await supervisor.stop();
  });

  it('gives neither pictures nor live frames once sign-in is required', async () => {
    let authenticationRequired: string | null = null;
    const { supervisor } = fakeSupervisor({
      requestJson: () =>
        Promise.resolve(
          runtimeSnapshot({ agent_id: agentId, authentication_required: authenticationRequired }),
        ),
    });
    const resets = vi.fn();
    supervisor.on('evidence-reset', resets);
    supervisor.start();
    await supervisor.waitUntilHealthy(2000);
    expect(supervisor.evidenceSource()?.agentId).toBe(agentId);
    resets.mockClear();
    authenticationRequired = 'Sign in to ProcureMate again.';
    await vi.waitFor(() => expect(supervisor.evidenceSource()).toBeNull());
    expect(supervisor.liveFrameSource()).toBeNull();
    expect(resets).toHaveBeenCalled();
    await supervisor.stop();
  });

  it('gives neither while stopped, and a new generation after each identity change', async () => {
    let paired = true;
    let currentAgent = agentId;
    const { supervisor } = fakeSupervisor({
      requestJson: (_port, requestPath) =>
        Promise.resolve(
          requestPath === '/desktop/workspace-switch'
            ? { ok: true }
            : runtimeSnapshot({ paired, agent_id: paired ? currentAgent : null }),
        ),
    });
    const resets = vi.fn();
    supervisor.on('evidence-reset', resets);
    const generations = new Set<object>();
    const settled = async (expectedAgent: string) => {
      await vi.waitFor(() => expect(supervisor.evidenceSource()?.agentId).toBe(expectedAgent));
      generations.add(supervisor.evidenceSource()!.generation);
    };

    supervisor.start();
    await settled(agentId);

    resets.mockClear();
    void supervisor.handlePowerEvent(true);
    expect(supervisor.evidenceSource()).toBeNull();
    expect(resets).toHaveBeenCalledTimes(1);
    await supervisor.handlePowerEvent(false);
    await settled(agentId);

    resets.mockClear();
    await supervisor.restart();
    expect(resets).toHaveBeenCalled();
    await settled(agentId);

    resets.mockClear();
    currentAgent = '33333333-3333-4333-8333-333333333333';
    await settled(currentAgent);
    expect(resets).toHaveBeenCalled();

    resets.mockClear();
    paired = false;
    await supervisor.switchWorkspace();
    expect(supervisor.evidenceSource()).toBeNull();
    expect(resets).toHaveBeenCalledTimes(1);
    paired = true;
    await settled(currentAgent);

    expect(generations.size).toBe(5);
    resets.mockClear();
    await supervisor.stop();
    expect(supervisor.evidenceSource()).toBeNull();
    expect(supervisor.liveFrameSource()).toBeNull();
    expect(resets).toHaveBeenCalledTimes(1);
  });
});

it.each(['live', 'oversized', 'aborted'] as const)(
  'bounds the real local HTTP frame transport: %s',
  async (scenario) => {
    const child = new FakeChild();
    const agentId = '11111111-1111-4111-8111-111111111111';
    const cameraId = '22222222-2222-4222-8222-222222222222';
    const requested = deferred<void>();
    const server = http.createServer((request, response) => {
      expect(request.headers['x-desktop-token']).toBe('private-test-control-token');
      response.setHeader('Content-Type', 'application/json');
      if (request.url?.startsWith('/desktop/live-frame/')) {
        requested.resolve();
        if (scenario === 'aborted') return;
        response.end(
          scenario === 'oversized'
            ? 'x'.repeat(3 * 1024 * 1024 + 1)
            : JSON.stringify({
                cameraId,
                state: 'live',
                dataUrl: 'data:image/jpeg;base64,/9j/2Q==',
                capturedAt: new Date().toISOString(),
              }),
        );
        return;
      }
      if (request.url?.startsWith('/desktop/shutdown')) queueMicrotask(() => child.completeExit());
      response.end(JSON.stringify(runtimeSnapshot({ agent_id: agentId })));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test port');
    const supervisor = new HelperSupervisor({ command: 'fake-helper', args: [] }, address.port, {
      spawnChild: (_launch, environment) => {
        queueMicrotask(() => child.emitReadiness(String(environment.PROCUREMATE_DESKTOP_TOKEN)));
        return child.asChildProcess();
      },
      tokenFactory: () => 'private-test-control-token',
    });
    try {
      supervisor.start();
      await supervisor.waitUntilHealthy(2000);
      const controller = new AbortController();
      const frame = supervisor.liveFrameSource()!.readFrame(cameraId, controller.signal);
      if (scenario === 'live') {
        await expect(frame).resolves.toMatchObject({ cameraId, state: 'live' });
      } else {
        const rejected = expect(frame).rejects.toThrow();
        await requested.promise;
        if (scenario === 'aborted') controller.abort();
        await rejected;
      }
    } finally {
      await supervisor.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, reject, resolve };
}

type FakeSupervisorOptions = Partial<HelperSupervisorOptions> & {
  autoReady?: boolean;
  autoShutdown?: boolean;
  closeOnKill?: boolean;
};

function fakeSupervisor(options: FakeSupervisorOptions = {}) {
  const children: FakeChild[] = [];
  const environments: NodeJS.ProcessEnv[] = [];
  const customRequest = options.requestJson;
  const autoReady = options.autoReady ?? true;
  const request = vi.fn<NonNullable<HelperSupervisorOptions['requestJson']>>(
    async (port, path, token, method) => {
      if (path.startsWith('/desktop/shutdown')) {
        if (options.autoShutdown !== false) queueMicrotask(() => children.at(-1)?.completeExit());
        return {};
      }
      if (customRequest) return customRequest(port, path, token, method);
      return runtimeSnapshot();
    },
  );
  const supervisorOptions = { ...options };
  delete supervisorOptions.requestJson;
  delete supervisorOptions.autoReady;
  delete supervisorOptions.autoShutdown;
  delete supervisorOptions.closeOnKill;
  const supervisor = new HelperSupervisor({ command: 'fake-helper', args: [] }, 9_876, {
    pollIntervalMs: 25,
    requestJson: request,
    spawnChild: (_launch, environment) => {
      environments.push({ ...environment });
      const child = new FakeChild(options.closeOnKill);
      children.push(child);
      if (autoReady) {
        queueMicrotask(() => child.emitReadiness(String(environment.PROCUREMATE_DESKTOP_TOKEN)));
      }
      return child.asChildProcess();
    },
    ...supervisorOptions,
  });
  return { children, request, supervisor, environments };
}

afterEach(() => {
  vi.useRealTimers();
});

it('passes sleep and wake to the owned runtime but never restarts a stopped helper', async () => {
  const { supervisor, request, children } = fakeSupervisor();
  supervisor.start();
  await supervisor.waitUntilHealthy(2000);
  await supervisor.handlePowerEvent(true);
  await supervisor.handlePowerEvent(false);
  expect(
    request.mock.calls.some((call) => call[1] === '/desktop/suspend' && call[3] === 'POST'),
  ).toBe(true);
  expect(
    request.mock.calls.some((call) => call[1] === '/desktop/resume' && call[3] === 'POST'),
  ).toBe(true);
  await supervisor.stop();
  request.mockClear();
  await supervisor.handlePowerEvent(false);
  expect(request).not.toHaveBeenCalled();
  expect(children).toHaveLength(1);
});

it('keeps the computer awake only while started monitoring is paired', async () => {
  let paired = true;
  const { supervisor } = fakeSupervisor({
    requestJson: () => Promise.resolve(runtimeSnapshot({ paired })),
  });
  expect(supervisor.keepsSystemAwake()).toBe(false);
  supervisor.start();
  await supervisor.waitUntilHealthy(2000);
  expect(supervisor.keepsSystemAwake()).toBe(true);
  try {
    // An unlinked runtime, or one switching workspace, reports unpaired.
    paired = false;
    await vi.waitFor(() => expect(supervisor.keepsSystemAwake()).toBe(false));
    paired = true;
    await vi.waitFor(() => expect(supervisor.keepsSystemAwake()).toBe(true));
  } finally {
    await supervisor.stop();
  }
  expect(supervisor.keepsSystemAwake()).toBe(false);
  // OS wake never undoes the user's Stop.
  await supervisor.handlePowerEvent(false);
  expect(supervisor.keepsSystemAwake()).toBe(false);
});

it('retries a lost resume response on a health poll without restarting the runtime', async () => {
  let resumeAttempts = 0;
  const { supervisor, children } = fakeSupervisor({
    requestJson: (_port, path) => {
      if (path === '/desktop/resume' && ++resumeAttempts === 1) {
        return Promise.reject(new Error('connection interrupted'));
      }
      return Promise.resolve(runtimeSnapshot());
    },
  });
  try {
    supervisor.start();
    await supervisor.waitUntilHealthy(2000);
    await supervisor.handlePowerEvent(true);
    await expect(supervisor.handlePowerEvent(false)).rejects.toThrow('connection interrupted');
    await vi.waitFor(() => expect(resumeAttempts).toBe(2));
    expect(children).toHaveLength(1);
    expect(supervisor.getStatus().phase).toBe('running');
  } finally {
    await supervisor.stop();
  }
});

describe('summarizeRuntimeState', () => {
  it.each([
    [true, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'],
    [true, 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'],
    [false, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', null],
    [true, 'not-an-id', null],
    [true, undefined, null],
  ])('reports only a paired UUID identity (%s, %s)', (paired, agent_id, expected) => {
    expect(summarizeRuntimeState({ paired, agent_id }, 0)).toHaveProperty('agentId', expected);
  });

  it('does not retain a linked identity in stopped status', () => {
    expect(stoppedHelperStatus()).toHaveProperty('agentId', null);
  });

  it('accepts only the closed workspace-switch refusal vocabulary', () => {
    expect(safeWorkspaceSwitchRefusalReason('pending_evidence')).toBe('pending_evidence');
    expect(safeWorkspaceSwitchRefusalReason('capture_wont_stop')).toBe('capture_wont_stop');
    expect(safeWorkspaceSwitchRefusalReason('not_paired')).toBe('not_paired');
    expect(safeWorkspaceSwitchRefusalReason('internal')).toBe('internal');
    expect(safeWorkspaceSwitchRefusalReason('private storage detail')).toBeNull();
    expect(safeWorkspaceSwitchRefusalReason({ reason: 'pending_evidence' })).toBeNull();
  });

  it('exposes operational status without leaking the bridge token', () => {
    const result = summarizeRuntimeState(
      {
        version: '1.4.0',
        paired: true,
        cameras: [{ id: 'one' }, { id: 'two' }],
        monitoring_fault: 'Camera two is reconnecting',
        recognition_ready: true,
        recognition_fault: null,
        cloud_error: null,
        storage_warning: 'Camera evidence storage needs attention.',
        authentication_required: 'Link this camera runtime again.',
        relink_note: {
          reason: 'cloud_rejected',
          at: '2026-08-27T11:00:00.000Z',
          previous_agent_id: 'must-not-escape',
        },
        pairing_code_expired: true,
        dropped_results_total: 7,
        dropped_results_since_report: 2,
        bridge_token: 'must-not-escape',
        camera_address: 'rtsp://must-not-escape',
      },
      2,
    );

    expect(result).toMatchObject({
      phase: 'running',
      version: '1.4.0',
      paired: true,
      discoveredCameraCount: 2,
      configuredCameraCount: 0,
      monitoringFault: 'Camera two is reconnecting',
      cloudError: null,
      storageWarning: 'Camera evidence storage needs attention.',
      authenticationRequired: 'Link this camera runtime again.',
      relinkReason: 'cloud_rejected',
      pairingCodeExpired: true,
      droppedResultsTotal: 7,
      droppedResultsSinceReport: 2,
      runtimeWarning: null,
      restartCount: 2,
    });
    expect(result).not.toHaveProperty('bridge_token');
    expect(result).not.toHaveProperty('camera_address');
    expect(result).not.toHaveProperty('relink_note');
  });

  it('maps unproved recognition readiness to a degraded user-visible fault', () => {
    const result = summarizeRuntimeState(
      {
        paired: true,
        cameras: [{ id: 'configured', monitoring_configured: true }],
        monitoring_fault: null,
        recognition_ready: false,
        recognition_fault:
          'On-device recognition is unavailable: the verified pose model is not available yet.',
      },
      0,
    );

    expect(result).toMatchObject({
      phase: 'degraded',
      monitoringFault:
        'On-device recognition is unavailable: the verified pose model is not available yet.',
      restartCount: 0,
    });
  });

  it('reads a runtime that is still verifying its models as starting, not as a problem', () => {
    const result = summarizeRuntimeState(
      {
        paired: true,
        cameras: [{ id: 'configured', monitoring_configured: true }],
        monitoring_fault: null,
        recognition_ready: false,
        recognition_fault: null,
      },
      0,
    );

    expect(result).toMatchObject({
      phase: 'starting',
      monitoringFault: null,
      runtimeWarning: null,
    });
  });

  it('treats missing models as normal setup state while an unpaired runtime has no cameras', () => {
    const result = summarizeRuntimeState(
      {
        paired: false,
        cameras: [],
        monitoring_fault: null,
        recognition_ready: false,
        recognition_fault:
          'On-device recognition is unavailable: the verified pose model is not available yet.',
      },
      0,
    );

    expect(result).toMatchObject({
      phase: 'running',
      paired: false,
      monitoringFault: null,
    });
  });

  it('still requires models when an unpaired runtime retains configured monitoring', () => {
    const result = summarizeRuntimeState(
      {
        paired: false,
        cameras: [{ id: 'retained', monitoring_configured: true }],
        monitoring_fault: null,
        recognition_ready: false,
        recognition_fault:
          'On-device recognition is unavailable: the verified pose model is not available yet.',
      },
      0,
    );

    expect(result).toMatchObject({
      phase: 'degraded',
      paired: false,
      configuredCameraCount: 1,
      monitoringFault:
        'On-device recognition is unavailable: the verified pose model is not available yet.',
    });
  });

  it('counts configured cameras without claiming every discovery is being watched', () => {
    const result = summarizeRuntimeState(
      {
        paired: true,
        cameras: [
          { id: 'configured', monitoring_configured: true },
          { id: 'discovered-only', monitoring_configured: false },
          null,
        ],
      },
      0,
    );

    expect(result).toMatchObject({
      discoveredCameraCount: 3,
      configuredCameraCount: 1,
    });
  });

  it('ignores malformed recovery state instead of projecting arbitrary data', () => {
    const result = summarizeRuntimeState(
      runtimeSnapshot({
        storage_warning: { secret: 'no' },
        authentication_required: 42,
        relink_note: { reason: 'invented', at: 'not needed' },
        pairing_code_expired: 'true',
        dropped_results_total: -1,
        dropped_results_since_report: 1.5,
      }),
      0,
    );

    expect(result).toMatchObject({
      storageWarning: null,
      authenticationRequired: null,
      relinkReason: null,
      pairingCodeExpired: false,
      droppedResultsTotal: 0,
      droppedResultsSinceReport: 0,
    });
  });

  it.each(['app_quit', 'update', 'restart', 'system_shutdown', 'user_logoff', 'signal'] as const)(
    'passes the %s stop reason through authenticated shutdown',
    async (reason) => {
      const { supervisor, request, children } = fakeSupervisor();
      supervisor.start();
      await supervisor.waitUntilHealthy(1_000);

      await supervisor.stop(reason);

      const shutdowns = request.mock.calls.filter(([, path]) =>
        path.startsWith('/desktop/shutdown'),
      );
      expect(shutdowns).toHaveLength(1);
      expect(shutdowns[0]).toEqual([
        9_876,
        `/desktop/shutdown?reason=${reason}`,
        expect.any(String),
        'POST',
        SHUTDOWN_CONTROL_TIMEOUT_MS,
      ]);
      expect(children[0]?.kill).not.toHaveBeenCalled();
      expect(supervisor.getStatus().phase).toBe('stopped');
    },
  );

  it('defaults an ordinary stop to app_quit', async () => {
    const { supervisor, request } = fakeSupervisor();
    supervisor.start();
    await supervisor.waitUntilHealthy(1_000);

    await supervisor.stop();

    expect(request.mock.calls.filter(([, path]) => path.startsWith('/desktop/shutdown'))).toEqual([
      [
        9_876,
        '/desktop/shutdown?reason=app_quit',
        expect.any(String),
        'POST',
        SHUTDOWN_CONTROL_TIMEOUT_MS,
      ],
    ]);
  });

  it.each([undefined, 'update'] as const)(
    'forwards the restart reason %s without changing the restart sequence',
    async (reason) => {
      const { supervisor, request, children } = fakeSupervisor();
      supervisor.start();
      await supervisor.waitUntilHealthy(1_000);

      await supervisor.restart(reason);

      const shutdowns = request.mock.calls.filter(([, path]) =>
        path.startsWith('/desktop/shutdown'),
      );
      await supervisor.stop();
      expect(shutdowns).toEqual([
        [
          9_876,
          `/desktop/shutdown?reason=${reason ?? 'restart'}`,
          expect.any(String),
          'POST',
          SHUTDOWN_CONTROL_TIMEOUT_MS,
        ],
      ]);
      expect(children).toHaveLength(2);
      expect(children[0]?.kill).not.toHaveBeenCalled();
    },
  );

  it('serializes concurrent restarts and keeps polling the final child', async () => {
    vi.useFakeTimers();
    const { children, request, supervisor } = fakeSupervisor();

    supervisor.start();
    await Promise.all([supervisor.restart(), supervisor.restart()]);

    expect(children).toHaveLength(3);
    expect(children.filter((child) => child.exitCode === null)).toHaveLength(1);
    const statePollsBefore = request.mock.calls.filter(
      ([, path]) => path === '/desktop/state',
    ).length;
    await vi.advanceTimersByTimeAsync(25);
    const statePollsAfter = request.mock.calls.filter(
      ([, path]) => path === '/desktop/state',
    ).length;
    expect(statePollsAfter).toBeGreaterThan(statePollsBefore);

    await supervisor.stop();
  });

  it('lets the last concurrent stop win without leaving a helper behind', async () => {
    const { children, supervisor } = fakeSupervisor();

    supervisor.start();
    await Promise.all([supervisor.restart(), supervisor.stop()]);

    expect(supervisor.getStatus().phase).toBe('stopped');
    expect(children.filter((child) => child.exitCode === null)).toHaveLength(0);
  });

  it('allows the Python runtime its full cleanup window before force-killing it', async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const supervisor = new HelperSupervisor({ command: 'fake-helper', args: [] }, 9_876, {
      pollIntervalMs: 60_000,
      requestJson: (_port, path) =>
        Promise.resolve(path === '/desktop/state' ? runtimeSnapshot() : {}),
      spawnChild: (_launch, environment) => {
        queueMicrotask(() => child.emitReadiness(String(environment.PROCUREMATE_DESKTOP_TOKEN)));
        return child.asChildProcess();
      },
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = supervisor.stop();
    await vi.advanceTimersByTimeAsync(SHUTDOWN_GRACE_MS - 1);
    expect(child.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(SHUTDOWN_GRACE_MS).toBeGreaterThanOrEqual(50_000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('waits through a slow shutdown acknowledgement without killing a proof-gated child', async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const request = vi.fn<NonNullable<HelperSupervisorOptions['requestJson']>>(
      (_port, path, _token, _method, timeoutMs) => {
        if (path === '/desktop/state') return Promise.resolve(runtimeSnapshot());
        expect(path).toBe('/desktop/shutdown?reason=app_quit');
        expect(timeoutMs).toBe(SHUTDOWN_CONTROL_TIMEOUT_MS);
        return new Promise((resolve) => {
          setTimeout(() => {
            child.completeExit();
            resolve({});
          }, 6_001);
        });
      },
    );
    const supervisor = new HelperSupervisor({ command: 'fake-helper', args: [] }, 9_876, {
      pollIntervalMs: 60_000,
      requestJson: request,
      spawnChild: (_launch, environment) => {
        queueMicrotask(() => child.emitReadiness(String(environment.PROCUREMATE_DESKTOP_TOKEN)));
        return child.asChildProcess();
      },
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = supervisor.stop();
    await vi.advanceTimersByTimeAsync(2_001);
    expect(child.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(4_000);
    await stopping;
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('authorizes final app exit only after the helper process and readiness pipe close', async () => {
    const child = new FakeChild();
    const supervisor = new HelperSupervisor({ command: 'fake-helper', args: [] }, 9_876, {
      pollIntervalMs: 60_000,
      requestJson: (_port, path) => {
        if (path.startsWith('/desktop/shutdown')) {
          queueMicrotask(() => child.emitExit());
          return Promise.resolve({});
        }
        return Promise.resolve(runtimeSnapshot());
      },
      spawnChild: (_launch, environment) => {
        queueMicrotask(() => child.emitReadiness(String(environment.PROCUREMATE_DESKTOP_TOKEN)));
        return child.asChildProcess();
      },
    });
    const requestFinalExit = vi.fn();
    const coordinator = new QuitDrainCoordinator(requestFinalExit);

    supervisor.start();
    await supervisor.waitUntilHealthy(1_000);
    const event = { preventDefault: vi.fn() };
    coordinator.handleBeforeQuit(event, () => supervisor.stop());
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(child.exitCode).toBe(0);
    expect(child.stdout.destroyed).toBe(false);
    expect(requestFinalExit).not.toHaveBeenCalled();

    child.emitClose();
    await coordinator.getDrainPromise();
    expect(requestFinalExit).toHaveBeenCalledOnce();
    expect(supervisor.getStatus().phase).toBe('stopped');
  });

  it('honors the full grace period when a trusted shutdown response is lost', async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const supervisor = new HelperSupervisor({ command: 'fake-helper', args: [] }, 9_876, {
      pollIntervalMs: 60_000,
      requestJson: (_port, path) =>
        path === '/desktop/state'
          ? Promise.resolve(runtimeSnapshot())
          : Promise.reject(new Error('response lost after shutdown began')),
      spawnChild: (_launch, environment) => {
        queueMicrotask(() => child.emitReadiness(String(environment.PROCUREMATE_DESKTOP_TOKEN)));
        return child.asChildProcess();
      },
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = supervisor.stop();
    await vi.advanceTimersByTimeAsync(SHUTDOWN_GRACE_MS - 1);
    expect(child.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('bounds forced shutdown when a killed child never emits close', async () => {
    vi.useFakeTimers();
    const child = new FakeChild(false);
    const supervisor = new HelperSupervisor({ command: 'fake-helper', args: [] }, 9_876, {
      pollIntervalMs: 60_000,
      requestJson: (_port, path) =>
        Promise.resolve(path === '/desktop/state' ? runtimeSnapshot() : {}),
      shutdownGraceMs: 100,
      spawnChild: (_launch, environment) => {
        queueMicrotask(() => child.emitReadiness(String(environment.PROCUREMATE_DESKTOP_TOKEN)));
        return child.asChildProcess();
      },
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = supervisor.stop();
    await vi.advanceTimersByTimeAsync(100);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(child.stdout.destroyed).toBe(true);
    expect(child.unref).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(FORCED_SHUTDOWN_CLOSE_MS);
    await stopping;
    expect(child.unref).toHaveBeenCalledOnce();
    expect(supervisor.getStatus().phase).toBe('stopped');
  });

  it('keeps unproved and forced shutdown bounded when native cleanup APIs throw', async () => {
    vi.useFakeTimers();
    const child = new FakeChild(false);
    child.kill.mockImplementation(() => {
      throw new Error('kill failed');
    });
    vi.spyOn(child.stdout, 'destroy').mockImplementation(() => {
      throw new Error('pipe destroy failed');
    });
    child.unref.mockImplementation(() => {
      throw new Error('unref failed');
    });
    const supervisor = new HelperSupervisor({ command: 'fake-helper', args: [] }, 9_876, {
      pollIntervalMs: 60_000,
      requestJson: (_port, path) =>
        Promise.resolve(path === '/desktop/state' ? runtimeSnapshot() : {}),
      shutdownGraceMs: 100,
      spawnChild: () => child.asChildProcess(),
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = supervisor.stop();
    await vi.advanceTimersByTimeAsync(100 + FORCED_SHUTDOWN_CLOSE_MS);

    await stopping;
    expect(child.kill).toHaveBeenCalledWith();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(child.unref).toHaveBeenCalledOnce();
    expect(supervisor.getStatus().phase).toBe('stopped');
  });

  it('waits for close before restarting after a child process launch error', async () => {
    vi.useFakeTimers();
    const { children, supervisor } = fakeSupervisor({
      autoReady: false,
      maxCrashRestarts: 1,
      startupReadinessTimeoutMs: 60_000,
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    children[0]!.emit('error', new Error('spawn failed after a process handle was created'));
    expect(() =>
      children[0]!.emit('error', new Error('a later child-process operation also failed')),
    ).not.toThrow();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(children).toHaveLength(1);

    children[0]!.emitClose(null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(children).toHaveLength(2);
    await supervisor.stop();
  });

  it('recycles an unresponsive live helper a bounded number of times', async () => {
    vi.useFakeTimers();
    const children: FakeChild[] = [];
    const request = vi.fn<NonNullable<HelperSupervisorOptions['requestJson']>>((_port, path) => {
      if (path.startsWith('/desktop/shutdown')) {
        queueMicrotask(() => children.at(-1)?.completeExit());
        return Promise.resolve({});
      }
      return Promise.reject(new Error('control server is not responding'));
    });
    const supervisor = new HelperSupervisor({ command: 'fake-helper', args: [] }, 9_876, {
      maxWatchdogRestarts: 2,
      pollIntervalMs: 10,
      requestJson: request,
      spawnChild: (_launch, environment) => {
        const child = new FakeChild();
        children.push(child);
        queueMicrotask(() => child.emitReadiness(String(environment.PROCUREMATE_DESKTOP_TOKEN)));
        return child.asChildProcess();
      },
      unhealthyPollLimit: 2,
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(100);

    expect(children).toHaveLength(3);
    expect(children.filter((child) => child.exitCode === null)).toHaveLength(1);
    expect(supervisor.getStatus()).toMatchObject({
      phase: 'degraded',
      restartCount: 2,
    });
    expect(supervisor.getStatus().runtimeWarning).toMatch(/could not recover.*will try again at/i);
    expect(request.mock.calls.filter(([, path]) => path.startsWith('/desktop/shutdown'))).toEqual([
      [
        9_876,
        '/desktop/shutdown?reason=restart',
        expect.any(String),
        'POST',
        SHUTDOWN_CONTROL_TIMEOUT_MS,
      ],
      [
        9_876,
        '/desktop/shutdown?reason=restart',
        expect.any(String),
        'POST',
        SHUTDOWN_CONTROL_TIMEOUT_MS,
      ],
    ]);

    await supervisor.stop();
  });

  it('surfaces an existing-runtime conflict without restarting or opening a loop', async () => {
    vi.useFakeTimers();
    const { children, supervisor } = fakeSupervisor({
      requestJson: () => Promise.reject(new Error('private control token rejected')),
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    const health = supervisor.waitUntilHealthy(1_000);
    children[0]!.completeExit(DESKTOP_HELPER_CONFLICT_EXIT_CODE);

    await expect(health).rejects.toThrow(/already owns/i);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(children).toHaveLength(1);
    expect(supervisor.getStatus()).toMatchObject({
      phase: 'degraded',
      restartCount: 0,
    });
    expect(supervisor.getStatus().runtimeWarning).toMatch(/already running/i);

    await supervisor.stop();
  });

  it('never sends the control token to a fixed-port squatter without the child bind proof', async () => {
    const receivedTokens: (string | string[] | undefined)[] = [];
    const server = http.createServer((request, response) => {
      receivedTokens.push(request.headers['x-desktop-token']);
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(runtimeSnapshot()));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server has no TCP port');

    const child = new FakeChild();
    const supervisor = new HelperSupervisor({ command: 'fake-helper', args: [] }, address.port, {
      spawnChild: () => {
        child.emitOutput('untrusted child output');
        child.emitOutput('PROCUREMATE_DESKTOP_READY_V1:forged');
        return child.asChildProcess();
      },
      startupReadinessTimeoutMs: 1_000,
      tokenFactory: () => 'generation-private-control-token',
    });

    try {
      supervisor.start();
      const health = supervisor.waitUntilHealthy(1_000);
      const healthFailure = expect(health).rejects.toThrow(/already owns/i);
      let resolved = false;
      void health.then(
        () => {
          resolved = true;
        },
        () => undefined,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(receivedTokens).toEqual([]);
      child.completeExit(DESKTOP_HELPER_CONFLICT_EXIT_CODE);
      await healthFailure;
      expect(resolved).toBe(false);
      expect(receivedTokens).toEqual([]);
    } finally {
      await supervisor.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('starts authenticated polling only after the exact generation proof arrives', async () => {
    const { children, request, supervisor } = fakeSupervisor({
      autoReady: false,
      tokenFactory: () => 'generation-private-control-token',
    });

    supervisor.start();
    const healthy = supervisor.waitUntilHealthy(1_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(request).not.toHaveBeenCalled();

    children[0]!.emitOutput('PROCUREMATE_DESKTOP_READY_V1:forged');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(request).not.toHaveBeenCalled();

    children[0]!.emitReadiness('generation-private-control-token');
    await expect(healthy).resolves.toMatchObject({ phase: 'running' });
    expect(request).toHaveBeenCalledWith(
      expect.any(Number),
      '/desktop/state',
      'generation-private-control-token',
    );

    await supervisor.stop();
  });

  it('fails health on a bounded timer without sending the token during cleanup', async () => {
    vi.useFakeTimers();
    const { request, supervisor } = fakeSupervisor({
      autoReady: false,
      maxCrashRestarts: 0,
      startupReadinessTimeoutMs: 100,
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    const healthy = supervisor.waitUntilHealthy(1_000);
    const healthFailure = expect(healthy).rejects.toThrow(/private readiness proof/i);
    await vi.advanceTimersByTimeAsync(100);

    await healthFailure;
    expect(request).not.toHaveBeenCalled();
    expect(supervisor.getStatus()).toMatchObject({ phase: 'degraded' });

    await supervisor.stop();
  });

  it('does not replenish the watchdog budget from one briefly healthy poll', async () => {
    vi.useFakeTimers();
    const children: FakeChild[] = [];
    let statePollsForChild = 0;
    const request = vi.fn<NonNullable<HelperSupervisorOptions['requestJson']>>((_port, path) => {
      if (path.startsWith('/desktop/shutdown')) {
        queueMicrotask(() => children.at(-1)?.completeExit());
        return Promise.resolve({});
      }
      statePollsForChild += 1;
      return Promise.resolve(
        runtimeSnapshot({
          monitoring_fault: statePollsForChild === 1 ? null : 'Monitoring stopped unexpectedly.',
        }),
      );
    });
    const supervisor = new HelperSupervisor({ command: 'fake-helper', args: [] }, 9_876, {
      maxWatchdogRestarts: 2,
      pollIntervalMs: 10,
      requestJson: request,
      spawnChild: (_launch, environment) => {
        const child = new FakeChild();
        children.push(child);
        statePollsForChild = 0;
        queueMicrotask(() => child.emitReadiness(String(environment.PROCUREMATE_DESKTOP_TOKEN)));
        return child.asChildProcess();
      },
      unhealthyPollLimit: 2,
      watchdogRecoveryMs: 1_000,
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(150);

    expect(children).toHaveLength(3);
    expect(children.filter((child) => child.exitCode === null)).toHaveLength(1);
    expect(supervisor.getStatus()).toMatchObject({
      phase: 'degraded',
      restartCount: 2,
    });
    expect(supervisor.getStatus().runtimeWarning).toMatch(/could not recover.*will try again at/i);

    await supervisor.stop();
  });

  it('waits for an authenticated state response and rejects waiters when stopped', async () => {
    vi.useFakeTimers();
    let stateRequest = deferred<Record<string, unknown>>();
    const { supervisor } = fakeSupervisor({
      requestJson: async (_port, path) => {
        if (path.startsWith('/desktop/shutdown')) return {};
        return stateRequest.promise;
      },
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    const healthy = supervisor.waitUntilHealthy(1_000);
    stateRequest.resolve(runtimeSnapshot({ paired: true }));
    await expect(healthy).resolves.toMatchObject({ phase: 'running', paired: true });

    stateRequest = deferred<Record<string, unknown>>();
    await supervisor.restart();
    const interrupted = supervisor.waitUntilHealthy(1_000);
    const stopped = supervisor.stop();
    await expect(interrupted).rejects.toThrow(/stopped/i);
    stateRequest.resolve(runtimeSnapshot());
    await stopped;
  });

  it('does not accept a responsive but faulting worker as replacement health', async () => {
    vi.useFakeTimers();
    let pollCount = 0;
    const { supervisor } = fakeSupervisor({
      pollIntervalMs: 10,
      requestJson: (_port, path) => {
        if (path.startsWith('/desktop/shutdown')) return Promise.resolve({});
        pollCount += 1;
        return Promise.resolve(
          runtimeSnapshot({
            monitoring_fault: pollCount === 1 ? 'Monitoring worker failed.' : null,
          }),
        );
      },
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    const healthy = supervisor.waitUntilHealthy(1_000);
    let settled = false;
    void healthy.then(() => {
      settled = true;
    });
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(supervisor.getStatus()).toMatchObject({ phase: 'degraded' });

    await vi.advanceTimersByTimeAsync(10);
    await expect(healthy).resolves.toMatchObject({
      phase: 'running',
      monitoringFault: null,
    });
    await supervisor.stop();
  });

  it('waits for cloud recognition configuration without watchdog-restarting the helper', async () => {
    vi.useFakeTimers();
    let recognitionReady = false;
    const { children, supervisor } = fakeSupervisor({
      pollIntervalMs: 10,
      unhealthyPollLimit: 2,
      maxWatchdogRestarts: 3,
      requestJson: (_port, path) => {
        if (path.startsWith('/desktop/shutdown')) return Promise.resolve({});
        return Promise.resolve(
          runtimeSnapshot({
            cameras: [{ id: 'configured', monitoring_configured: true }],
            recognition_ready: recognitionReady,
            recognition_fault: recognitionReady
              ? null
              : 'Cloud camera recognition is not configured. Contact ProcureMate support.',
          }),
        );
      },
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    const healthy = supervisor.waitUntilHealthy(1_000);
    let settled = false;
    void healthy.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(false);
    expect(children).toHaveLength(1);
    expect(supervisor.getStatus()).toMatchObject({
      phase: 'degraded',
      restartCount: 0,
      monitoringFault: 'Cloud camera recognition is not configured. Contact ProcureMate support.',
    });

    recognitionReady = true;
    await vi.advanceTimersByTimeAsync(10);
    await expect(healthy).resolves.toMatchObject({
      phase: 'running',
      monitoringFault: null,
      restartCount: 0,
    });
    expect(children).toHaveLength(1);
    await supervisor.stop();
  });

  it('accepts an unpaired first-launch worker before cloud configuration can be checked', async () => {
    vi.useFakeTimers();
    const { children, supervisor } = fakeSupervisor({
      pollIntervalMs: 10,
      requestJson: (_port, path) =>
        Promise.resolve(
          path.startsWith('/desktop/shutdown')
            ? {}
            : runtimeSnapshot({
                paired: false,
                cameras: [],
                recognition_ready: false,
                recognition_fault: 'Open Camera setup and link this Desktop to your account.',
              }),
        ),
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);

    await expect(supervisor.waitUntilHealthy(1_000)).resolves.toMatchObject({
      phase: 'running',
      paired: false,
      monitoringFault: null,
    });
    expect(children).toHaveLength(1);
    await supervisor.stop();
  });

  it('accepts an idle paired worker and requires model readiness when monitoring resumes', async () => {
    vi.useFakeTimers();
    let snapshot = runtimeSnapshot({
      cameras: [{ id: 'saved', monitoring_configured: false }],
      recognition_ready: false,
      recognition_fault: null,
    });
    const { children, supervisor } = fakeSupervisor({
      pollIntervalMs: 10,
      requestJson: (_port, path) =>
        Promise.resolve(path.startsWith('/desktop/shutdown') ? {} : snapshot),
    });
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.getStatus()).toMatchObject({
      phase: 'running',
      configuredCameraCount: 0,
      monitoringFault: null,
    });
    await expect(supervisor.waitUntilHealthy(1_000)).resolves.toMatchObject({ phase: 'running' });

    snapshot = { ...snapshot, cameras: [{ id: 'saved', monitoring_configured: true }] };
    await vi.advanceTimersByTimeAsync(10);
    expect(supervisor.getStatus()).toMatchObject({ phase: 'starting', configuredCameraCount: 1 });
    snapshot = { ...snapshot, recognition_ready: true };
    await vi.advanceTimersByTimeAsync(10);
    expect(supervisor.getStatus()).toMatchObject({ phase: 'running', configuredCameraCount: 1 });

    snapshot = { ...snapshot, cameras: [], recognition_ready: false };
    await vi.advanceTimersByTimeAsync(10);
    expect(supervisor.getStatus()).toMatchObject({ phase: 'running', configuredCameraCount: 0 });
    expect(children).toHaveLength(1);
    await supervisor.stop();
  });

  it('does not retire the migration fallback for a bridge that answers before its worker exists', async () => {
    vi.useFakeTimers();
    const childExited = deferred<void>();
    const { children, supervisor } = fakeSupervisor({
      maxCrashRestarts: 0,
      requestJson: (_port, path) => {
        if (path.startsWith('/desktop/shutdown')) return Promise.resolve({});
        return Promise.resolve(runtimeSnapshot({ monitoring_worker_ready: false }));
      },
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    const health = supervisor.waitUntilHealthy(1_000);
    let settled = false;
    void health.then(
      () => {
        settled = true;
        childExited.resolve();
      },
      () => {
        settled = true;
        childExited.resolve();
      },
    );
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(supervisor.getStatus()).toMatchObject({ phase: 'starting' });

    children[0]?.completeExit(1);
    await childExited.promise;
    await expect(health).rejects.toThrow(/restart attempts/i);
    await supervisor.stop();
  });

  it('rotates the private control capability for every child generation', async () => {
    vi.useFakeTimers();
    const issuedTokens = ['generation-one', 'generation-two'];
    const observedRequests: { path: string; token: string }[] = [];
    const { children, supervisor } = fakeSupervisor({
      pollIntervalMs: 10,
      tokenFactory: () => issuedTokens.shift() ?? 'unexpected-token',
      requestJson: (_port, path, token) => {
        observedRequests.push({ path, token });
        if (path.startsWith('/desktop/shutdown')) {
          queueMicrotask(() => children.at(-1)?.completeExit());
          return Promise.resolve({});
        }
        return Promise.resolve(runtimeSnapshot());
      },
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(observedRequests).toContainEqual({ path: '/desktop/state', token: 'generation-one' });

    await supervisor.restart();
    await vi.advanceTimersByTimeAsync(0);

    expect(observedRequests).toContainEqual({ path: '/desktop/state', token: 'generation-two' });
    expect(
      observedRequests.some(
        ({ path, token }) => path === '/desktop/state' && token === 'generation-one',
      ),
    ).toBe(true);
    expect(observedRequests.filter(({ path }) => path === '/desktop/state').at(-1)?.token).toBe(
      'generation-two',
    );
    await supervisor.stop();
  });

  it('stops an unrecoverable process crash loop and leaves a manual retry action', async () => {
    vi.useFakeTimers();
    const spawn = vi.fn(() => {
      throw new Error('missing embedded runtime');
    });
    const { supervisor } = fakeSupervisor({
      maxCrashRestarts: 2,
      spawnChild: spawn,
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(spawn).toHaveBeenCalledTimes(3);
    expect(supervisor.getStatus().phase).toBe('degraded');
    expect(supervisor.getStatus().runtimeWarning).toMatch(
      /stopped after several failed starts.*will try again at.*Restart monitoring/,
    );

    await vi.advanceTimersByTimeAsync(60_000);
    expect(spawn).toHaveBeenCalledTimes(3);

    await supervisor.restart();
    expect(spawn).toHaveBeenCalledTimes(4);
    await supervisor.stop();
  });

  it('restores the crash budget only after the replacement stays healthy', async () => {
    vi.useFakeTimers();
    const { children, supervisor } = fakeSupervisor({
      maxCrashRestarts: 1,
      pollIntervalMs: 10,
      watchdogRecoveryMs: 50,
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    children[0]?.completeExit(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(children).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(60);
    children[1]?.completeExit(1);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(children).toHaveLength(3);
    await supervisor.stop();
  });

  it('times out health proof instead of accepting a merely live process', async () => {
    vi.useFakeTimers();
    const stateRequest = deferred<Record<string, unknown>>();
    const { supervisor } = fakeSupervisor({
      requestJson: async (_port, path) => {
        if (path.startsWith('/desktop/shutdown')) return {};
        return stateRequest.promise;
      },
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    const healthy = supervisor.waitUntilHealthy(100);
    const assertion = expect(healthy).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(100);
    await assertion;

    stateRequest.resolve(runtimeSnapshot());
    await supervisor.stop();
  });

  it('switches workspace through the authenticated bridge and returns fresh status', async () => {
    const { request, supervisor } = fakeSupervisor();
    supervisor.start();

    await expect(supervisor.switchWorkspace()).resolves.toMatchObject({ phase: 'running' });
    expect(request.mock.calls.map(([, path, , method]) => [path, method])).toEqual(
      expect.arrayContaining([
        ['/desktop/workspace-switch', 'POST'],
        ['/desktop/state', undefined],
      ]),
    );
    expect(request).toHaveBeenCalledWith(
      expect.any(Number),
      '/desktop/workspace-switch',
      expect.any(String),
      'POST',
      120_000,
    );

    await supervisor.stop();
  });

  it.each<WorkspaceSwitchRefusalReason>([
    'pending_evidence',
    'capture_wont_stop',
    'not_paired',
    'internal',
  ])('preserves the safe %s workspace-switch refusal reason', async (reason) => {
    const { supervisor } = fakeSupervisor({
      requestJson: (_port, path) =>
        path === '/desktop/workspace-switch'
          ? Promise.reject(new WorkspaceSwitchRefusalError(reason))
          : Promise.resolve(runtimeSnapshot()),
    });
    supervisor.start();

    await expect(supervisor.switchWorkspace()).rejects.toMatchObject({
      name: 'WorkspaceSwitchRefusalError',
      reason,
      message: `workspace_switch_refused:${reason}`,
    });

    await supervisor.stop();
  });

  it('collapses unexpected workspace-switch failures to the safe internal reason', async () => {
    const { supervisor } = fakeSupervisor({
      requestJson: (_port, path) =>
        path === '/desktop/workspace-switch'
          ? Promise.reject(new Error('private camera or storage detail'))
          : Promise.resolve(runtimeSnapshot()),
    });
    supervisor.start();

    await expect(supervisor.switchWorkspace()).rejects.toMatchObject({
      reason: 'internal',
      message: 'workspace_switch_refused:internal',
    });

    await supervisor.stop();
  });

  it('counts a truncated loopback response as unhealthy instead of leaving the poll pending', async () => {
    const child = new FakeChild();
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
      response.write('{"paired":');
      setImmediate(() => response.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server has no TCP port');
    const supervisor = new HelperSupervisor({ command: 'fake-helper', args: [] }, address.port, {
      pollIntervalMs: 60_000,
      spawnChild: (_launch, environment) => {
        queueMicrotask(() => child.emitReadiness(String(environment.PROCUREMATE_DESKTOP_TOKEN)));
        return child.asChildProcess();
      },
    });
    try {
      supervisor.start();
      await vi.waitFor(
        () => {
          expect(supervisor.getStatus().runtimeWarning).toBe(
            'Built-in camera monitoring stopped responding.',
          );
        },
        { timeout: 1_000 },
      );
    } finally {
      const stopped = supervisor.stop();
      child.completeExit();
      await stopped;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('propagates a safe refusal from the real loopback HTTP response parser', async () => {
    const child = new FakeChild();
    const server = http.createServer((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/desktop/workspace-switch') {
        response.statusCode = 409;
        response.end(
          JSON.stringify({
            ok: false,
            error: 'workspace_switch_rejected',
            reason: 'capture_wont_stop',
          }),
        );
        return;
      }
      if (request.url?.startsWith('/desktop/shutdown')) {
        response.end(JSON.stringify({ ok: true }));
        queueMicrotask(() => child.completeExit());
        return;
      }
      response.end(JSON.stringify(runtimeSnapshot()));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server has no TCP port');
    const supervisor = new HelperSupervisor({ command: 'fake-helper', args: [] }, address.port, {
      pollIntervalMs: 25,
      spawnChild: (_launch, environment) => {
        queueMicrotask(() => child.emitReadiness(String(environment.PROCUREMATE_DESKTOP_TOKEN)));
        return child.asChildProcess();
      },
      tokenFactory: () => 'private-test-control-token',
    });

    try {
      supervisor.start();
      await supervisor.waitUntilHealthy(2_000);

      await expect(supervisor.switchWorkspace()).rejects.toMatchObject({
        reason: 'capture_wont_stop',
        message: 'workspace_switch_refused:capture_wont_stop',
      });
    } finally {
      await supervisor.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('restarts immediately without retaining the crash backoff timer', async () => {
    const supervisor = new HelperSupervisor(
      {
        command: process.execPath,
        args: ['-e', 'setInterval(() => undefined, 1_000)'],
      },
      1,
    );

    supervisor.start();
    try {
      expect(await supervisor.restart()).toMatchObject({ phase: 'starting', restartCount: 0 });
    } finally {
      await supervisor.stop();
    }
  }, 10_000);
});

describe('status publication', () => {
  it('shows a restart as starting, never as a problem, until recognition is ready', async () => {
    vi.useFakeTimers();
    let snapshot = runtimeSnapshot({
      cameras: [{ id: 'configured', monitoring_configured: true }],
      monitoring_worker_ready: false,
      recognition_ready: false,
      recognition_fault: null,
    });
    const { supervisor } = fakeSupervisor({
      pollIntervalMs: 10,
      requestJson: () => Promise.resolve(snapshot),
    });
    const published: CameraHelperStatus[] = [];
    supervisor.on('status', (status: CameraHelperStatus) => published.push(status));

    await supervisor.restart();
    await vi.advanceTimersByTimeAsync(0);
    snapshot = runtimeSnapshot({
      cameras: [{ id: 'configured', monitoring_configured: true }],
      recognition_ready: false,
      recognition_fault: null,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(supervisor.getStatus()).toMatchObject({ phase: 'starting', runtimeWarning: null });

    snapshot = runtimeSnapshot();
    await vi.advanceTimersByTimeAsync(10);
    expect(supervisor.getStatus()).toMatchObject({ phase: 'running', runtimeWarning: null });
    expect(published.map((status) => status.phase)).not.toContain('degraded');
    expect(published.every((status) => status.runtimeWarning === null)).toBe(true);
    await supervisor.stop();
  });

  it('drops the previous runtime fault the moment monitoring restarts', async () => {
    vi.useFakeTimers();
    const fault = 'Product recognition stopped. Restart monitoring to retry.';
    const { supervisor } = fakeSupervisor({
      pollIntervalMs: 10,
      requestJson: () =>
        Promise.resolve(
          runtimeSnapshot({
            cameras: [{ id: 'configured', monitoring_configured: true }],
            recognition_ready: false,
            recognition_fault: fault,
          }),
        ),
    });

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.getStatus()).toMatchObject({ phase: 'degraded', monitoringFault: fault });

    // The Cameras card renders this returned status immediately and ranks a
    // fault above the phase, so the old child's fault must not survive it.
    expect(await supervisor.restart()).toMatchObject({
      phase: 'starting',
      runtimeWarning: null,
      monitoringFault: null,
    });
    await supervisor.stop();
  });

  it('never reports a running phase in the same poll that finds the worker unready', async () => {
    vi.useFakeTimers();
    const { supervisor } = fakeSupervisor({
      requestJson: () => Promise.resolve(runtimeSnapshot({ monitoring_worker_ready: false })),
    });
    const phases: string[] = [];
    supervisor.on('status', (status: CameraHelperStatus) => phases.push(status.phase));

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(25);
    await vi.advanceTimersByTimeAsync(25);

    // The card and the tray label read this stream directly. A poll that ends
    // in "still starting" must never first announce that monitoring is running.
    expect(phases).not.toContain('running');
    await supervisor.stop();
  });

  it('publishes one status per real change instead of one per poll', async () => {
    vi.useFakeTimers();
    const { supervisor } = fakeSupervisor();
    const events: CameraHelperStatus[] = [];
    supervisor.on('status', (status: CameraHelperStatus) => events.push(status));

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    const settled = events.length;
    // Ten quiet polls of an unchanged, healthy runtime.
    await vi.advanceTimersByTimeAsync(250);

    // Every event costs a renderer IPC send and a full tray menu rebuild.
    expect(events.length - settled).toBe(0);
    await supervisor.stop();
  });

  it('publishes changed diagnostics without repeating identical measurements', async () => {
    vi.useFakeTimers();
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
    const diagnostics = {
      cameras: [],
      frames: { ...queue },
      events: { ...queue },
      result_latency: { results: 0, last_seconds: null, p95_seconds: null, max_seconds: null },
    };
    const { supervisor } = fakeSupervisor({
      requestJson: () => Promise.resolve(runtimeSnapshot({ diagnostics })),
    });
    const events: CameraHelperStatus[] = [];
    supervisor.on('status', (status: CameraHelperStatus) => events.push(status));

    try {
      supervisor.start();
      await vi.advanceTimersByTimeAsync(0);
      const settled = events.length;
      await vi.advanceTimersByTimeAsync(250);
      expect(events.length - settled).toBe(0);

      diagnostics.events.queued = 1;
      await vi.advanceTimersByTimeAsync(25);
      expect(events.length - settled).toBe(1);
      expect(events.at(-1)?.diagnostics?.events?.queued).toBe(1);
      await vi.advanceTimersByTimeAsync(250);
      expect(events.length - settled).toBe(1);
    } finally {
      await supervisor.stop();
    }
  });
});

describe('stale busy diagnostics', () => {
  const queue = {
    queued: 1,
    retained_bytes: 64,
    dropped: 0,
    replaced: 0,
    completed: 0,
    failed: 0,
    oldest_seconds: 10,
    active_seconds: 5,
    last_drop_seconds_ago: null,
  };
  const diagnostics = {
    cameras: [],
    frames: queue,
    events: queue,
    result_latency: { results: 0, last_seconds: null, p95_seconds: null, max_seconds: null },
  };

  it.each(['crash', 'stop', 'give-up', 'unresponsive'] as const)(
    'clears a busy snapshot after %s',
    async (failure) => {
      vi.useFakeTimers();
      let responsive = true;
      const { supervisor, children } = fakeSupervisor({
        maxCrashRestarts: failure === 'give-up' ? 0 : 1,
        unhealthyPollLimit: 10,
        requestJson: () =>
          responsive
            ? Promise.resolve(runtimeSnapshot({ diagnostics }))
            : Promise.reject(new Error('unresponsive')),
      });
      supervisor.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(supervisor.getStatus().diagnostics?.events?.queued).toBe(1);
      try {
        if (failure === 'stop') await supervisor.stop();
        else if (failure === 'unresponsive') {
          responsive = false;
          await vi.advanceTimersByTimeAsync(25);
        } else children[0]!.completeExit(1);
        expect(supervisor.getStatus().diagnostics).toBeNull();
      } finally {
        await supervisor.stop();
      }
    },
  );

  it('does not republish a busy snapshot while the watchdog has given up', async () => {
    vi.useFakeTimers();
    let workerReady = true;
    const { supervisor } = fakeSupervisor({
      maxWatchdogRestarts: 0,
      unhealthyPollLimit: 1,
      requestJson: () =>
        Promise.resolve(runtimeSnapshot({ diagnostics, monitoring_worker_ready: workerReady })),
    });
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.getStatus().diagnostics?.events?.activeSeconds).toBe(5);
    try {
      workerReady = false;
      await vi.advanceTimersByTimeAsync(25);
      expect(supervisor.getStatus().diagnostics).toBeNull();
      await vi.advanceTimersByTimeAsync(25);
      expect(supervisor.getStatus().diagnostics).toBeNull();
      workerReady = true;
      await vi.advanceTimersByTimeAsync(25);
      expect(supervisor.getStatus().diagnostics?.events?.activeSeconds).toBe(5);
    } finally {
      await supervisor.stop();
    }
  });
});

describe('runtime fault reporting', () => {
  it('shows the camera runtime its own fault text instead of a generic substitute', async () => {
    vi.useFakeTimers();
    const fault =
      'Local camera setup could not start because another program is using its connection. ' +
      'Close other Camera Helper windows and reopen this one.';
    const { supervisor } = fakeSupervisor({
      requestJson: () => Promise.resolve(runtimeSnapshot({ monitoring_fault: fault })),
    });
    const warnings: (string | null)[] = [];
    supervisor.on('status', (status: CameraHelperStatus) => warnings.push(status.runtimeWarning));

    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);

    // The Python runtime writes this text for the desktop surface. Replacing it
    // with "the worker reported a fault" throws away the only actionable part.
    expect(warnings.some((warning) => warning?.includes('Close other Camera Helper windows'))).toBe(
      true,
    );
    await supervisor.stop();
  });
});

describe('retry after automatic restarts are exhausted', () => {
  function fixture(options: FakeSupervisorOptions = {}) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-19T12:00:00.000Z'));
    vi.clearAllMocks();
    return fakeSupervisor({
      maxCrashRestarts: 0,
      pollIntervalMs: 60_000,
      giveUpRetryMs: 100,
      formatRetryTime: () => '12:15 PM',
      ...options,
    });
  }

  function previous(environment: NodeJS.ProcessEnv | undefined): Record<string, unknown> {
    return JSON.parse(environment?.PROCUREMATE_PREVIOUS_EXIT ?? '{}') as Record<string, unknown>;
  }

  afterEach(() => vi.unstubAllEnvs());

  it('never forwards an inherited predecessor report on the first spawn', async () => {
    vi.stubEnv('PROCUREMATE_PREVIOUS_EXIT', '{"kind":"crash","exit_code":999}');
    const { supervisor, environments } = fixture();
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(environments[0]?.PROCUREMATE_PREVIOUS_EXIT).toBeUndefined();
    await supervisor.stop();
  });

  it('logs crash give-up once, retries on schedule, and restores the ordinary restart budget', async () => {
    const { supervisor, children, environments } = fixture({ maxCrashRestarts: 1 });
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    children[0]!.completeExit(3221225477, 'SIGTERM');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(previous(environments[1])).toEqual({
      kind: 'crash',
      exit_code: 3221225477,
      signal: 'SIGTERM',
      consecutive_crashes: 1,
      gave_up: null,
    });
    children[1]!.completeExit(2);
    expect(supervisor.getStatus().runtimeWarning).toBe(
      'Camera monitoring stopped after several failed starts. ProcureMate will try again at 12:15 PM. Choose Restart monitoring to try now.',
    );
    expect(log.error).toHaveBeenCalledWith('[camera] automatic restarts exhausted', {
      kind: 'crash',
      attempts: 1,
      lastExitCode: 2,
      lastSignal: null,
      retryInMinutes: 15,
    });
    await vi.advanceTimersByTimeAsync(99);
    expect(children).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(children).toHaveLength(3);
    expect(previous(environments[2])).toEqual({
      kind: 'crash',
      exit_code: 2,
      signal: null,
      consecutive_crashes: 2,
      gave_up: { kind: 'crash', at: '2026-10-19T12:00:01.000Z' },
    });
    expect(log.info).toHaveBeenCalledWith(
      '[camera] retrying after automatic restarts were exhausted',
      { kind: 'crash' },
    );
    expect(
      vi
        .mocked(log.error)
        .mock.calls.filter(([message]) => message === '[camera] automatic restarts exhausted'),
    ).toHaveLength(1);
    children[2]!.completeExit(3);
    await vi.advanceTimersByTimeAsync(999);
    expect(children).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(children).toHaveLength(4);
    expect(previous(environments[3]).gave_up).toBeNull();
    await supervisor.stop();
  });

  it('uses fifteen minutes by default and keeps retrying across later give-ups', async () => {
    const { supervisor, children } = fixture({ giveUpRetryMs: undefined });
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    for (let index = 0; index < 2; index += 1) {
      children[index]!.completeExit(1);
      await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
      expect(children).toHaveLength(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(children).toHaveLength(index + 2);
    }
    await supervisor.stop();
  });

  it('cancels a scheduled give-up retry when monitoring is stopped', async () => {
    const { supervisor, children } = fixture();
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    children[0]!.completeExit(1);
    await supervisor.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(children).toHaveLength(1);
  });

  it('a user restart cancels the old timer and omits its give-up history', async () => {
    const { supervisor, children, environments } = fixture();
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    children[0]!.completeExit(1);
    await supervisor.restart();
    expect(children).toHaveLength(2);
    expect(previous(environments[1]).gave_up).toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(children).toHaveLength(2);
    await supervisor.stop();
  });

  it('defers a childless retry while asleep and resumes it only once', async () => {
    const { supervisor, children, environments } = fixture();
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    children[0]!.completeExit(1);
    await supervisor.handlePowerEvent(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(children).toHaveLength(1);
    await Promise.all([supervisor.handlePowerEvent(false), supervisor.handlePowerEvent(false)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(children).toHaveLength(2);
    expect(previous(environments[1]).gave_up).toMatchObject({ kind: 'crash' });
    await supervisor.stop();
  });

  it('a stop wins over a pending wake retry without re-enabling desiredRunning', async () => {
    const { supervisor, children } = fixture();
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    children[0]!.completeExit(1);
    await supervisor.handlePowerEvent(true);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([supervisor.handlePowerEvent(false), supervisor.stop()]);
    await vi.advanceTimersByTimeAsync(500);
    expect(children).toHaveLength(1);
    expect(supervisor.getStatus().phase).toBe('stopped');
  });

  it('keeps watchdog give-up history when the stuck child exits cleanly before retry', async () => {
    const { supervisor, children, environments } = fixture({
      maxWatchdogRestarts: 0,
      unhealthyPollLimit: 1,
      requestJson: () => Promise.reject(new Error('unresponsive')),
    });
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.getStatus().runtimeWarning).toBe(
      'Camera monitoring stopped responding and could not recover. ProcureMate will try again at 12:15 PM. Choose Restart monitoring to try now.',
    );
    children[0]!.completeExit(0);
    await vi.advanceTimersByTimeAsync(99);
    expect(children).toHaveLength(1);
    expect(
      vi
        .mocked(log.error)
        .mock.calls.filter(([message]) => message === '[camera] automatic restarts exhausted'),
    ).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(children).toHaveLength(2);
    expect(previous(environments[1])).toEqual({
      kind: 'watchdog',
      exit_code: 0,
      signal: null,
      consecutive_crashes: 0,
      gave_up: { kind: 'watchdog', at: '2026-10-19T12:00:00.000Z' },
    });
    await supervisor.stop();
  });

  it('kills an unresponsive give-up child before spawning and reports the forced mechanism', async () => {
    const { supervisor, children, environments } = fixture({
      maxWatchdogRestarts: 0,
      unhealthyPollLimit: 1,
      shutdownGraceMs: 20,
      autoShutdown: false,
      requestJson: () => Promise.reject(new Error('unresponsive')),
    });
    supervisor.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20);
    expect(children[0]?.kill).toHaveBeenCalledWith('SIGKILL');
    expect(children).toHaveLength(2);
    expect(previous(environments[1])).toEqual({
      kind: 'forced',
      exit_code: null,
      signal: 'SIGKILL',
      consecutive_crashes: 0,
      gave_up: { kind: 'watchdog', at: '2026-10-19T12:00:00.000Z' },
    });
    const stopped = supervisor.stop();
    await vi.advanceTimersByTimeAsync(20);
    await stopped;
  });

  it('reports cooperative watchdog restart as watchdog rather than a clean crash', async () => {
    const { supervisor, children, environments } = fixture({
      maxWatchdogRestarts: 1,
      unhealthyPollLimit: 1,
      requestJson: () => Promise.reject(new Error('unresponsive')),
    });
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(children).toHaveLength(2);
    expect(previous(environments[1])).toEqual({
      kind: 'watchdog',
      exit_code: 0,
      signal: null,
      consecutive_crashes: 0,
      gave_up: null,
    });
    await supervisor.stop();
  });

  it('leaves a clean user restart to the Helper local clean-exit marker', async () => {
    const { supervisor, environments } = fixture();
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    await supervisor.restart();
    expect(environments[1]?.PROCUREMATE_PREVIOUS_EXIT).toBeUndefined();
    await supervisor.stop();
  });

  it('resets consecutive crashes only after sustained healthy recovery', async () => {
    const { supervisor, children, environments } = fixture({
      maxCrashRestarts: 1,
      watchdogRecoveryMs: 50,
      pollIntervalMs: 10,
    });
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    children[0]!.completeExit(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(previous(environments[1]).consecutive_crashes).toBe(1);
    await vi.advanceTimersByTimeAsync(60);
    children[1]!.completeExit(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(previous(environments[2]).consecutive_crashes).toBe(1);
    await supervisor.stop();
  });

  it('cancels a watchdog give-up after sustained recovery and forgets its old attribution', async () => {
    let healthy = false;
    const { supervisor, children, environments } = fixture({
      maxWatchdogRestarts: 0,
      unhealthyPollLimit: 1,
      pollIntervalMs: 10,
      watchdogRecoveryMs: 50,
      requestJson: () => Promise.resolve(runtimeSnapshot({ monitoring_worker_ready: healthy })),
    });
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    healthy = true;
    await vi.advanceTimersByTimeAsync(110);
    expect(children).toHaveLength(1);
    expect(supervisor.getStatus()).toMatchObject({ phase: 'running', runtimeWarning: null });
    children[0]!.completeExit(9);
    await vi.advanceTimersByTimeAsync(100);
    expect(children).toHaveLength(2);
    expect(previous(environments[1])).toMatchObject({
      kind: 'crash',
      exit_code: 9,
      consecutive_crashes: 1,
      gave_up: { kind: 'crash', at: '2026-10-19T12:00:00.110Z' },
    });
    await supervisor.stop();
  });

  it('keeps the watchdog retry when recovery does not last through the healthy window', async () => {
    let healthy = false;
    const { supervisor, children, environments } = fixture({
      maxWatchdogRestarts: 0,
      unhealthyPollLimit: 1,
      pollIntervalMs: 10,
      watchdogRecoveryMs: 50,
      requestJson: () => Promise.resolve(runtimeSnapshot({ monitoring_worker_ready: healthy })),
    });
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    healthy = true;
    await vi.advanceTimersByTimeAsync(50);
    healthy = false;
    await vi.advanceTimersByTimeAsync(10);
    expect(supervisor.getStatus()).toMatchObject({
      phase: 'degraded',
      runtimeWarning:
        'Camera monitoring stopped responding and could not recover. ProcureMate will try again at 12:15 PM. Choose Restart monitoring to try now.',
    });
    expect(
      log.error.mock.calls.filter(
        ([message]) => message === '[camera] automatic restarts exhausted',
      ),
    ).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(40);
    expect(children).toHaveLength(2);
    expect(previous(environments[1]).gave_up).toEqual({
      kind: 'watchdog',
      at: '2026-10-19T12:00:00.000Z',
    });
    await supervisor.stop();
  });

  it.each(['throw', 'error-close'] as const)(
    'retains give-up history through a %s launch failure until a child actually starts',
    async (failure) => {
      const children: FakeChild[] = [];
      const environments: NodeJS.ProcessEnv[] = [];
      const { supervisor } = fixture({
        maxCrashRestarts: 1,
        spawnChild: (_launch, environment) => {
          environments.push({ ...environment });
          const failed = environments.length === 3;
          if (failed && failure === 'throw') throw new Error('spawn failed');
          const child = new FakeChild();
          children.push(child);
          queueMicrotask(() => {
            if (failed) {
              child.emit('error', new Error('spawn ENOENT'));
              child.emitClose(-2);
            } else {
              child.emit('spawn');
            }
          });
          return child.asChildProcess();
        },
      });
      supervisor.start();
      await vi.advanceTimersByTimeAsync(0);
      children.at(-1)!.completeExit(1);
      await vi.advanceTimersByTimeAsync(1_000);
      children.at(-1)!.completeExit(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(environments).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(environments).toHaveLength(4);
      expect(previous(environments[3]).gave_up).toEqual({
        kind: 'crash',
        at: '2026-10-19T12:00:01.000Z',
      });
      await supervisor.restart();
      expect(environments.at(-1)?.PROCUREMATE_PREVIOUS_EXIT).toBeUndefined();
      await supervisor.stop();
    },
  );
});

describe('processing failure warning lifetime', () => {
  const diagnosticQueue = {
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

  function diagnostics(framesFailed: number, eventsFailed: number) {
    return {
      cameras: [],
      frames: { ...diagnosticQueue, failed: framesFailed },
      events: { ...diagnosticQueue, failed: eventsFailed },
      result_latency: {
        results: 0,
        last_seconds: null,
        p95_seconds: null,
        max_seconds: null,
      },
    };
  }

  it('expires unchanged failure totals and warns again when processing fails later', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-19T15:00:00Z'));
    let eventsFailed = 0;
    const { supervisor } = fakeSupervisor({
      pollIntervalMs: 60_000,
      requestJson: () =>
        Promise.resolve(
          runtimeSnapshot({
            diagnostics: diagnostics(1, eventsFailed),
          }),
        ),
    });
    supervisor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.getStatus().diagnostics?.warning).toBe('failed');
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(supervisor.getStatus().diagnostics?.warning).toBeNull();
    expect(supervisor.getStatus().diagnostics?.frames?.failed).toBe(1);
    eventsFailed = 1;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(supervisor.getStatus().diagnostics?.warning).toBe('failed');
    await supervisor.stop();
  });

  it('starts a new failure-memory window for each replacement child', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-19T15:00:00Z'));
    const { supervisor, children } = fakeSupervisor({
      pollIntervalMs: 60_000,
      requestJson: () =>
        Promise.resolve(
          runtimeSnapshot({
            diagnostics: diagnostics(1, 0),
          }),
        ),
    });
    supervisor.start();
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(supervisor.getStatus().diagnostics?.warning).toBeNull();
    await supervisor.restart();
    await vi.advanceTimersByTimeAsync(0);
    expect(children).toHaveLength(2);
    expect(supervisor.getStatus().diagnostics?.warning).toBe('failed');
    await supervisor.stop();
  });
});
