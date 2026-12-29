/**
 * Cameras: the Argus tools for the Cameras page's own controls — the list every
 * camera action grounds itself with, pausing and resuming one camera's
 * monitoring, and removing one. `list-cameras` calls `loadCameraHub`, the one
 * canonical camera view the web page, the dashboard and the handheld all
 * render; there is no second camera query here, so Argus and the page can never
 * disagree about which cameras exist or what they are doing. (The only other
 * read in this file is the workspace's vision auto-apply setting, which the
 * resume card needs and the hub does not carry.)
 *
 * NOTHING HERE TURNS A DETECTION INTO A COUNT. A camera's guess becomes an
 * authoritative count only in the review queue, where a person judges the
 * evidence. Pausing stops new reports arriving; it neither applies nor discards
 * what is already waiting. Removing stops monitoring and keeps what is waiting
 * on the review page (`/inventory/review`; the shared removal copy says so);
 * it applies none of it. Do not add an approve path to this file.
 *
 * Deliberately absent, each for a reason the code enforces:
 *   • renaming a camera — a camera IS named after its room
 *     (`cameraDisplayName` ignores the stored label), so `rename-room` is the
 *     honest action, and it renames every camera in that room;
 *   • moving a camera to another room — nothing in a chat message can verify
 *     the lens physically moved, and a wrong answer files detections against
 *     the wrong room;
 *   • pairing a helper, camera setup, the watched area — all need the machine
 *     the camera is plugged into, or a canvas.
 * `find-feature` already routes every one of those to the right screen.
 *
 * Gates are copied from the routes and nothing more: the Cameras page has no
 * role gate (it computes `canAdminister` only to hide buttons), so the read is
 * ungated; `PATCH` and `DELETE /api/cameras/[id]` both refuse staff with
 * `canAdminister`, so all three writes are admin-only.
 */
import { z } from 'zod';
import { CLIP_EGRESS_AUTHORIZATION_MESSAGE } from '@/lib/camera/clip-egress';
import type { CameraHubModel } from '@/lib/cameras/camera-hub';
import { cameraAgentServerPolicy } from '@/lib/camera/server-availability';
import {
  isRetiredBrowserCamera,
  type CameraOperationalState,
  type HelperState,
} from '@/lib/cameras/camera-hub';
import { loadCameraHub } from '@/lib/cameras/camera-hub-load';
import { isBrowserCameraConnectionType } from '@/lib/cameras/connection-type';
import { deleteCamera } from '@/lib/cameras/delete-camera';
import {
  BROWSER_CAMERA_REMOVAL_DESCRIPTION,
  CAMERA_REMOVAL_DESCRIPTION,
} from '@/lib/cameras/removal-copy';
import { hasCurrentClipConsent } from '@/lib/cameras/clip-consent';
import { ClipConsentRequiredError, setCameraMonitoring } from '@/lib/cameras/monitoring';
import { ToolError } from '@/lib/chat/sanitize';
import { pluralizeUnit } from '@/lib/inventory/units';
import { relativeAgeAgo } from '@/lib/requests/relative-age';
import type { ActionContext, ActionDefinition, ReadDefinition } from './index';
import { refusalToToolError } from './refusal';

interface CameraInfo {
  id: string;
  /** The room-derived display name — numbered when the room holds several. */
  name: string;
  room: string | null;
  roomId: string | null;
  state: CameraOperationalState;
  /** The Cameras page's own plain-language line ("Watching · last event 12m ago"). */
  status: string;
  /**
   * The Cameras page's own explanation line for this camera (why it is not
   * watching, or why a watching camera can't name products); null when none.
   */
  note: string | null;
  lastSeen: string | null;
  lastEvent: string | null;
  pendingReviews: number;
  rediscoverable: boolean;
  /**
   * A legacy webcam or phone camera run from a web browser that is no longer
   * watching. Browser capture was retired, so it never watches again: the hub
   * shows it as Retired, and the only action left is removing it.
   */
  retired: boolean;
  /**
   * Any legacy webcam or phone camera, retired or not. Internal (list-cameras
   * leaves it out): in the minutes after retirement the hub can still read one as
   * watching, and pausing it then would leave a camera that reads as Retired with
   * no resume, so pause and resume refuse every one, as the Cameras page does.
   * Removing one promises no Restore, because the page offers it none.
   */
  browserCamera: boolean;
}

/**
 * The cameras AND the two site-wide facts that decide whether any of them is
 * actually recording anything. Both belong to the same hub read: a camera row
 * saying "Watching" while the deployment accepts no vision results is exactly
 * the contradiction the Cameras page prints a banner about, and a tool that
 * answers "is my camera working" cannot drop the banner.
 */
interface CameraView {
  cameras: CameraInfo[];
  /**
   * The deployment is not configured to read clips, or this workspace has no
   * facility authorization. The reason selects the next action for the operator.
   */
  analysisDisabled: boolean;
  analysisDisabledReason: CameraHubModel['inferenceDisabledReason'];
  /** The site's camera runtime, as the page's own card reports it. */
  cameraRuntime: HelperState;
}

const CAMERA_GONE = 'that camera is no longer there — list-cameras shows the ones that are';
const NO_CAMERA = 'No such camera — list-cameras shows the ids.';

/** What each operational state sounds like in a refusal a person reads. */
const STATE_PHRASE: Record<CameraOperationalState, string> = {
  monitoring: 'watching',
  connected: 'watching',
  paused: 'paused',
  needs_setup: 'still waiting for setup',
  error: 'not responding',
};

/**
 * Refuse a camera that pausing would not actually stop.
 *
 * `needs_setup` is the one that matters: it covers a `discovered` row, a camera
 * with no room, and an unpaired network camera — none of which is watching, so
 * the card's "Monitoring stops" and the receipt's "it reports no shelf changes
 * until it is resumed" would both be untrue. Worse, the write is not a no-op for
 * a discovered row: its status stops being `discovered`, which permanently
 * removes the Dismiss control from the setup list, and `resume-camera` then
 * refuses the same camera for not being paused. It also covers the camera whose
 * stored status is already `paused` but whose room has since been removed — the
 * state reads `needs_setup`, the update would change nothing, and the receipt
 * would claim a pause that never happened.
 *
 * `error` is deliberately allowed: a set-up camera that is not responding is
 * still `active` in the database, so pausing it genuinely stops the camera
 * runtime being handed its configuration (`GET /api/agent/cameras` syncs
 * `active` cameras only) and stops it resuming by itself when the runtime comes
 * back. That is exactly what "pause it while we repaint" means for a flaky
 * camera, and the card names the state it is in on its "Now" row.
 */
function assertPausable(camera: CameraInfo): void {
  assertNotBrowserCamera(camera);
  if (camera.state === 'paused') {
    throw new ToolError('invalid input', `${camera.name} is already paused`);
  }
  if (camera.state === 'needs_setup') {
    throw new ToolError(
      'invalid input',
      `${camera.name} isn't watching — it is ${STATE_PHRASE[camera.state]}, so there is nothing to pause`,
    );
  }
}

/**
 * Refuse a browser camera before any state check. The hub reads every one that is
 * not watching as `error` whatever its stored status, so without this a camera
 * already `paused` in the database would pass `assertPausable`, be paused again
 * with nothing changing, and get a receipt claiming a pause — and resume-camera
 * would then call the same camera "not responding". One the hub still reads as
 * watching is refused too: once paused it would read as Retired, and the receipt's
 * "until it is resumed" could never come true. A failed confirm shows this detail
 * to the person as its receipt, so it is written in their words.
 */
function assertNotBrowserCamera(camera: CameraInfo): void {
  if (camera.browserCamera) {
    throw new ToolError(
      'invalid input',
      `${camera.name} was a webcam or phone used as a camera in a web browser, which ProcureMate no longer supports, so there is nothing to pause or resume. Remove it from Cameras (Manage → Remove camera), or ask me to remove it.`,
    );
  }
}

/**
 * Every camera, as the Cameras page sees it. Dismissed discoveries are left out
 * for the same reason the page hides them: they were never set up, and the hub
 * keeps them in a separate collection.
 */
async function loadCameraView(ctx: ActionContext): Promise<CameraView> {
  const now = new Date();
  const hub = await loadCameraHub(
    ctx.sb,
    ctx.session.organizationId,
    cameraAgentServerPolicy.minimumVersion,
    cameraAgentServerPolicy.hostedInferenceFor(ctx.session.organizationId),
    now,
  );
  return {
    cameras: hub.cameras.map((camera) => ({
      id: camera.id,
      name: camera.label,
      room: camera.room?.name ?? null,
      roomId: camera.room?.id ?? null,
      state: camera.state,
      status: camera.pill.label,
      note: camera.lastError,
      // Ages, not timestamps: the model relays these straight to a person, and a
      // raw ISO string is where date arithmetic goes wrong.
      lastSeen: camera.lastSeenAt ? relativeAgeAgo(camera.lastSeenAt, now) : null,
      lastEvent: camera.latestInferenceAt ? relativeAgeAgo(camera.latestInferenceAt, now) : null,
      pendingReviews: camera.pendingReviewCount,
      rediscoverable: camera.rediscoverable,
      retired: isRetiredBrowserCamera(camera),
      browserCamera: isBrowserCameraConnectionType(camera.connectionType),
    })),
    analysisDisabled: hub.inferenceDisabled,
    analysisDisabledReason: hub.inferenceDisabledReason,
    cameraRuntime: hub.helper.state,
  };
}

async function loadCameras(ctx: ActionContext): Promise<CameraInfo[]> {
  return (await loadCameraView(ctx)).cameras;
}

async function findCamera(ctx: ActionContext, cameraId: string): Promise<CameraInfo> {
  const camera = (await loadCameras(ctx)).find((c) => c.id === cameraId);
  if (!camera) throw new ToolError('not found', NO_CAMERA);
  return camera;
}

/**
 * Whether this workspace has switched vision auto-apply on. Read the way the
 * review page reads it (a missing row is the product default, off), because the
 * one card that re-arms a camera's ability to write counts has to be able to
 * say so.
 */
async function autoApplyEnabled(ctx: ActionContext): Promise<boolean> {
  const { data } = await ctx.sb
    .from('org_settings')
    .select('value')
    .eq('organization_id', ctx.session.organizationId)
    .eq('key', 'vision.auto_apply_enabled')
    .maybeSingle();
  return data?.value === true;
}

/**
 * Whether a network camera's clip OK is missing or out of date. Chat never records
 * that OK (a person reads the notice on the Cameras page), so resume-camera refuses
 * such a camera up front instead of staging a card the confirm would refuse. A read
 * that fails answers false: the confirm's own guard still refuses.
 */
async function clipNoticeMissing(ctx: ActionContext, cameraId: string): Promise<boolean> {
  const { data } = await ctx.sb
    .from('cameras')
    .select(
      'connection_type, frame_egress_acknowledged_at, frame_egress_acknowledged_by, frame_egress_consent_version',
    )
    .eq('id', cameraId)
    .eq('organization_id', ctx.session.organizationId)
    .maybeSingle();
  return data?.connection_type === 'rtsp' && !hasCurrentClipConsent(data);
}

function clipNoticeRefusal(name: string): ToolError {
  return new ToolError(
    'invalid input',
    `${name} can't watch until its camera notice is confirmed — an owner or manager opens Cameras and presses Resume monitoring, which shows the notice first`,
  );
}

function roomRow(camera: CameraInfo): { label: string; value: string }[] {
  return [{ label: 'Room', value: camera.room ?? 'Not assigned' }];
}

/**
 * What this camera has waiting, when it has anything. The number is the hub's —
 * the same one the Manage menu and the removal dialog show — so a card can
 * never quote a different figure from the page it mirrors.
 */
function waitingRow(camera: CameraInfo): { label: string; value: string }[] {
  const n = camera.pendingReviews;
  if (n === 0) return [];
  return [{ label: 'Waiting for review', value: `${n} ${pluralizeUnit('detection', n)}` }];
}

const cameraIdInput = z.object({
  cameraId: z.string().uuid().describe('From list-cameras.'),
});
type CameraIdInput = z.infer<typeof cameraIdInput>;

export const listCamerasRead: ReadDefinition<Record<string, never>> = {
  tool: {
    name: 'list-cameras',
    description:
      'Every camera in the workspace, as the Cameras page shows it: id, name, room, state (monitoring | connected | paused | needs_setup | error), status (the page\'s own plain-language line), note (the page\'s own explanation for that camera: why it is not watching, or that it is still watching but can\'t name products because the AI credit is used up; null when there is none — relay it when asked why), lastSeen, lastEvent, pendingReviews (detections from this camera still waiting for someone to review them), rediscoverable and retired (a webcam or phone run from a web browser, which ProcureMate no longer supports: it never watches again, pause-camera and resume-camera refuse it, and remove-camera is the only thing to offer — it is NOT a fault to troubleshoot). A camera is NAMED AFTER ITS ROOM and numbered when a room holds more than one ("Pantry 1", "Pantry 2"), so read the names back before acting on one. Also returns two workspace-wide facts you MUST relay when asked whether a camera is working, because a row can say "Watching" while neither is true: analysisDisabled and analysisDisabledReason (not_configured means camera clip reading is unavailable for this deployment — ask ProcureMate to restore it; workspace_not_authorized means camera clip reading is not switched on for this workspace — the facility must approve sending camera clips to Google Gemini, then ask ProcureMate to switch it on; null means neither block applies) and cameraRuntime (the state of the app on the facility\'s computer that drives the network cameras: online | offline | not_installed | update_required | revoked — anything but online and its cameras are reporting nothing). Use for "is my camera working", "which cameras do we have", and to ground pause-camera, resume-camera and remove-camera by id. Cameras dismissed during setup are not listed. Read-only, and available to everyone — like the page.',
    inputSchema: z.object({}),
  },
  async run(ctx) {
    const view = await loadCameraView(ctx);
    const cameras = view.cameras.map(
      ({ roomId: _roomId, browserCamera: _browserCamera, ...camera }) => camera,
    );
    return {
      data: {
        cameras,
        analysisDisabled: view.analysisDisabled,
        analysisDisabledReason: view.analysisDisabledReason,
        cameraRuntime: view.cameraRuntime,
      },
      resultCount: cameras.length,
    };
  },
};

/**
 * `resume_camera_monitoring` refuses in the database's words. Two of them need
 * translating before a person sees them: the internal "camera not found in org"
 * (which the prefix map would relay as a permission problem) and the
 * frame-egress wording, which describes a setup step nobody calls that.
 */
function monitoringRefusal(err: unknown, name: string): unknown {
  if (err instanceof ClipConsentRequiredError) return clipNoticeRefusal(name);
  if (err instanceof Error) {
    if (/camera not found in org/i.test(err.message)) {
      return new ToolError('not found', CAMERA_GONE);
    }
    if (/hosted frame processing must be acknowledged/i.test(err.message)) {
      return new ToolError(
        'invalid input',
        `${name} has not finished setup — finish it on the Cameras page before resuming`,
      );
    }
  }
  return refusalToToolError(err);
}

export const pauseCamera: ActionDefinition<CameraIdInput, CameraIdInput> = {
  kind: 'camera.pause',
  tool: {
    name: 'pause-camera',
    adminOnly: true,
    description:
      'Stop one camera watching, without removing it — for redecorating, a deep clean, or a camera that keeps reporting noise. Ground the cameraId with list-cameras first. Refuses a camera that is already paused, any webcam or phone camera run from a web browser (ProcureMate no longer supports them; remove-camera clears one), and one that has not finished setup (state needs_setup): it is not watching, so there is nothing to pause — finish its setup on the Cameras page instead. Applies and discards nothing: detections already waiting for review stay in the queue, and no count moves. Reversible with resume-camera. Owners and managers only. Stages a card the user confirms.',
    inputSchema: cameraIdInput,
  },
  payloadSchema: cameraIdInput,

  async build(ctx, { cameraId }) {
    const camera = await findCamera(ctx, cameraId);
    assertPausable(camera);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'camera.pause',
        display: {
          title: `Pause monitoring on ${camera.name}`,
          rows: [
            { label: 'Camera', value: camera.name },
            ...roomRow(camera),
            { label: 'Now', value: camera.status },
            ...waitingRow(camera),
          ],
          consequence:
            'Monitoring stops until someone resumes it, so the camera reports no further shelf changes. This applies and discards nothing — whatever is already waiting for review stays there.',
        },
        payload: { cameraId },
      },
    };
  },

  async confirm(ctx, { cameraId }) {
    // Read fresh and org-scoped: a camera someone else already paused, or one
    // whose room was removed between staging and confirming, stops here rather
    // than at the update — where the write would be a silent no-op.
    const camera = await findCamera(ctx, cameraId);
    assertPausable(camera);
    let result;
    try {
      result = await setCameraMonitoring(ctx.sb, ctx.session.organizationId, cameraId, 'paused');
    } catch (err) {
      throw monitoringRefusal(err, camera.name);
    }
    // The status is the row's own, read back after the write: a concurrent
    // resume would otherwise be reported as a pause that stuck.
    if (result.status !== 'paused') {
      throw new ToolError(
        'temporary failure',
        `monitoring did not pause on ${result.label} — try it again from the Cameras page`,
      );
    }
    return `✓ Paused monitoring on ${result.label} — it reports no shelf changes until it is resumed.`;
  },
};

export const resumeCamera: ActionDefinition<CameraIdInput, CameraIdInput> = {
  kind: 'camera.resume',
  tool: {
    name: 'resume-camera',
    adminOnly: true,
    description:
      'Start a paused camera watching again. Ground the cameraId with list-cameras first. Refuses a camera that is not paused, any webcam or phone camera run from a web browser (remove-camera clears one), and a camera whose camera notice has not been confirmed (an owner or manager confirms it on the Cameras page; chat never does), and the database refuses one whose room, setup or camera runtime is not ready — a camera that needs setup is finished on the Cameras page, not here. Confirming moves no count by itself, and leaves the review queue alone; where the workspace applies confident detections automatically, the card says so. The receipt reports what the camera is actually doing afterwards — a resumed camera whose runtime is offline, or a deployment that records nothing, is not watching. Owners and managers only. Stages a card the user confirms.',
    inputSchema: cameraIdInput,
  },
  payloadSchema: cameraIdInput,

  async build(ctx, { cameraId }) {
    const camera = await findCamera(ctx, cameraId);
    assertNotBrowserCamera(camera);
    if (camera.state !== 'paused') {
      throw new ToolError(
        'invalid input',
        `${camera.name} isn't paused — it is ${STATE_PHRASE[camera.state]}`,
      );
    }
    if (await clipNoticeMissing(ctx, cameraId)) throw clipNoticeRefusal(camera.name);
    // This is the only card in the cluster that re-arms a machine's ability to
    // write counts, so the one workspace setting that decides whether those
    // counts move unseen is read here rather than assumed off.
    const autoApply = await autoApplyEnabled(ctx);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'camera.resume',
        display: {
          title: `Resume monitoring on ${camera.name}`,
          rows: [
            { label: 'Camera', value: camera.name },
            ...roomRow(camera),
            { label: 'Now', value: camera.status },
            ...waitingRow(camera),
          ],
          // Deliberately not "no counts will change": a workspace that has
          // switched vision auto-apply on does move counts from what the camera
          // sees next, and is told so. What is true either way is that
          // confirming this card moves none.
          consequence: [
            'The camera starts watching again and reports shelf changes as it sees them.',
            'Confirming this changes no count by itself, and whatever is already waiting for review stays there.',
            ...(autoApply
              ? [
                  'This workspace applies confident detections automatically, so counts can move from what this camera sees next without anyone reviewing the evidence.',
                ]
              : []),
          ].join(' '),
        },
        payload: { cameraId },
      },
    };
  },

  async confirm(ctx, { cameraId }) {
    const camera = await findCamera(ctx, cameraId);
    assertNotBrowserCamera(camera);
    if (camera.state !== 'paused') {
      throw new ToolError(
        'invalid input',
        `${camera.name} isn't paused — it is ${STATE_PHRASE[camera.state]}`,
      );
    }
    let result;
    try {
      result = await setCameraMonitoring(ctx.sb, ctx.session.organizationId, cameraId, 'active');
    } catch (err) {
      throw monitoringRefusal(err, camera.name);
    }
    if (result.status !== 'active') {
      throw new ToolError(
        'temporary failure',
        `monitoring did not resume on ${result.label} — try it again from the Cameras page`,
      );
    }
    // The write proves the status; only the hub can say whether that amounts to
    // watching. A read that fails here must not fail a resume that succeeded.
    const view = await loadCameraView(ctx).catch(() => null);
    return resumeReceipt(result.label, cameraId, view);
  },
};

/**
 * What the resume actually achieved, in the page's own words.
 *
 * `status = 'active'` means the database accepted the change, nothing more.
 * Whether the camera is WATCHING depends on its camera runtime reporting in,
 * and on whether this deployment records what cameras see at all — which it
 * does not by default. Claiming "it is watching again" on the strength of the
 * status alone put the receipt one click away from a Cameras page reading
 * "Not responding", and a manager stops checking the shelf on the strength of
 * that sentence.
 */
function resumeReceipt(label: string, cameraId: string, view: CameraView | null): string {
  if (view === null) return `✓ Resumed monitoring on ${label}.`;
  if (view.analysisDisabled) {
    if (view.analysisDisabledReason === 'workspace_not_authorized') {
      return `✓ Resumed monitoring on ${label}. ${CLIP_EGRESS_AUTHORIZATION_MESSAGE}`;
    }
    return `✓ Resumed monitoring on ${label}. Camera analysis is switched off for this deployment, though, so nothing it sees is being recorded yet — ask ProcureMate to turn it on.`;
  }
  const fresh = view.cameras.find((camera) => camera.id === cameraId);
  if (!fresh) return `✓ Resumed monitoring on ${label}.`;
  if (fresh.state === 'monitoring' || fresh.state === 'connected') {
    return `✓ Resumed monitoring on ${label} — it is watching again.`;
  }
  return `✓ Resumed monitoring on ${label} — the Cameras page still shows it as “${fresh.status}”, so it starts watching only once its camera runtime reports in.`;
}

/**
 * `remove_camera_safely` reports a missing row as `not found: camera` — two
 * words, no sentence — so that one gets the grounding sentence instead. Its
 * other refusal ("conflict: this camera is in the middle of a detection…")
 * already reads as one.
 */
function deleteRefusal(err: unknown): unknown {
  if (err instanceof Error && /^not found:/i.test(err.message)) {
    return new ToolError('not found', CAMERA_GONE);
  }
  return refusalToToolError(err);
}

export const removeCamera: ActionDefinition<CameraIdInput, CameraIdInput> = {
  kind: 'camera.remove',
  tool: {
    name: 'remove-camera',
    adminOnly: true,
    description:
      'Remove a camera from monitoring. Ground cameraId with list-cameras and read its name and room back before staging. Cameras with history are hidden and can be restored from the Cameras page (a webcam or phone camera run from a web browser cannot be); detection history, stored frames and pending reviews stay. Unused cameras are deleted and may be rediscovered. Counts are unchanged. Owners and managers only. Stages a card the user confirms.',
    inputSchema: cameraIdInput,
  },
  payloadSchema: cameraIdInput,

  async build(ctx, { cameraId }) {
    const cameras = await loadCameras(ctx);
    const camera = cameras.find((c) => c.id === cameraId);
    if (!camera) throw new ToolError('not found', NO_CAMERA);
    // A room with siblings is exactly where a wrong delete costs most, and the
    // names differ only by a number. Naming the ones that STAY is what makes
    // the card unambiguous.
    const siblings = camera.roomId
      ? cameras.filter((c) => c.roomId === camera.roomId && c.id !== camera.id)
      : [];
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'camera.remove',
        display: {
          title: `Remove ${camera.name}`,
          rows: [
            { label: 'Camera', value: camera.name },
            ...roomRow(camera),
            { label: 'Now', value: camera.status },
            ...waitingRow(camera),
            ...(siblings.length > 0
              ? [{ label: 'Also in this room', value: siblings.map((c) => c.name).join(', ') }]
              : []),
          ],
          consequence: [
            camera.browserCamera ? BROWSER_CAMERA_REMOVAL_DESCRIPTION : CAMERA_REMOVAL_DESCRIPTION,
            ...(camera.rediscoverable
              ? [
                  'Deleted cameras without history may appear again on a network scan; dismiss them to keep them hidden.',
                ]
              : []),
          ].join(' '),
        },
        payload: { cameraId },
      },
    };
  },

  async confirm(ctx, { cameraId }) {
    // The name has to be read before the write: after it there is no row to read
    // it from. Everything the receipt claims HAPPENED comes from the write.
    const camera = await findCamera(ctx, cameraId);
    let result;
    try {
      result = await deleteCamera(ctx.sb, ctx.session, cameraId);
    } catch (err) {
      throw deleteRefusal(err);
    }
    if (result.disposition === 'removed') {
      // The hidden list offers a removed browser camera no Restore.
      return camera.browserCamera
        ? `✓ Removed ${camera.name}. Its history, saved images and pending reviews are kept. Counts are unchanged.`
        : `✓ Removed ${camera.name} from monitoring. Its history, saved images and pending reviews are kept. Restore it from Removed and dismissed cameras when needed. Counts are unchanged.`;
    }
    // The frame count is quoted to the user, so a partial sweep — a storage
    // failure, or more frames than one removal pages through — must never be
    // reported as a complete one.
    const swept = result.imagesRemoved;
    const frames = result.imagesLeftBehind
      ? swept === 0
        ? 'It had no detection history, but its unused frames could not be removed from storage.'
        : `It had no detection history. Removed ${swept} unused ${pluralizeUnit('frame', swept)}, but some frames remain in storage.`
      : swept === 0
        ? 'It had no detection history or stored frames.'
        : `It had no detection history. Removed ${swept} unused ${pluralizeUnit('frame', swept)}.`;
    return `✓ Removed ${camera.name}. ${frames} Counts already applied are unchanged.`;
  },
};
