import type { StartupPreferenceState } from './startup-registration';

type HelperPhase = 'starting' | 'running' | 'degraded' | 'stopped';
type HelperRelinkReason = 'cloud_rejected' | 'workspace_switch';
export type { StartupPreferenceState } from './startup-registration';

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
    /** The camera refused its saved login; the helper stopped re-sending it (PM-573). */
    loginNeeded: boolean;
  }[];
  frames: RuntimeQueueHealth | null;
  events: RuntimeQueueHealth | null;
  resultCount: number;
  lastResultSeconds: number | null;
  p95ResultSeconds: number | null;
  maxResultSeconds: number | null;
  /**
   * Reaches the Helper is still recording, or whose trail it is still recording,
   * before they reach the clip queue; null from Helpers older than 0.3.20.
   */
  pipelineClips?: number | null;
  warning: 'login' | 'stalled' | 'overloaded' | 'delayed' | 'failed' | 'unavailable' | null;
}

export interface CameraHelperStatus {
  /** Linked Helper identity, lower-cased; null while unlinked. Not a paired secret. */
  agentId: string | null;
  phase: HelperPhase;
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
}

export type CameraLiveFrame =
  | { cameraId: string; state: 'live'; dataUrl: string; capturedAt: string }
  | { cameraId: string; state: 'starting' | 'offline' | 'unavailable' };

/** One saved before/after pair from this computer's Helper, as JPEG data URLs. */
export type CameraEvidencePair =
  | { state: 'ready'; pairs: number; before: string; after: string }
  | { state: 'missing' | 'unavailable' };

export interface DesktopApi {
  syncNotifications(
    scope: string,
    items: { id: string; title: string; href: string; readAt: string | null }[],
  ): Promise<void>;
  platform: NodeJS.Platform;
  getAppVersion(): Promise<string>;
  getCameraStatus(): Promise<CameraHelperStatus>;
  getCameraLiveFrame(cameraId: string): Promise<CameraLiveFrame>;
  getCameraEvidence(agentId: string, requestId: string, index: number): Promise<CameraEvidencePair>;
  onCameraLiveReset(callback: () => void): () => void;
  restartCameraHelper(): Promise<CameraHelperStatus>;
  switchCameraWorkspace(): Promise<CameraHelperStatus>;
  openCameraSetup(): Promise<void>;
  onCameraUpdate(callback: (status: CameraHelperStatus) => void): () => void;
  /** Whether the window is on screen: the current answer, then each change. */
  onWindowVisibility(callback: (shown: boolean) => void): () => void;
  openExternal(url: string): Promise<void>;
  getOpenAtLogin(): Promise<boolean>;
  setOpenAtLogin(enabled: boolean): Promise<boolean>;
  getStartupPreference(): Promise<StartupPreferenceState>;
  openStartupSettings(): Promise<void>;
}
