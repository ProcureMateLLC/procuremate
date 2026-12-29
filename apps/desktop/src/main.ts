import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  powerMonitor,
  powerSaveBlocker,
  session,
  shell,
} from 'electron';
import type { IpcMainInvokeEvent, MessageBoxOptions } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import log from 'electron-log';
import {
  finalizeLegacyHelperTakeover,
  prepareLegacyHelperTakeover,
  type LegacyTakeoverOutcome,
} from './legacy-helper';
import { resolveHelperLaunch } from './helper-path';
import { HelperSupervisor, stoppedHelperStatus } from './helper-supervisor';
import { MonitoringPowerHold } from './power-save-hold';
import { watchWindowVisibility, type WindowVisibility } from './window-visibility';
import type { HelperStopReason } from './helper-supervisor';
import { CameraEvidence, validEvidenceRequest } from './camera-evidence';
import { CameraLiveFrames, isCameraIdentifier, readLiveAccessResponse } from './camera-live-frames';
import {
  DEFAULT_AUTH_ORIGIN,
  DeepLinkCoordinator,
  classifyCameraSetupNavigation,
  findAppDeepLink,
  isAllowedPermissionRequest,
  isSafeExternalUrl,
  isTrustedCameraSetupNavigation,
  isTrustedIpcSender,
  isTrustedNavigation,
  isTrustedOAuthStart,
  resolveProductNavigation,
  secureWebPreferences,
} from './security';
import { hasTray, setupTray, statusDetail, statusLabel } from './tray';
import { checkForDesktopUpdates, setupUpdater } from './updater';
import { HelperQuietPeriod } from './auto-install-policy';
import { buildAppMenu } from './app-menu';
import { createDesktopNotifications } from './notifications';
import { DesktopOAuthSignIn } from './oauth-sign-in';
import {
  isRetryableNetworkFailure,
  loadUrlSafely,
  loadUrlWithFallbackSafely,
  runAsyncSafely,
} from './window-navigation';
import {
  armTerminationAfterNativeQuit,
  foregroundRelaunchArguments,
  isBackgroundStartupLaunch,
  QuitDrainCoordinator,
  SessionEndCoordinator,
  sessionEndStopReason,
  requestFinalExitForPlatform,
} from './lifecycle';
import { resolveDesktopUserDataPath } from './profile-path';
import { repairWindowsTaskbarShortcuts } from './taskbar-shortcuts';
import type { CameraHelperStatus } from './contracts';
import {
  configureFirstLaunchStartup as configureFirstLaunchStartupTransaction,
  deriveStartupPreferenceState,
  parseStartupMarker,
  setOpenAtLoginPreference,
  startupPreferenceForLocation,
  startupSettingsUrl,
  WINDOWS_STARTUP_NAME,
  windowsStartupState,
  type FirstLaunchStartupContext,
  type StartupPreferenceAdapter,
  type StartupPreferenceState,
  type VersionedStartupMarker,
} from './startup-registration';

// The public v1 app already stores browser state under @procuremate/desktop.
// Pin that exact path before logs, sessions, single-instance locking, or
// readiness so future package metadata cannot silently strand user sessions.
const desktopUserDataPath = resolveDesktopUserDataPath(app.getPath('appData'), app.isPackaged);
fs.mkdirSync(desktopUserDataPath, { recursive: true, mode: 0o700 });
app.setPath('userData', desktopUserDataPath);
app.setName('ProcureMate');
const APP_ID = 'com.procuremate.app';
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

const APP_ORIGIN = (process.env.PROCUREMATE_APP_URL ?? 'https://www.procuremateai.com').replace(
  /\/$/,
  '',
);
const AUTH_ORIGIN = (process.env.PROCUREMATE_AUTH_ORIGIN ?? DEFAULT_AUTH_ORIGIN).replace(/\/$/, '');
const ENTRY_URL = `${APP_ORIGIN}/dashboard`;
const CAMERA_SETUP_URL = `${APP_ORIGIN}/camera/connect`;
const BRIDGE_PORT = Number(process.env.PROCUREMATE_BRIDGE_PORT ?? '47615');
const LOCAL_CAMERA_SETUP_URL = `http://127.0.0.1:${BRIDGE_PORT}/setup`;
const PROTOCOL = 'procuremate';
const BRAND_DIRECTORY = app.isPackaged
  ? path.join(process.resourcesPath, 'brand')
  : path.resolve(__dirname, '../../../agent/installer/brand');
const APP_ICON =
  process.platform === 'win32'
    ? app.isPackaged
      ? path.join(BRAND_DIRECTORY, 'procuremate.ico')
      : path.resolve(BRAND_DIRECTORY, '../windows/procuremate.ico')
    : path.join(BRAND_DIRECTORY, 'pm-mark.png');
const STARTUP_MARKER_NAME = '.startup-configured';
const LOGIN_ITEM_ARGUMENTS = ['--background'] as const;
const INITIAL_DEEP_LINK = findAppDeepLink(process.argv, PROTOCOL);
const deepLinks = new DeepLinkCoordinator(APP_ORIGIN, PROTOCOL);
const oauthSignIn = new DesktopOAuthSignIn(APP_ORIGIN, AUTH_ORIGIN);

log.transports.file.resolvePathFn = () => path.join(app.getPath('logs'), 'procuremate.log');
log.transports.file.level = 'info';
log.transports.file.maxSize = 10 * 1024 * 1024;
log.transports.console.level = process.env.NODE_ENV === 'development' ? 'debug' : 'warn';

let mainWindow: BrowserWindow | null = null;
// Whether each product window is on screen, for pages that poll only while seen.
const windowVisibility = new WeakMap<BrowserWindow, WindowVisibility>();
let helper: HelperSupervisor | null = null;
// PM-619: an idle-sleeping computer stops every camera. Hold one blocker while
// monitoring runs; closing a laptop lid still sleeps the computer.
const monitoringPowerHold = new MonitoringPowerHold(powerSaveBlocker, (message) =>
  log.info(message),
);
const helperQuietPeriod = new HelperQuietPeriod();
const liveFrames = new CameraLiveFrames({
  getRuntime: () => helper?.liveFrameSource() ?? null,
  authorize: async (agentId, signal) => {
    const response = await session
      .fromPartition('persist:procuremate')
      .fetch(`${APP_ORIGIN}/api/ui/cameras/live-access?agentId=${encodeURIComponent(agentId)}`, {
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        signal,
      });
    return readLiveAccessResponse(response, signal);
  },
});
// Saved review pictures: the cloud grant and the Helper's event session never
// leave this process, and reads go only to the fixed loopback bridge.
const cameraEvidence = new CameraEvidence({
  getRuntime: () => helper?.evidenceSource() ?? null,
  authorize: async (agentId, requestId, signal) => {
    const response = await session
      .fromPartition('persist:procuremate')
      .fetch(`${APP_ORIGIN}/api/ui/cameras/evidence-session`, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        signal,
        headers: { 'content-type': 'application/json', origin: APP_ORIGIN },
        body: JSON.stringify({ agent_id: agentId, agent_request_id: requestId }),
      });
    return readLiveAccessResponse(response, signal);
  },
  read: (pathname, signal, body) =>
    fetch(`http://127.0.0.1:${BRIDGE_PORT}${pathname}`, {
      method: body ? 'POST' : 'GET',
      signal,
      redirect: 'error',
      cache: 'no-store',
      ...(body
        ? {
            headers: {
              'content-type': 'application/json',
              origin: `http://127.0.0.1:${BRIDGE_PORT}`,
            },
            body: JSON.stringify(body),
          }
        : {}),
    }),
});

/** Tells the page its camera views changed so it asks again. Reads never trigger it. */
function notifyCameraReset(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('camera:live-reset');
  }
}

/** Tells the product page its window went on or off screen (window-visibility.ts). */
function publishWindowVisibility(window: BrowserWindow, shown: boolean): void {
  try {
    if (window.isDestroyed()) return;
    if (isTrustedIpcSender(window.webContents.getURL(), APP_ORIGIN)) {
      window.webContents.send('window:visibility', shown);
    }
  } catch (error) {
    log.warn('[window] could not tell the page whether its window is on screen', error);
  }
}

function resetLiveFrames(): void {
  liveFrames.invalidate();
  notifyCameraReset();
}

/**
 * The picture gate opened or closed. A faulted Helper never changes live
 * frames, so this is the page's only cue that its pictures can load again.
 */
function resetCameraEvidence(): void {
  cameraEvidence.invalidate();
  notifyCameraReset();
}

/** Navigation, sign-in and power changes end both kinds of camera read. */
function resetCameraViews(): void {
  cameraEvidence.invalidate();
  resetLiveFrames();
}
let quitting = false;
let pendingStopReason: HelperStopReason = 'app_quit';
let shutdownPreparation: Promise<void> | null = null;
let rebuildTray: (() => void) | null = null;
let takeoverSettlement: Promise<void> | null = null;
let legacyFallback: Exclude<LegacyTakeoverOutcome, 'embedded_active' | 'embedded_degraded'> | null =
  null;
let migrationRetryQueued = false;
let initialWindowCreated = false;
let initialLaunchInBackground = false;
const desktopNotifications = createDesktopNotifications(
  APP_ORIGIN,
  () => mainWindow?.isFocused() ?? false,
  (href) => {
    loadProduct(href);
    showWindow();
  },
);

function requestFinalExit(): void {
  // Re-entering app.quit() after a prevented before-quit can wedge the native
  // macOS termination cycle after Electron has emitted `quit`. This callback
  // is reached only after the Helper and takeover drains settle. Arm a final
  // process stop at that event so menu, relaunch, updater, and signal quits are
  // all bounded without interrupting their native pre-quit work.
  armTerminationAfterNativeQuit(
    process.platform,
    (terminate) => app.once('quit', terminate),
    () => {
      process.kill(process.pid, 'SIGKILL');
    },
  );
  requestFinalExitForPlatform(
    process.platform,
    () => app.quit(),
    (exitCode) => app.exit(exitCode),
  );
}

const quitDrain = new QuitDrainCoordinator(requestFinalExit);
const sessionEnd = new SessionEndCoordinator({
  stopHelper: (reason) => helper?.stop(reason),
  startHelper: () => helper?.start(),
  flushSession: flushProductSession,
  isQuitting: () => quitting,
  drainState: () => quitDrain.getState(),
  setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimer: (timer) => clearTimeout(timer),
  log: (level, message, reason) => log[level](message, reason ? { reason } : undefined),
});

function attachSessionEndHandlers(window: BrowserWindow): void {
  window.on('query-session-end', (event) => {
    sessionEnd.begin(sessionEndStopReason(event.reasons), { armResume: true });
  });
  window.on('session-end', (event) => {
    quitting = true;
    pendingStopReason = sessionEndStopReason(event.reasons);
    sessionEnd.begin(pendingStopReason, { armResume: false });
    sessionEnd.ended();
  });
}

if (process.platform === 'win32') {
  app.on('browser-window-created', (_event, window) => attachSessionEndHandlers(window));
}

function requestSignalQuit(signal: NodeJS.Signals): void {
  log.info('[main] received shutdown signal', { signal });
  pendingStopReason = 'signal';
  sessionEnd.cancel();
  quitting = true;
  app.quit();
}

process.once('SIGTERM', () => requestSignalQuit('SIGTERM'));
process.once('SIGINT', () => requestSignalQuit('SIGINT'));

function currentHelperStatus(): CameraHelperStatus {
  const status = helper ? helper.getStatus() : stoppedHelperStatus();
  if (!legacyFallback) return status;
  if (legacyFallback === 'legacy_cleanup_required') {
    return {
      ...status,
      runtimeWarning:
        status.runtimeWarning ??
        'Built-in camera monitoring is running, but ProcureMate could not remove the older Camera Helper startup entry. Restart monitoring to retry cleanup.',
    };
  }
  if (legacyFallback === 'legacy_stop_required') {
    return {
      ...status,
      phase: 'degraded',
      runtimeWarning:
        'ProcureMate could not verify that the older Camera Helper stopped, so built-in monitoring stayed off. Quit the older Helper or restart this computer, then restart monitoring. Until that is resolved, do not rely on this computer for camera-private monitoring.',
    };
  }
  return {
    ...status,
    phase: 'degraded',
    runtimeWarning:
      'Built-in camera monitoring could not start. For privacy, ProcureMate did not restart the older external Camera Helper. No camera monitoring is running. Restart monitoring to retry. If this continues, contact ProcureMate support.',
  };
}

function restartCameraMonitoring(): Promise<CameraHelperStatus> {
  if (quitting || sessionEnd.isActive()) return Promise.resolve(currentHelperStatus());
  if (helper && legacyFallback !== 'legacy_cleanup_required') return helper.restart();
  const status = currentHelperStatus();
  if (!legacyFallback || migrationRetryQueued) return Promise.resolve(status);

  migrationRetryQueued = true;
  setImmediate(() => {
    try {
      // A start-at-login launch carries --background. Inheriting it here would
      // make the user's "Restart monitoring" quit the visible window and come
      // back invisible, into the tray.
      app.relaunch({ args: foregroundRelaunchArguments(process.argv) });
      pendingStopReason = 'restart';
      sessionEnd.cancel();
      quitting = true;
      app.quit();
    } catch (error) {
      migrationRetryQueued = false;
      log.error('[camera] could not relaunch for legacy migration retry', error);
    }
  });
  return Promise.resolve(status);
}

function showWindow(): void {
  if (quitting) return;
  if (!mainWindow || mainWindow.isDestroyed()) openInitialWindow();
  if (mainWindow?.isMinimized()) mainWindow.restore();
  mainWindow?.show();
  mainWindow?.focus();
}

function showCameraStatus(): void {
  showWindow();
  const status = currentHelperStatus();
  const options: MessageBoxOptions = {
    title: 'ProcureMate camera monitoring',
    icon: APP_ICON,
    message: statusLabel(status),
    detail: statusDetail(status),
    buttons: ['Camera setup', 'Close'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
  runAsyncSafely(
    async () => {
      const result =
        mainWindow && !mainWindow.isDestroyed()
          ? await dialog.showMessageBox(mainWindow, options)
          : await dialog.showMessageBox(options);
      if (result.response === 0) openCameraSetup();
    },
    (error: unknown) => log.warn('[camera] status dialog could not open', error),
  );
}

function loadProduct(url = ENTRY_URL): void {
  const destination = resolveProductNavigation(url, APP_ORIGIN);
  if (!destination) {
    if (isTrustedNavigation(url, APP_ORIGIN) || isSafeExternalUrl(url)) openExternalSafely(url);
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    openInitialWindow(destination);
    return;
  }
  loadUrlSafely(mainWindow, destination, (error: unknown) => {
    log.error('[window] product could not load', error);
  });
}

function loadOfflinePage(window: BrowserWindow, retryUrl: string, failure?: unknown): void {
  if (quitting || window.isDestroyed()) return;
  const offlinePage = path.join(__dirname, '..', 'static', 'offline.html');
  // Retry ordinary product reads, never replay an auth callback or an API URL.
  const automatic =
    isRetryableNetworkFailure(failure) &&
    resolveProductNavigation(retryUrl, APP_ORIGIN) === retryUrl &&
    !/^\/(?:api|auth)(?:\/|$)/.test(new URL(retryUrl).pathname);
  // Replacing the document preserves visibility. Repeated network failures
  // must not reveal a hidden window or steal focus from another application.
  void window
    .loadFile(offlinePage, { query: { retry: retryUrl, automatic: automatic ? '1' : '0' } })
    .catch((error: unknown) => {
      log.error('[window] offline page could not load', error);
    });
}

function showMessageBoxSafely(
  options: MessageBoxOptions,
  failureContext: string,
  owner: BrowserWindow | null = mainWindow,
): void {
  runAsyncSafely(
    () =>
      owner && !owner.isDestroyed()
        ? dialog.showMessageBox(owner, options)
        : dialog.showMessageBox(options),
    (error: unknown) => {
      log.error(failureContext, error);
    },
  );
}

function openExternalSafely(target: string, owner: BrowserWindow | null = mainWindow): void {
  if (isTrustedOAuthStart(target, AUTH_ORIGIN)) {
    openEmailSignIn();
    return;
  }
  const product = resolveProductNavigation(target, APP_ORIGIN);
  if (product) {
    loadProduct(product);
    showWindow();
    return;
  }
  runAsyncSafely(
    () => shell.openExternal(target),
    (error: unknown) => {
      log.error('[shell] external link could not open', error);
      const options = {
        type: 'warning' as const,
        title: 'Could not open link',
        message: 'ProcureMate could not open that link.',
        detail: 'Copy the link from the page and try it in your browser.',
        buttons: ['OK'],
        defaultId: 0,
        noLink: true,
      };
      showMessageBoxSafely(options, '[shell] external-link failure dialog could not open', owner);
    },
  );
}

function openEmailSignIn(): void {
  const login = new URL('/login', APP_ORIGIN);
  login.searchParams.set(
    'error',
    'Could not start social sign-in. Please try again or sign in with your email and password.',
  );
  const currentUrl = mainWindow?.webContents.getURL() ?? '';
  const inCameraSetup =
    currentUrl.startsWith(`${new URL(LOCAL_CAMERA_SETUP_URL).origin}/`) ||
    currentUrl.startsWith(CAMERA_SETUP_URL);
  login.searchParams.set('redirect', inCameraSetup ? '/camera/connect' : '/dashboard');
  loadProduct(login.href);
  showWindow();
}

function openOAuthSignIn(target: string): void {
  runAsyncSafely(
    async () => {
      const browserUrl = oauthSignIn.start(target);
      await shell.openExternal(browserUrl);
    },
    () => {
      oauthSignIn.cancel();
      log.warn('[auth] social sign-in could not open');
      openEmailSignIn();
    },
  );
}

function loadCameraSetupUrl(window: BrowserWindow, url: string): void {
  const showOfflineRecovery = (retryUrl: string, failure: unknown): void => {
    loadOfflinePage(window, retryUrl, failure);
  };
  if (url.startsWith('http://127.0.0.1:')) {
    loadUrlWithFallbackSafely(
      window,
      url,
      CAMERA_SETUP_URL,
      (stage: 'primary' | 'fallback', error: unknown) => {
        if (stage === 'primary') {
          log.warn('[camera] local setup unavailable; opening cloud recovery', error);
          return;
        }
        log.error('[camera] cloud setup recovery could not load', error);
        showOfflineRecovery(CAMERA_SETUP_URL, error);
      },
    );
    return;
  }
  loadUrlSafely(window, url, (error: unknown) => {
    log.error('[camera] setup navigation could not load', error);
    showOfflineRecovery(url, error);
  });
}

function openCameraSetup(startUrl = LOCAL_CAMERA_SETUP_URL): void {
  const trustedStart = isTrustedCameraSetupNavigation(startUrl, APP_ORIGIN, BRIDGE_PORT)
    ? startUrl
    : LOCAL_CAMERA_SETUP_URL;
  if (!mainWindow || mainWindow.isDestroyed()) {
    openInitialWindow(trustedStart);
    showWindow();
    return;
  }
  // Setup and local evidence use the existing application window. The preload
  // grants native IPC only to the product origin, never to these local pages.
  loadCameraSetupUrl(mainWindow, trustedStart);
  showWindow();
}

function openInitialWindow(destination = ENTRY_URL): void {
  const window = createWindow();
  mainWindow = window;
  const loadDestination = () => {
    if (window.isDestroyed() || mainWindow !== window) return;
    if (isTrustedNavigation(destination, APP_ORIGIN)) loadProduct(destination);
    else loadCameraSetupUrl(window, destination);
  };
  runAsyncSafely(
    async () => {
      await window.loadFile(path.join(__dirname, '..', 'static', 'loading.html'));
      if (window.isDestroyed() || mainWindow !== window) return;
      if (!deepLinks.flush(deliverDeepLink)) loadDestination();
    },
    (error: unknown) => {
      // A deep link may replace the loading screen before its load settles.
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ERR_ABORTED')
        return;
      log.warn('[window] opening screen could not load', error);
      loadDestination();
    },
  );
}

function createWindow(): BrowserWindow {
  const showWhenReady = initialWindowCreated || !initialLaunchInBackground;
  initialWindowCreated = true;
  const window = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: 'ProcureMate',
    titleBarStyle: 'default',
    autoHideMenuBar: false,
    backgroundColor: '#ffffff',
    icon: APP_ICON,
    show: false,
    webPreferences: {
      ...secureWebPreferences,
      preload: path.join(__dirname, 'preload.js'),
      // The shared notification feed must keep polling while monitoring runs in the tray.
      backgroundThrottling: false,
      additionalArguments: [
        `--procuremate-app-origin=${new URL(APP_ORIGIN).origin}`,
        `--procuremate-bridge-origin=${new URL(LOCAL_CAMERA_SETUP_URL).origin}`,
      ],
      partition: 'persist:procuremate',
      devTools: process.env.NODE_ENV === 'development',
    },
  });

  if (process.platform === 'win32') {
    window.setAppDetails({
      appId: APP_ID,
      appIconPath: APP_ICON,
      appIconIndex: 0,
      relaunchDisplayName: 'ProcureMate',
      relaunchCommand: app.isPackaged
        ? `"${process.execPath}"`
        : `"${process.execPath}" "${app.getAppPath()}"`,
    });
  }

  // Keep accelerators available without the Windows/Linux menu strip. Unlike
  // auto-hide, this does not reveal the menu when the user presses Alt.
  if (process.platform !== 'darwin') window.setMenuBarVisibility(false);
  window.on('page-title-updated', (event) => event.preventDefault());
  windowVisibility.set(
    window,
    watchWindowVisibility(window, (shown) => publishWindowVisibility(window, shown)),
  );

  window.once('ready-to-show', () => {
    if (showWhenReady) window.show();
  });
  window.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      if (hasTray()) window.hide();
      else window.minimize();
    }
  });
  window.on('closed', () => {
    resetCameraViews();
    mainWindow = null;
  });
  window.webContents.on('did-start-navigation', (_event, url, inPlace, isMainFrame) => {
    // App Router refreshes replace history state without changing the page.
    // Keep those pictures live; real navigation and reloads still revoke access.
    if (isMainFrame && (!inPlace || url !== window.webContents.getURL())) resetCameraViews();
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isTrustedOAuthStart(url, AUTH_ORIGIN)) {
      openOAuthSignIn(url);
      return { action: 'deny' };
    }

    const product = resolveProductNavigation(url, APP_ORIGIN);
    if (product) {
      loadProduct(product);
      return { action: 'deny' };
    }
    const action = classifyCameraSetupNavigation(url, APP_ORIGIN, AUTH_ORIGIN, BRIDGE_PORT);
    if (action === 'allow') openCameraSetup(url);
    else if (action === 'oauth') openOAuthSignIn(url);
    else if (action === 'external') openExternalSafely(url, window);
    return { action: 'deny' };
  });
  const authorizeNavigation = (event: { preventDefault(): void }, target: string) => {
    if (quitting) {
      event.preventDefault();
      return;
    }
    const product = resolveProductNavigation(target, APP_ORIGIN);
    if (product === target) return;
    event.preventDefault();
    if (product) {
      loadProduct(product);
      return;
    }
    if (isTrustedNavigation(target, APP_ORIGIN)) {
      openExternalSafely(target, window);
      return;
    }
    if (isTrustedCameraSetupNavigation(target, APP_ORIGIN, BRIDGE_PORT)) {
      openCameraSetup(target);
      return;
    }
    if (isTrustedOAuthStart(target, AUTH_ORIGIN)) {
      openOAuthSignIn(target);
      return;
    }
    if (isSafeExternalUrl(target)) openExternalSafely(target, window);
  };
  window.webContents.on('will-navigate', authorizeNavigation);
  window.webContents.on('will-redirect', authorizeNavigation);
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  window.webContents.on('render-process-gone', (_event, details) => {
    if (quitting || window.isDestroyed() || details.reason === 'clean-exit') return;
    log.error('[window] page renderer stopped; showing recovery', { reason: details.reason });
    desktopNotifications.clear();
    const failedUrl = window.webContents.getURL();
    loadOfflinePage(window, isTrustedNavigation(failedUrl, APP_ORIGIN) ? failedUrl : ENTRY_URL);
  });
  const resetNotificationsOnSignOut = (_event: unknown, url: string) => {
    if (
      !isTrustedNavigation(url, APP_ORIGIN) ||
      /^\/(?:login|signup|auth)(?:\/|$)/.test(new URL(url).pathname)
    ) {
      desktopNotifications.clear();
    }
  };
  window.webContents.on('did-navigate', resetNotificationsOnSignOut);
  window.webContents.on('did-navigate-in-page', resetNotificationsOnSignOut);
  // App Router/history transitions do not emit will-navigate. Apply the same
  // destination rule before leaving the user on a website route inside Desktop.
  window.webContents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (!isMainFrame || !isTrustedNavigation(url, APP_ORIGIN)) return;
    const product = resolveProductNavigation(url, APP_ORIGIN);
    if (product === url) return;
    if (product) loadProduct(product);
    else {
      openExternalSafely(url, window);
      loadProduct();
    }
  });
  window.webContents.on(
    'did-fail-load',
    (_event, errorCode, _errorDescription, validatedUrl, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 || validatedUrl.startsWith('file:')) return;
      // Local navigations are routed through loadCameraSetupUrl, which owns
      // cloud fallback. A competing offline load here would abort that recovery.
      if (
        isTrustedCameraSetupNavigation(validatedUrl, APP_ORIGIN, BRIDGE_PORT) &&
        !isTrustedNavigation(validatedUrl, APP_ORIGIN)
      )
        return;
      log.warn('[window] product unavailable; showing offline state', { errorCode });
      loadOfflinePage(
        window,
        isTrustedNavigation(validatedUrl, APP_ORIGIN) ? validatedUrl : ENTRY_URL,
        isTrustedNavigation(validatedUrl, APP_ORIGIN) ? errorCode : undefined,
      );
    },
  );
  return window;
}

function firstLaunchStartupContext(): FirstLaunchStartupContext {
  return {
    isPackaged: app.isPackaged,
    platform: process.platform,
    isInApplicationsFolder: () => app.isInApplicationsFolder(),
  };
}

function getNativeStartupPreference(): StartupPreferenceState {
  const settings =
    process.platform === 'win32'
      ? app.getLoginItemSettings({
          path: `"${process.execPath}"`,
          args: [...LOGIN_ITEM_ARGUMENTS],
        })
      : app.getLoginItemSettings();
  if (process.platform === 'win32') return windowsStartupState(settings.launchItems);
  return deriveStartupPreferenceState(process.platform, {
    openAtLogin: settings.openAtLogin,
    executableWillLaunchAtLogin: settings.executableWillLaunchAtLogin,
    status: settings.status,
  });
}

function getStartupPreference(): StartupPreferenceState {
  return startupPreferenceForLocation(firstLaunchStartupContext(), getNativeStartupPreference());
}

function getOpenAtLogin(): boolean {
  return getStartupPreference().enabled;
}

function startupMarkerPath(): string {
  return path.join(app.getPath('userData'), STARTUP_MARKER_NAME);
}

function readStartupMarker(marker: string) {
  return parseStartupMarker(fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : null);
}

function persistStartupMarker(markerPath: string, marker: VersionedStartupMarker): void {
  const temporaryMarker = `${markerPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporaryMarker, JSON.stringify(marker), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(temporaryMarker, markerPath);
  } finally {
    fs.rmSync(temporaryMarker, { force: true });
  }
}

function startupPreferenceAdapter(): StartupPreferenceAdapter {
  const marker = startupMarkerPath();
  return {
    currentExecutablePath: path.resolve(process.execPath),
    readConfiguredMarker: () => readStartupMarker(marker),
    persistConfiguredMarker: (value) => persistStartupMarker(marker, value),
    clearConfiguredMarker: () => fs.rmSync(marker, { force: true }),
    getStartupState: getNativeStartupPreference,
    setOpenAtLogin: (enabled) => {
      if (process.platform === 'win32') {
        app.setLoginItemSettings({
          name: WINDOWS_STARTUP_NAME,
          openAtLogin: enabled,
          path: process.execPath,
          args: [...LOGIN_ITEM_ARGUMENTS],
        });
      } else {
        app.setLoginItemSettings({ openAtLogin: enabled });
      }
    },
  };
}

function setOpenAtLogin(enabled: boolean): boolean {
  try {
    if (!app.isPackaged) return getOpenAtLogin();
    return setOpenAtLoginPreference(
      firstLaunchStartupContext(),
      startupPreferenceAdapter(),
      enabled,
    ).enabled;
  } catch (error) {
    log.warn('[startup] could not update start-at-login', { enabled, error });
    throw error;
  } finally {
    rebuildTray?.();
  }
}

function configureFirstLaunchStartup(): void {
  try {
    const result = configureFirstLaunchStartupTransaction(
      firstLaunchStartupContext(),
      startupPreferenceAdapter(),
    );
    if (result === 'deferred_until_installed') {
      log.warn('[startup] start-at-login deferred until ProcureMate is moved to Applications');
    } else if (result === 'needs_approval' || result === 'disabled_by_os') {
      log.warn('[startup] start-at-login requires an operating system settings change', {
        result,
      });
    }
  } catch (error) {
    // Startup convenience must never prevent the product window or embedded
    // monitoring runtime from opening. A later launch safely retries it.
    log.warn('[startup] could not configure start-at-login', error);
  }
}

async function openStartupSettings(): Promise<void> {
  const target = startupSettingsUrl(process.platform);
  if (!target) throw new Error('Startup settings are not available on this platform');
  await shell.openExternal(target);
}

function showStartupLocationHelp(): void {
  const options = {
    type: 'info' as const,
    title: 'Move ProcureMate to Applications',
    message: 'Move ProcureMate to Applications to finish setup.',
    detail:
      'Updates and start at login require ProcureMate to run from Applications. Close this copy, drag ProcureMate into the Applications folder, then reopen it there.',
    buttons: ['OK'],
    defaultId: 0,
    noLink: true,
  };
  showMessageBoxSafely(options, '[startup] installation-location dialog could not open');
}

function syncMonitoringPowerHold(): void {
  try {
    monitoringPowerHold.update(!quitting && helper?.keepsSystemAwake() === true);
  } catch (error) {
    log.warn('[camera] could not update the keep-awake hold', error);
  }
}

function publishHelperStatus(): void {
  syncMonitoringPowerHold();
  helperQuietPeriod.observe(helper ? currentHelperStatus() : null, performance.now());
  try {
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      isTrustedIpcSender(mainWindow.webContents.getURL(), APP_ORIGIN)
    ) {
      mainWindow.webContents.send('camera:update', currentHelperStatus());
    }
  } catch (error) {
    log.warn('[camera] could not publish runtime status to the product window', error);
  }
  try {
    rebuildTray?.();
  } catch (error) {
    log.warn('[camera] could not refresh tray status', error);
  }
}

function handleStartupFailure(error: unknown): void {
  log.error('[main] desktop initialization failed', error);
  quitting = true;
  try {
    dialog.showErrorBox(
      'ProcureMate could not start',
      'The desktop app could not finish starting. Close it and try again. If this continues, contact ProcureMate support.',
    );
  } catch (dialogError) {
    log.error('[main] startup-failure dialog could not open', dialogError);
  }
  try {
    app.quit();
  } catch (quitError) {
    log.error('[main] could not quit after initialization failure', quitError);
  }
}

function registerIpc(): void {
  const authorize = (event: IpcMainInvokeEvent) => {
    const senderUrl = event.senderFrame?.url;
    if (
      event.sender !== mainWindow?.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      !senderUrl ||
      !isTrustedIpcSender(senderUrl, APP_ORIGIN)
    ) {
      throw new Error('untrusted IPC sender');
    }
  };

  ipcMain.handle('app:version', (event) => {
    authorize(event);
    return app.getVersion();
  });
  ipcMain.handle('notifications:sync', (event, scope: unknown, items: unknown) => {
    authorize(event);
    desktopNotifications.update(scope, items);
  });
  ipcMain.handle('camera:status', (event) => {
    authorize(event);
    return currentHelperStatus();
  });
  ipcMain.handle('window:visibility', (event) => {
    authorize(event);
    const visibility = mainWindow ? windowVisibility.get(mainWindow) : undefined;
    return visibility?.shown() ?? true;
  });
  ipcMain.handle('camera:live-frame', (event, cameraId: unknown) => {
    authorize(event);
    if (!isCameraIdentifier(cameraId)) throw new TypeError('Invalid camera identity');
    return liveFrames.getFrame(cameraId);
  });
  ipcMain.handle(
    'camera:evidence',
    (event, agentId: unknown, requestId: unknown, index: unknown) => {
      authorize(event);
      if (!validEvidenceRequest(agentId, requestId, index))
        throw new TypeError('Invalid evidence request');
      return cameraEvidence.getPair(agentId as string, requestId as string, index as number);
    },
  );
  ipcMain.handle('camera:restart', (event) => {
    authorize(event);
    return restartCameraMonitoring();
  });
  ipcMain.handle('camera:switch-workspace', async (event) => {
    authorize(event);
    if (!helper) return stoppedHelperStatus();
    const options = {
      type: 'warning' as const,
      title: 'Switch camera workspace?',
      message: 'Switch camera monitoring to another workspace?',
      detail:
        'Monitoring will pause until an admin links this computer again. ProcureMate will refuse to switch while camera evidence is waiting to upload. Camera settings and camera logins stay on this computer.',
      buttons: ['Switch workspace', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
    const confirmation = mainWindow
      ? await dialog.showMessageBox(mainWindow, options)
      : await dialog.showMessageBox(options);
    if (confirmation.response !== 0) return helper.getStatus();
    return helper.switchWorkspace();
  });
  ipcMain.handle('camera:setup', (event) => {
    authorize(event);
    openCameraSetup();
  });
  ipcMain.handle('app:getOpenAtLogin', (event) => {
    authorize(event);
    return getOpenAtLogin();
  });
  ipcMain.handle('app:getStartupPreference', (event) => {
    authorize(event);
    return getStartupPreference();
  });
  ipcMain.handle('app:setOpenAtLogin', (event, enabled: unknown) => {
    authorize(event);
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
    return setOpenAtLogin(enabled);
  });
  ipcMain.handle('app:openStartupSettings', async (event) => {
    authorize(event);
    await openStartupSettings();
  });
  ipcMain.handle('shell:openExternal', async (event, target: unknown) => {
    authorize(event);
    if (typeof target !== 'string') throw new TypeError('unsupported external URL');
    if (isTrustedOAuthStart(target, AUTH_ORIGIN)) {
      openOAuthSignIn(target);
      return;
    }
    const product = resolveProductNavigation(target, APP_ORIGIN);
    if (product) {
      loadProduct(product);
      showWindow();
    } else if (isTrustedNavigation(target, APP_ORIGIN) || isSafeExternalUrl(target)) {
      await shell.openExternal(target);
    } else {
      throw new TypeError('unsupported external URL');
    }
  });
}

function configureSessionSecurity(): void {
  const productSession = session.fromPartition('persist:procuremate');
  productSession.cookies.on('changed', (_event, cookie) => {
    if (/^sb-.+-auth-token(?:\.\d+)?$/.test(cookie.name)) resetCameraViews();
  });
  productSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(
      isTrustedNavigation(webContents.getURL(), APP_ORIGIN) &&
        isAllowedPermissionRequest(permission, APP_ORIGIN, details),
    );
  });
  productSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    return (
      webContents !== null &&
      isTrustedNavigation(webContents.getURL(), APP_ORIGIN) &&
      isAllowedPermissionRequest(permission, APP_ORIGIN, {
        ...details,
        requestingUrl: details.requestingUrl ?? requestingOrigin,
      })
    );
  });
}

async function flushProductSession(): Promise<void> {
  // macOS exits immediately after the camera drain. Chromium normally batches
  // cookie writes for 30 seconds, so a recent sign-in can otherwise be lost.
  let timeout: NodeJS.Timeout | undefined;
  try {
    const productSession = session.fromPartition('persist:procuremate');
    productSession.flushStorageData();
    await Promise.race([
      productSession.cookies.flushStore(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('Session save timed out')), 3_000);
      }),
    ]);
  } catch (error) {
    log.warn('[session] could not finish saving browser state before quit', error);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function prepareForShutdown(reason: HelperStopReason): Promise<void> {
  shutdownPreparation ??= (async () => {
    // Save immediately, while the camera drain is pending, then once more
    // before handing control to the installer/native quit. A refresh can
    // finish while we are waiting for the runtime to stop.
    await Promise.allSettled([helper?.stop(reason), takeoverSettlement, flushProductSession()]);
    await flushProductSession();
  })();
  return shutdownPreparation;
}

function hideWindowsForShutdown(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.hide();
  }
}

function deliverDeepLink(destination: string): boolean {
  if (!mainWindow) return false;
  showWindow();
  loadProduct(destination);
  return true;
}

function handleDeepLink(target: string): void {
  // OAuth responses may only finish the in-memory attempt this app started.
  // Never feed them through ordinary product deep-link routing.
  try {
    const link = new URL(target);
    if (link.protocol === `${PROTOCOL}:` && link.hostname === 'auth') {
      const destination = oauthSignIn.complete(target);
      if (!destination) {
        log.warn('[auth] ignored an expired or mismatched OAuth callback');
        return;
      }
      loadProduct(destination);
      showWindow();
      return;
    }
  } catch {
    // The shared deep-link validator below rejects malformed URLs.
  }
  if (deepLinks.handle(target, deliverDeepLink) === 'invalid') {
    log.warn('[protocol] ignored malformed deep link');
  }
}

function registerProtocolClient(): void {
  const developmentEntry = process.defaultApp ? process.argv[1] : undefined;
  if (developmentEntry) {
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(developmentEntry)]);
    return;
  }
  app.setAsDefaultProtocolClient(PROTOCOL);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    showWindow();
    const deepLink = findAppDeepLink(argv, PROTOCOL);
    if (deepLink) handleDeepLink(deepLink);
  });
}

registerProtocolClient();
app.on('open-url', (event, url) => {
  event.preventDefault();
  handleDeepLink(url);
});
if (INITIAL_DEEP_LINK) handleDeepLink(INITIAL_DEEP_LINK);

runAsyncSafely(
  () =>
    app.whenReady().then(async () => {
      // Belt and braces. Measured on macOS with Electron 43, an instance that
      // loses the lock quits before `ready`, so this never fires today. It is
      // one line, it is Electron's documented pattern, and what it forecloses
      // is severe: the legacy takeover below stops processes by a name the
      // primary instance's own embedded runtime shares.
      if (!gotSingleInstanceLock) return;
      if (process.platform === 'win32' && app.isPackaged) {
        const repairs = repairWindowsTaskbarShortcuts(
          app.getPath('appData'),
          process.execPath,
          APP_ID,
          shell,
        );
        if (repairs.updated) log.info('[main] repaired legacy taskbar shortcuts', repairs);
        if (repairs.failed)
          log.warn('[main] could not inspect or repair a taskbar shortcut', repairs);
      }
      if (!app.isPackaged) app.dock?.setIcon(APP_ICON);
      Menu.setApplicationMenu(
        Menu.buildFromTemplate(
          buildAppMenu(process.platform, {
            open: showWindow,
            back: () => {
              const history = BrowserWindow.getFocusedWindow()?.webContents.navigationHistory;
              if (history?.canGoBack()) history.goBack();
            },
            forward: () => {
              const history = BrowserWindow.getFocusedWindow()?.webContents.navigationHistory;
              if (history?.canGoForward()) history.goForward();
            },
            dashboard: () => {
              showWindow();
              loadProduct(ENTRY_URL);
            },
            checkUpdates: () => {
              void checkForDesktopUpdates();
            },
            quit: () => {
              pendingStopReason = 'app_quit';
              sessionEnd.cancel();
              quitting = true;
              app.quit();
            },
          }),
        ),
      );
      configureSessionSecurity();
      initialLaunchInBackground = isBackgroundStartupLaunch(
        process.platform,
        process.argv,
        process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin,
      );
      configureFirstLaunchStartup();

      // Open the product window before the legacy-helper takeover. On Windows
      // that takeover runs three external commands with 10s timeouts plus a 30s
      // process probe, and waiting for them here left a first launch with no
      // window and no feedback for a minute. The privacy ordering below is unchanged:
      // the retired helper is still proven stopped before the embedded runtime
      // is spawned.
      registerIpc();
      openInitialWindow();

      const legacyTakeover = await prepareLegacyHelperTakeover();
      // A shutdown query can arrive while the takeover probes are pending.
      // Launch only after it is cancelled, and recheck deliberate quit afterward.
      if (!quitting) await sessionEnd.waitUntilResumed();
      if (quitting) return;
      let embeddedHelper: HelperSupervisor | null = null;
      if (legacyTakeover.processPresenceAfterStop !== 'absent') {
        legacyFallback = 'legacy_stop_required';
        log.error(
          '[camera] built-in monitoring blocked because the retired Helper process could not be proven stopped',
        );
      } else {
        embeddedHelper = new HelperSupervisor(
          resolveHelperLaunch({
            isPackaged: app.isPackaged,
            platform: process.platform,
            resourcesPath: process.resourcesPath,
            compiledDirectory: __dirname,
            explicitPath: process.env.PROCUREMATE_HELPER_PATH,
          }),
          BRIDGE_PORT,
        );
        helper = embeddedHelper;
        embeddedHelper.on('status', () => publishHelperStatus());
        embeddedHelper.on('live-reset', resetLiveFrames);
        embeddedHelper.on('evidence-reset', resetCameraEvidence);
        embeddedHelper.start();
        if (process.platform === 'darwin' || process.platform === 'linux') {
          powerMonitor.on('shutdown', () => {
            pendingStopReason = 'system_shutdown';
            sessionEnd.begin('system_shutdown', { armResume: false });
          });
        }
        powerMonitor.on('suspend', () => {
          resetCameraViews();
          log.info('[camera] system suspend');
          void helper
            ?.handlePowerEvent(true)
            .catch(() => log.warn('[camera] suspend notification failed'));
        });
        powerMonitor.on('resume', () => {
          resetCameraViews();
          log.info('[camera] system resume');
          void helper
            ?.handlePowerEvent(false)
            .catch(() => log.warn('[camera] resume notification failed'));
        });
      }
      publishHelperStatus();

      if (embeddedHelper) {
        const replacement = embeddedHelper;
        takeoverSettlement = finalizeLegacyHelperTakeover(legacyTakeover, {
          waitUntilHealthy: (timeoutMs) =>
            sessionEnd.waitForHelperHealth(() => replacement.waitUntilHealthy(timeoutMs)),
          stop: () => replacement.stop(),
        }).then(
          (outcome) => {
            if (outcome === 'no_runtime' && helper === replacement) {
              helper = null;
              legacyFallback = outcome;
            } else if (outcome === 'embedded_active' || outcome === 'embedded_degraded') {
              // The supervisor itself reports model provisioning (starting, or
              // degraded on a fault) and becomes healthy once both models load.
              legacyFallback = null;
            } else {
              legacyFallback = outcome;
            }
            publishHelperStatus();
          },
          async (error: unknown) => {
            log.error('[camera] legacy-helper migration failed unexpectedly', error);
            try {
              await replacement.stop();
            } catch (stopError) {
              log.error('[camera] failed replacement could not be stopped', stopError);
            }
            if (helper === replacement) {
              helper = null;
              legacyFallback = 'no_runtime';
            }
            publishHelperStatus();
          },
        );
      }

      rebuildTray = setupTray(APP_ICON, {
        openWindow: showWindow,
        showCameraStatus,
        checkUpdates: () => {
          void checkForDesktopUpdates();
        },
        status: currentHelperStatus,
        openCameraSetup: () => {
          openCameraSetup();
        },
        restartHelper: restartCameraMonitoring,
        onRestartFailure: (error: unknown) => {
          log.error('[camera] tray restart failed', error);
          showMessageBoxSafely(
            {
              type: 'warning',
              title: 'Camera monitoring could not restart',
              message: 'ProcureMate could not restart camera monitoring.',
              detail: 'Try again. If this continues, close and reopen ProcureMate.',
              buttons: ['OK'],
              defaultId: 0,
              noLink: true,
            },
            '[camera] restart-failure dialog could not open',
          );
        },
        getStartupPreference,
        setOpenAtLogin: (enabled) => {
          try {
            setOpenAtLogin(enabled);
          } catch (error) {
            log.warn('[startup] tray preference update failed', error);
          }
        },
        openStartupSettings: () => {
          void openStartupSettings().catch((error: unknown) => {
            log.warn('[startup] could not open operating system startup settings', error);
          });
        },
        showStartupLocationHelp,
        requestQuit: () => {
          pendingStopReason = 'app_quit';
          sessionEnd.cancel();
          quitting = true;
          app.quit();
        },
      });
      let updaterReleasedCloseGuard = false;
      let updateHelper: HelperSupervisor | null = null;
      setupUpdater(
        async () => {
          if (quitting) throw new Error('ProcureMate is already closing');
          updaterReleasedCloseGuard = true;
          updateHelper = helper;
          pendingStopReason = 'update';
          sessionEnd.cancel();
          quitting = true;
          hideWindowsForShutdown();
          await prepareForShutdown('update');
          if (quitDrain.getState() !== 'idle') throw new Error('ProcureMate is already closing');
        },
        {
          environment: firstLaunchStartupContext(),
          idleSeconds: () => powerMonitor.getSystemIdleTime(),
          isSessionEnding: () => quitting || sessionEnd.isActive(),
          helperQuietSeconds: (downloadAgeMs) =>
            helperQuietPeriod.observe(
              helper ? currentHelperStatus() : null,
              performance.now(),
              downloadAgeMs,
            ),
          window: () => mainWindow,
          icon: APP_ICON,
          onInstallLocationRequired: showStartupLocationHelp,
          onInstallFailed: () => {
            if (
              !updaterReleasedCloseGuard ||
              pendingStopReason !== 'update' ||
              quitDrain.getState() !== 'idle'
            )
              return;
            quitting = false;
            pendingStopReason = 'app_quit';
            updaterReleasedCloseGuard = false;
            shutdownPreparation = null;
            // Migration may have retired this runtime during preparation. Only
            // resume the supervisor that still owns monitoring for this app.
            if (!sessionEnd.isActive() && helper && helper === updateHelper) helper.start();
            updateHelper = null;
            showWindow();
            showMessageBoxSafely(
              {
                type: 'warning',
                title: 'ProcureMate updates',
                message: 'The update could not start.',
                detail: 'ProcureMate is still available. Try Check for updates again.',
                buttons: ['OK'],
              },
              '[updater] install-failure dialog could not open',
            );
          },
        },
      );

      app.on('activate', () => {
        if (!mainWindow) {
          openInitialWindow();
        }
        showWindow();
      });
    }),
  handleStartupFailure,
);

app.on('window-all-closed', () => {
  // Keep the tray and camera runtime available if the product window is destroyed.
  // Electron otherwise quits by default when its last window closes.
});

app.on('before-quit', (event) => {
  const runningHelper = helper;
  quitting = true;
  monitoringPowerHold.release();
  sessionEnd.cancel();
  quitDrain.handleBeforeQuit(
    event,
    app.isReady() ? () => prepareForShutdown(pendingStopReason) : null,
  );
  // The camera drain is bounded by a 55s grace plus a 5s forced close, and a
  // real shutdown on a developer machine has measured 18.5s. A window left on
  // screen through that reads as a frozen app whose controls do nothing, and
  // the natural response — Force Quit — kills Electron while the runtime keeps
  // its loopback port, so the next launch reports another runtime already
  // running. Take the app off screen as soon as the drain actually owns quit.
  if (runningHelper && quitDrain.getState() === 'draining') {
    hideWindowsForShutdown();
  }
});

process.on('uncaughtException', (error) => log.error('[main] uncaught exception', error));
process.on('unhandledRejection', (reason) => log.error('[main] unhandled rejection', reason));
