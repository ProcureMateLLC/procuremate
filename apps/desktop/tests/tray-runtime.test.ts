import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';
import type { CameraHelperStatus } from '../src/contracts';

const mocks = vi.hoisted(() => {
  const setContextMenu = vi.fn();
  const trayOn = vi.fn();
  const setToolTip = vi.fn();
  const Tray = vi.fn(function TrayMock() {
    return { on: trayOn, setContextMenu, setToolTip };
  });
  return {
    appOn: vi.fn(),
    buildFromTemplate: vi.fn((items: MenuItemConstructorOptions[]) => items),
    createFromPath: vi.fn(() => ({ resize: vi.fn(() => ({})) })),
    error: vi.fn(),
    setContextMenu,
    setToolTip,
    trayOn,
    Tray,
    warn: vi.fn(),
  };
});

vi.mock('electron', () => ({
  app: { on: mocks.appOn },
  Menu: { buildFromTemplate: mocks.buildFromTemplate },
  nativeImage: { createFromPath: mocks.createFromPath },
  Tray: mocks.Tray,
}));

vi.mock('electron-log', () => ({
  default: { error: mocks.error, warn: mocks.warn },
}));

import { setupTray } from '../src/tray';

function status(): CameraHelperStatus {
  return {
    phase: 'running',
    version: '1.4.0',
    paired: true,
    discoveredCameraCount: 0,
    configuredCameraCount: 1,
    monitoringFault: null,
    cloudError: null,
    storageWarning: null,
    authenticationRequired: null,
    relinkReason: null,
    pairingCodeExpired: false,
    droppedResultsTotal: 0,
    droppedResultsSinceReport: 0,
    runtimeWarning: null,
    agentId: null,
    restartCount: 0,
    updatedAt: '2026-08-28T12:00:00.000Z',
  };
}

function options(overrides: Record<string, unknown> = {}) {
  return {
    openWindow: vi.fn(),
    status,
    openCameraSetup: vi.fn(),
    showCameraStatus: vi.fn(),
    checkUpdates: vi.fn(),
    restartHelper: vi.fn(() => Promise.resolve()),
    onRestartFailure: vi.fn(),
    getStartupPreference: () => ({ enabled: true, status: 'enabled' as const }),
    setOpenAtLogin: vi.fn(),
    openStartupSettings: vi.fn(),
    showStartupLocationHelp: vi.fn(),
    requestQuit: vi.fn(),
    ...overrides,
  };
}

describe('desktop tray native failure containment', () => {
  it('routes the tray icon and Open ProcureMate through the same window opener', () => {
    const openWindow = vi.fn();
    setupTray('procuremate.ico', options({ openWindow }));
    const menuOpen = mocks.buildFromTemplate.mock.calls[0]?.[0].find(
      (entry) => entry.label === 'Open ProcureMate',
    );
    const iconClick = mocks.trayOn.mock.calls.find(
      ([event]) => event === 'click',
    )?.[1] as () => void;
    (menuOpen?.click as () => void)();
    iconClick();
    expect(openWindow).toHaveBeenCalledTimes(2);
  });
  it('opens the reason and next action from a camera warning', () => {
    const showCameraStatus = vi.fn();
    setupTray(
      'pm-mark.png',
      options({
        showCameraStatus,
        status: () => ({
          ...status(),
          phase: 'degraded',
          monitoringFault: 'Recognition models are unavailable.',
        }),
      }),
    );
    const item = mocks.buildFromTemplate.mock.calls[0]?.[0].find(
      (entry) => entry.label === 'Camera monitoring needs attention',
    );
    expect(item?.enabled).not.toBe(false);
    (item?.click as () => void)();
    expect(showCameraStatus).toHaveBeenCalledOnce();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.Tray.mockImplementation(function TrayMock() {
      return {
        on: mocks.trayOn,
        setContextMenu: mocks.setContextMenu,
        setToolTip: mocks.setToolTip,
      };
    });
  });

  it('keeps startup alive and renders safe controls when startup preference inspection throws', () => {
    const getStartupPreference = vi.fn(() => {
      throw new Error('Login Items unavailable');
    });

    const rebuild = setupTray(
      'C:\\ProcureMate\\resources\\brand\\pm-mark.png',
      options({ getStartupPreference }),
    );

    expect(rebuild).toBeTypeOf('function');
    expect(mocks.createFromPath).toHaveBeenCalledWith(
      'C:\\ProcureMate\\resources\\brand\\pm-mark.png',
    );
    expect(mocks.warn).toHaveBeenCalledWith(
      '[tray] full menu could not be refreshed; using safe controls',
      expect.any(Error),
    );
    expect(mocks.setContextMenu).toHaveBeenCalledOnce();
    const fallback = mocks.buildFromTemplate.mock.calls[0]?.[0] ?? [];
    expect(fallback.map((item) => item.label).filter(Boolean)).toEqual([
      'ProcureMate',
      '1 camera configured for monitoring',
      'Open ProcureMate',
      'Camera setup',
      'Check for updates…',
      'Restart camera monitoring',
      'Quit ProcureMate',
    ]);

    expect(() => rebuild()).not.toThrow();
  });

  it('returns a harmless rebuild when the native tray cannot be created', () => {
    mocks.Tray.mockImplementationOnce(() => {
      throw new Error('tray unavailable');
    });

    const rebuild = setupTray('C:\\ProcureMate\\resources\\brand\\pm-mark.png', options());

    expect(rebuild).toBeTypeOf('function');
    expect(() => rebuild()).not.toThrow();
    expect(mocks.error).toHaveBeenCalledWith(
      '[tray] could not create desktop tray',
      expect.any(Error),
    );
  });

  it('observes a rejected monitoring restart from the menu', async () => {
    const failure = new Error('restart refused');
    const onRestartFailure = vi.fn();
    setupTray(
      'C:\\ProcureMate\\resources\\brand\\pm-mark.png',
      options({ restartHelper: () => Promise.reject(failure), onRestartFailure }),
    );
    const fullMenu = mocks.buildFromTemplate.mock.calls[0]?.[0] ?? [];
    const restart = fullMenu.find((item) => item.label === 'Restart camera monitoring');

    expect(restart?.click).toBeTypeOf('function');
    (restart?.click as () => void)();
    await vi.waitFor(() => expect(onRestartFailure).toHaveBeenCalledWith(failure));
  });
});
