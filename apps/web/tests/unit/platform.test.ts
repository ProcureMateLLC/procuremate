import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hasCameraEvidenceBridge,
  isDesktopCameraSetup,
  isElectron,
  isLegacyUnsignedMacDesktop,
  type ElectronAPI,
} from '@/lib/platform';

/** Desktop 1.1.61's preload: everything the installed fleet has, no camera:evidence. */
function desktop1161(): ElectronAPI {
  return {
    platform: 'win32',
    getAppVersion: vi.fn(),
    getCameraStatus: vi.fn(),
    restartCameraHelper: vi.fn(),
    switchCameraWorkspace: vi.fn(),
    openCameraSetup: vi.fn(),
    onCameraUpdate: vi.fn(),
    openExternal: vi.fn(),
    getOpenAtLogin: vi.fn(),
    setOpenAtLogin: vi.fn(),
    getCameraLiveFrame: vi.fn(),
    onCameraLiveReset: vi.fn(),
    syncNotifications: vi.fn(),
  };
}

describe('lib/platform', () => {
  const originalUA = navigator.userAgent;
  const originalElectronAPI = window.electronAPI;
  const originalDesktopSetup = window.procuremateDesktopSetup;

  beforeEach(() => {
    // jsdom defaults to a desktop Chrome UA — explicitly leave it alone unless
    // a test overrides it.
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'userAgent', {
      value: originalUA,
      configurable: true,
    });
    if (originalElectronAPI === undefined) {
      delete (window as { electronAPI?: unknown }).electronAPI;
    } else {
      window.electronAPI = originalElectronAPI;
    }
    if (originalDesktopSetup === undefined) {
      delete (window as { procuremateDesktopSetup?: unknown }).procuremateDesktopSetup;
    } else {
      window.procuremateDesktopSetup = originalDesktopSetup;
    }
  });

  describe('isDesktopCameraSetup()', () => {
    it('recognizes the marker-only setup preload without claiming native IPC', () => {
      delete (window as { electronAPI?: unknown }).electronAPI;
      window.procuremateDesktopSetup = true;

      expect(isDesktopCameraSetup()).toBe(true);
      expect(isElectron()).toBe(false);
    });

    it('is false in an ordinary browser without either trusted preload', () => {
      delete (window as { electronAPI?: unknown }).electronAPI;
      delete (window as { procuremateDesktopSetup?: unknown }).procuremateDesktopSetup;

      expect(isDesktopCameraSetup()).toBe(false);
    });
  });

  describe('isLegacyUnsignedMacDesktop()', () => {
    it('selects only the public unsigned 1.0.0 Mac baseline', () => {
      expect(isLegacyUnsignedMacDesktop('darwin', '1.0.0')).toBe(true);
      expect(isLegacyUnsignedMacDesktop('darwin', '1.0.0+public')).toBe(true);
      expect(isLegacyUnsignedMacDesktop('darwin', '1.1.0')).toBe(false);
      expect(isLegacyUnsignedMacDesktop('win32', '1.0.0')).toBe(false);
    });
  });

  describe('isElectron()', () => {
    it('returns false when window.electronAPI is not present', () => {
      delete (window as { electronAPI?: unknown }).electronAPI;
      expect(isElectron()).toBe(false);
    });

    it('returns true when window.electronAPI is present', () => {
      window.electronAPI = {
        platform: 'darwin',
        getAppVersion: vi.fn(),
        getCameraStatus: vi.fn(),
        restartCameraHelper: vi.fn(),
        switchCameraWorkspace: vi.fn(),
        openCameraSetup: vi.fn(),
        onCameraUpdate: vi.fn(),
        openExternal: vi.fn(),
        getOpenAtLogin: vi.fn(),
        setOpenAtLogin: vi.fn(),
      };
      expect(isElectron()).toBe(true);
    });
  });

  describe('hasCameraEvidenceBridge()', () => {
    it('is false in a plain browser', () => {
      delete (window as { electronAPI?: unknown }).electronAPI;
      expect(hasCameraEvidenceBridge()).toBe(false);
    });

    it('is false in Desktop 1.1.61, which has no camera:evidence channel', () => {
      window.electronAPI = desktop1161();
      expect(isElectron()).toBe(true);
      expect(hasCameraEvidenceBridge()).toBe(false);
    });

    it('is true once Desktop exposes getCameraEvidence', () => {
      window.electronAPI = { ...desktop1161(), getCameraEvidence: vi.fn() };
      expect(hasCameraEvidenceBridge()).toBe(true);
    });
  });
});
