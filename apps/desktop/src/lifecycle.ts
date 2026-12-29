import type { HelperStopReason } from './helper-supervisor';

export interface BeforeQuitEvent {
  preventDefault: () => void;
}

export type QuitDrainState = 'draining' | 'final_exit_authorized' | 'idle';

export function sessionEndStopReason(reasons: readonly string[]): HelperStopReason {
  if (reasons.includes('shutdown') || reasons.includes('critical')) return 'system_shutdown';
  if (reasons.includes('logoff')) return 'user_logoff';
  return reasons.length > 0 && reasons.every((reason) => reason === 'close-app')
    ? 'app_quit'
    : 'system_shutdown';
}

export interface SessionEndDependencies {
  stopHelper: (reason: HelperStopReason) => void | Promise<unknown>;
  startHelper: () => void | Promise<unknown>;
  flushSession: () => void | Promise<unknown>;
  isQuitting: () => boolean;
  drainState: () => QuitDrainState;
  setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  log: (level: 'info' | 'warn', message: string, reason?: HelperStopReason) => void;
}

/** Best-effort session drain; it never delays the operating system's decision. */
export class SessionEndCoordinator {
  private active = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerGeneration = 0;
  private resumeWaiters: (() => void)[] = [];

  constructor(private readonly deps: SessionEndDependencies) {}

  isActive(): boolean {
    return this.active;
  }

  waitUntilResumed(): Promise<void> {
    if (!this.active) return Promise.resolve();
    return new Promise((resolve) => this.resumeWaiters.push(resolve));
  }

  async waitForHelperHealth(waitForHealth: () => Promise<unknown>): Promise<unknown> {
    for (;;) {
      try {
        return await waitForHealth();
      } catch (error) {
        if (!this.active || this.deps.isQuitting() || this.deps.drainState() !== 'idle') {
          throw error;
        }
        // A query can intentionally stop a Helper while takeover is verifying
        // it. The recovery timer owns restart; this only waits and checks again.
        await this.waitUntilResumed();
        if (this.deps.isQuitting() || this.deps.drainState() !== 'idle') throw error;
      }
    }
  }

  begin(reason: HelperStopReason, { armResume }: { armResume: boolean }): void {
    if (this.active) return;
    this.active = true;
    this.deps.log('info', '[main] system session ending; stopping camera monitoring', reason);
    this.runSafely(
      () => this.deps.stopHelper(reason),
      '[main] camera monitoring stop failed during session end',
    );
    this.runSafely(
      () => this.deps.flushSession(),
      '[main] product session flush failed during session end',
    );
    if (!armResume) return;
    const generation = ++this.timerGeneration;
    this.timer = this.deps.setTimer(() => {
      if (generation !== this.timerGeneration) return;
      this.releaseStartupWaiters();
      this.timer = null;
      if (this.deps.isQuitting() || this.deps.drainState() !== 'idle') return;
      this.deps.log('warn', '[main] system session did not end; resuming camera monitoring');
      this.runSafely(
        () => this.deps.startHelper(),
        '[main] camera monitoring restart failed after session end was cancelled',
      );
    }, 60_000);
  }

  ended(): void {
    this.clearResumeTimer();
    this.active = true;
  }

  cancel(): void {
    this.clearResumeTimer();
    // A failed update/quit can resume monitoring; a later shutdown must drain again.
    this.releaseStartupWaiters();
  }

  private releaseStartupWaiters(): void {
    this.active = false;
    const waiters = this.resumeWaiters;
    this.resumeWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private clearResumeTimer(): void {
    this.timerGeneration += 1;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
  }

  private runSafely(action: () => void | Promise<unknown>, failure: string): void {
    try {
      void Promise.resolve(action()).catch(() => this.deps.log('warn', failure));
    } catch {
      this.deps.log('warn', failure);
    }
  }
}

/**
 * Electron can destroy every window and emit `quit` yet still wedge in native
 * macOS teardown after an asynchronously drained quit. Arm the terminal
 * fallback before requesting the final exit, but run it only at that event,
 * after windows are closed and the camera drain has settled.
 */
export function armTerminationAfterNativeQuit(
  platform: NodeJS.Platform,
  registerNativeQuit: (terminate: () => void) => void,
  terminate: () => void,
): void {
  if (platform === 'darwin') registerNativeQuit(terminate);
}

export function requestFinalExitForPlatform(
  platform: NodeJS.Platform,
  requestGracefulQuit: () => void,
  requestImmediateExit: (exitCode: number) => void,
): void {
  if (platform === 'darwin') {
    requestImmediateExit(0);
    return;
  }
  requestGracefulQuit();
}

/**
 * Serializes native quit around one asynchronous drain. Repeated native quit
 * events remain prevented until the coordinator itself requests the final
 * native exit. The caller may use an immediate exit at that point because the
 * asynchronous drain has already settled.
 */
export class QuitDrainCoordinator {
  private state: QuitDrainState = 'idle';
  private drainPromise: Promise<void> | null = null;

  constructor(
    private readonly requestFinalQuit: () => void,
    private readonly scheduleFinalQuit: (callback: () => void) => void = (callback) =>
      setImmediate(callback),
  ) {}

  getState(): QuitDrainState {
    return this.state;
  }

  getDrainPromise(): Promise<void> | null {
    return this.drainPromise;
  }

  handleBeforeQuit(event: BeforeQuitEvent, drain: (() => Promise<unknown>) | null): void {
    if (this.state === 'final_exit_authorized') return;
    if (this.state === 'draining') {
      event.preventDefault();
      return;
    }
    if (!drain) {
      this.state = 'final_exit_authorized';
      return;
    }

    this.state = 'draining';
    event.preventDefault();
    let pending: Promise<unknown>;
    try {
      pending = drain();
    } catch (error) {
      pending = Promise.reject(
        error instanceof Error ? error : new Error('Desktop quit drain failed', { cause: error }),
      );
    }
    const finish = () =>
      new Promise<void>((resolve, reject) => {
        const authorizeFinalExit = () => {
          if (this.state !== 'draining') {
            resolve();
            return;
          }
          this.state = 'final_exit_authorized';
          try {
            this.requestFinalQuit();
            resolve();
          } catch (error) {
            reject(
              error instanceof Error
                ? error
                : new Error('Desktop final exit request failed', { cause: error }),
            );
          }
        };
        try {
          // Let the native event that initiated quit fully unwind before
          // re-entering Electron's final exit. This is load-bearing for the
          // macOS updater, whose Squirrel observer runs later in that event.
          this.scheduleFinalQuit(authorizeFinalExit);
        } catch {
          authorizeFinalExit();
        }
      });
    this.drainPromise = pending.then(finish, finish);
  }
}

export function isBackgroundStartupLaunch(
  platform: NodeJS.Platform,
  argv: readonly string[],
  wasOpenedAtLogin: boolean,
): boolean {
  return platform === 'darwin' ? wasOpenedAtLogin : argv.includes('--background');
}

/**
 * Arguments for an in-app relaunch. A start-at-login launch carries
 * `--background`, which suppresses the first window; inheriting it would make a
 * user-requested relaunch disappear into the tray instead of coming back.
 */
export function foregroundRelaunchArguments(argv: readonly string[]): string[] {
  return argv.slice(1).filter((argument) => argument !== '--background');
}
