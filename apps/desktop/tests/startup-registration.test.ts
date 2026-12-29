import { describe, expect, it } from 'vitest';
import {
  windowsStartupState,
  configureFirstLaunchStartup,
  deriveStartupPreferenceState,
  parseStartupMarker,
  setOpenAtLoginPreference,
  startupPreferenceForLocation,
  startupSettingsUrl,
  StartupPreferenceError,
  type StartupMarker,
  type StartupPreferenceAdapter,
  type StartupPreferenceState,
} from '../src/startup-registration';

interface HarnessOptions {
  enabledSetterState?: StartupPreferenceState;
  marker?: StartupMarker;
  markerFailure?: 'silent' | 'throw';
  silentSetterFailure?: boolean;
  state?: StartupPreferenceState;
}

describe('Windows startup identity', () => {
  const entry = {
    name: 'electron.app.ProcureMate',
    scope: 'user',
    // Real Electron returns only positional arguments, excluding --background.
    args: [],
    enabled: true,
  };
  it('keeps the existing startup registration when the notification AppUserModelID changes', () => {
    expect(windowsStartupState([entry])).toEqual({ enabled: true, status: 'enabled' });
    expect(windowsStartupState([{ ...entry, enabled: false }])).toEqual({
      enabled: false,
      status: 'disabled_by_os',
    });
    expect(windowsStartupState([])).toEqual({ enabled: false, status: 'disabled' });
  });
  it('does not claim another run value or a machine-wide startup owner', () => {
    expect(
      windowsStartupState([
        { ...entry, name: 'another-app' },
        { ...entry, scope: 'machine' },
      ]),
    ).toEqual({ enabled: false, status: 'disabled' });
  });
});

function createHarness(options: HarnessOptions = {}) {
  let marker: StartupMarker = options.marker ?? { kind: 'missing' };
  let state: StartupPreferenceState = options.state ?? { enabled: false, status: 'disabled' };
  const events: string[] = [];
  const adapter: StartupPreferenceAdapter = {
    currentExecutablePath: '/Applications/ProcureMate.app/Contents/MacOS/ProcureMate',
    readConfiguredMarker: () => {
      events.push(`marker:read:${marker.kind}`);
      return marker;
    },
    persistConfiguredMarker: (value) => {
      events.push(`marker:set:${value.enabled}:${value.executablePath}`);
      if (options.markerFailure === 'throw') throw new Error('disk full');
      if (options.markerFailure !== 'silent') marker = { kind: 'versioned', value };
    },
    clearConfiguredMarker: () => {
      events.push('marker:clear');
      marker = { kind: 'missing' };
    },
    getStartupState: () => {
      events.push(`state:get:${state.status}`);
      return state;
    },
    setOpenAtLogin: (enabled) => {
      events.push(`login:set:${enabled}`);
      if (!options.silentSetterFailure) {
        state = enabled
          ? (options.enabledSetterState ?? { enabled: true, status: 'enabled' })
          : { enabled: false, status: 'disabled' };
      }
    },
  };

  return {
    adapter,
    events,
    getMarker: () => marker,
    getState: () => state,
  };
}

const windowsContext = {
  isPackaged: true,
  platform: 'win32' as const,
  isInApplicationsFolder: () => false,
};

const installedMacContext = {
  isPackaged: true,
  platform: 'darwin' as const,
  isInApplicationsFolder: () => true,
};

describe('native startup state', () => {
  it('requires exact args and an enabled executable on Windows', () => {
    expect(
      deriveStartupPreferenceState('win32', {
        openAtLogin: true,
        executableWillLaunchAtLogin: true,
      }),
    ).toEqual({ enabled: true, status: 'enabled' });
    expect(
      deriveStartupPreferenceState('win32', {
        openAtLogin: true,
        executableWillLaunchAtLogin: false,
      }),
    ).toEqual({ enabled: false, status: 'disabled_by_os' });
    expect(
      deriveStartupPreferenceState('win32', {
        openAtLogin: false,
        executableWillLaunchAtLogin: true,
      }),
    ).toEqual({ enabled: false, status: 'misconfigured' });
  });

  it('registers the login item when macOS reports no registration at all', () => {
    const harness = createHarness({
      // Drive the real chain: what macOS reports -> what the app decides to do.
      state: deriveStartupPreferenceState('darwin', { openAtLogin: false, status: 'not-found' }),
      // Registering moves macOS from "not found" to "waiting for approval",
      // which is the state whose System Settings guidance is actually true.
      enabledSetterState: { enabled: false, status: 'needs_approval' },
    });

    expect(() => configureFirstLaunchStartup(installedMacContext, harness.adapter)).toThrow(
      StartupPreferenceError,
    );
    expect(harness.events).toContain('login:set:true');
  });

  it('requires enabled macOS service status and exposes approval states', () => {
    expect(
      deriveStartupPreferenceState('darwin', { openAtLogin: true, status: 'enabled' }),
    ).toEqual({ enabled: true, status: 'enabled' });
    expect(
      deriveStartupPreferenceState('darwin', {
        openAtLogin: true,
        status: 'requires-approval',
      }),
    ).toEqual({ enabled: false, status: 'needs_approval' });
    // `not-found` means macOS holds no registration at all. Registering is the
    // only thing that can leave that state, so presenting it as "approve it in
    // Login Items" sends the user to a pane with no ProcureMate row to allow.
    expect(
      deriveStartupPreferenceState('darwin', { openAtLogin: false, status: 'not-found' }),
    ).toEqual({ enabled: false, status: 'disabled' });
    expect(
      deriveStartupPreferenceState('darwin', { openAtLogin: true, status: 'not-found' }),
    ).toEqual({ enabled: false, status: 'disabled' });
    expect(
      deriveStartupPreferenceState('darwin', {
        openAtLogin: true,
        status: 'not-registered',
      }),
    ).toEqual({ enabled: false, status: 'disabled_by_os' });
  });

  it('recognizes v1 and versioned markers', () => {
    expect(parseStartupMarker(null)).toEqual({ kind: 'missing' });
    expect(parseStartupMarker('1')).toEqual({ kind: 'legacy' });
    expect(
      parseStartupMarker(
        JSON.stringify({ version: 2, enabled: false, executablePath: '/Applications/PM' }),
      ),
    ).toEqual({
      kind: 'versioned',
      value: { version: 2, enabled: false, executablePath: '/Applications/PM' },
    });
  });

  it('exposes actionable native settings routes and mounted-app state', () => {
    expect(startupSettingsUrl('win32')).toBe('ms-settings:startupapps');
    expect(startupSettingsUrl('darwin')).toContain('LoginItems-Settings');
    expect(startupSettingsUrl('linux')).toBeNull();
    expect(
      startupPreferenceForLocation(
        { ...installedMacContext, isInApplicationsFolder: () => false },
        { enabled: true, status: 'enabled' },
      ),
    ).toEqual({ enabled: false, status: 'unavailable_location' });
  });
});

describe('first-launch startup registration', () => {
  it('sets, verifies, then persists the default in that order', () => {
    const harness = createHarness();

    expect(configureFirstLaunchStartup(windowsContext, harness.adapter)).toBe('configured');
    expect(harness.getState()).toEqual({ enabled: true, status: 'enabled' });
    expect(harness.getMarker().kind).toBe('versioned');
    expect(harness.events).toEqual([
      'marker:read:missing',
      'state:get:disabled',
      'state:get:disabled',
      'login:set:true',
      'state:get:enabled',
      `marker:set:true:${harness.adapter.currentExecutablePath}`,
      'marker:read:versioned',
    ]);
  });

  it('does not persist a marker when Electron silently rejects the setter', () => {
    const harness = createHarness({ silentSetterFailure: true });

    expect(() => configureFirstLaunchStartup(windowsContext, harness.adapter)).toThrow(
      StartupPreferenceError,
    );
    expect(harness.getState()).toEqual({ enabled: false, status: 'disabled' });
    expect(harness.getMarker()).toEqual({ kind: 'missing' });
    expect(harness.events.some((event) => event.startsWith('marker:set'))).toBe(false);
  });

  it.each(['throw', 'silent'] as const)(
    'restores the prior state and remains unconfigured after a %s marker failure',
    (markerFailure) => {
      const harness = createHarness({ markerFailure });

      expect(() => configureFirstLaunchStartup(windowsContext, harness.adapter)).toThrow(
        StartupPreferenceError,
      );
      expect(harness.getState()).toEqual({ enabled: false, status: 'disabled' });
      expect(harness.getMarker()).toEqual({ kind: 'missing' });
      expect(harness.events).toContain('marker:clear');
      expect(harness.events).toContain('login:set:false');
    },
  );

  it('preserves an explicit later opt-out instead of applying the default again', () => {
    const harness = createHarness();
    configureFirstLaunchStartup(windowsContext, harness.adapter);
    expect(setOpenAtLoginPreference(windowsContext, harness.adapter, false)).toEqual({
      enabled: false,
      status: 'disabled',
    });
    const eventsBeforeRelaunch = harness.events.length;

    expect(configureFirstLaunchStartup(windowsContext, harness.adapter)).toBe('already_configured');
    expect(harness.getState()).toEqual({ enabled: false, status: 'disabled' });
    expect(harness.events.slice(eventsBeforeRelaunch)).toEqual([
      'marker:read:versioned',
      'state:get:disabled',
    ]);
  });

  it('refuses an explicit enable from a mounted DMG without touching state or marker', () => {
    const harness = createHarness();

    expect(() =>
      setOpenAtLoginPreference(
        { ...installedMacContext, isInApplicationsFolder: () => false },
        harness.adapter,
        true,
      ),
    ).toThrow(/Move ProcureMate to Applications/);
    expect(harness.events).toEqual([]);
    expect(harness.getMarker()).toEqual({ kind: 'missing' });
  });

  it('defers a mounted-DMG launch, then configures after relocation to Applications', () => {
    const harness = createHarness();
    let installed = false;
    const macContext = { ...installedMacContext, isInApplicationsFolder: () => installed };

    expect(configureFirstLaunchStartup(macContext, harness.adapter)).toBe(
      'deferred_until_installed',
    );
    expect(harness.events).toEqual([]);

    installed = true;
    expect(configureFirstLaunchStartup(macContext, harness.adapter)).toBe('configured');
    expect(harness.getState()).toEqual({ enabled: true, status: 'enabled' });
  });

  it.each(['disabled_by_os', 'needs_approval'] as const)(
    'does not write a configured marker when native state is %s',
    (status) => {
      const harness = createHarness({
        marker: { kind: 'legacy' },
        state: { enabled: false, status },
      });

      expect(configureFirstLaunchStartup(installedMacContext, harness.adapter)).toBe(status);
      expect(harness.getMarker()).toEqual({ kind: 'missing' });
      expect(harness.events).toContain('marker:clear');
      expect(harness.events).not.toContain('login:set:true');
    },
  );

  it('leaves a newly approval-gated registration available for the OS settings action', () => {
    const harness = createHarness({
      enabledSetterState: { enabled: false, status: 'needs_approval' },
    });

    expect(() => configureFirstLaunchStartup(installedMacContext, harness.adapter)).toThrow(
      /Login Items or Startup Apps/,
    );
    expect(harness.getState()).toEqual({ enabled: false, status: 'needs_approval' });
    expect(harness.getMarker()).toEqual({ kind: 'missing' });
    expect(harness.events).not.toContain('login:set:false');
  });

  it('re-registers an enabled v1 marker from the current installed executable', () => {
    const harness = createHarness({
      marker: { kind: 'legacy' },
      state: { enabled: true, status: 'enabled' },
    });

    expect(configureFirstLaunchStartup(installedMacContext, harness.adapter)).toBe('configured');
    expect(harness.events).toContain('login:set:true');
    expect(harness.getMarker()).toEqual({
      kind: 'versioned',
      value: {
        version: 2,
        enabled: true,
        executablePath: harness.adapter.currentExecutablePath,
      },
    });
  });

  it('migrates a disabled v1 marker without overriding the opt-out', () => {
    const harness = createHarness({ marker: { kind: 'legacy' } });

    expect(configureFirstLaunchStartup(installedMacContext, harness.adapter)).toBe(
      'already_configured',
    );
    expect(harness.events).not.toContain('login:set:true');
    expect(harness.getMarker()).toEqual({
      kind: 'versioned',
      value: {
        version: 2,
        enabled: false,
        executablePath: harness.adapter.currentExecutablePath,
      },
    });
  });

  it('repairs an enabled marker whose executable path predates relocation', () => {
    const harness = createHarness({
      marker: {
        kind: 'versioned',
        value: { version: 2, enabled: true, executablePath: '/Volumes/ProcureMate/ProcureMate' },
      },
      state: { enabled: true, status: 'enabled' },
    });

    expect(configureFirstLaunchStartup(installedMacContext, harness.adapter)).toBe('configured');
    expect(harness.events).toContain('login:set:true');
    expect(harness.getMarker()).toEqual({
      kind: 'versioned',
      value: {
        version: 2,
        enabled: true,
        executablePath: harness.adapter.currentExecutablePath,
      },
    });
  });

  it('reconciles a relocated disabled marker without overriding the opt-out', () => {
    const harness = createHarness({
      marker: {
        kind: 'versioned',
        value: { version: 2, enabled: true, executablePath: '/Volumes/ProcureMate/ProcureMate' },
      },
      state: { enabled: false, status: 'disabled' },
    });

    expect(configureFirstLaunchStartup(installedMacContext, harness.adapter)).toBe(
      'already_configured',
    );
    expect(harness.events).not.toContain('login:set:true');
    expect(harness.getMarker()).toEqual({
      kind: 'versioned',
      value: {
        version: 2,
        enabled: false,
        executablePath: harness.adapter.currentExecutablePath,
      },
    });
  });

  it('does nothing for an unpackaged development launch', () => {
    const harness = createHarness();
    expect(
      configureFirstLaunchStartup({ ...windowsContext, isPackaged: false }, harness.adapter),
    ).toBe('unpackaged');
    expect(harness.events).toEqual([]);
  });
});
