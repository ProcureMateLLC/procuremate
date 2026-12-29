/**
 * Pure mapper: the web camera hub (`CameraHubModel`, built by
 * `buildCameraHub`) → the handheld's `MobileCameraStatus` contract
 * (`packages/shared-types/src/mobile.ts`), sub-project E1.
 *
 * The phone derives nothing. State, the watch pill, coverage, every count and
 * the inference switch are copied from the hub untouched, and the runtime
 * line's words and tone come from the same `resolveHelperCopy` the web card
 * renders — with the same camera counts the web page hands that card. The
 * line is withheld (`helper: null`) for a session the web hides its runtime
 * card from (the Camera Helper rollout gate, PM-284), so the two surfaces
 * agree on whether a runtime is even a thing to talk about. What is
 * deliberately NOT copied: a camera's hardware identity, connection type,
 * next action and dismiss flag — and the hub carries no network address or
 * credential to begin with, so none can cross the wire.
 *
 * Dismissed cameras are left out exactly as the web list hides them: the hub
 * already keeps them in `dismissedCameras`, which this mapper never reads.
 */
import type { MobileCamera, MobileCameraStatus, MobileHelperLine } from '@procuremate/shared-types';
import {
  countConfiguredCameras,
  type CameraHubCamera,
  type CameraHubModel,
} from '@/lib/cameras/camera-hub';
import { resolveHelperCopy } from '@/lib/cameras/helper-copy';

export interface MobileCameraStatusOptions {
  /** Whether the web would show this session its runtime card (`cameraAccessForSession`). */
  helperSetupEnabled: boolean;
}

export function cameraToMobile(camera: CameraHubCamera): MobileCamera {
  return {
    id: camera.id,
    label: camera.label,
    roomId: camera.room?.id ?? null,
    roomName: camera.room?.name ?? null,
    state: camera.state,
    pill: { label: camera.pill.label, tone: camera.pill.tone },
    lastSeenAt: camera.lastSeenAt,
    latestEventAt: camera.latestInferenceAt,
    pendingReviewCount: camera.pendingReviewCount,
    unrecognizedCount: camera.unrecognizedCount,
    lastError: camera.lastError,
  };
}

export function helperToMobile(model: CameraHubModel): MobileHelperLine {
  const copy = resolveHelperCopy({
    helper: model.helper,
    helpers: model.helpers,
    multipleHelpersOnline: model.multipleHelpersOnline,
    configuredCameraCount: countConfiguredCameras(model.cameras),
    watchingCameraCount: model.coverage.watching,
  });
  return {
    state: model.helper.state,
    tone: copy.tone,
    label: copy.label,
    title: copy.title,
    description: copy.description,
    version: model.helper.version,
    lastSeenAt: model.helper.lastHeartbeatAt,
  };
}

export function cameraHubToMobile(
  model: CameraHubModel,
  generatedAt: string,
  { helperSetupEnabled }: MobileCameraStatusOptions,
): MobileCameraStatus {
  return {
    generatedAt,
    helper: helperSetupEnabled ? helperToMobile(model) : null,
    cameras: model.cameras.map(cameraToMobile),
    coverage: {
      watching: model.coverage.watching,
      attention: model.coverage.attention,
      total: model.coverage.total,
    },
    totalPendingReviews: model.totalPendingReviews,
    inferenceDisabled: model.inferenceDisabled,
  };
}
