export type HelperRelinkReason = 'cloud_rejected' | 'workspace_switch';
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

export interface RuntimeQueueHealth {
  queued: number;
  retainedBytes: number;
  dropped: number;
  replaced: number;
  completed: number;
  failed: number;
  oldestSeconds: number | null;
  activeSeconds: number | null;
  lastDropSecondsAgo: number | null;
}

export interface CameraRuntimeDiagnostics {
  cameras: {
    cameraId: string;
    state: 'live' | 'starting' | 'stalled';
    frameAgeSeconds: number | null;
    decodedFrames: number;
    captureFailures: number;
    /** Absent from Desktop builds before 1.1.21 (PM-573). */
    loginNeeded?: boolean;
  }[];
  frames: RuntimeQueueHealth | null;
  events: RuntimeQueueHealth | null;
  resultCount: number;
  lastResultSeconds: number | null;
  p95ResultSeconds: number | null;
  maxResultSeconds: number | null;
  warning: 'login' | 'stalled' | 'overloaded' | 'delayed' | 'failed' | 'unavailable' | null;
}

export interface CameraHelperStatus {
  phase: 'starting' | 'running' | 'degraded' | 'stopped';
  version: string | null;
  paired: boolean;
  discoveredCameraCount: number;
  configuredCameraCount: number;
  monitoringFault: string | null;
  cloudError: string | null;
  storageWarning: string | null;
  authenticationRequired: string | null;
  relinkReason: HelperRelinkReason | null;
  pairingCodeExpired: boolean;
  droppedResultsTotal: number;
  droppedResultsSinceReport: number;
  runtimeWarning: string | null;
  restartCount: number;
  updatedAt: string;
  diagnostics?: CameraRuntimeDiagnostics | null;
  /**
   * This computer's runtime identity (`agents.id`), from Desktop builds in Release
   * B on. Absent on older builds, which then behave exactly as before.
   */
  agentId?: string | null;
}

/** Authorized local preview; older installers do not expose it. */
export type CameraLiveFrame =
  | { cameraId: string; state: 'live'; dataUrl: string; capturedAt: string }
  | { cameraId: string; state: 'starting' | 'offline' | 'unavailable' };

export type CameraEvidencePair =
  | { state: 'ready'; pairs: number; before: string; after: string }
  | { state: 'missing' | 'unavailable' };

export interface ElectronAPI {
  /** Saved review pictures over `camera:evidence`; absent before Desktop 1.1.62. */
  getCameraEvidence?: (
    agentId: string,
    requestId: string,
    index: number,
  ) => Promise<CameraEvidencePair>;
  getCameraLiveFrame?: (cameraId: string) => Promise<CameraLiveFrame>;
  onCameraLiveReset?: (callback: () => void) => () => void;
  syncNotifications?: (
    scope: string,
    items: { id: string; title: string; href: string; readAt: string | null }[],
  ) => Promise<void>;
  platform: NodeJS.Platform;
  getAppVersion: () => Promise<string>;
  getCameraStatus: () => Promise<CameraHelperStatus>;
  restartCameraHelper: () => Promise<CameraHelperStatus>;
  switchCameraWorkspace: () => Promise<CameraHelperStatus>;
  openCameraSetup: () => Promise<void>;
  onCameraUpdate: (callback: (data: CameraHelperStatus) => void) => () => void;
  /**
   * Whether the window is on screen, not minimized or hidden in the tray: the current
   * answer, then each change. Absent before Desktop 1.1.68 (`useDesktopWindowShown`).
   */
  onWindowVisibility?: (callback: (shown: boolean) => void) => () => void;
  openExternal: (url: string) => Promise<void>;
  getOpenAtLogin: () => Promise<boolean>;
  setOpenAtLogin: (enabled: boolean) => Promise<boolean>;
  /** Optional while older desktop releases remain compatible with the live web app. */
  getStartupPreference?: () => Promise<StartupPreferenceState>;
  openStartupSettings?: () => Promise<void>;
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
    procuremateDesktopSetup?: true;
    procuremateDesktopGoogleSignIn?: true;
    procuremateDesktopAppleSignIn?: true;
  }
}

export const isElectron = (): boolean => {
  return typeof window !== 'undefined' && typeof window.electronAPI !== 'undefined';
};

/**
 * True only in a Desktop window that can read saved review pictures itself.
 * A plain browser and an older Desktop answer false, and keep opening the
 * pictures on the facility computer.
 */
export const hasCameraEvidenceBridge = (): boolean => {
  return (
    typeof window !== 'undefined' && typeof window.electronAPI?.getCameraEvidence === 'function'
  );
};

/** The only public macOS desktop baseline was unsigned and cannot self-update. */
export const isLegacyUnsignedMacDesktop = (platform: NodeJS.Platform, version: string): boolean => {
  return platform === 'darwin' && /^1\.0\.0(?:[-+].*)?$/.test(version.trim());
};

/** True in either trusted preload, without granting setup pages native IPC. */
export const isDesktopCameraSetup = (): boolean => {
  return typeof window !== 'undefined' && (isElectron() || window.procuremateDesktopSetup === true);
};
