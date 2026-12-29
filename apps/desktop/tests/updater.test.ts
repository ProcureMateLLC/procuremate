import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

const electronMocks = vi.hoisted(() => ({
  showMessageBox: vi.fn(() => Promise.resolve({ response: 1 })),
  appOn: vi.fn(),
  idleSeconds: vi.fn(() => 0),
}));
const logMocks = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
}));

const mocks = vi.hoisted(() => {
  const updater = {
    logger: null as unknown,
    allowDowngrade: false,
    autoDownload: false,
    autoInstallOnAppQuit: false,
    selectedChannel: '',
    on: vi.fn(),
    checkForUpdates: vi.fn<
      () => Promise<{
        isUpdateAvailable: boolean;
        updateInfo?: { version: string };
        downloadPromise: Promise<string[]> | null;
      } | null>
    >(() =>
      Promise.resolve({
        isUpdateAvailable: false,
        updateInfo: { version: '1.1.3' },
        downloadPromise: null,
      }),
    ),
    quitAndInstall: vi.fn(),
  };
  Object.defineProperty(updater, 'channel', {
    get: () => updater.selectedChannel,
    set: (value: string) => {
      updater.selectedChannel = value;
      // Match electron-updater 6.8.9: selecting a channel opts into
      // downgrades unless the app explicitly turns them off again.
      updater.allowDowngrade = true;
    },
  });
  return { updater };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getVersion: () => '1.1.3',
    isInApplicationsFolder: () => true,
    on: electronMocks.appOn,
  },
  dialog: { showMessageBox: electronMocks.showMessageBox },
  powerMonitor: { getSystemIdleTime: electronMocks.idleSeconds },
}));
vi.mock('electron-log', () => ({
  default: logMocks,
}));
vi.mock('electron-updater', () => ({ autoUpdater: mocks.updater }));

import { checkForDesktopUpdates, setupUpdater } from '../src/updater';
import { updateChannel } from '../src/update-channel';
import { HelperQuietPeriod } from '../src/auto-install-policy';

describe('setupUpdater', () => {
  it('does not report success when the updater returns no result', async () => {
    setupUpdater();
    mocks.updater.checkForUpdates.mockResolvedValueOnce(null);
    await checkForDesktopUpdates();
    expect(electronMocks.showMessageBox).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'Could not check for updates.' }),
    );
  });

  it('shows installed and published versions when this build is ahead of the release channel', async () => {
    setupUpdater();
    mocks.updater.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: false,
      updateInfo: { version: '1.1.2' },
      downloadPromise: null,
    });
    await checkForDesktopUpdates();
    expect(electronMocks.showMessageBox).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: 'No newer update is available.',
        detail: expect.stringContaining('Installed: 1.1.3. Latest published: 1.1.2.') as string,
      }),
    );
  });

  it('attaches branded update dialogs to the restored product window', async () => {
    const owner = {
      isDestroyed: () => false,
      isMinimized: () => true,
      restore: vi.fn(),
      show: vi.fn(),
    };
    setupUpdater(undefined, {
      window: () => owner as unknown as BrowserWindow,
      icon: 'pm-mark.png',
    });
    await checkForDesktopUpdates();
    expect(owner.restore).toHaveBeenCalledOnce();
    expect(owner.show).toHaveBeenCalledOnce();
    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(
      owner,
      expect.objectContaining({
        title: 'ProcureMate updates',
        icon: 'pm-mark.png',
        detail: expect.stringContaining('Installed: 1.1.3.') as string,
      }),
    );
  });

  it('falls back to a branded dialog when the product window has closed', async () => {
    const owner = { isDestroyed: () => true, show: vi.fn() };
    setupUpdater(undefined, {
      window: () => owner as unknown as BrowserWindow,
      icon: 'pm-mark.png',
    });
    await checkForDesktopUpdates();
    expect(owner.show).not.toHaveBeenCalled();
    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'ProcureMate updates', icon: 'pm-mark.png' }),
    );
  });

  it('does not show a downloading message after the install prompt has already opened', async () => {
    setupUpdater();
    const downloaded = mocks.updater.on.mock.calls.find(
      ([name]) => name === 'update-downloaded',
    )?.[1] as (info: { version: string }) => void;
    mocks.updater.checkForUpdates.mockImplementationOnce(() => {
      downloaded({ version: '1.1.4' });
      return Promise.resolve({
        isUpdateAvailable: true,
        updateInfo: { version: '1.1.4' },
        downloadPromise: null,
      });
    });
    await checkForDesktopUpdates();
    expect(electronMocks.showMessageBox).toHaveBeenCalledOnce();
    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'ProcureMate 1.1.4 is ready.' }),
    );
  });
  it('observes an interrupted automatic download and retries on the next interval', async () => {
    const failure = new Error('download disconnected');
    setupUpdater();
    mocks.updater.checkForUpdates.mockImplementationOnce(() =>
      Promise.resolve({
        isUpdateAvailable: true,
        downloadPromise: Promise.reject(failure),
      }),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(logMocks.warn).toHaveBeenCalledWith(
      '[updater] download failed; the next check will retry',
      failure,
    );
    await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1_000);
    expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(2);
  });
  it('reports a manual check failure and allows retry', async () => {
    setupUpdater();
    mocks.updater.checkForUpdates.mockRejectedValueOnce(new Error('offline'));
    await checkForDesktopUpdates();
    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Could not check for updates.' }),
    );
    await checkForDesktopUpdates();
    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'ProcureMate is up to date.' }),
    );
  });

  it('does not repeat a downloaded-version prompt until the user checks again', async () => {
    setupUpdater();
    const downloaded = mocks.updater.on.mock.calls.find(
      ([name]) => name === 'update-downloaded',
    )?.[1] as (info: { version: string }) => void;
    downloaded({ version: '1.2.0' });
    await vi.waitFor(() => expect(electronMocks.showMessageBox).toHaveBeenCalledOnce());
    await Promise.resolve();
    await Promise.resolve();
    downloaded({ version: '1.2.0' });
    await checkForDesktopUpdates();
    expect(electronMocks.showMessageBox).toHaveBeenCalledTimes(2);
    expect(electronMocks.showMessageBox).toHaveBeenLastCalledWith(
      expect.objectContaining({ cancelId: 1 }),
    );
  });
  describe('automatic installation while idle', () => {
    const tick = 10 * 60 * 1_000;
    async function ready(
      prepare = vi.fn<() => void | Promise<void>>(),
      recover = vi.fn(),
      observeHelper?: (downloadAgeMs: number) => number | null,
    ) {
      let now = new Date(2026, 9, 19, 1, 0);
      let sessionEnding = false;
      let helperQuietSeconds: number | null = 120;
      electronMocks.idleSeconds.mockReturnValue(1_800);
      setupUpdater(prepare, {
        now: () => now,
        onInstallFailed: recover,
        isSessionEnding: () => sessionEnding,
        helperQuietSeconds: observeHelper ?? (() => helperQuietSeconds),
      });
      await vi.advanceTimersByTimeAsync(5_000);
      const downloaded = mocks.updater.on.mock.calls.find(
        ([name]) => name === 'update-downloaded',
      )?.[1] as (info: { version: string }) => void;
      const error = mocks.updater.on.mock.calls.find(([name]) => name === 'error')?.[1] as (
        error: Error,
      ) => void;
      downloaded({ version: '1.2.0' });
      await Promise.resolve();
      await Promise.resolve();
      mocks.updater.checkForUpdates.mockResolvedValue({
        isUpdateAvailable: true,
        updateInfo: { version: '1.2.0' },
        downloadPromise: null,
      });
      now = new Date(2026, 9, 19, 3, 0);
      return {
        prepare,
        recover,
        downloaded,
        error,
        setNow: (date: Date) => {
          now = date;
        },
        setSessionEnding: (active: boolean) => {
          sessionEnding = active;
        },
        setHelperQuietSeconds: (seconds: number | null) => {
          helperQuietSeconds = seconds;
        },
      };
    }
    it('passes the actual download age to the Helper activity guard', async () => {
      const observe = vi.fn<(downloadAgeMs: number) => number | null>(() => null);
      const state = await ready(vi.fn(), vi.fn(), observe);
      await vi.advanceTimersByTimeAsync(tick);
      expect(observe).toHaveBeenLastCalledWith(2 * 60 * 60_000);
      state.setNow(new Date(2026, 9, 22, 1, 0));
      await vi.advanceTimersByTimeAsync(tick);
      expect(observe).toHaveBeenLastCalledWith(72 * 60 * 60_000);
      expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
    });
    it('rechecks publication, drains monitoring, then installs only once', async () => {
      const order: string[] = [];
      const state = await ready(
        vi.fn(() => {
          order.push('drain');
        }),
      );
      mocks.updater.checkForUpdates.mockImplementation(() => {
        order.push('check');
        return Promise.resolve({
          isUpdateAvailable: true,
          updateInfo: { version: '1.2.0' },
          downloadPromise: null,
        });
      });
      mocks.updater.quitAndInstall.mockImplementation(() => {
        order.push('install');
      });
      await vi.advanceTimersByTimeAsync(tick);
      expect(order).toEqual(['check', 'drain', 'install']);
      expect(mocks.updater.quitAndInstall).toHaveBeenCalledWith(true, true);
      await vi.advanceTimersByTimeAsync(tick);
      expect(state.prepare).toHaveBeenCalledOnce();
    });
    it('withdraws an older published version and disables installation on quit', async () => {
      await ready();
      mocks.updater.checkForUpdates.mockResolvedValue({
        isUpdateAvailable: false,
        updateInfo: { version: '1.1.3' },
        downloadPromise: null,
      });
      await vi.advanceTimersByTimeAsync(tick);
      expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
      expect(mocks.updater.autoInstallOnAppQuit).toBe(false);
      expect(logMocks.warn).toHaveBeenCalledWith(
        '[updater] downloaded update 1.2.0 is no longer the published release; not installing it',
      );
      const checks = mocks.updater.checkForUpdates.mock.calls.length;
      await vi.advanceTimersByTimeAsync(tick);
      expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(checks);
      electronMocks.showMessageBox.mockResolvedValue({ response: 0 });
      await checkForDesktopUpdates();
      expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
    });
    it.each(['error', 'empty'] as const)(
      'retries a failed publication recheck on the next tick: %s',
      async (failure) => {
        await ready();
        if (failure === 'error')
          mocks.updater.checkForUpdates.mockRejectedValueOnce(new Error('offline'));
        else mocks.updater.checkForUpdates.mockResolvedValueOnce(null);
        await vi.advanceTimersByTimeAsync(tick);
        expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(tick);
        expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce();
      },
    );
    it('aborts an open prompt before preparing the automatic install', async () => {
      let signal: AbortSignal | undefined;
      electronMocks.showMessageBox.mockImplementationOnce((...args: unknown[]) => {
        signal = (args.at(-1) as { signal: AbortSignal }).signal;
        return new Promise((resolve) =>
          signal?.addEventListener('abort', () => resolve({ response: 1 })),
        );
      });
      const prepare = vi.fn(() => {
        expect(signal?.aborted).toBe(true);
      });
      await ready(prepare);
      await vi.advanceTimersByTimeAsync(tick);
      expect(prepare).toHaveBeenCalledOnce();
      expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce();
    });
    it.each(['prepare', 'native', 'async'] as const)(
      'backs off automatic install failures for 24 hours: %s',
      async (stage) => {
        const failure = new Error('cannot install');
        const state = await ready();
        if (stage === 'prepare') state.prepare.mockRejectedValueOnce(failure);
        if (stage === 'native')
          mocks.updater.quitAndInstall.mockImplementationOnce(() => {
            throw failure;
          });
        await vi.advanceTimersByTimeAsync(tick);
        if (stage === 'async') state.error(failure);
        expect(state.recover).toHaveBeenCalledWith(failure);
        const attempts = state.prepare.mock.calls.length;
        state.setNow(new Date(2026, 9, 20, 2, 59));
        await vi.advanceTimersByTimeAsync(tick);
        expect(state.prepare).toHaveBeenCalledTimes(attempts);
        state.setNow(new Date(2026, 9, 20, 3, 0));
        await vi.advanceTimersByTimeAsync(tick);
        expect(state.prepare).toHaveBeenCalledTimes(attempts + 1);
      },
    );
    it('does not install when the user becomes active during the recheck', async () => {
      await ready();
      mocks.updater.checkForUpdates.mockImplementationOnce(() => {
        electronMocks.idleSeconds.mockReturnValue(0);
        return Promise.resolve({
          isUpdateAvailable: true,
          updateInfo: { version: '1.2.0' },
          downloadPromise: null,
        });
      });
      await vi.advanceTimersByTimeAsync(tick);
      expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
    });
    it.each(['session-end', 'busy-helper', 'recent-result'] as const)(
      'skips %s without a failed attempt or delaying the next eligible tick',
      async (reason) => {
        const state = await ready();
        if (reason === 'session-end') state.setSessionEnding(true);
        else state.setHelperQuietSeconds(reason === 'busy-helper' ? null : 119);
        const checks = mocks.updater.checkForUpdates.mock.calls.length;
        await vi.advanceTimersByTimeAsync(tick);
        expect(mocks.updater.checkForUpdates).toHaveBeenCalledTimes(checks);
        expect(state.prepare).not.toHaveBeenCalled();
        expect(state.recover).not.toHaveBeenCalled();
        expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
        const reasons = {
          'session-end': 'Windows session is ending',
          'busy-helper': 'Helper has queued or active work',
          'recent-result': 'Helper has not been quiet for 120 seconds',
        };
        expect(logMocks.info).toHaveBeenCalledExactlyOnceWith(
          `[updater] automatic install deferred: ${reasons[reason]}`,
        );
        state.setSessionEnding(false);
        state.setHelperQuietSeconds(120);
        await vi.advanceTimersByTimeAsync(tick);
        expect(state.prepare).toHaveBeenCalledOnce();
        expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce();
      },
    );
    it.each(['session-end', 'busy-helper'] as const)(
      'rechecks %s after the publication request completes',
      async (reason) => {
        const state = await ready();
        mocks.updater.checkForUpdates.mockImplementationOnce(() => {
          if (reason === 'session-end') state.setSessionEnding(true);
          else state.setHelperQuietSeconds(null);
          return Promise.resolve({
            isUpdateAvailable: true,
            updateInfo: { version: '1.2.0' },
            downloadPromise: null,
          });
        });
        await vi.advanceTimersByTimeAsync(tick);
        expect(state.prepare).not.toHaveBeenCalled();
        expect(state.recover).not.toHaveBeenCalled();
        expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
        state.setSessionEnding(false);
        state.setHelperQuietSeconds(120);
        await vi.advanceTimersByTimeAsync(tick);
        expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce();
      },
    );
    it('keeps Update now available while the Helper is busy', async () => {
      const state = await ready();
      state.setHelperQuietSeconds(null);
      electronMocks.showMessageBox.mockResolvedValueOnce({ response: 0 });
      await checkForDesktopUpdates();
      expect(state.prepare).toHaveBeenCalledOnce();
      expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce();
    });
    it.each([
      ['degraded', { agentId: 'helper', restartCount: 1, phase: 'degraded' as const }],
      ['stopped', { agentId: 'helper', restartCount: 0, phase: 'stopped' as const }],
      ['given up', { agentId: 'helper', restartCount: 8, phase: 'degraded' as const }],
      ['absent', null],
    ])(
      'installs after three days while the Helper is %s without work diagnostics',
      async (_name, helper) => {
        const quiet = new HelperQuietPeriod();
        const state = await ready(undefined, undefined, () => quiet.observe(helper, 0));
        state.setNow(new Date(2026, 9, 22, 14, 0));
        await vi.advanceTimersByTimeAsync(tick);
        expect(state.prepare).toHaveBeenCalledOnce();
        expect(mocks.updater.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true);
      },
    );
    it.each(['stale', 'advancing'] as const)(
      'handles a %s busy snapshot at the three-day limit',
      async (activity) => {
        const quiet = new HelperQuietPeriod();
        const events = {
          queued: 1,
          retainedBytes: 64,
          dropped: 0,
          replaced: 0,
          completed: 0,
          failed: 0,
          oldestSeconds: 10,
          activeSeconds: 5,
          lastDropSecondsAgo: null,
        };
        const helper = {
          agentId: 'helper',
          restartCount: 0,
          phase: 'degraded' as const,
          diagnostics: {
            cameras: [],
            frames: events,
            events,
            resultCount: 0,
            lastResultSeconds: null,
            p95ResultSeconds: null,
            maxResultSeconds: null,
            warning: null,
          },
        };
        let monotonicMs = 0;
        const state = await ready(undefined, undefined, (age) =>
          quiet.observe(helper, monotonicMs, age),
        );
        state.setNow(new Date(2026, 9, 22, 1, 0));
        await vi.advanceTimersByTimeAsync(tick);
        expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
        monotonicMs = tick;
        if (activity === 'advancing') events.activeSeconds += 600;
        await vi.advanceTimersByTimeAsync(tick);
        expect(state.prepare).toHaveBeenCalledTimes(activity === 'stale' ? 1 : 0);
        expect(mocks.updater.quitAndInstall).toHaveBeenCalledTimes(activity === 'stale' ? 1 : 0);
      },
    );
    it('does not install a replacement downloaded during the recheck without its grace period', async () => {
      const state = await ready();
      mocks.updater.checkForUpdates.mockImplementationOnce(() => {
        state.downloaded({ version: '1.3.0' });
        return Promise.resolve({
          isUpdateAvailable: true,
          updateInfo: { version: '1.3.0' },
          downloadPromise: null,
        });
      });
      await vi.advanceTimersByTimeAsync(tick);
      expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
      expect(mocks.updater.autoInstallOnAppQuit).toBe(true);
    });
    it('keeps the original download age for repeated completion events', async () => {
      const state = await ready();
      state.downloaded({ version: '1.2.0' });
      await vi.advanceTimersByTimeAsync(tick);
      expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce();
    });
    it('does not install twice if the user clicks during the publication check', async () => {
      let choose!: (value: { response: number }) => void;
      electronMocks.showMessageBox.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            choose = resolve;
          }),
      );
      const state = await ready();
      mocks.updater.checkForUpdates.mockImplementationOnce(async () => {
        choose({ response: 0 });
        await Promise.resolve();
        return { isUpdateAvailable: true, updateInfo: { version: '1.2.0' }, downloadPromise: null };
      });
      await vi.advanceTimersByTimeAsync(tick);
      expect(state.prepare).toHaveBeenCalledOnce();
      expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce();
    });
    it('does not start any timers for an unpacked app', () => {
      expect(
        setupUpdater(undefined, {
          environment: {
            isPackaged: false,
            platform: 'win32',
            isInApplicationsFolder: () => false,
          },
        }),
      ).toBe('skipped_unpacked');
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.updater.allowDowngrade = false;
    mocks.updater.selectedChannel = '';
    mocks.updater.autoDownload = false;
    mocks.updater.autoInstallOnAppQuit = false;
    mocks.updater.on.mockClear();
    mocks.updater.checkForUpdates.mockReset();
    mocks.updater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: '1.1.3' },
      downloadPromise: null,
    });
    electronMocks.idleSeconds.mockReturnValue(0);
    logMocks.info.mockClear();
    mocks.updater.quitAndInstall.mockReset();
    electronMocks.showMessageBox.mockReset();
    electronMocks.showMessageBox.mockResolvedValue({ response: 1 });
    electronMocks.appOn.mockClear();
    logMocks.error.mockClear();
    logMocks.warn.mockClear();
  });

  afterEach(() => vi.useRealTimers());

  it('re-disables downgrades after selecting the release channel', () => {
    expect(setupUpdater()).toBe('started');

    expect(mocks.updater.selectedChannel).toBe(updateChannel(process.platform, process.arch));
    expect(mocks.updater.allowDowngrade).toBe(false);
    expect(mocks.updater.autoDownload).toBe(true);
    expect(mocks.updater.autoInstallOnAppQuit).toBe(true);
  });

  it('defers updates from a mounted macOS image and directs the user to install the app', () => {
    const onInstallLocationRequired = vi.fn();

    const result = setupUpdater(undefined, {
      environment: {
        isPackaged: true,
        platform: 'darwin',
        isInApplicationsFolder: () => false,
      },
      onInstallLocationRequired,
    });

    expect(result).toBe('deferred_until_installed');
    expect(onInstallLocationRequired).toHaveBeenCalledOnce();
    expect(mocks.updater.on).not.toHaveBeenCalled();
    expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
    expect(mocks.updater.selectedChannel).toBe('');
    expect(mocks.updater.autoDownload).toBe(false);
    expect(mocks.updater.autoInstallOnAppQuit).toBe(false);

    vi.advanceTimersByTime(4 * 60 * 60 * 1_000);
    expect(mocks.updater.checkForUpdates).not.toHaveBeenCalled();
  });

  it('starts updates for a packaged macOS app installed in Applications', () => {
    const result = setupUpdater(undefined, {
      environment: {
        isPackaged: true,
        platform: 'darwin',
        isInApplicationsFolder: () => true,
      },
    });

    expect(result).toBe('started');
    expect(mocks.updater.on).toHaveBeenCalled();
  });

  it('releases close-to-tray before asking the native updater to restart', async () => {
    const order: string[] = [];
    const onBeforeInstall = vi.fn(() => {
      order.push('quitting');
    });
    mocks.updater.quitAndInstall.mockImplementation(() => {
      order.push('install');
    });
    electronMocks.showMessageBox.mockResolvedValue({ response: 0 });

    setupUpdater(onBeforeInstall);
    const downloaded = mocks.updater.on.mock.calls.find(
      ([eventName]) => eventName === 'update-downloaded',
    )?.[1] as ((info: { version: string }) => void) | undefined;
    expect(downloaded).toBeTypeOf('function');

    downloaded?.({ version: '1.1.0' });
    await Promise.resolve();
    await Promise.resolve();

    expect(onBeforeInstall).toHaveBeenCalledOnce();
    expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce();
    expect(mocks.updater.quitAndInstall).toHaveBeenCalledWith(true, true);
    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({ buttons: ['Update now and restart', 'Later'] }),
    );
    expect(order).toEqual(['quitting', 'install']);
  });

  it('waits for session persistence and the runtime drain before starting the installer', async () => {
    let finishDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      finishDrain = resolve;
    });
    const prepare = vi.fn(() => drain);
    electronMocks.showMessageBox.mockResolvedValue({ response: 0 });
    setupUpdater(prepare);
    const downloaded = mocks.updater.on.mock.calls.find(
      ([name]) => name === 'update-downloaded',
    )?.[1] as (info: { version: string }) => void;

    downloaded({ version: '1.1.4' });
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
    finishDrain();
    await vi.waitFor(() => expect(mocks.updater.quitAndInstall).toHaveBeenCalledWith(true, true));
  });

  it('keeps the installed app running when saving its session fails', async () => {
    const failure = new Error('Session save timed out');
    const recover = vi.fn();
    electronMocks.showMessageBox.mockResolvedValue({ response: 0 });
    setupUpdater(() => Promise.reject(failure), { onInstallFailed: recover });
    const downloaded = mocks.updater.on.mock.calls.find(
      ([name]) => name === 'update-downloaded',
    )?.[1] as (info: { version: string }) => void;

    downloaded({ version: '1.1.4' });
    await vi.waitFor(() => expect(recover).toHaveBeenCalledWith(failure));
    expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('does not restart monitoring for a check error while update preparation is still draining', async () => {
    let finishDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      finishDrain = resolve;
    });
    const prepare = vi.fn(() => drain);
    const recover = vi.fn();
    electronMocks.showMessageBox.mockResolvedValue({ response: 0 });
    setupUpdater(prepare, { onInstallFailed: recover });
    const downloaded = mocks.updater.on.mock.calls.find(
      ([name]) => name === 'update-downloaded',
    )?.[1] as (info: { version: string }) => void;
    const updaterError = mocks.updater.on.mock.calls.find(([name]) => name === 'error')?.[1] as (
      error: Error,
    ) => void;

    downloaded({ version: '1.1.4' });
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    updaterError(new Error('Update check disconnected'));
    expect(recover).not.toHaveBeenCalled();
    finishDrain();
    await vi.waitFor(() => expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce());
  });

  it('contains a rejected native update dialog', async () => {
    const failure = new Error('native dialog unavailable');
    electronMocks.showMessageBox.mockRejectedValue(failure);

    setupUpdater();
    const downloaded = mocks.updater.on.mock.calls.find(
      ([eventName]) => eventName === 'update-downloaded',
    )?.[1] as ((info: { version: string }) => void) | undefined;
    downloaded?.({ version: '1.1.0' });

    await vi.waitFor(() => {
      expect(logMocks.error).toHaveBeenCalledWith(
        '[updater] update prompt could not open',
        failure,
      );
    });
    expect(mocks.updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('restores app lifecycle when the native installer throws', async () => {
    const failure = new Error('native installer unavailable');
    const onBeforeInstall = vi.fn();
    const onInstallFailed = vi.fn();
    electronMocks.showMessageBox.mockResolvedValue({ response: 0 });
    mocks.updater.quitAndInstall.mockImplementation(() => {
      throw failure;
    });

    setupUpdater(onBeforeInstall, { onInstallFailed });
    const downloaded = mocks.updater.on.mock.calls.find(
      ([eventName]) => eventName === 'update-downloaded',
    )?.[1] as ((info: { version: string }) => void) | undefined;
    downloaded?.({ version: '1.1.0' });

    await vi.waitFor(() => expect(onInstallFailed).toHaveBeenCalledWith(failure));
    expect(onBeforeInstall).toHaveBeenCalledOnce();
    expect(logMocks.error).toHaveBeenCalledWith(
      '[updater] native update install could not start',
      failure,
    );
  });

  it('restores app lifecycle when electron-updater reports an asynchronous install error', async () => {
    const failure = new Error('NSIS installer could not spawn');
    const onBeforeInstall = vi.fn();
    const onInstallFailed = vi.fn();
    electronMocks.showMessageBox.mockResolvedValue({ response: 0 });

    setupUpdater(onBeforeInstall, { onInstallFailed });
    const downloaded = mocks.updater.on.mock.calls.find(
      ([eventName]) => eventName === 'update-downloaded',
    )?.[1] as ((info: { version: string }) => void) | undefined;
    const updaterError = mocks.updater.on.mock.calls.find(
      ([eventName]) => eventName === 'error',
    )?.[1] as ((error: Error) => void) | undefined;

    downloaded?.({ version: '1.1.0' });
    await vi.waitFor(() => expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce());
    updaterError?.(failure);

    expect(onBeforeInstall).toHaveBeenCalledOnce();
    expect(onInstallFailed).toHaveBeenCalledOnce();
    expect(onInstallFailed).toHaveBeenCalledWith(failure);
    expect(logMocks.error).toHaveBeenCalledWith('[updater] update failed', failure);
  });

  it('does not release close-to-tray for a late install error after before-quit begins', async () => {
    const failure = new Error('late NSIS process error');
    const onInstallFailed = vi.fn();
    electronMocks.showMessageBox.mockResolvedValue({ response: 0 });

    setupUpdater(undefined, { onInstallFailed });
    const downloaded = mocks.updater.on.mock.calls.find(
      ([eventName]) => eventName === 'update-downloaded',
    )?.[1] as ((info: { version: string }) => void) | undefined;
    const updaterError = mocks.updater.on.mock.calls.find(
      ([eventName]) => eventName === 'error',
    )?.[1] as ((error: Error) => void) | undefined;
    const beforeQuit = electronMocks.appOn.mock.calls.find(
      ([eventName]) => eventName === 'before-quit',
    )?.[1] as (() => void) | undefined;

    downloaded?.({ version: '1.1.0' });
    await vi.waitFor(() => expect(mocks.updater.quitAndInstall).toHaveBeenCalledOnce());
    beforeQuit?.();
    updaterError?.(failure);

    expect(onInstallFailed).not.toHaveBeenCalled();
    expect(logMocks.error).toHaveBeenCalledWith('[updater] update failed', failure);
  });
});
