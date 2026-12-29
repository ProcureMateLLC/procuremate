import { app, Menu, nativeImage, Tray } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import log from 'electron-log';
import type { CameraHelperStatus, StartupPreferenceState } from './contracts';
import { runAsyncSafely } from './window-navigation';

let tray: Tray | null = null;

export function hasTray(): boolean {
  return tray !== null;
}

export function statusLabel(status: CameraHelperStatus): string {
  if (status.phase === 'starting') return 'Starting camera monitoring…';
  if (status.phase === 'degraded') return 'Camera monitoring needs attention';
  if (status.phase === 'stopped') return 'Camera monitoring stopped';
  if (
    status.runtimeWarning ||
    status.monitoringFault ||
    status.storageWarning ||
    status.diagnostics?.warning ||
    status.droppedResultsSinceReport > 0
  ) {
    return 'Camera monitoring needs attention';
  }
  if (status.authenticationRequired || status.relinkReason || status.pairingCodeExpired) {
    return 'Camera monitoring needs to be linked';
  }
  if (!status.paired) return 'Ready to connect cameras';
  if (status.cloudError) return 'Camera monitoring is reconnecting';
  if (status.configuredCameraCount > 0) {
    const noun = status.configuredCameraCount === 1 ? 'camera' : 'cameras';
    return `${status.configuredCameraCount} ${noun} configured for monitoring`;
  }
  if (status.discoveredCameraCount > 0) {
    const noun = status.discoveredCameraCount === 1 ? 'camera' : 'cameras';
    return `${status.discoveredCameraCount} ${noun} found — finish Camera setup`;
  }
  return 'No cameras configured — open Camera setup';
}

export function statusDetail(status: CameraHelperStatus): string {
  const problems = [
    ...new Set(
      [
        status.runtimeWarning,
        status.monitoringFault,
        status.storageWarning,
        status.authenticationRequired,
        status.relinkReason || status.pairingCodeExpired
          ? 'Open Camera setup to link this computer again.'
          : null,
        status.cloudError,
        status.diagnostics?.warning
          ? 'Open Cameras to check video and product recognition. Some stock actions may need review.'
          : null,
        status.droppedResultsSinceReport > 0
          ? 'Some camera results could not be saved. Open Camera setup to check monitoring.'
          : null,
      ].filter((message): message is string => Boolean(message)),
    ),
  ];
  return problems.length > 0
    ? problems.join('\n\n')
    : 'Open Camera setup to check your cameras and finish any remaining setup.';
}

interface TrayOptions {
  checkUpdates: () => void;
  openWindow: () => void;
  status: () => CameraHelperStatus;
  openCameraSetup: () => void;
  showCameraStatus: () => void;
  restartHelper: () => Promise<unknown>;
  onRestartFailure: (error: unknown) => void;
  getStartupPreference: () => StartupPreferenceState;
  setOpenAtLogin: (enabled: boolean) => void;
  openStartupSettings: () => void;
  showStartupLocationHelp: () => void;
  requestQuit: () => void;
}

export interface StartupMenuPresentation {
  action: 'location' | 'settings' | 'toggle';
  checked: boolean;
  label: string;
}

export function startupMenuPresentation(state: StartupPreferenceState): StartupMenuPresentation {
  if (state.status === 'needs_approval') {
    return {
      action: 'settings',
      checked: false,
      label: 'Allow start at login in system settings…',
    };
  }
  if (state.status === 'disabled_by_os') {
    return {
      action: 'settings',
      checked: false,
      label: 'Start at login is disabled in system settings…',
    };
  }
  if (state.status === 'unavailable_location') {
    return {
      action: 'location',
      checked: false,
      label: 'Move ProcureMate to Applications to start at login…',
    };
  }
  if (state.status === 'misconfigured') {
    return { action: 'toggle', checked: false, label: 'Repair start at login' };
  }
  return { action: 'toggle', checked: state.enabled, label: 'Start at login' };
}

export function setupTray(iconPath: string, options: TrayOptions): () => void {
  try {
    const icon = nativeImage.createFromPath(iconPath).resize({ width: 18, height: 18 });
    tray = new Tray(icon);
    tray.setToolTip('ProcureMate');
  } catch (error) {
    // The product window and embedded camera runtime are useful without a
    // tray. A damaged icon or unavailable native tray must never abort startup.
    log.error('[tray] could not create desktop tray', error);
    tray = null;
    return () => undefined;
  }

  const coreItems = (): MenuItemConstructorOptions[] => [
    { label: 'ProcureMate', enabled: false },
    { label: statusLabel(options.status()), click: options.showCameraStatus },
    { type: 'separator' },
    {
      label: 'Open ProcureMate',
      click: options.openWindow,
    },
    { label: 'Camera setup', click: options.openCameraSetup },
    { label: 'Check for updates…', click: options.checkUpdates },
    {
      label: 'Restart camera monitoring',
      click: () => runAsyncSafely(options.restartHelper, options.onRestartFailure),
    },
  ];

  const setFallbackMenu = (): void => {
    try {
      tray?.setContextMenu(
        Menu.buildFromTemplate([
          ...coreItems(),
          { type: 'separator' },
          { label: 'Quit ProcureMate', click: options.requestQuit },
        ]),
      );
    } catch (error) {
      log.error('[tray] fallback menu could not be rendered', error);
    }
  };

  const rebuild = () => {
    try {
      const startup = startupMenuPresentation(options.getStartupPreference());
      const startupItem: MenuItemConstructorOptions =
        startup.action === 'settings'
          ? { label: startup.label, click: options.openStartupSettings }
          : startup.action === 'location'
            ? { label: startup.label, click: options.showStartupLocationHelp }
            : {
                label: startup.label,
                type: 'checkbox',
                checked: startup.checked,
                click: (item) => options.setOpenAtLogin(item.checked),
              };
      tray?.setContextMenu(
        Menu.buildFromTemplate([
          ...coreItems(),
          { type: 'separator' },
          startupItem,
          { type: 'separator' },
          { label: 'Quit ProcureMate', click: options.requestQuit },
        ]),
      );
    } catch (error) {
      log.warn('[tray] full menu could not be refreshed; using safe controls', error);
      setFallbackMenu();
    }
  };

  rebuild();
  try {
    tray.on('click', options.openWindow);
    app.on('browser-window-focus', rebuild);
  } catch (error) {
    log.warn('[tray] native tray event handlers could not be registered', error);
  }
  return rebuild;
}
