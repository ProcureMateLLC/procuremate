const STARTUP_MARKER_VERSION = 2 as const;
// Preserve the installed v1 startup value independently of the notification AppUserModelID.
export const WINDOWS_STARTUP_NAME = 'electron.app.ProcureMate';

export function windowsStartupState(
  launchItems: readonly { name: string; scope: string; enabled: boolean }[],
): StartupPreferenceState {
  const entry = launchItems.find(
    (item) => item.scope === 'user' && item.name === WINDOWS_STARTUP_NAME,
  );
  return deriveStartupPreferenceState('win32', {
    // Electron's launchItems.args omits switches such as --background. The setter
    // owns those arguments; native state proves our named entry exists and is enabled.
    openAtLogin: entry !== undefined,
    executableWillLaunchAtLogin: entry?.enabled === true,
  });
}

export type StartupPreferenceStatus =
  | 'disabled'
  | 'disabled_by_os'
  | 'enabled'
  | 'misconfigured'
  | 'needs_approval'
  | 'unavailable_location';

export interface StartupPreferenceState {
  enabled: boolean;
  status: StartupPreferenceStatus;
}

export interface NativeLoginItemState {
  openAtLogin: boolean;
  executableWillLaunchAtLogin?: boolean;
  status?: 'enabled' | 'not-found' | 'not-registered' | 'requires-approval';
}

export interface VersionedStartupMarker {
  version: typeof STARTUP_MARKER_VERSION;
  enabled: boolean;
  executablePath: string;
}

export type StartupMarker =
  { kind: 'legacy' } | { kind: 'missing' } | { kind: 'versioned'; value: VersionedStartupMarker };

export interface StartupPreferenceAdapter {
  readConfiguredMarker: () => StartupMarker;
  persistConfiguredMarker: (marker: VersionedStartupMarker) => void;
  clearConfiguredMarker: () => void;
  getStartupState: () => StartupPreferenceState;
  setOpenAtLogin: (enabled: boolean) => void;
  currentExecutablePath: string;
}

export interface FirstLaunchStartupContext {
  isPackaged: boolean;
  platform: NodeJS.Platform;
  isInApplicationsFolder: () => boolean;
}

export type StartupRegistrationResult =
  | 'already_configured'
  | 'configured'
  | 'deferred_until_installed'
  | 'disabled_by_os'
  | 'needs_approval'
  | 'unpackaged';

export class StartupPreferenceError extends Error {
  readonly rollbackError: unknown;
  readonly markerCleanupError: unknown;

  constructor(
    message: string,
    cause: unknown,
    rollbackError: unknown = null,
    markerCleanupError: unknown = null,
  ) {
    super(message, { cause });
    this.name = 'StartupPreferenceError';
    this.rollbackError = rollbackError;
    this.markerCleanupError = markerCleanupError;
  }
}

export function parseStartupMarker(raw: string | null): StartupMarker {
  if (raw === null) return { kind: 'missing' };
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value === 'object' &&
      value !== null &&
      'version' in value &&
      value.version === STARTUP_MARKER_VERSION &&
      'enabled' in value &&
      typeof value.enabled === 'boolean' &&
      'executablePath' in value &&
      typeof value.executablePath === 'string' &&
      value.executablePath.length > 0
    ) {
      return {
        kind: 'versioned',
        value: {
          version: STARTUP_MARKER_VERSION,
          enabled: value.enabled,
          executablePath: value.executablePath,
        },
      };
    }
  } catch {
    // v1 used the literal `1`; malformed historical content is handled by the
    // same conservative migration path.
  }
  return { kind: 'legacy' };
}

export function deriveStartupPreferenceState(
  platform: NodeJS.Platform,
  nativeState: NativeLoginItemState,
): StartupPreferenceState {
  if (platform === 'win32') {
    if (nativeState.openAtLogin && nativeState.executableWillLaunchAtLogin === true) {
      return { enabled: true, status: 'enabled' };
    }
    if (nativeState.openAtLogin) return { enabled: false, status: 'disabled_by_os' };
    if (nativeState.executableWillLaunchAtLogin === true) {
      return { enabled: false, status: 'misconfigured' };
    }
    return { enabled: false, status: 'disabled' };
  }

  if (platform === 'darwin') {
    // `not-found` means macOS holds no registration for this app at all.
    // Registering is the only operation that leaves that state, so treating it
    // as "the user must approve us" is a dead end: every surface then offers a
    // link to Login Items, where there is no ProcureMate row to allow. Report
    // it as simply off so first launch registers, after which macOS reports
    // `requires-approval` and the System Settings guidance below becomes true.
    if (nativeState.status === 'not-found') return { enabled: false, status: 'disabled' };
    if (nativeState.status === 'requires-approval') {
      return { enabled: false, status: 'needs_approval' };
    }
    if (nativeState.openAtLogin && nativeState.status === 'enabled') {
      return { enabled: true, status: 'enabled' };
    }
    if (nativeState.openAtLogin || nativeState.status === 'enabled') {
      return { enabled: false, status: 'disabled_by_os' };
    }
    return { enabled: false, status: 'disabled' };
  }

  return nativeState.openAtLogin
    ? { enabled: true, status: 'enabled' }
    : { enabled: false, status: 'disabled' };
}

export function startupPreferenceForLocation(
  context: FirstLaunchStartupContext,
  nativeState: StartupPreferenceState,
): StartupPreferenceState {
  if (context.isPackaged && context.platform === 'darwin' && !context.isInApplicationsFolder()) {
    return { enabled: false, status: 'unavailable_location' };
  }
  return nativeState;
}

export function startupSettingsUrl(platform: NodeJS.Platform): string | null {
  if (platform === 'win32') return 'ms-settings:startupapps';
  if (platform === 'darwin') {
    return 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension';
  }
  return null;
}

function markerFor(adapter: StartupPreferenceAdapter, enabled: boolean): VersionedStartupMarker {
  return {
    version: STARTUP_MARKER_VERSION,
    enabled,
    executablePath: adapter.currentExecutablePath,
  };
}

function markerMatches(actual: StartupMarker, expected: VersionedStartupMarker): boolean {
  return (
    actual.kind === 'versioned' &&
    actual.value.version === expected.version &&
    actual.value.enabled === expected.enabled &&
    actual.value.executablePath === expected.executablePath
  );
}

function isBlocked(
  state: StartupPreferenceState,
): state is StartupPreferenceState & { status: 'disabled_by_os' | 'needs_approval' } {
  return state.status === 'disabled_by_os' || state.status === 'needs_approval';
}

function isVerified(state: StartupPreferenceState, enabled: boolean): boolean {
  return enabled ? state.enabled && state.status === 'enabled' : state.status === 'disabled';
}

function restoreOpenAtLogin(
  adapter: StartupPreferenceAdapter,
  previousState: StartupPreferenceState,
): unknown {
  try {
    adapter.setOpenAtLogin(previousState.enabled);
    if (!isVerified(adapter.getStartupState(), previousState.enabled)) {
      throw new Error('Electron did not restore the previous start-at-login state');
    }
    return null;
  } catch (error) {
    return error;
  }
}

function persistVerifiedMarker(
  adapter: StartupPreferenceAdapter,
  marker: VersionedStartupMarker,
): void {
  adapter.persistConfiguredMarker(marker);
  if (!markerMatches(adapter.readConfiguredMarker(), marker)) {
    throw new Error('The start-at-login marker was not visible after persistence');
  }
}

/**
 * Apply an explicit login-item preference. Native state is verified before a
 * marker is written; marker failure restores the prior login-item state.
 */
export function setOpenAtLoginPreference(
  context: FirstLaunchStartupContext,
  adapter: StartupPreferenceAdapter,
  enabled: boolean,
): StartupPreferenceState {
  if (
    enabled &&
    context.isPackaged &&
    context.platform === 'darwin' &&
    !context.isInApplicationsFolder()
  ) {
    throw new StartupPreferenceError(
      'Move ProcureMate to Applications, reopen it there, then turn on start at login.',
      null,
    );
  }

  const previousState = adapter.getStartupState();
  if (enabled && isBlocked(previousState)) {
    adapter.clearConfiguredMarker();
    throw new StartupPreferenceError(
      'Allow ProcureMate in your operating system Login Items or Startup Apps settings.',
      null,
    );
  }

  adapter.setOpenAtLogin(enabled);
  const actualState = adapter.getStartupState();
  if (!isVerified(actualState, enabled)) {
    if (isBlocked(actualState)) {
      adapter.clearConfiguredMarker();
      throw new StartupPreferenceError(
        'Allow ProcureMate in your operating system Login Items or Startup Apps settings.',
        null,
      );
    }
    const rollbackError =
      actualState.enabled === previousState.enabled && actualState.status === previousState.status
        ? null
        : restoreOpenAtLogin(adapter, previousState);
    throw new StartupPreferenceError(
      'Electron did not apply the requested start-at-login state',
      null,
      rollbackError,
    );
  }

  const nextMarker = markerFor(adapter, enabled);
  try {
    persistVerifiedMarker(adapter, nextMarker);
  } catch (error) {
    let markerCleanupError: unknown = null;
    try {
      adapter.clearConfiguredMarker();
      if (adapter.readConfiguredMarker().kind !== 'missing') {
        throw new Error('The incomplete start-at-login marker could not be removed');
      }
    } catch (cleanupError) {
      markerCleanupError = cleanupError;
    }

    const rollbackError = restoreOpenAtLogin(adapter, previousState);
    throw new StartupPreferenceError(
      'Could not persist the start-at-login preference',
      error,
      rollbackError,
      markerCleanupError,
    );
  }

  return actualState;
}

/** Apply the default once, repair legacy paths, and preserve observed opt-outs. */
export function configureFirstLaunchStartup(
  context: FirstLaunchStartupContext,
  adapter: StartupPreferenceAdapter,
): StartupRegistrationResult {
  if (!context.isPackaged) return 'unpackaged';
  if (context.platform === 'darwin' && !context.isInApplicationsFolder()) {
    return 'deferred_until_installed';
  }

  const marker = adapter.readConfiguredMarker();
  const currentState = adapter.getStartupState();
  if (isBlocked(currentState)) {
    if (marker.kind !== 'missing') adapter.clearConfiguredMarker();
    return currentState.status;
  }

  if (marker.kind === 'versioned') {
    const markerIsCurrent = marker.value.executablePath === adapter.currentExecutablePath;
    if (
      markerIsCurrent &&
      marker.value.enabled === currentState.enabled &&
      currentState.status !== 'misconfigured'
    ) {
      return 'already_configured';
    }

    if (currentState.status === 'disabled') {
      // The native setting is authoritative here: this is how an intentional
      // opt-out survives relocation and upgrades.
      persistVerifiedMarker(adapter, markerFor(adapter, false));
      return 'already_configured';
    }

    if (currentState.status === 'enabled') {
      setOpenAtLoginPreference(context, adapter, true);
      return 'configured';
    }

    setOpenAtLoginPreference(context, adapter, marker.value.enabled);
    return 'configured';
  }

  if (marker.kind === 'legacy') {
    if (currentState.status === 'disabled') {
      persistVerifiedMarker(adapter, markerFor(adapter, false));
      return 'already_configured';
    }
    setOpenAtLoginPreference(context, adapter, true);
    return 'configured';
  }

  setOpenAtLoginPreference(context, adapter, true);
  return 'configured';
}
