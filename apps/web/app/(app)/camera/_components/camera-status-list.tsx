'use client';

import { useId, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { Camera } from 'lucide-react';
import { refreshCameraLiveActivity } from '@/components/camera/camera-live-activity';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { useToast } from '@/components/ui/toast';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { relativeAgeAgo } from '@/lib/requests/relative-age';
import {
  askClipConsent,
  recordClipConsent,
  requestCameraMonitoring,
  resumeCameraMonitoring,
} from '@/lib/cameras/monitoring-request';
import {
  CLIP_NOTICE_ACTION_LABEL,
  isRetiredBrowserCamera,
  isWatching,
  roomsWithNetworkCamera,
  RUNTIME_UPDATE_HREF,
  type CameraHubModel,
} from '@/lib/cameras/camera-hub';
import {
  cameraConnectionTypeLabel,
  isBrowserCameraConnectionType,
} from '@/lib/cameras/connection-type';
import {
  BROWSER_CAMERA_REMOVAL_DESCRIPTION,
  CAMERA_REMOVAL_DESCRIPTION,
} from '@/lib/cameras/removal-copy';
import { RUNTIME_UPDATE_STEPS } from '@/lib/cameras/helper-copy';
import { CameraActionsMenu } from './camera-actions-menu';
import { HelperRecheckButton } from './helper-recheck-button';

export function CameraStatusList({
  cameras,
  heading = 'Your cameras',
  dismissedCameras = [],
  assignableRooms,
  roomCount = assignableRooms.length,
  canManage,
  helperSetupEnabled = true,
  centralHelperAction = null,
  helperLastHeartbeatAt,
  inferenceDisabled = false,
}: {
  cameras: CameraHubModel['cameras'];
  heading?: string;
  dismissedCameras?: NonNullable<CameraHubModel['dismissedCameras']>;
  assignableRooms: CameraHubModel['assignableRooms'];
  roomCount?: number;
  canManage: boolean;
  helperSetupEnabled?: boolean;
  /** The recovery already shown by the site-level Helper card, if that card is visible. */
  centralHelperAction?: CameraHubModel['helper']['nextAction'];
  /** Lets a row's "Check again" say what it found, the same way the panel's does. */
  helperLastHeartbeatAt: string | null;
  /** `CameraHubModel.inferenceDisabled`: clip reading is off for this workspace. */
  inferenceDisabled?: boolean;
}) {
  const headingId = useId();
  const router = useRouter();
  const toast = useToast();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [busyCameraId, setBusyCameraId] = useState<string | null>(null);
  const [movingId, setMovingId] = useState<string | null>(null);
  const occupiedRooms = roomsWithNetworkCamera(cameras);

  /** Every mutation here funnels through one place so busy-state and error copy stay consistent. */
  async function run(cameraId: string, failureMessage: string, call: () => Promise<Response>) {
    if (busyCameraId) return false;
    setBusyCameraId(cameraId);
    try {
      const response = await call();
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        toast.error(failureMessage, body?.error?.message);
        return false;
      }
      router.refresh();
      return true;
    } catch {
      toast.error(failureMessage);
      return false;
    } finally {
      setBusyCameraId(null);
    }
  }

  const patch = (cameraId: string, body: Record<string, unknown>) =>
    fetch(`/api/cameras/${cameraId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  async function turnOnClipReading(camera: CameraHubModel['cameras'][number]) {
    const label = camera.nextAction?.label ?? CLIP_NOTICE_ACTION_LABEL;
    if (!(await askClipConsent(confirm, label))) return;
    const done = await run(camera.id, 'Could not record your OK', () =>
      recordClipConsent(camera.id),
    );
    if (!done) return;
    // While clip reading is off for the workspace, the OK lets the camera watch,
    // but nothing names products: say so rather than claim reading is on.
    toast.success(
      inferenceDisabled
        ? `Notice confirmed for ${camera.label}. It will watch, but product reading stays off until ProcureMate switches it on.`
        : `Clip reading is on for ${camera.label}. It starts the next time ProcureMate Desktop checks in.`,
    );
  }

  async function setPaused(camera: CameraHubModel['cameras'][number], paused: boolean) {
    const needsConsent = !paused && camera.clipConsentNeeded;
    if (needsConsent && !(await askClipConsent(confirm, 'Resume monitoring'))) return;
    const done = await run(
      camera.id,
      paused ? 'Could not pause monitoring' : 'Could not resume monitoring',
      () =>
        paused
          ? requestCameraMonitoring(camera.id, true)
          : resumeCameraMonitoring(camera.id, needsConsent),
    );
    if (!done) return;
    // Live tiles on this page read the pause from the activity feed too, and keep this
    // answer even if the read that follows fails.
    await refreshCameraLiveActivity(queryClient, { cameraId: camera.id, paused });
    toast.success(paused ? 'Monitoring paused' : 'Monitoring resumed');
  }

  async function changeRoom(camera: CameraHubModel['cameras'][number], roomId: string) {
    const room = assignableRooms.find((candidate) => candidate.id === roomId);
    // The guarded set_room_camera seam (lib/cameras/room-assignment.ts)
    // moves rooms without changing monitoring or clip consent.
    const done = await run(camera.id, 'Could not move this camera', () =>
      fetch('/api/ui/cameras/room', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          camera_id: camera.id,
          room_id: roomId,
        }),
      }),
    );
    if (done) {
      const roomName = room?.name ?? 'the selected room';
      toast.success(
        camera.state === 'paused'
          ? `Camera moved to ${roomName}. It stays paused.`
          : camera.state === 'needs_setup'
            ? `Camera assigned to ${roomName}. Finish setup to start watching.`
            : `Camera moved to ${roomName}. It keeps its watched area. Redraw it in camera setup if the camera itself moved.`,
      );
      setMovingId(null);
    }
  }

  async function dismiss(camera: CameraHubModel['cameras'][number]) {
    const done = await run(camera.id, 'Could not dismiss this camera', () =>
      patch(camera.id, { setup_dismissed: true }),
    );
    if (done) toast.success('Camera dismissed');
  }

  async function restore(camera: CameraHubModel['cameras'][number]) {
    const done = await run(camera.id, 'Could not restore this camera', () =>
      patch(camera.id, { setup_dismissed: false }),
    );
    if (done) toast.success('Camera restored');
  }

  async function remove(camera: CameraHubModel['cameras'][number]) {
    const ok = await confirm({
      title: `Remove "${camera.label}"?`,
      description: [
        isBrowserCameraConnectionType(camera.connectionType)
          ? BROWSER_CAMERA_REMOVAL_DESCRIPTION
          : CAMERA_REMOVAL_DESCRIPTION,
        camera.rediscoverable
          ? 'Deleted cameras without history may appear again on a network scan; dismiss them to keep them hidden.'
          : null,
      ]
        .filter(Boolean)
        .join(' '),
      confirmLabel: 'Remove camera',
      destructive: true,
    });
    if (!ok) return;
    const done = await run(camera.id, 'Could not remove this camera', () =>
      fetch(`/api/cameras/${camera.id}`, { method: 'DELETE' }),
    );
    if (done) toast.success(`Removed "${camera.label}"`);
  }

  return (
    <section className="cam-camera-list" aria-labelledby={headingId}>
      <div className="cam-section-heading">
        <div>
          <p className="cam-page-kicker">Camera devices</p>
          <h2 id={headingId} className="cam-section-title">
            {heading}
          </h2>
          <p className="cam-section-copy">
            {heading === 'Camera details'
              ? 'Connection and monitoring for this camera.'
              : `${cameras.length} ${cameras.length === 1 ? 'camera' : 'cameras'} at this location`}
            {dismissedCameras.length > 0 ? ` · ${dismissedCameras.length} hidden` : ''}
          </p>
        </div>
      </div>
      <div className="cam-camera-rows">
        {cameras.length === 0 && dismissedCameras.length === 0 ? (
          <article className="cam-row">
            <span className="cam-device-icon is-needs_setup" aria-hidden="true">
              <Camera />
            </span>
            <div className="cam-row-main">
              <h3 className="cam-row-name">No cameras connected</h3>
              {/* Staff have no Add camera button; the Monitoring panel above already
                  tells them who can add one, so the row does not say it twice. */}
              {canManage ? (
                <p className="cam-row-meta">Add a camera to start watching inventory here.</p>
              ) : null}
            </div>
          </article>
        ) : null}
        {cameras.map((camera) => {
          const busy = busyCameraId === camera.id;
          const destinationRooms = assignableRooms.filter((room) => room.id !== camera.room?.id);
          // One network camera per room until PM-554; the database refuses a second.
          const firstFreeRoom = destinationRooms.find((room) => !occupiedRooms.has(room.id));
          return (
            <article key={camera.id} className="cam-row">
              <span className={`cam-device-icon is-${camera.state}`} aria-hidden="true">
                <Camera />
              </span>
              <div className="cam-row-main">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="cam-row-name truncate">
                    {heading === 'Camera details' ? 'Settings' : camera.label}
                  </h3>
                  {/* The one sign-of-life readout, built by buildWatchPill so every
                        surface tells the same story: "Watching · last event 12m ago",
                        "Watching · no events yet", or a calm "Not responding". */}
                  <span className={`pm-pill${camera.pill.tone ? ` ${camera.pill.tone}` : ''}`}>
                    {camera.pill.label}
                  </span>
                </div>
                {movingId === camera.id ? (
                  <form
                    className="mt-2 flex flex-wrap items-center gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const value = new FormData(event.currentTarget).get('room_id');
                      if (typeof value === 'string' && value) void changeRoom(camera, value);
                    }}
                  >
                    <Select
                      name="room_id"
                      aria-label={`Room for ${camera.label}`}
                      defaultValue={firstFreeRoom?.id}
                      className="h-10 w-56"
                    >
                      {destinationRooms.map((room) => {
                        const taken = occupiedRooms.has(room.id);
                        return (
                          <option key={room.id} value={room.id} disabled={taken}>
                            {taken ? `${room.name} (has a camera)` : room.name}
                          </option>
                        );
                      })}
                    </Select>
                    <button
                      type="submit"
                      className="pm-btn is-primary"
                      aria-busy={busy}
                      disabled={!firstFreeRoom}
                    >
                      {busy ? <Spinner size="sm" tone="oncolor" label="Moving camera" /> : null}
                      Move
                    </button>
                    {!firstFreeRoom ? (
                      <p className="cam-row-meta w-full">
                        Every other room already has a camera. Remove one, or replace it from camera
                        setup.
                      </p>
                    ) : null}
                    <button
                      type="button"
                      className="pm-btn is-ghost"
                      disabled={busy}
                      onClick={() => setMovingId(null)}
                    >
                      Cancel
                    </button>
                  </form>
                ) : (
                  <p className="cam-row-meta">
                    {heading !== 'Camera details'
                      ? `${camera.room?.name ?? 'No room assigned'} · `
                      : null}
                    {cameraConnectionTypeLabel(camera.connectionType)}
                    {/* Hardware identity ("Reolink E1 Pro · 192.168.86.42") is what
                        keeps several discovered cameras from rendering as identical
                        "Camera · Network camera" rows. */}
                    {camera.identity ? ` · ${camera.identity}` : ''}
                    {/* Skipped when the pill already carries the last-event age —
                        the same fact twice in one row is noise, not reassurance. A
                        retired camera never says "yet": nothing more will arrive. */}
                    {camera.pill.showsLastEvent
                      ? null
                      : camera.latestInferenceAt
                        ? ` · last activity ${relativeAgeAgo(camera.latestInferenceAt)}`
                        : isRetiredBrowserCamera(camera)
                          ? null
                          : ' · no inventory changes detected yet'}
                  </p>
                )}
                {camera.unrecognizedCount > 0 ? (
                  /* Catalog misses are not review work (nothing in inventory could
                     change), but a camera that only ever sees untracked things must
                     not look like a camera that works. One plain line, with the fix. */
                  <p className="cam-row-meta">
                    Saw {camera.unrecognizedCount}{' '}
                    {camera.unrecognizedCount === 1 ? 'change' : 'changes'} that match no item in{' '}
                    {camera.room?.name ?? 'its room'}. Only changes matching items already added to
                    that room can become proposed updates — check the selected shelf area and room
                    inventory.
                  </p>
                ) : null}
                {/* A watching camera's explanation (used-up AI credit) is information,
                    not a fault, so it reads in the calm meta style. */}
                {camera.lastError ? (
                  <p
                    className={
                      camera.placement
                        ? 'cam-row-error is-warn'
                        : isWatching(camera)
                          ? 'cam-row-meta'
                          : 'cam-row-error'
                    }
                  >
                    {camera.lastError}
                  </p>
                ) : null}
              </div>
              <div className="cam-row-actions">
                {/* The hub's review action covers a single camera for every role.
                    Scoped links help distinguish work only when several rows remain. */}
                {camera.pendingReviewCount > 0 && cameras.length > 1 ? (
                  <Link
                    href={`/inventory/review?camera=${encodeURIComponent(camera.id)}`}
                    className="pm-btn"
                  >
                    Review {camera.pendingReviewCount}
                  </Link>
                ) : null}
                {canManage &&
                camera.nextAction?.kind === 'link' &&
                camera.nextAction.href &&
                isGatedLocalUpdateAction(
                  camera.nextAction.href,
                  camera.nextAction.label,
                  helperSetupEnabled,
                ) ? (
                  <p className="cam-row-meta">On the facility computer: {RUNTIME_UPDATE_STEPS}</p>
                ) : null}
                {canManage &&
                camera.nextAction?.kind === 'link' &&
                camera.nextAction.href &&
                !isGatedHelperRoute(camera.nextAction.href, helperSetupEnabled) &&
                !isHelperActionRenderedCentrally(
                  camera.nextAction,
                  centralHelperAction,
                  helperSetupEnabled,
                ) ? (
                  <Link href={camera.nextAction.href} className="pm-btn is-aqua">
                    {camera.nextAction.label}
                  </Link>
                ) : null}
                {canManage && camera.dismissible ? (
                  <button
                    type="button"
                    className="pm-btn is-ghost"
                    aria-busy={busy}
                    onClick={() => void dismiss(camera)}
                  >
                    {busy ? <Spinner size="sm" label="Dismissing camera" /> : null}
                    Dismiss
                  </button>
                ) : null}
                {canManage &&
                camera.nextAction?.kind === 'recheck' &&
                !isHelperActionRenderedCentrally(
                  camera.nextAction,
                  centralHelperAction,
                  helperSetupEnabled,
                ) ? (
                  <HelperRecheckButton
                    label={camera.nextAction.label}
                    lastHeartbeatAt={helperLastHeartbeatAt}
                    notReading={camera.condition === 'not_reading'}
                  />
                ) : null}
                {canManage && camera.nextAction?.kind === 'consent' ? (
                  <button
                    type="button"
                    className="pm-btn is-aqua"
                    aria-busy={busy}
                    onClick={() => void turnOnClipReading(camera)}
                  >
                    {busy ? <Spinner size="sm" tone="oncolor" label="Recording your OK" /> : null}
                    {camera.nextAction.label}
                  </button>
                ) : null}
                {canManage && camera.nextAction?.kind === 'resume' ? (
                  // `.pm-btn`, not <Button>: it stands beside "Review N" and the
                  // next-action link, which are both .pm-btn. The two systems differ in
                  // height, radius and weight, so mixing them inside one row made
                  // equal-rank actions look unrelated.
                  <button
                    type="button"
                    className="pm-btn is-aqua"
                    aria-busy={busy}
                    onClick={() => void setPaused(camera, false)}
                  >
                    {busy ? <Spinner size="sm" tone="oncolor" label="Resuming monitoring" /> : null}
                    {camera.nextAction.label}
                  </button>
                ) : null}
                {canManage ? (
                  <CameraActionsMenu
                    camera={camera}
                    workspace={heading === 'Camera details'}
                    assignableRooms={destinationRooms}
                    roomCount={roomCount}
                    helperSetupEnabled={helperSetupEnabled}
                    busy={busy}
                    onChangeRoom={() => setMovingId(camera.id)}
                    onTogglePause={() => void setPaused(camera, camera.state !== 'paused')}
                    onDelete={() => void remove(camera)}
                  />
                ) : null}
              </div>
            </article>
          );
        })}
      </div>
      {canManage && dismissedCameras.length > 0 ? (
        <details className="cam-dismissed-cameras">
          <summary className="cam-dismissed-summary">
            Removed and dismissed cameras ({dismissedCameras.length})
          </summary>
          <div className="cam-dismissed-list">
            {dismissedCameras.map((camera) => {
              const busy = busyCameraId === camera.id;
              return (
                <div key={camera.id} className="cam-dismissed-row">
                  <div>
                    <p className="cam-row-name">{camera.label}</p>
                    <p className="cam-row-meta">
                      Hidden from camera attention ·{' '}
                      {cameraConnectionTypeLabel(camera.connectionType)}
                    </p>
                    {camera.pendingReviewCount > 0 ? (
                      <Link
                        className="pm-btn is-ghost"
                        href={`/inventory/review?camera=${camera.id}`}
                      >
                        Review {camera.pendingReviewCount}
                      </Link>
                    ) : null}
                  </div>
                  {/* Restoring a retired browser camera would only bring it back as
                      Retired, with removal as its one next step. */}
                  {isBrowserCameraConnectionType(camera.connectionType) ? null : (
                    <button
                      type="button"
                      className="pm-btn is-ghost"
                      aria-label={`Restore ${camera.label}`}
                      aria-busy={busy}
                      disabled={busy}
                      onClick={() => void restore(camera)}
                    >
                      {busy ? <Spinner size="sm" label="Restoring camera" /> : null}
                      Restore
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </details>
      ) : null}
    </section>
  );
}

function isRuntimeLevelRecoveryAction(href: string, label: string): boolean {
  return (
    href.startsWith('/desktop') ||
    (href.startsWith('/camera/connect') && label.toLowerCase().includes('runtime'))
  );
}

function isRuntimeSetupHref(href: string): boolean {
  return href.startsWith('/camera/connect') || href.startsWith('/desktop');
}

function isGatedHelperRoute(href: string, helperSetupEnabled: boolean): boolean {
  return !helperSetupEnabled && isRuntimeSetupHref(href);
}

function isGatedLocalUpdateAction(
  href: string,
  label: string,
  helperSetupEnabled: boolean,
): boolean {
  return (
    !helperSetupEnabled &&
    href.startsWith(RUNTIME_UPDATE_HREF) &&
    label.toLowerCase().includes('update')
  );
}

function isHelperActionRenderedCentrally(
  rowAction: NonNullable<CameraHubModel['cameras'][number]['nextAction']>,
  centralAction: CameraHubModel['helper']['nextAction'],
  centralCardVisible: boolean,
): boolean {
  if (!centralCardVisible || !centralAction) return false;
  // "Check again" is a helper-level control wherever it renders — one central
  // button already speaks for every camera behind that helper, so an offline
  // helper with four cameras must not render five identical buttons.
  if (rowAction.kind === 'recheck') return centralAction.kind === 'recheck';
  if (
    rowAction.kind !== 'link' ||
    !rowAction.href ||
    centralAction.kind !== 'link' ||
    !centralAction.href
  ) {
    return false;
  }
  return (
    rowAction.href === centralAction.href &&
    isRuntimeLevelRecoveryAction(rowAction.href, rowAction.label)
  );
}
