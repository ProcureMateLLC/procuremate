'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { CameraLiveView } from '@/components/camera/camera-live-view';
import { CameraLiveActivityProvider } from '@/components/camera/camera-live-activity';
import { homeCameraLayout, homeCameraViews } from '@/lib/cameras/home-camera-grid';
import {
  CLIP_NOTICE_ACTION_LABEL,
  countConfiguredCameras,
  isWatching,
  withCameraMonitoringStatus,
  type CameraHubModel,
} from '@/lib/cameras/camera-hub';
import type { CameraHelperStatus } from '@/lib/platform';
import { CameraStatusList } from './camera-status-list';
import { CameraWorkspace } from './camera-workspace';
import { DesktopRuntimeStatus } from './desktop-runtime-status';
import { HelperStatusCard } from './helper-status-card';
import { SetupJourneyCard } from './setup-journey-card';
import { WatchPanel } from './watch-panel';

export function CameraMonitoringHub({
  organizationId,
  hub: cloudHub,
  canManage,
  helperSetupEnabled,
  monitoringBlocked,
  presentation = 'full',
  organizationName,
  countsUpdateAutomatically = false,
  countedRoomIds,
}: {
  organizationId: string;
  /** The signed-in workspace, named on the Desktop card's link and switch copy. */
  organizationName?: string;
  hub: CameraHubModel;
  canManage: boolean;
  helperSetupEnabled: boolean;
  monitoringBlocked: boolean;
  presentation?: 'full' | 'home' | 'settings';
  /** Autonomous mode is on (PM-497): clear changes skip review. */
  countsUpdateAutomatically?: boolean;
  /** Rooms whose starting stock was confirmed, for setup's last step. */
  countedRoomIds?: readonly string[] | null;
}) {
  const troubleshooting = useRef<HTMLDetailsElement>(null);
  const [runtime, setRuntime] = useState<CameraHelperStatus | null>(null);
  const hub = withCameraMonitoringStatus(
    cloudHub,
    runtime?.diagnostics?.cameras ?? [],
    monitoringBlocked,
  );

  const viewableCameras = homeCameraViews(hub.cameras);
  // Active cameras held for their clip OK: Desktop configures none of them.
  const consentHeldCameras = hub.cameras.filter((camera) => camera.condition === 'clip_consent');

  const watching = hub.cameras.filter(isWatching).length;
  const paused = hub.cameras.filter((camera) => camera.state === 'paused').length;
  const other = hub.cameras.length - watching - paused;
  const needsComputerHelp =
    runtime &&
    (runtime.phase !== 'running' ||
      Boolean(runtime.monitoringFault) ||
      Boolean(runtime.cloudError) ||
      Boolean(runtime.authenticationRequired) ||
      Boolean(runtime.relinkReason) ||
      Boolean(runtime.storageWarning));
  const monitoringTools = (
    <>
      <DesktopRuntimeStatus
        compact={presentation === 'home'}
        canManage={canManage}
        monitoringBlocked={monitoringBlocked}
        cameraNames={Object.fromEntries(hub.cameras.map((camera) => [camera.id, camera.label]))}
        onStatusChange={setRuntime}
        workspaceName={organizationName}
        workspaceAgentIds={cloudHub.workspaceAgentIds}
        helperSetupEnabled={helperSetupEnabled}
        consentHeldCount={consentHeldCameras.length}
      />
      {presentation !== 'home' && !monitoringBlocked ? (
        <div className={`cam-overview-grid ${helperSetupEnabled ? '' : 'is-single'}`}>
          <WatchPanel
            hub={hub}
            canManage={canManage}
            helperSetupEnabled={helperSetupEnabled}
            countsUpdateAutomatically={countsUpdateAutomatically}
          />
          {helperSetupEnabled ? (
            <HelperStatusCard
              helper={hub.helper}
              helpers={hub.helpers}
              multipleHelpersOnline={hub.multipleHelpersOnline}
              canManage={canManage}
              configuredCameraCount={countConfiguredCameras(hub.cameras)}
              watchingCameraCount={hub.coverage.watching}
              thisComputerAgentId={runtime?.agentId ?? null}
            />
          ) : null}
        </div>
      ) : null}
      {presentation !== 'home' &&
      !monitoringBlocked &&
      helperSetupEnabled &&
      hub.helper.state === 'online' ? (
        <SetupJourneyCard hub={hub} countedRoomIds={countedRoomIds} />
      ) : null}
    </>
  );

  return (
    <>
      {presentation !== 'settings' && !monitoringBlocked && viewableCameras.length > 0 ? (
        <CameraLiveActivityProvider
          organizationId={organizationId}
          cameraIds={viewableCameras.map((camera) => camera.id)}
          runtime={runtime}
        >
          <section
            className="cam-live-gallery"
            aria-label={presentation === 'home' ? 'Room camera views' : undefined}
            aria-labelledby={presentation === 'home' ? undefined : 'camera-live-title'}
          >
            {presentation !== 'home' ? (
              <div className="cam-section-heading">
                <div>
                  <h2 id="camera-live-title" className="cam-section-title">
                    Camera views
                  </h2>
                  <p className="cam-section-copy">
                    See your shelves from the computer connected to these cameras.
                  </p>
                </div>
              </div>
            ) : null}
            <div
              className="cam-live-grid"
              // The dashboard page widens Home's camera row from the same rule (PM-643).
              data-home-layout={
                presentation === 'home'
                  ? (homeCameraLayout(viewableCameras.length) ?? undefined)
                  : undefined
              }
              data-home-count={presentation === 'home' ? viewableCameras.length : undefined}
            >
              {viewableCameras.map((camera, index) => (
                <CameraLiveView
                  key={camera.id}
                  cameraId={camera.id}
                  label={camera.label}
                  canManage={canManage}
                  room={camera.room ?? undefined}
                  variant="thumbnail"
                  homeTile={presentation === 'home'}
                  paused={camera.state === 'paused'}
                  clipConsentNeeded={camera.clipConsentNeeded}
                  // One Add camera control on Home, on the last tile, not one per camera.
                  showAddCamera={presentation === 'home' && index === viewableCameras.length - 1}
                />
              ))}
            </div>
          </section>
        </CameraLiveActivityProvider>
      ) : null}
      {presentation === 'home' && !monitoringBlocked && viewableCameras.length === 0 ? (
        <div className="pm-home-camera-empty">
          <p>No live camera views yet.</p>
          {canManage ? (
            <Link href="/camera/connect" className="pm-btn is-aqua">
              Add camera
            </Link>
          ) : (
            <p>Ask an admin to connect a camera.</p>
          )}
        </div>
      ) : null}
      {presentation === 'home' && !monitoringBlocked
        ? consentHeldCameras.map((camera) => (
            <div key={camera.id} className="pm-home-camera-notice" role="status">
              <span>Needs your OK: {camera.label}</span>
              <Link href="/settings/cameras" className="pm-teal-link">
                {canManage ? CLIP_NOTICE_ACTION_LABEL : 'View status'}
              </Link>
            </div>
          ))
        : null}
      {presentation === 'home' && !monitoringBlocked
        ? hub.cameras
            .filter((camera) => camera.placement)
            .map((camera) => (
              <div key={camera.id} className="pm-home-camera-notice" role="status">
                <span>Check camera position: {camera.label}</span>
                <Link href="/settings/cameras" className="pm-teal-link">
                  {canManage ? 'Open settings' : 'View status'}
                </Link>
              </div>
            ))
        : null}
      {hub.totalPendingReviews > 0 ? (
        <div className="cam-page-actions">
          <Link href="/inventory/review" className="pm-btn is-primary">
            Review {hub.totalPendingReviews}
          </Link>
        </div>
      ) : null}
      {presentation === 'settings' && !monitoringBlocked ? (
        <div className="cam-simple-summary" role="status">
          <span>
            {watching} {watching === 1 ? 'camera watching' : 'cameras watching'}
          </span>
          {paused > 0 ? <span>{paused} paused</span> : null}
          {other > 0 ? <span>{other} not watching</span> : null}
          {hub.inferenceDisabled ? (
            <p>Product recognition is off. Live video can still work.</p>
          ) : null}
          {needsComputerHelp ? (
            <p>
              Camera monitoring on this computer needs attention.{' '}
              <button
                type="button"
                className="pm-teal-link"
                onClick={() => {
                  if (troubleshooting.current) troubleshooting.current.open = true;
                }}
              >
                Show help
              </button>
            </p>
          ) : null}
        </div>
      ) : null}
      {presentation === 'settings' && !monitoringBlocked ? (
        <CameraWorkspace
          hub={hub}
          organizationId={organizationId}
          runtime={runtime}
          assignableRooms={hub.assignableRooms}
          roomCount={hub.roomCount}
          canManage={canManage}
          helperSetupEnabled={helperSetupEnabled}
          centralHelperAction={helperSetupEnabled ? hub.helper.nextAction : null}
          helperLastHeartbeatAt={hub.helper.lastHeartbeatAt}
          inferenceDisabled={hub.inferenceDisabled}
        />
      ) : null}
      {presentation === 'settings' ? (
        <details className="cam-troubleshooting" ref={troubleshooting}>
          <summary>Troubleshooting</summary>
          {monitoringTools}
        </details>
      ) : (
        monitoringTools
      )}
      {presentation !== 'home' && (presentation !== 'settings' || monitoringBlocked) ? (
        <CameraStatusList
          cameras={hub.cameras}
          dismissedCameras={hub.dismissedCameras}
          assignableRooms={hub.assignableRooms}
          roomCount={hub.roomCount}
          canManage={canManage}
          helperSetupEnabled={helperSetupEnabled}
          centralHelperAction={helperSetupEnabled ? hub.helper.nextAction : null}
          helperLastHeartbeatAt={hub.helper.lastHeartbeatAt}
          inferenceDisabled={hub.inferenceDisabled}
        />
      ) : null}
    </>
  );
}
