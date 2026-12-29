import { app, dialog, powerMonitor } from 'electron';
import type { BrowserWindow, MessageBoxOptions } from 'electron';
import log from 'electron-log';
import { autoUpdater } from 'electron-updater';
import { updateChannel } from './update-channel';
import { autoInstallDeferralReason } from './auto-install-policy';

const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1_000;
let manualCheck: (() => Promise<void>) | null = null;
let dialogContext: Pick<UpdaterSetupOptions, 'window' | 'icon'> = {};

function showUpdateDialog(options: MessageBoxOptions) {
  const owner = dialogContext.window?.();
  const branded = {
    title: 'ProcureMate updates',
    icon: dialogContext.icon,
    noLink: true,
    ...options,
  };
  if (owner && !owner.isDestroyed()) {
    if (owner.isMinimized()) owner.restore();
    owner.show();
    return dialog.showMessageBox(owner, branded);
  }
  return dialog.showMessageBox(branded);
}

export async function checkForDesktopUpdates(): Promise<void> {
  try {
    if (manualCheck) await manualCheck();
    else
      await showUpdateDialog({
        type: 'info',
        message: 'Install ProcureMate to receive updates.',
        detail: 'On Mac, open the installed copy in Applications.',
        buttons: ['OK'],
      });
  } catch (error) {
    log.warn('[updater] manual check failed', error);
    try {
      await showUpdateDialog({
        type: 'warning',
        message: 'Could not check for updates.',
        detail:
          'Check your internet connection and try again. ProcureMate will also retry automatically.',
        buttons: ['OK'],
      });
    } catch (dialogError) {
      log.warn('[updater] check failure dialog unavailable', dialogError);
    }
  }
}

interface UpdaterEnvironment {
  isPackaged: boolean;
  platform: NodeJS.Platform;
  isInApplicationsFolder: () => boolean;
}

interface UpdaterSetupOptions {
  window?: () => BrowserWindow | null;
  icon?: string;
  environment?: UpdaterEnvironment;
  onInstallLocationRequired?: () => void;
  onInstallFailed?: (error: unknown) => void;
  idleSeconds?: () => number;
  isSessionEnding?: () => boolean;
  helperQuietSeconds?: (downloadAgeMs: number) => number | null;
  now?: () => Date;
}

export type UpdaterSetupResult = 'started' | 'skipped_unpacked' | 'deferred_until_installed';

function currentEnvironment(): UpdaterEnvironment {
  return {
    isPackaged: app.isPackaged,
    platform: process.platform,
    isInApplicationsFolder: () => app.isInApplicationsFolder(),
  };
}

export function setupUpdater(
  onBeforeInstall: () => void | Promise<void> = () => undefined,
  options: UpdaterSetupOptions = {},
): UpdaterSetupResult {
  const environment = options.environment ?? currentEnvironment();
  dialogContext = options;
  manualCheck = null;
  if (!environment.isPackaged) return 'skipped_unpacked';
  if (environment.platform === 'darwin' && !environment.isInApplicationsFolder()) {
    log.warn('[updater] deferred until ProcureMate is moved to Applications');
    options.onInstallLocationRequired?.();
    return 'deferred_until_installed';
  }
  autoUpdater.logger = log;
  autoUpdater.channel = updateChannel(process.platform, process.arch);
  // electron-updater's channel setter enables downgrades as a side effect.
  // ProcureMate only accepts forward updates, even if release metadata is
  // accidentally marked latest out of order.
  autoUpdater.allowDowngrade = false;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  const now = options.now ?? (() => new Date());
  const idleSeconds = options.idleSeconds ?? (() => powerMonitor.getSystemIdleTime());
  let downloadedVersion: string | null = null;
  let downloadedAtMs = 0;
  let lastAutoAttemptMs: number | null = null;
  const withdrawnVersions = new Set<string>();
  let promptController: AbortController | null = null;
  let installing = false;
  let automaticAttempt = false;
  let installAttemptArmed = false;
  let nativeQuitStarted = false;
  const recoverInstallAttempt = (error: unknown) => {
    if (nativeQuitStarted) return;
    if (automaticAttempt) lastAutoAttemptMs = now().getTime();
    automaticAttempt = false;
    installing = false;
    installAttemptArmed = false;
    try {
      options.onInstallFailed?.(error);
    } catch (recoveryError) {
      log.error('[updater] install-failure recovery failed', recoveryError);
    }
  };

  // Once Electron has actually entered the quit lifecycle, the helper drain
  // owns shutdown. A late NSIS spawn error must not re-enable close-to-tray in
  // the middle of that drain.
  app.on('before-quit', () => {
    nativeQuitStarted = true;
    installAttemptArmed = false;
  });

  const install = async (version: string, automatic: boolean) => {
    if (
      installing ||
      nativeQuitStarted ||
      withdrawnVersions.has(version) ||
      downloadedVersion !== version
    )
      return;
    installing = true;
    automaticAttempt = automatic;
    try {
      // Persist and drain before NSIS can terminate Electron or macOS closes
      // windows. Only native install errors may recover the prepared app.
      await onBeforeInstall();
      if (downloadedVersion !== version)
        throw new Error('The downloaded update changed during preparation.');
      installAttemptArmed = true;
      autoUpdater.quitAndInstall(true, true);
    } catch (error) {
      log.error('[updater] native update install could not start', error);
      recoverInstallAttempt(error);
    }
  };
  const prompt = async (version: string) => {
    if (promptController || installing || nativeQuitStarted || withdrawnVersions.has(version))
      return;
    const controller = new AbortController();
    promptController = controller;
    try {
      const { response } = await showUpdateDialog({
        type: 'info',
        title: 'ProcureMate update ready',
        message: `ProcureMate ${version} is ready.`,
        detail:
          'The update has downloaded. ProcureMate will update and reopen automatically. If you choose Later, ProcureMate installs it overnight while this computer is not in use.',
        buttons: ['Update now and restart', 'Later'],
        defaultId: 0,
        cancelId: 1,
        signal: controller.signal,
      });
      if (response === 0 && !controller.signal.aborted) await install(version, false);
    } catch (error) {
      log.error('[updater] update prompt could not open', error);
    } finally {
      if (promptController === controller) promptController = null;
    }
  };
  autoUpdater.on('update-downloaded', (info) => {
    if (downloadedVersion === info.version) return;
    promptController?.abort();
    promptController = null;
    downloadedVersion = info.version;
    downloadedAtMs = now().getTime();
    void prompt(info.version);
  });
  autoUpdater.on('error', (error) => {
    log.error('[updater] update failed', error);
    if (installAttemptArmed) recoverInstallAttempt(error);
  });

  const checkWithDownload = async () => {
    const result = await autoUpdater.checkForUpdates();
    // Metadata and the automatic download are separate promises. Observing only
    // the metadata leaves interrupted downloads as unhandled rejections.
    void result?.downloadPromise?.catch((error: unknown) => {
      log.warn('[updater] download failed; the next check will retry', error);
    });
    return result;
  };
  const check = () => {
    void checkWithDownload().catch((error: unknown) => {
      log.warn('[updater] check failed', error);
    });
  };
  const eligibleForAutoInstall = () => {
    const current = now();
    const reason = autoInstallDeferralReason({
      downloadedAtMs,
      nowMs: current.getTime(),
      idleSeconds: idleSeconds(),
      localHour: current.getHours(),
      lastAutoAttemptMs,
      sessionEnding: options.isSessionEnding?.() ?? false,
      helperQuietSeconds: options.helperQuietSeconds
        ? options.helperQuietSeconds(current.getTime() - downloadedAtMs)
        : Infinity,
    });
    if (reason !== null) log.info(`[updater] automatic install deferred: ${reason}`);
    return reason === null;
  };
  let checkingAutomatically = false;
  const autoInstall = async () => {
    if (
      checkingAutomatically ||
      installing ||
      nativeQuitStarted ||
      !downloadedVersion ||
      withdrawnVersions.has(downloadedVersion)
    )
      return;
    const version = downloadedVersion;
    checkingAutomatically = true;
    try {
      if (!eligibleForAutoInstall()) return;
      const result = await checkWithDownload();
      // A newer download or a manual click may win while this request is in
      // flight. Never install that replacement without its own grace period.
      if (downloadedVersion !== version || installing || nativeQuitStarted) return;
      if (!result?.updateInfo) return;
      if (result.updateInfo.version !== version) {
        withdrawnVersions.add(version);
        autoUpdater.autoInstallOnAppQuit = false;
        promptController?.abort();
        log.warn(
          `[updater] downloaded update ${version} is no longer the published release; not installing it`,
        );
        return;
      }
      if (!eligibleForAutoInstall()) return;
      promptController?.abort();
      log.info('[updater] installing downloaded update automatically while idle');
      await install(version, true);
    } catch (error) {
      log.warn('[updater] automatic install check failed; the next tick will retry', error);
    } finally {
      checkingAutomatically = false;
    }
  };
  let checkingManually = false;
  manualCheck = async () => {
    if (checkingManually) return;
    checkingManually = true;
    try {
      if (downloadedVersion && !withdrawnVersions.has(downloadedVersion)) {
        await prompt(downloadedVersion);
        return;
      }
      const result = await checkWithDownload();
      if (!result) throw new Error('The update check returned no release information.');
      // A fast download may already have opened the install prompt.
      if (downloadedVersion && !withdrawnVersions.has(downloadedVersion)) return;
      const installed = app.getVersion();
      const published = result.updateInfo.version;
      await showUpdateDialog({
        type: 'info',
        message: result.isUpdateAvailable
          ? 'An update is downloading.'
          : installed === published
            ? 'ProcureMate is up to date.'
            : 'No newer update is available.',
        detail: `Installed: ${installed}. Latest published: ${published}.\n\n${
          result.isUpdateAvailable
            ? 'We will let you know when it is ready to install.'
            : 'The app checks automatically every four hours. This checks the app version; camera monitoring status is shown separately in the tray.'
        }`,
        buttons: ['OK'],
      });
    } finally {
      checkingManually = false;
    }
  };
  setTimeout(check, 5_000);
  setInterval(check, CHECK_INTERVAL_MS);
  setInterval(
    () => {
      void autoInstall();
    },
    10 * 60 * 1_000,
  );
  return 'started';
}
