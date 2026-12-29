import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HelperStopReason } from '../src/helper-supervisor';
import {
  armTerminationAfterNativeQuit,
  foregroundRelaunchArguments,
  isBackgroundStartupLaunch,
  QuitDrainCoordinator,
  requestFinalExitForPlatform,
  SessionEndCoordinator,
  sessionEndStopReason,
} from '../src/lifecycle';
import type { QuitDrainState, SessionEndDependencies } from '../src/lifecycle';

const mainSource = readFileSync(path.resolve(__dirname, '../src/main.ts'), 'utf8');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('sessionEndStopReason', () => {
  it.each<[string[], HelperStopReason]>([
    [[], 'system_shutdown'],
    [['shutdown'], 'system_shutdown'],
    [['critical'], 'system_shutdown'],
    [['logoff'], 'user_logoff'],
    [['close-app'], 'app_quit'],
    [['shutdown', 'logoff'], 'system_shutdown'],
    [['logoff', 'critical'], 'system_shutdown'],
    [['close-app', 'logoff'], 'user_logoff'],
    [['close-app', 'shutdown'], 'system_shutdown'],
    [['close-app', 'critical'], 'system_shutdown'],
    [['close-app', 'logoff', 'critical', 'shutdown'], 'system_shutdown'],
    [['unknown'], 'system_shutdown'],
    [['close-app', 'unknown'], 'system_shutdown'],
  ])('maps %j to %s', (reasons, expected) => {
    expect(sessionEndStopReason(reasons)).toBe(expected);
  });
});

describe('SessionEndCoordinator', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    const state = { quitting: false, drain: 'idle' as QuitDrainState };
    const deps = {
      stopHelper: vi.fn<SessionEndDependencies['stopHelper']>(() => Promise.resolve()),
      startHelper: vi.fn<SessionEndDependencies['startHelper']>(),
      flushSession: vi.fn<SessionEndDependencies['flushSession']>(() => Promise.resolve()),
      isQuitting: vi.fn(() => state.quitting),
      drainState: vi.fn(() => state.drain),
      setTimer: vi.fn((callback: () => void, delay: number) => setTimeout(callback, delay)),
      clearTimer: vi.fn((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer)),
      log: vi.fn<SessionEndDependencies['log']>(),
    };
    return { coordinator: new SessionEndCoordinator(deps), deps, state };
  }

  it('drains once and resumes once after exactly 60 seconds if the session did not end', () => {
    const { coordinator, deps } = setup();
    coordinator.begin('system_shutdown', { armResume: true });
    coordinator.begin('user_logoff', { armResume: true });
    expect(deps.stopHelper).toHaveBeenCalledExactlyOnceWith('system_shutdown');
    expect(deps.flushSession).toHaveBeenCalledOnce();
    expect(deps.setTimer).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 60_000);
    expect(deps.log).toHaveBeenCalledWith(
      'info',
      '[main] system session ending; stopping camera monitoring',
      'system_shutdown',
    );
    vi.advanceTimersByTime(59_999);
    expect(deps.startHelper).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(deps.startHelper).toHaveBeenCalledOnce();
    expect(deps.log).toHaveBeenCalledWith(
      'warn',
      '[main] system session did not end; resuming camera monitoring',
    );
    vi.advanceTimersByTime(60_000);
    expect(deps.startHelper).toHaveBeenCalledOnce();

    coordinator.begin('user_logoff', { armResume: false });
    expect(deps.stopHelper).toHaveBeenCalledTimes(2);
    expect(deps.stopHelper).toHaveBeenLastCalledWith('user_logoff');
    expect(deps.flushSession).toHaveBeenCalledTimes(2);
  });

  it.each<QuitDrainState>(['idle', 'draining', 'final_exit_authorized'])(
    'never resumes during a deliberate quit or %s drain and clears active before its guard',
    (drain) => {
      const { coordinator, deps, state } = setup();
      coordinator.begin('system_shutdown', { armResume: true });
      state.quitting = drain === 'idle';
      state.drain = drain;
      vi.advanceTimersByTime(60_000);
      expect(deps.startHelper).not.toHaveBeenCalled();
      state.quitting = false;
      state.drain = 'idle';
      coordinator.begin('system_shutdown', { armResume: false });
      expect(deps.stopHelper).toHaveBeenCalledTimes(2);
    },
  );

  it('ends the session without resuming or repeating the stop', () => {
    const { coordinator, deps } = setup();
    coordinator.begin('system_shutdown', { armResume: true });
    const queuedTimer = deps.setTimer.mock.calls[0]?.[0];
    coordinator.ended();
    expect(deps.clearTimer).toHaveBeenCalledOnce();
    queuedTimer?.(); // Even an already-queued timer cannot revive monitoring.
    vi.advanceTimersByTime(60_000);
    coordinator.begin('system_shutdown', { armResume: false });
    expect(deps.startHelper).not.toHaveBeenCalled();
    expect(deps.stopHelper).toHaveBeenCalledOnce();
  });

  it('cancels the timer and resets active so a failed quit can later end the session', () => {
    const { coordinator, deps } = setup();
    coordinator.begin('system_shutdown', { armResume: true });
    const queuedTimer = deps.setTimer.mock.calls[0]?.[0];
    coordinator.cancel();
    coordinator.begin('user_logoff', { armResume: true });
    queuedTimer?.();
    expect(deps.clearTimer).toHaveBeenCalledOnce();
    expect(deps.stopHelper).toHaveBeenCalledTimes(2);
    expect(deps.stopHelper).toHaveBeenLastCalledWith('user_logoff');
    expect(deps.startHelper).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(deps.startHelper).toHaveBeenCalledOnce();
  });

  it('does not arm recovery for a confirmed shutdown on another platform', () => {
    const { coordinator, deps } = setup();
    coordinator.begin('system_shutdown', { armResume: false });
    expect(deps.stopHelper).toHaveBeenCalledExactlyOnceWith('system_shutdown');
    expect(deps.flushSession).toHaveBeenCalledOnce();
    expect(deps.setTimer).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(deps.startHelper).not.toHaveBeenCalled();
  });

  it('allows startup to continue immediately when no session end is active', async () => {
    const { coordinator, deps } = setup();
    await coordinator.waitUntilResumed();
    expect(deps.stopHelper).not.toHaveBeenCalled();
    expect(deps.startHelper).not.toHaveBeenCalled();
  });

  it('holds every startup waiter until the query recovery timer clears active', async () => {
    const { coordinator, state } = setup();
    coordinator.begin('system_shutdown', { armResume: true });
    let resumed = 0;
    const first = coordinator.waitUntilResumed().then(() => resumed++);
    const second = coordinator.waitUntilResumed().then(() => resumed++);
    await Promise.resolve();
    expect(resumed).toBe(0);
    vi.advanceTimersByTime(59_999);
    await Promise.resolve();
    expect(resumed).toBe(0);
    // Clearing active and resolving waiters must also happen when the guard
    // suppresses restart; startup checks quitting itself after its await.
    state.quitting = true;
    vi.advanceTimersByTime(1);
    await Promise.all([first, second]);
    expect(resumed).toBe(2);
    await coordinator.waitUntilResumed();
  });

  it('releases startup waiters on cancellation without waiting for the old timer', async () => {
    const { coordinator, deps } = setup();
    coordinator.begin('system_shutdown', { armResume: true });
    const resumed = vi.fn();
    const waiting = coordinator.waitUntilResumed().then(resumed);
    await Promise.resolve();
    expect(resumed).not.toHaveBeenCalled();
    coordinator.cancel();
    await waiting;
    expect(resumed).toHaveBeenCalledOnce();
    expect(deps.startHelper).not.toHaveBeenCalled();
  });

  it('keeps startup waiters pending after a confirmed session end', async () => {
    const { coordinator } = setup();
    coordinator.begin('system_shutdown', { armResume: true });
    const resumed = vi.fn();
    const waiting = coordinator.waitUntilResumed().then(resumed);
    coordinator.ended();
    vi.advanceTimersByTime(120_000);
    await Promise.resolve();
    expect(resumed).not.toHaveBeenCalled();
    coordinator.cancel();
    await waiting;
  });

  it('exposes whether session end still owns the Helper stop', () => {
    const { coordinator } = setup();
    expect(coordinator.isActive()).toBe(false);
    coordinator.begin('system_shutdown', { armResume: true });
    expect(coordinator.isActive()).toBe(true);
    coordinator.ended();
    expect(coordinator.isActive()).toBe(true);
    coordinator.cancel();
    expect(coordinator.isActive()).toBe(false);
  });

  it('retries an interrupted health check only after the session recovery timer resumes', async () => {
    const { coordinator, deps } = setup();
    let rejectFirst!: (error: Error) => void;
    const interrupted = new Promise<unknown>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const health = vi.fn().mockReturnValueOnce(interrupted).mockResolvedValueOnce('healthy');
    const result = coordinator.waitForHelperHealth(health);
    coordinator.begin('system_shutdown', { armResume: true });
    rejectFirst(new Error('intentional session stop'));
    await Promise.resolve();
    expect(health).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(59_999);
    await Promise.resolve();
    expect(health).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    await expect(result).resolves.toBe('healthy');
    expect(health).toHaveBeenCalledTimes(2);
    expect(deps.startHelper).toHaveBeenCalledOnce(); // Only the timer starts it.
    expect(coordinator.isActive()).toBe(false);
  });

  it.each(['quitting', 'draining', 'final_exit_authorized'] as const)(
    'does not retry health after cancellation when %s begins',
    async (ending) => {
      const { coordinator, deps, state } = setup();
      const error = new Error('intentional session stop');
      const health = vi.fn().mockRejectedValue(error);
      coordinator.begin('system_shutdown', { armResume: true });
      const result = coordinator.waitForHelperHealth(health);
      const failed = expect(result).rejects.toBe(error);
      await Promise.resolve();
      state.quitting = ending === 'quitting';
      state.drain = ending === 'quitting' ? 'idle' : ending;
      coordinator.cancel();
      await failed;
      expect(health).toHaveBeenCalledOnce();
      expect(deps.startHelper).not.toHaveBeenCalled();
    },
  );

  it('propagates a genuine health failure without an active session end', async () => {
    const { coordinator, deps } = setup();
    const error = new Error('genuine health failure');
    const health = vi.fn().mockRejectedValue(error);
    await expect(coordinator.waitForHelperHealth(health)).rejects.toBe(error);
    expect(health).toHaveBeenCalledOnce();
    expect(deps.startHelper).not.toHaveBeenCalled();
  });

  it('keeps an interrupted health check pending after session-end until deliberate quit', async () => {
    const { coordinator, deps, state } = setup();
    const error = new Error('intentional session stop');
    const health = vi.fn().mockRejectedValue(error);
    coordinator.begin('system_shutdown', { armResume: true });
    const result = coordinator.waitForHelperHealth(health);
    let settled = false;
    const checked = result.then(
      () => {
        settled = true;
      },
      (failure: unknown) => {
        settled = true;
        expect(failure).toBe(error);
      },
    );
    await Promise.resolve();
    coordinator.ended();
    vi.advanceTimersByTime(120_000);
    await Promise.resolve();
    expect(settled).toBe(false);
    state.quitting = true;
    coordinator.cancel();
    await checked;
    expect(health).toHaveBeenCalledOnce();
    expect(deps.startHelper).not.toHaveBeenCalled();
  });

  it.each(['throw', 'reject'] as const)(
    'handles %s from both drain operations without unhandled promises or private log values',
    async (failure) => {
      const { coordinator, deps } = setup();
      const fail = () => {
        if (failure === 'throw') throw new Error('private-session-secret');
        return Promise.reject(new Error('private-session-secret'));
      };
      deps.stopHelper.mockImplementation(fail);
      deps.flushSession.mockImplementation(fail);
      coordinator.begin('system_shutdown', { armResume: true });
      await Promise.resolve();
      expect(deps.stopHelper).toHaveBeenCalledOnce();
      expect(deps.flushSession).toHaveBeenCalledOnce();
      expect(deps.log.mock.calls).toEqual([
        ['info', '[main] system session ending; stopping camera monitoring', 'system_shutdown'],
        ['warn', '[main] camera monitoring stop failed during session end'],
        ['warn', '[main] product session flush failed during session end'],
      ]);
      vi.advanceTimersByTime(60_000);
      expect(deps.startHelper).toHaveBeenCalledOnce();
    },
  );

  it('handles a failed restart after an aborted session end without exposing the error', async () => {
    const { coordinator, deps } = setup();
    deps.startHelper.mockRejectedValue(new Error('private-restart-secret'));
    coordinator.begin('system_shutdown', { armResume: true });
    vi.advanceTimersByTime(60_000);
    await Promise.resolve();
    expect(deps.log).toHaveBeenLastCalledWith(
      'warn',
      '[main] camera monitoring restart failed after session end was cancelled',
    );
  });
});

describe('desktop lifecycle', () => {
  it('arms post-drain macOS termination only after Electron reaches its native quit event', () => {
    const nativeQuitListeners: (() => void)[] = [];
    const terminate = vi.fn();

    armTerminationAfterNativeQuit(
      'darwin',
      (listener) => {
        nativeQuitListeners.push(listener);
      },
      terminate,
    );

    expect(terminate).not.toHaveBeenCalled();
    expect(nativeQuitListeners).toHaveLength(1);
    nativeQuitListeners[0]?.();
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('does not arm post-drain hard termination outside macOS', () => {
    const registerNativeQuit = vi.fn();
    const terminate = vi.fn();

    armTerminationAfterNativeQuit('win32', registerNativeQuit, terminate);

    expect(registerNativeQuit).not.toHaveBeenCalled();
    expect(terminate).not.toHaveBeenCalled();
  });

  it('uses immediate final exit on macOS after the asynchronous drain has settled', () => {
    const requestGracefulQuit = vi.fn();
    const requestImmediateExit = vi.fn();

    requestFinalExitForPlatform('darwin', requestGracefulQuit, requestImmediateExit);

    expect(requestGracefulQuit).not.toHaveBeenCalled();
    expect(requestImmediateExit).toHaveBeenCalledOnce();
    expect(requestImmediateExit).toHaveBeenCalledWith(0);

    const finalExitSource = mainSource.slice(
      mainSource.indexOf('function requestFinalExit()'),
      mainSource.indexOf('const quitDrain'),
    );
    expect(finalExitSource.indexOf('armTerminationAfterNativeQuit(')).toBeLessThan(
      finalExitSource.indexOf('requestFinalExitForPlatform('),
    );
    expect(finalExitSource).toContain("app.once('quit', terminate)");
    expect(finalExitSource).toContain("process.kill(process.pid, 'SIGKILL')");
  });

  it('retains Electron graceful final quit outside macOS', () => {
    const requestGracefulQuit = vi.fn();
    const requestImmediateExit = vi.fn();

    requestFinalExitForPlatform('win32', requestGracefulQuit, requestImmediateExit);

    expect(requestGracefulQuit).toHaveBeenCalledOnce();
    expect(requestImmediateExit).not.toHaveBeenCalled();
  });

  it('keeps signal handlers on the shared application drain instead of arming their own exit', () => {
    const signalQuitSource = mainSource.slice(
      mainSource.indexOf('function requestSignalQuit'),
      mainSource.indexOf("process.once('SIGTERM'"),
    );

    expect(signalQuitSource).toContain('app.quit()');
    expect(signalQuitSource).not.toContain('armTerminationAfterNativeQuit');
    expect(signalQuitSource).not.toContain('SIGKILL');
  });

  it('allows native quit to close windows when no embedded helper is running', () => {
    const requestFinalQuit = vi.fn();
    const coordinator = new QuitDrainCoordinator(requestFinalQuit);
    const event = { preventDefault: vi.fn() };

    coordinator.handleBeforeQuit(event, null);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(coordinator.getState()).toBe('final_exit_authorized');
    expect(requestFinalQuit).not.toHaveBeenCalled();
    const beforeQuit = mainSource.slice(mainSource.indexOf("app.on('before-quit'"));
    expect(beforeQuit.indexOf('quitting = true')).toBeLessThan(
      beforeQuit.indexOf('quitDrain.handleBeforeQuit'),
    );
  });

  it('keeps quit prevented through the next-task handoff and requests final quit once', async () => {
    const stop = deferred();
    const takeover = deferred();
    const requestFinalQuit = vi.fn();
    const scheduledFinalQuits: (() => void)[] = [];
    const coordinator = new QuitDrainCoordinator(requestFinalQuit, (callback) => {
      scheduledFinalQuits.push(callback);
    });
    const firstEvent = { preventDefault: vi.fn() };
    const secondEvent = { preventDefault: vi.fn() };

    coordinator.handleBeforeQuit(firstEvent, () =>
      Promise.allSettled([stop.promise, takeover.promise]),
    );
    coordinator.handleBeforeQuit(secondEvent, null);

    expect(firstEvent.preventDefault).toHaveBeenCalledOnce();
    expect(secondEvent.preventDefault).toHaveBeenCalledOnce();
    expect(coordinator.getState()).toBe('draining');
    expect(requestFinalQuit).not.toHaveBeenCalled();

    stop.resolve();
    await Promise.resolve();
    expect(requestFinalQuit).not.toHaveBeenCalled();

    takeover.resolve();
    for (let attempt = 0; attempt < 4 && scheduledFinalQuits.length === 0; attempt += 1) {
      await Promise.resolve();
    }
    expect(scheduledFinalQuits).toHaveLength(1);
    expect(coordinator.getState()).toBe('draining');
    expect(requestFinalQuit).not.toHaveBeenCalled();

    const scheduledEvent = { preventDefault: vi.fn() };
    coordinator.handleBeforeQuit(scheduledEvent, null);
    expect(scheduledEvent.preventDefault).toHaveBeenCalledOnce();

    scheduledFinalQuits[0]?.();
    await coordinator.getDrainPromise();
    expect(coordinator.getState()).toBe('final_exit_authorized');
    expect(requestFinalQuit).toHaveBeenCalledOnce();

    const finalEvent = { preventDefault: vi.fn() };
    coordinator.handleBeforeQuit(finalEvent, null);
    expect(finalEvent.preventDefault).not.toHaveBeenCalled();
    expect(requestFinalQuit).toHaveBeenCalledOnce();
  });

  it('rejects the tracked handoff if the final native exit request throws', async () => {
    const failure = new Error('native exit failed');
    const scheduledFinalQuits: (() => void)[] = [];
    const coordinator = new QuitDrainCoordinator(
      () => {
        throw failure;
      },
      (callback) => {
        scheduledFinalQuits.push(callback);
      },
    );

    coordinator.handleBeforeQuit({ preventDefault: vi.fn() }, () => Promise.resolve());
    const drainPromise = coordinator.getDrainPromise();
    if (!drainPromise) throw new Error('expected a tracked quit drain');
    const rejectedDrain = expect(drainPromise).rejects.toBe(failure);
    for (let attempt = 0; attempt < 4 && scheduledFinalQuits.length === 0; attempt += 1) {
      await Promise.resolve();
    }

    scheduledFinalQuits[0]?.();
    await rejectedDrain;
    expect(coordinator.getState()).toBe('final_exit_authorized');
  });

  it('uses native macOS login-launch state because login item args are Windows-only', () => {
    expect(isBackgroundStartupLaunch('darwin', [], true)).toBe(true);
    expect(isBackgroundStartupLaunch('darwin', ['--background'], false)).toBe(false);
    expect(isBackgroundStartupLaunch('win32', ['ProcureMate.exe', '--background'], false)).toBe(
      true,
    );
    expect(isBackgroundStartupLaunch('win32', ['ProcureMate.exe'], true)).toBe(false);
    expect(mainSource).toContain(
      "process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin",
    );
  });
});

describe('foregroundRelaunchArguments', () => {
  it('drops the background switch so a requested relaunch comes back visible', () => {
    expect(
      foregroundRelaunchArguments([
        'C:\\Program Files\\ProcureMate\\ProcureMate.exe',
        '--background',
      ]),
    ).toEqual([]);
  });

  it('keeps every other argument, including a development entry point', () => {
    expect(
      foregroundRelaunchArguments(['/path/electron', '/path/app', '--background', '--inspect']),
    ).toEqual(['/path/app', '--inspect']);
  });

  it('leaves a normal foreground launch untouched', () => {
    expect(foregroundRelaunchArguments(['/Applications/ProcureMate.app/ProcureMate'])).toEqual([]);
    expect(foregroundRelaunchArguments(['/exe', 'procuremate://open?path=/buy'])).toEqual([
      'procuremate://open?path=/buy',
    ]);
  });

  it('is wired into the relaunch that retries the legacy-helper migration', () => {
    const restartSource = mainSource.slice(
      mainSource.indexOf('function restartCameraMonitoring()'),
      mainSource.indexOf('function showWindow()'),
    );
    expect(restartSource).toContain('foregroundRelaunchArguments(process.argv)');
  });
});

describe('startup responsiveness', () => {
  it('opens the product window before the slow legacy-helper probes run', () => {
    const startup = mainSource.slice(mainSource.indexOf('app.whenReady().then'));
    const windowCreated = startup.indexOf('openInitialWindow()');
    const ipcRegistered = startup.indexOf('registerIpc()');
    const takeover = startup.indexOf('await prepareLegacyHelperTakeover()');

    // On Windows the takeover runs three external commands with 10s timeouts
    // plus a 30s process probe. Waiting for them before creating the window
    // leaves a first launch with no window and no feedback for a minute.
    expect(windowCreated).toBeGreaterThan(-1);
    expect(takeover).toBeGreaterThan(-1);
    expect(ipcRegistered).toBeLessThan(windowCreated);
    expect(windowCreated).toBeLessThan(takeover);
  });

  it('still stops the retired helper before starting the embedded runtime', () => {
    const startup = mainSource.slice(mainSource.indexOf('app.whenReady().then'));
    // Privacy invariant: the image-egress-capable helper must be proven stopped
    // before the replacement runtime is spawned. Window order must not touch it.
    expect(startup.indexOf('await prepareLegacyHelperTakeover()')).toBeLessThan(
      startup.indexOf('embeddedHelper.start()'),
    );
    expect(startup.indexOf("legacyFallback = 'legacy_stop_required'")).toBeLessThan(
      startup.indexOf('embeddedHelper.start()'),
    );
  });
});

describe('quit feedback', () => {
  it('hides the windows once the camera drain actually starts', () => {
    const quitHandler = mainSource.slice(
      mainSource.indexOf("app.on('before-quit'"),
      mainSource.indexOf("process.on('uncaughtException'"),
    );

    // The drain is bounded by a 55s grace plus a 5s forced close, and this
    // machine has measured a real 18.5s shutdown. Leaving a live, clickable
    // window up for that long reads as a frozen app, and the natural response
    // — Force Quit — orphans the camera runtime on its loopback port, so the
    // next launch hits the "another camera runtime is already running" state.
    // Scoped to the camera drain on purpose. The session flush that also
    // drains quit is bounded at 3s and needs no such cover, so hiding on it
    // would only make an ordinary quit look like the app vanished early.
    expect(quitHandler).toContain("runningHelper && quitDrain.getState() === 'draining'");
    expect(quitHandler).toContain('hideWindowsForShutdown()');
    const hideWindows = mainSource.slice(
      mainSource.indexOf('function hideWindowsForShutdown()'),
      mainSource.indexOf('function deliverDeepLink('),
    );
    expect(hideWindows).toContain('window.hide()');
  });

  it('runs no startup work in an instance that lost the single-instance lock', () => {
    const startup = mainSource.slice(mainSource.indexOf('app.whenReady().then'));
    const guard = startup.indexOf('if (!gotSingleInstanceLock) return;');

    // Measured on macOS with this Electron: the losing instance never reaches
    // `ready`, so this is defence in depth rather than a live defect. It is
    // one line, it matches Electron's documented pattern, and the failure it
    // forecloses is a second launch killing the primary instance's camera
    // runtime by its shared process name.
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(startup.indexOf('configureSessionSecurity()'));
    expect(guard).toBeLessThan(startup.indexOf('prepareLegacyHelperTakeover()'));
  });
});
