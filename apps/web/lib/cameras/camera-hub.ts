import type { HostedInferenceAnswer } from '@/lib/camera/hosted-inference';
import type { AgentStopReason } from '@/lib/agent/heartbeat-telemetry';
import { isAgentVersionSupported } from '@/lib/camera/availability';
import { isReservedRoomName } from '@/lib/locations/reserved';
import { relativeAgeAgo } from '@/lib/requests/relative-age';
import {
  CAMERA_STALE_WINDOW_MS,
  hasCameraCaptureFailure,
  hasUsableCameraVideo,
  isCameraAwaitingResumeFrame,
} from '@/lib/cameras/liveness';
import { cameraDisplayName } from '@/lib/cameras/display-name';
import {
  BROWSER_CAMERA_RETIRED_REASON,
  isBrowserCameraConnectionType,
} from '@/lib/cameras/connection-type';
import { countsAsRoomView, sharedRoomMessage } from '@/lib/cameras/room-camera-guard';
import {
  PLACEMENT_COPY,
  placementIssue,
  type PlacementIssue,
  type PlacementSummary,
} from '@/lib/cameras/placement-health';

/**
 * Where an out-of-date camera runtime is updated: the current ProcureMate
 * Desktop, which carries the runtime. The standalone Helper's download page has
 * no release to offer at today's minimum version. Surfaces that must tell
 * "update first" apart from other actions compare against this one constant.
 */
export const RUNTIME_UPDATE_HREF = '/desktop';

const HELPER_ONLINE_WINDOW_MS = 3 * 60_000;
const RESUME_FRAME_PROOF_MIN_VERSION = '0.3.4';
// The first Helper whose every lasting recognition pause carries the Desktop
// window's own sentence. Before it, not ready with no reason is all we learn.
const RECOGNITION_FAULT_MIN_VERSION = '0.3.18';
const UNEXPLAINED_NOT_READING_MESSAGE =
  'ProcureMate Desktop on this computer sees the video but is not reading what moves on the shelf. Update or restart Desktop to see why.';
const RESUME_WAIT_MESSAGE = 'Monitoring is resuming. Waiting for a fresh picture from this camera.';
const CAPTURE_FAILURE_MESSAGE =
  'Check the camera’s power and network connection. ProcureMate reconnects automatically.';
const LOGIN_FAILURE_MESSAGE =
  'The camera refused its saved login. If its password changed, enter the new login in Camera setup. If not, unplug the camera for 10 seconds.';
const AI_CREDIT_PAUSE_MESSAGE =
  'This workspace’s AI credit is used up, so the camera can’t name what moves on the shelf. Each movement still waits in Review for a person to name. Add credit and naming resumes on its own.';
const AI_CREDIT_PAUSE_PILL: WatchPill = {
  label: 'Can’t name products · AI credit used up',
  tone: 'is-warn',
  showsLastEvent: false,
};
const SHARES_A_ROOM_PILL: WatchPill = {
  label: 'Shares a room',
  tone: 'is-warn',
  showsLastEvent: false,
};
const NOT_READING_PILL: WatchPill = {
  label: 'Video only · not reading',
  tone: 'is-warn',
  showsLastEvent: false,
};
const AI_CREDIT_ACTION: CameraHubAction = {
  kind: 'link',
  label: 'Add AI credit',
  href: '/settings/ai-usage',
};
/**
 * ONVIF devices are re-reported about every 80 s. Subnet-only devices are seen
 * at least every ~11 minutes by default (the sweep interval is capped at 12 minutes).
 * Fifteen minutes therefore includes at least one missed sweep; a device not
 * reported within that window is unavailable for setup from this runtime.
 */
const DISCOVERY_REPORT_WINDOW_MS = 15 * 60_000;

/**
 * The one order in which a camera row's explanations win, highest first. When
 * several are true of one camera, its row (and so the phone and Argus, which
 * copy the row's values) shows only the highest. Each new camera fact adds its
 * row here, with a test, rather than another branch in a ternary chain.
 */
export const CAMERA_CONDITION_PRECEDENCE = [
  /** A legacy webcam or phone camera: nothing can make it watch again. */
  'retired',
  /** An owner or manager must confirm the camera notice for the current version. */
  'clip_consent',
  /** The plan or camera allowance stops monitoring (`withCameraMonitoringStatus`). */
  'plan_blocked',
  /**
   * The camera's own video: a refused login, interrupted video, waiting for a
   * fresh frame, or a Desktop too old to prove one after a resume.
   */
  'camera_video',
  /**
   * Its camera runtime is not online: stopped (with the reason it gave, WS12),
   * offline, revoked or out of date. The runtime card and the phone's runtime
   * line carry the reason and the recovery, so the row defers to them.
   */
  'runtime_stopped',
  /**
   * Clip reading is off: for this deployment (`not_configured`) or for this
   * workspace, not on the facility allowlist (`workspace_not_authorized`). The
   * hub-wide note (`inferenceDisabled`, `inferenceDisabledReason`) says which,
   * once, so no row blames a cause below this one.
   */
  'clip_reading_off',
  /** Desktop sees the video but is not reading what moves. Not watching. */
  'not_reading',
  /**
   * Its room holds another network camera (one per room until PM-554), so the
   * review gate parks every reading there and the clip reader refuses them.
   * State and coverage are unchanged; the row names the fix.
   */
  'shares_a_room',
  /** AI credit is used up. Still watching (WS2-D3): each movement waits in Review unnamed. */
  'ai_credit',
  /**
   * The Helper's hourly counters say this camera's view or mount keeps reaches
   * from counting. Still watching (WS11-D7); the row names the fix.
   */
  'camera_position',
] as const;
export type CameraCondition = (typeof CAMERA_CONDITION_PRECEDENCE)[number];

/** The highest-ranked condition that applies, or null when the row reads as its state. */
export function strongestCameraCondition(
  applies: Partial<Record<CameraCondition, boolean>>,
): CameraCondition | null {
  return CAMERA_CONDITION_PRECEDENCE.find((condition) => applies[condition] === true) ?? null;
}

export type HelperState =
  | 'not_installed'
  | 'online'
  | 'offline'
  | 'update_required'
  /** An admin invalidated this helper's credentials; it must be paired again. */
  | 'revoked';
export type CameraOperationalState =
  'connected' | 'monitoring' | 'paused' | 'needs_setup' | 'error';

export interface CameraHubInput {
  now: Date;
  minimumAgentVersion: string | null;
  agents: {
    id: string;
    status: string;
    version: string | null;
    lastHeartbeatAt: string | null;
    /**
     * What the Helper last said about reading (`agent_health`). A fault is the
     * sentence its Desktop window shows; not ready without one is still starting.
     */
    recognition?: { ready: boolean | null; fault: string | null; reportedAt: string };
    /**
     * The Helper's final report (`agents.last_stopped_at`), written by its
     * `offline` heartbeat. Omitted means no recorded stop.
     */
    lastStoppedAt?: string | null;
    /** Why it stopped, already read through `readStopReason`. */
    lastStopReason?: AgentStopReason | null;
  }[];
  /**
   * Whether this workspace may read camera clips: facility authorization and
   * cloud recognition are configured (`cloudRecognitionReady`, via `cameraAgentServerPolicy`). A
   * paired, heartbeating helper whose every clip is being 503'd looks perfectly
   * healthy from here otherwise — the screen said "watching" while nothing could
   * possibly be recorded.
   */
  hostedInferenceEnabled: boolean;
  inferenceDisabledReason?: HostedInferenceAnswer['reason'];
  /**
   * The workspace's AI credit is used up (`loadCreditState(...).blocked`), so the
   * clip reader refuses every clip before reading it and each movement reaches
   * Review unnamed. The camera is still watching: it keeps filing questions
   * (WS2-D3). Unlike the switch above, the workspace can fix this itself, so
   * each watching camera says so with the way out.
   */
  aiCreditExhausted?: boolean;
  cameras: {
    id: string;
    status: string;
    connectionType: string;
    clipConsentCurrent?: boolean;
    roomId: string | null;
    createdAt?: string;
    agentRef: string | null;
    lastSeenAt: string | null;
    lastCaptureFailureAt?: string | null;
    lastCaptureFailureReason?: string | null;
    monitoringResumedAt?: string;
    setupDismissed?: boolean;
    /** Last room name kept when removal frees the room assignment. */
    removedRoomName?: string | null;
    /** Hardware identity from discovery; what tells three unnamed cameras apart. */
    brand?: string | null;
    model?: string | null;
    /** When the camera runtime last reported seeing this device (discovery rows only). */
    lastReportedAt?: string | null;
  }[];
  rooms: { id: string; name: string }[];
  latestInferences: {
    cameraId: string;
    capturedAt: string;
    status: string;
    error: string | null;
  }[];
  pendingReviewCounts: Record<string, number>;
  /**
   * Per camera: `needs_review` results whose every delta failed catalog matching
   * (`isUnrecognizedChange`). Not review work — see `unrecognizedCount` below.
   */
  unrecognizedCounts?: Record<string, number>;
  /** `camera_placement_summary` rows (WS12 hourly counters); none from older Helpers. */
  placementSummaries?: PlacementSummary[];
}

/** `null` tone = the bare neutral `.pm-pill` — reserved for "watching, no events yet". */
export type WatchPillTone = 'is-pos' | 'is-aqua' | 'is-warn' | 'is-err' | null;

export interface WatchPill {
  label: string;
  tone: WatchPillTone;
  /** True when the label already tells the last-event story, so the row need not repeat it. */
  showsLastEvent: boolean;
}

export interface CameraHubCamera {
  id: string;
  label: string;
  /**
   * Hardware identity for the row's meta line ("Reolink E1 Pro"). Skipped when
   * the label already says it. Never a network address: an IP or MAC means
   * nothing to the facility staff this page is for, and only reads as a fault.
   * `null` when nothing distinguishing is known.
   */
  identity: string | null;
  connectionType: string;
  clipConsentNeeded: boolean;
  state: CameraOperationalState;
  /** Plain-language "is it alive" pill for the row, derived from state + last event. */
  pill: WatchPill;
  room: { id: string; name: string } | null;
  lastSeenAt: string | null;
  latestInferenceAt: string | null;
  pendingReviewCount: number;
  /**
   * Shelf changes this camera reported that matched no item in its room. They
   * are not decisions (nothing in inventory could change), so they never count
   * toward `pendingReviewCount`; the row explains them in one line instead so a
   * camera pointed at the wrong thing does not look like a camera that works.
   */
  unrecognizedCount: number;
  lastError: string | null;
  nextAction: CameraHubAction | null;
  /**
   * The `CAMERA_CONDITION_PRECEDENCE` row that the pill, `lastError` and
   * `nextAction` explain; null when the row simply reads as its state. Web only:
   * the phone and Argus copy the explanation's values, never this key.
   */
  condition?: CameraCondition | null;
  /** Set only when the row shows "Check camera position"; Home lists these. */
  placement?: PlacementIssue | null;
  rediscoverable: boolean;
  /** True only for an unconfigured network camera that can be hidden from the setup list. */
  dismissible?: boolean;
}

/**
 * The at-a-glance sign of life for one camera row, in an operator's words.
 *
 * A connected camera used to look identical whether it had just seen a shelf
 * change or had never fired at all — no way to tell "watching" from "wired up
 * but dead". The pill pairs the operational state with the last event's age:
 * green while events are landing, aqua/neutral for a healthy quiet camera, a
 * calm warning when the camera or its helper has stopped responding, and red
 * only for a real detection error (which the row prints underneath).
 */
export function buildWatchPill(
  state: CameraOperationalState,
  latestInferenceAt: string | null,
  lastError: string | null,
  now: Date,
): WatchPill {
  const lastEvent = latestInferenceAt
    ? ` · last event ${relativeAgeAgo(latestInferenceAt, now)}`
    : '';
  switch (state) {
    case 'monitoring':
      return { label: `Watching${lastEvent}`, tone: 'is-pos', showsLastEvent: lastEvent !== '' };
    case 'connected':
      return lastEvent
        ? { label: `Watching${lastEvent}`, tone: 'is-aqua', showsLastEvent: true }
        : { label: 'Watching · no events yet', tone: null, showsLastEvent: true };
    case 'paused':
      return { label: 'Paused', tone: 'is-warn', showsLastEvent: false };
    case 'needs_setup':
      return { label: 'Needs setup', tone: 'is-warn', showsLastEvent: false };
    case 'error':
      return lastError
        ? { label: 'Needs attention', tone: 'is-err', showsLastEvent: false }
        : {
            label: `Not responding${lastEvent}`,
            tone: 'is-warn',
            showsLastEvent: lastEvent !== '',
          };
  }
}

/**
 * Browser capture (a webcam or phone camera run from a signed-in browser tab) was
 * retired. Legacy rows still render — their queued changes stay reachable in
 * Review — but nothing can make one watch again. So once one is not
 * watching, it reads the same way whatever its stored status: retired, with removal
 * (the row's Manage → "Remove camera") as the next step instead of a link to a
 * capture page that no longer exists, or setup work that could not bring it back.
 * Nothing refreshes a browser camera's last-seen time any more, so every real one
 * lands here within CAMERA_STALE_WINDOW_MS of the retirement.
 */
const RETIRED_BROWSER_CAMERA_PILL: WatchPill = {
  label: 'Retired',
  tone: 'is-warn',
  showsLastEvent: false,
};
/**
 * Also the phone's lastError, read by staff: retired browser cameras hold no
 * plan slot, and the note names who may remove one and where.
 */
function retiredBrowserCameraNote(): string {
  return `${BROWSER_CAMERA_RETIRED_REASON}, so this camera no longer watches anything and does not count toward your plan’s cameras. An owner or manager can remove it from Cameras on the web (Manage → Remove camera).`;
}

interface CameraHubAction {
  /**
   * `recheck` exists because an already-paired helper that stopped beating cannot be
   * fixed from the web app at all — only the helper machine can bring it back. The old
   * "Reconnect helper" link sent users to /camera/connect, which has no mechanism to
   * reconnect a paired agent, so it was a button that could not do its job.
   */
  kind: 'link' | 'resume' | 'recheck' | 'consent';
  label: string;
  href?: string;
  cameraId?: string;
}

/** How a Helper's last run ended, as its final heartbeat reported it. */
export interface HelperStop {
  reason: AgentStopReason;
  at: string;
  /** "just now", "5m ago", "2h ago" — computed once, from the hub's `now`. */
  ago: string;
}

/** One paired helper on the roster — an explicit machine, never "the newest one". */
export interface HelperRow {
  agentId: string;
  version: string | null;
  lastHeartbeatAt: string | null;
  state: HelperState;
  /** Cameras whose `agentRef` names this helper — what disconnecting it takes offline. */
  ownedCameraCount: number;
}

export interface CameraHubModel {
  helper: {
    state: HelperState;
    agentId: string | null;
    version: string | null;
    lastHeartbeatAt: string | null;
    nextAction: CameraHubAction | null;
    /**
     * Set only for an offline headline whose Helper said it was stopping: why,
     * when, and how long ago from this hub's own `now`, so a client clock never
     * re-words it. `helper-copy.ts` turns it into the description.
     */
    lastStop?: HelperStop | null;
  };
  /**
   * Every paired (non-revoked) helper, newest heartbeat first. `helper` above
   * is the site's one-line headline; this is the roster. It exists because the
   * headline picks "the" helper by last heartbeat, and with two online at once
   * that choice flips between page loads (#612) — so anything that must name
   * one specific machine (the version on the card, the Disconnect button)
   * reads from here, never from the headline.
   */
  helpers: HelperRow[];
  /**
   * Two or more helpers online at once. Almost always a mistake — an old
   * install left running on another computer — and it quietly breaks
   * monitoring: a camera follows whichever helper last proved a frame, so it
   * bounces between the two. The card flags it and offers a Disconnect per row.
   */
  multipleHelpersOnline: boolean;
  /** Canonical operational collection used by every count, journey and status surface. */
  cameras: CameraHubCamera[];
  /** Hidden discoveries remain available only for explicit administrative restoration. */
  dismissedCameras?: CameraHubCamera[];
  /**
   * Every unreserved room. A room that already holds a network camera stays
   * listed but cannot take another (one per room until PM-554): Move room
   * disables it and `set_room_camera` refuses it with 409 `room_has_camera`.
   */
  assignableRooms: { id: string; name: string }[];
  /** Number of real rooms, including those already occupied by another camera. */
  roomCount: number;
  /**
   * Set when the deployment cannot read camera clips (cloud recognition is not
   * configured). Nothing an operator can fix — it is server configuration — but
   * they are entitled to know why counts stopped moving rather than hunting a
   * camera fault that isn't there.
   */
  inferenceDisabled: boolean;
  inferenceDisabledReason: HostedInferenceAnswer['reason'];
  /**
   * At least one watching camera can't name products because the workspace's AI
   * credit is used up. One workspace fact behind every such row, so summaries
   * name it once.
   */
  aiCreditExhausted?: boolean;
  /**
   * The one fact the hub exists to answer: how much of this location is actually
   * being watched. `attention` is everything that is NOT watching — paused, mid-setup
   * or broken all mean the same thing to a shelf.
   */
  coverage: { watching: number; attention: number; total: number };
  totalPendingReviews: number;
  /**
   * Every agent id in this organization, revoked ones included so a just-revoked
   * link never reads as another workspace. Lower-cased. Web only: lets the
   * Desktop card tell whether this computer's runtime belongs here.
   */
  workspaceAgentIds?: string[];
}

/**
 * Cameras past setup, in a room. The web page, the watch panel and the
 * handheld all describe the runtime by this count, so it is derived once.
 * A retired browser camera is left out: the runtime never owned it and nothing
 * can make it watch, so counting it would read as a runtime fault instead of
 * "no cameras connected — add one".
 */
export function countConfiguredCameras(
  cameras: readonly Pick<CameraHubCamera, 'state' | 'connectionType'>[],
): number {
  return cameras.filter(
    (camera) => camera.state !== 'needs_setup' && !isRetiredBrowserCamera(camera),
  ).length;
}

export function buildCameraHub(input: CameraHubInput): CameraHubModel {
  const current: CameraHubInput = {
    ...input,
    cameras: input.cameras.filter((camera) => !isUnreportedDiscovery(camera, input.now)),
  };
  const helper = buildHelper(input);
  const helpers = buildHelpers(current);
  const agentsById = new Map(input.agents.map((agent) => [agent.id, agent] as const));
  const roomsById = new Map(input.rooms.map((room) => [room.id, room]));
  const camerasByRoom = new Map<string, { id: string; created_at?: string }[]>();
  for (const camera of current.cameras) {
    if (!camera.roomId) continue;
    const siblings = camerasByRoom.get(camera.roomId) ?? [];
    siblings.push({ id: camera.id, created_at: camera.createdAt });
    camerasByRoom.set(camera.roomId, siblings);
  }
  const inferenceByCamera = new Map(
    input.latestInferences.map((inference) => [inference.cameraId, inference]),
  );
  // Counted over every camera row, dismissed and unreported included: the
  // database counts each network camera that holds the room.
  const placementByCamera = new Map(
    (input.placementSummaries ?? []).map((summary) => [summary.cameraId, summary]),
  );
  const networkCamerasPerRoom = new Map<string, number>();
  for (const camera of input.cameras) {
    if (!camera.roomId || !countsAsRoomView(camera.connectionType)) continue;
    networkCamerasPerRoom.set(camera.roomId, (networkCamerasPerRoom.get(camera.roomId) ?? 0) + 1);
  }

  const allCameras = current.cameras
    .map((camera) => {
      const assignedRoom = camera.roomId ? roomsById.get(camera.roomId) : null;
      const room = assignedRoom && !isReservedRoomName(assignedRoom.name) ? assignedRoom : null;
      const latest = inferenceByCamera.get(camera.id) ?? null;
      const recentLatest =
        latest && isRecent(latest.capturedAt, input.now, CAMERA_STALE_WINDOW_MS) ? latest : null;
      const pendingReviewCount = Math.max(0, input.pendingReviewCounts[camera.id] ?? 0);
      const unrecognizedCount = Math.max(0, input.unrecognizedCounts?.[camera.id] ?? 0);
      const clipConsentNeeded =
        camera.connectionType === 'rtsp' &&
        (camera.status === 'active' || camera.status === 'paused') &&
        camera.clipConsentCurrent === false;
      const activeConsentNeeded = clipConsentNeeded && camera.status === 'active';
      const pairedAgent = camera.agentRef ? (agentsById.get(camera.agentRef) ?? null) : null;
      const resumeUpdateRequired =
        camera.connectionType === 'rtsp' &&
        camera.status === 'active' &&
        camera.monitoringResumedAt !== undefined &&
        pairedAgent !== null &&
        !isAgentVersionSupported(pairedAgent.version, RESUME_FRAME_PROOF_MIN_VERSION);
      const cameraHelperState =
        camera.connectionType === 'rtsp'
          ? resumeUpdateRequired
            ? 'update_required'
            : helperStateForAgent(pairedAgent, input.minimumAgentVersion, input.now)
          : helper.state;
      const computedState = activeConsentNeeded
        ? 'error'
        : cameraState(camera, room, cameraHelperState, recentLatest, input.now);
      const retired = isRetiredBrowserCamera({
        connectionType: camera.connectionType,
        state: computedState,
      });
      const framesFlowing = isWatching({ state: computedState });
      // Its Helper sees video but says why it is not reading what moves. No
      // reason from a current Helper means it is still starting, which is the
      // grace (WS2-D2 a); an older one never gives a reason, so it gets a generic
      // line and the update.
      const recognition = pairedAgent?.recognition;
      const notReadingReason =
        recognition?.ready === false
          ? (recognition.fault ??
            (isAgentVersionSupported(pairedAgent?.version ?? null, RECOGNITION_FAULT_MIN_VERSION)
              ? null
              : UNEXPLAINED_NOT_READING_MESSAGE))
          : null;
      const notReading =
        framesFlowing &&
        notReadingReason !== null &&
        recognition !== undefined &&
        isRecent(recognition.reportedAt, input.now, HELPER_ONLINE_WINDOW_MS);
      const captureFailed =
        computedState === 'error' &&
        camera.status === 'active' &&
        camera.connectionType === 'rtsp' &&
        cameraHelperState === 'online' &&
        hasCameraCaptureFailure(
          camera.lastSeenAt,
          camera.lastCaptureFailureAt,
          camera.monitoringResumedAt,
        );
      // A current login refusal must not hide behind an older recognition error.
      const loginNeeded = captureFailed && camera.lastCaptureFailureReason === 'login_rejected';
      const videoInterrupted = captureFailed && !recentLatest?.error;
      const waitingForResumeFrame =
        computedState === 'error' &&
        !recentLatest?.error &&
        !videoInterrupted &&
        camera.status === 'active' &&
        camera.connectionType === 'rtsp' &&
        cameraHelperState === 'online' &&
        isCameraAwaitingResumeFrame(camera.lastSeenAt, camera.monitoringResumedAt);
      const placement =
        camera.connectionType === 'rtsp' && framesFlowing
          ? placementIssue(placementByCamera.get(camera.id))
          : null;
      const condition = strongestCameraCondition({
        retired,
        clip_consent: activeConsentNeeded,
        camera_video:
          resumeUpdateRequired || loginNeeded || videoInterrupted || waitingForResumeFrame,
        // Set up and switched on, but its runtime is not online to watch it.
        runtime_stopped:
          camera.connectionType === 'rtsp' &&
          camera.status === 'active' &&
          room !== null &&
          camera.agentRef !== null &&
          cameraHelperState !== 'online',
        clip_reading_off: !input.hostedInferenceEnabled,
        not_reading: notReading,
        shares_a_room:
          room !== null &&
          countsAsRoomView(camera.connectionType) &&
          (networkCamerasPerRoom.get(room.id) ?? 0) > 1,
        // Every clip is refused before it is read, but each movement still
        // becomes a question in Review, so the camera is still watching.
        ai_credit:
          input.aiCreditExhausted === true && camera.connectionType === 'rtsp' && framesFlowing,
        camera_position: placement !== null,
      });
      const state =
        condition === 'retired' || condition === 'not_reading' ? 'error' : computedState;
      const lastError = conditionMessage(condition, {
        resumeUpdateRequired,
        loginNeeded,
        videoInterrupted,
        notReadingReason,
        roomName: room?.name ?? null,
        placement,
        clipReadingOff: !input.hostedInferenceEnabled,
        fallback: recentLatest?.error ?? null,
      });
      const hardwareName = cameraHardwareName(camera);
      const label =
        (camera.setupDismissed ? camera.removedRoomName : null) ??
        cameraDisplayName(
          room ? { ...room, cameras: camerasByRoom.get(room.id) } : null,
          camera.id,
        );
      return {
        id: camera.id,
        label,
        identity: cameraIdentity(hardwareName, label),
        connectionType: camera.connectionType,
        clipConsentNeeded,
        state,
        pill:
          conditionPill(condition, {
            loginNeeded,
            videoInterrupted,
            waitingForResumeFrame,
            watching: isWatching({ state }),
          }) ?? buildWatchPill(state, latest?.capturedAt ?? null, lastError, input.now),
        room: room ? { id: room.id, name: room.name } : null,
        lastSeenAt: camera.lastSeenAt,
        latestInferenceAt: latest?.capturedAt ?? null,
        pendingReviewCount,
        unrecognizedCount,
        lastError,
        nextAction: conditionAction(condition, {
          cameraId: camera.id,
          state,
          resumeUpdateRequired,
          loginNeeded,
          waitingForResumeFrame,
          notReadingReason,
          fallback: () =>
            cameraAction(camera.id, state, cameraHelperState, helper.state, lastError),
        }),
        condition,
        placement: condition === 'camera_position' ? placement : null,
        rediscoverable: camera.connectionType === 'rtsp',
        dismissible:
          !camera.setupDismissed &&
          camera.status === 'discovered' &&
          camera.connectionType === 'rtsp',
      };
    })
    .sort(
      (left, right) =>
        STATE_PRIORITY[left.state] - STATE_PRIORITY[right.state] ||
        left.label.localeCompare(right.label),
    );

  const dismissedIds = new Set(
    current.cameras.filter((camera) => camera.setupDismissed).map((camera) => camera.id),
  );
  const cameras = allCameras.filter((camera) => !dismissedIds.has(camera.id));
  const dismissedCameras = allCameras.filter((camera) => dismissedIds.has(camera.id));

  return {
    helper,
    helpers,
    multipleHelpersOnline: helpers.filter((row) => row.state === 'online').length > 1,
    cameras,
    dismissedCameras,
    assignableRooms: input.rooms
      .filter((room) => !isReservedRoomName(room.name))
      .map((room) => ({ id: room.id, name: room.name })),
    roomCount: input.rooms.filter((room) => !isReservedRoomName(room.name)).length,
    coverage: cameraCoverage(cameras),
    inferenceDisabled: !input.hostedInferenceEnabled && cameras.length > 0,
    inferenceDisabledReason: input.hostedInferenceEnabled
      ? null
      : (input.inferenceDisabledReason ?? 'not_configured'),
    aiCreditExhausted: anyCreditPaused(cameras),
    totalPendingReviews: allCameras.reduce((total, camera) => total + camera.pendingReviewCount, 0),
    workspaceAgentIds: input.agents.map((agent) => agent.id.toLowerCase()),
  };
}

export interface LocalCameraVideo {
  cameraId: string;
  state: 'live' | 'starting' | 'stalled';
  loginNeeded?: boolean;
}

/** One wording for this computer's video problems, shared by the camera list and live tiles. */
export function localVideoProblem(
  local: LocalCameraVideo | undefined,
): { label: string; message: string } | null {
  if (!local || local.state === 'live') return null;
  if (local.loginNeeded) return { label: 'Login needed', message: LOGIN_FAILURE_MESSAGE };
  return local.state === 'stalled'
    ? { label: 'Video interrupted', message: CAPTURE_FAILURE_MESSAGE }
    : { label: 'Waiting for video', message: 'Waiting for the camera to deliver a usable frame.' };
}

/**
 * The one name for the clip-consent step: the Cameras row, a held camera's tile, the
 * Home notice and the Desktop card all say it, so a person who follows one finds it.
 * True whether or not clip reading is on, which "turn on clip reading" was not.
 */
export const CLIP_NOTICE_ACTION_LABEL = 'Confirm the camera notice';
const CLIP_CONSENT_MESSAGE =
  'An owner or manager needs to confirm the camera notice for this camera on the Cameras page in ProcureMate Desktop.';
/** While clip reading is off, the OK still lets the camera watch; nothing names products. */
const CLIP_CONSENT_NOTICE_MESSAGE =
  'An owner or manager needs to confirm the camera notice for this camera on the Cameras page in ProcureMate Desktop. It will then watch, but product reading stays off until ProcureMate switches it on.';
const RESUME_UPDATE_MESSAGE =
  'Update ProcureMate Desktop to resume this camera and confirm fresh video.';
const UPDATE_DESKTOP_ACTION: CameraHubAction = {
  kind: 'link',
  label: 'Update ProcureMate Desktop',
  href: RUNTIME_UPDATE_HREF,
};
/**
 * A current Helper names its own reading fault in the Desktop window's words,
 * and acting on it happens on that computer. Camera setup cannot fix it, so the
 * honest action here is to look again afterwards.
 */
const NOT_READING_ACTION: CameraHubAction = { kind: 'recheck', label: 'Check again' };

/** The row's explanation for its condition; `fallback` when the condition adds none. */
function conditionMessage(
  condition: CameraCondition | null,
  facts: {
    resumeUpdateRequired: boolean;
    loginNeeded: boolean;
    videoInterrupted: boolean;
    notReadingReason: string | null;
    roomName: string | null;
    placement: PlacementIssue | null;
    clipReadingOff: boolean;
    fallback: string | null;
  },
): string | null {
  switch (condition) {
    case 'retired':
      return retiredBrowserCameraNote();
    case 'clip_consent':
      return facts.clipReadingOff ? CLIP_CONSENT_NOTICE_MESSAGE : CLIP_CONSENT_MESSAGE;
    case 'camera_video':
      return facts.resumeUpdateRequired
        ? RESUME_UPDATE_MESSAGE
        : facts.loginNeeded
          ? LOGIN_FAILURE_MESSAGE
          : facts.videoInterrupted
            ? CAPTURE_FAILURE_MESSAGE
            : RESUME_WAIT_MESSAGE;
    case 'not_reading':
      return facts.notReadingReason;
    case 'shares_a_room':
      return sharedRoomMessage(facts.roomName ?? 'This room');
    case 'ai_credit':
      return AI_CREDIT_PAUSE_MESSAGE;
    case 'camera_position':
      return facts.placement ? PLACEMENT_COPY[facts.placement] : facts.fallback;
    default:
      return facts.fallback;
  }
}

/** The row's pill for its condition, or null to read the state through `buildWatchPill`. */
function conditionPill(
  condition: CameraCondition | null,
  facts: {
    loginNeeded: boolean;
    videoInterrupted: boolean;
    waitingForResumeFrame: boolean;
    watching: boolean;
  },
): WatchPill | null {
  switch (condition) {
    case 'retired':
      return RETIRED_BROWSER_CAMERA_PILL;
    case 'clip_consent':
      return { label: 'Needs your OK', tone: 'is-warn', showsLastEvent: false };
    case 'camera_video':
      // A Desktop too old to prove fresh video reads as its state.
      if (facts.loginNeeded)
        return { label: 'Login needed', tone: 'is-warn', showsLastEvent: false };
      if (facts.videoInterrupted) {
        return { label: 'Video interrupted', tone: 'is-warn', showsLastEvent: false };
      }
      if (facts.waitingForResumeFrame) {
        return { label: 'Waiting for video', tone: 'is-warn', showsLastEvent: false };
      }
      return null;
    case 'not_reading':
      return NOT_READING_PILL;
    case 'shares_a_room':
      // Still watching; a paused or broken one keeps the pill for its state.
      return facts.watching ? SHARES_A_ROOM_PILL : null;
    case 'ai_credit':
      return AI_CREDIT_PAUSE_PILL;
    case 'camera_position':
      return { label: 'Check camera position', tone: 'is-warn', showsLastEvent: false };
    default:
      return null;
  }
}

/** The row's next action for its condition; `fallback` when the condition adds none. */
function conditionAction(
  condition: CameraCondition | null,
  facts: {
    cameraId: string;
    state: CameraOperationalState;
    resumeUpdateRequired: boolean;
    loginNeeded: boolean;
    waitingForResumeFrame: boolean;
    notReadingReason: string | null;
    fallback: () => CameraHubAction | null;
  },
): CameraHubAction | null {
  switch (condition) {
    case 'retired':
      return null;
    case 'clip_consent':
      return {
        kind: 'consent',
        label: CLIP_NOTICE_ACTION_LABEL,
        cameraId: facts.cameraId,
      };
    case 'camera_video':
      if (facts.resumeUpdateRequired) {
        return facts.state === 'error' ? UPDATE_DESKTOP_ACTION : facts.fallback();
      }
      if (facts.loginNeeded) {
        return { kind: 'link', label: 'Open camera setup', href: '/camera/connect' };
      }
      if (facts.waitingForResumeFrame) return { kind: 'recheck', label: 'Check again' };
      return facts.fallback();
    case 'not_reading':
      // An older Helper cannot say why, so updating Desktop is the way to learn.
      return facts.notReadingReason === UNEXPLAINED_NOT_READING_MESSAGE
        ? UPDATE_DESKTOP_ACTION
        : NOT_READING_ACTION;
    case 'ai_credit':
      return AI_CREDIT_ACTION;
    case 'camera_position':
      // The camera actions menu's own label and destination.
      return {
        kind: 'link',
        label: 'Edit watched area',
        href: `/camera/connect?edit_camera=${encodeURIComponent(facts.cameraId)}`,
      };
    default:
      return facts.fallback();
  }
}

/** Plan denial survives stale cloud health; local decode failures outrank recent frames. */
export function withCameraMonitoringStatus(
  hub: CameraHubModel,
  diagnostics: readonly LocalCameraVideo[],
  monitoringBlocked = false,
): CameraHubModel {
  let changed = false;
  const cameras = hub.cameras.map((camera): CameraHubCamera => {
    // A retired browser camera keeps its own explanation: no allowance or local
    // video can bring it back, so neither may relabel it.
    // Keep the consent explanation and action reachable even when local video or
    // allowance is also blocked. Clearing consent reveals the next applicable gate.
    if (isRetiredBrowserCamera(camera) || camera.clipConsentNeeded) return camera;
    if (monitoringBlocked && camera.state !== 'paused' && camera.state !== 'needs_setup') {
      changed = true;
      return {
        ...camera,
        state: 'error',
        condition: 'plan_blocked',
        placement: null,
        pill: { label: 'Monitoring paused by plan', tone: 'is-warn', showsLastEvent: false },
        lastError: null,
        nextAction: {
          kind: 'link',
          href: '/settings?tab=billing',
          label: 'Check camera allowance',
        },
      };
    }
    const local = diagnostics.find((candidate) => candidate.cameraId === camera.id);
    const staleLoginRefusal =
      camera.state === 'error' &&
      (camera.lastError === null || camera.lastError === CAPTURE_FAILURE_MESSAGE) &&
      local?.loginNeeded;
    const awaitingResume = camera.state === 'error' && camera.lastError === RESUME_WAIT_MESSAGE;
    // camera_video outranks not_reading (CAMERA_CONDITION_PRECEDENCE): a camera whose
    // Helper is not reading still has frames, and when they stop that is the fault.
    const notReading = camera.condition === 'not_reading';
    if (!isWatching(camera) && !notReading && !staleLoginRefusal && !awaitingResume) return camera;
    // Never use local video to resume a paused/removed camera or dismiss a cloud fault.
    const problem = localVideoProblem(local);
    if (!local || !problem) return camera;
    changed = true;
    return {
      ...camera,
      state: 'error',
      condition: 'camera_video',
      placement: null,
      pill: { label: problem.label, tone: 'is-warn', showsLastEvent: false },
      lastError: problem.message,
      // Video outranks used-up credit, not reading and camera position: none of
      // those rows' actions (Add AI credit, a Check again that answers about
      // reading, or moving the camera) fixes the picture.
      nextAction: local.loginNeeded
        ? { kind: 'link', label: 'Open camera setup', href: '/camera/connect' }
        : camera.condition === 'ai_credit' || camera.condition === 'camera_position' || notReading
          ? null
          : camera.nextAction,
    };
  });
  // An overlay that relabels a credit-paused row takes its summary with it.
  return changed
    ? {
        ...hub,
        cameras,
        coverage: cameraCoverage(cameras),
        aiCreditExhausted: anyCreditPaused(cameras),
      }
    : hub;
}

/** Whether a row still says used-up AI credit is why it can't name products. */
function anyCreditPaused(cameras: readonly CameraHubCamera[]): boolean {
  return cameras.some((camera) => camera.condition === 'ai_credit');
}

function cameraCoverage(cameras: readonly CameraHubCamera[]): CameraHubModel['coverage'] {
  const watching = cameras.filter(isWatching).length;
  return { watching, attention: cameras.length - watching, total: cameras.length };
}

/** "Reolink E1 Pro" — whatever discovery learned about the physical device. */
function cameraHardwareName(camera: CameraHubInput['cameras'][number]): string | null {
  const name = [camera.brand?.trim(), camera.model?.trim()].filter(Boolean).join(' ');
  return name || null;
}

/**
 * The row's distinguishing meta line: the hardware name, unless the label
 * already is the hardware name. Network addresses are deliberately left out —
 * the setup page's live view is how an operator tells two cameras apart.
 */
function cameraIdentity(hardwareName: string | null, label: string): string | null {
  return hardwareName && hardwareName !== label ? hardwareName : null;
}

function helperStateForAgent(
  agent: CameraHubInput['agents'][number] | null,
  minimumAgentVersion: string | null,
  now: Date,
): HelperState {
  if (!agent) return 'not_installed';
  // An unsupported helper cannot complete pairing: both pair endpoints fail
  // closed with `update_required`. Put that actionable requirement ahead of
  // revocation for a camera row; it still cannot be mistaken for online.
  if (!isAgentVersionSupported(agent.version, minimumAgentVersion)) {
    return 'update_required';
  }
  // Checked before liveness: a helper revoked seconds ago still has a fresh
  // heartbeat, and reporting it as online would contradict the admin's action.
  if (agent.status === 'revoked') return 'revoked';
  // A Helper that said it was stopping is offline now, not 3 minutes from now.
  if (stoppedCleanly(agent)) return 'offline';
  return isRecent(agent.lastHeartbeatAt, now, HELPER_ONLINE_WINDOW_MS) ? 'online' : 'offline';
}

/**
 * The Helper's last word was its final `offline` report. That report sets
 * `agents.status` without refreshing liveness, so the stop is at or after the
 * last heartbeat; a heartbeat after it means the Helper is running again.
 */
function stoppedCleanly(agent: CameraHubInput['agents'][number]): boolean {
  if (agent.status !== 'offline' || !agent.lastStoppedAt) return false;
  const stopped = timestamp(agent.lastStoppedAt);
  return stopped > 0 && stopped >= timestamp(agent.lastHeartbeatAt);
}

function helperStop(agent: CameraHubInput['agents'][number], now: Date): HelperStop | null {
  if (!stoppedCleanly(agent) || !agent.lastStoppedAt) return null;
  return {
    reason: agent.lastStopReason ?? 'unknown',
    at: agent.lastStoppedAt,
    ago: relativeAgeAgo(agent.lastStoppedAt, now),
  };
}

function buildHelper(input: CameraHubInput): CameraHubModel['helper'] {
  if (input.agents.length === 0) {
    return {
      state: 'not_installed',
      agentId: null,
      version: null,
      lastHeartbeatAt: null,
      nextAction: { kind: 'link', label: 'Get ProcureMate Desktop', href: '/desktop' },
    };
  }

  // A revoked helper cannot come back on its own, so it never represents the
  // site while a live one exists. Only when it is all there is does it become
  // the headline — with "pair it again" as the honest next action.
  const live = input.agents.filter((agent) => agent.status !== 'revoked');
  if (live.length === 0) {
    const newest = [...input.agents].sort(
      (left, right) => timestamp(right.lastHeartbeatAt) - timestamp(left.lastHeartbeatAt),
    )[0]!;
    return {
      state: 'revoked',
      agentId: newest.id,
      version: newest.version,
      lastHeartbeatAt: newest.lastHeartbeatAt,
      nextAction: isAgentVersionSupported(newest.version, input.minimumAgentVersion)
        ? { kind: 'link', label: 'Reconnect camera runtime', href: '/camera/connect' }
        : { kind: 'link', label: 'Update ProcureMate Desktop first', href: RUNTIME_UPDATE_HREF },
    };
  }

  const agents = [...live].sort(
    (left, right) => timestamp(right.lastHeartbeatAt) - timestamp(left.lastHeartbeatAt),
  );
  const supportedOnline = agents.find(
    (agent) =>
      isAgentVersionSupported(agent.version, input.minimumAgentVersion) &&
      !stoppedCleanly(agent) &&
      isRecent(agent.lastHeartbeatAt, input.now, HELPER_ONLINE_WINDOW_MS),
  );
  if (supportedOnline) {
    return {
      state: 'online',
      agentId: supportedOnline.id,
      version: supportedOnline.version,
      lastHeartbeatAt: supportedOnline.lastHeartbeatAt,
      nextAction: null,
    };
  }

  const newest = agents[0]!;
  if (!isAgentVersionSupported(newest.version, input.minimumAgentVersion)) {
    return {
      state: 'update_required',
      agentId: newest.id,
      version: newest.version,
      lastHeartbeatAt: newest.lastHeartbeatAt,
      nextAction: { kind: 'link', label: 'Update ProcureMate Desktop', href: RUNTIME_UPDATE_HREF },
    };
  }

  return {
    state: 'offline',
    agentId: newest.id,
    version: newest.version,
    lastHeartbeatAt: newest.lastHeartbeatAt,
    nextAction: { kind: 'recheck', label: 'Check again' },
    lastStop: helperStop(newest, input.now),
  };
}

/**
 * The roster behind the headline: every non-revoked helper, newest heartbeat
 * first, each carrying the same state a camera row derives for its owner.
 * Revoked rows are left out on purpose — they cannot come back on their own,
 * and a Disconnect for an already-disconnected helper would be a dead end.
 */
function buildHelpers(input: CameraHubInput): HelperRow[] {
  const ownedCameraCounts = new Map<string, number>();
  for (const camera of input.cameras) {
    if (!camera.agentRef) continue;
    ownedCameraCounts.set(camera.agentRef, (ownedCameraCounts.get(camera.agentRef) ?? 0) + 1);
  }
  return input.agents
    .filter((agent) => agent.status !== 'revoked')
    .sort((left, right) => timestamp(right.lastHeartbeatAt) - timestamp(left.lastHeartbeatAt))
    .map((agent) => ({
      agentId: agent.id,
      version: agent.version,
      lastHeartbeatAt: agent.lastHeartbeatAt,
      state: helperStateForAgent(agent, input.minimumAgentVersion, input.now),
      ownedCameraCount: ownedCameraCounts.get(agent.id) ?? 0,
    }));
}

function cameraState(
  camera: CameraHubInput['cameras'][number],
  room: CameraHubInput['rooms'][number] | null,
  helperState: HelperState,
  latest: CameraHubInput['latestInferences'][number] | null,
  now: Date,
): CameraOperationalState {
  if (
    camera.status === 'discovered' ||
    !room ||
    (camera.connectionType === 'rtsp' && !camera.agentRef)
  ) {
    return 'needs_setup';
  }
  if (camera.status === 'paused') return 'paused';
  if (latest?.error) return 'error';
  if (camera.connectionType === 'rtsp' && helperState !== 'online') return 'error';
  if (
    camera.status !== 'active' ||
    !hasUsableCameraVideo(
      camera.lastSeenAt,
      camera.connectionType === 'rtsp' ? camera.lastCaptureFailureAt : null,
      now,
      camera.connectionType === 'rtsp' ? camera.monitoringResumedAt : undefined,
    )
  ) {
    return 'error';
  }
  return latest ? 'monitoring' : 'connected';
}

/** Network cameras only — a retired browser camera has no next action to take. */
function cameraAction(
  cameraId: string,
  state: CameraOperationalState,
  helperState: HelperState,
  siteHelperState: HelperState,
  latestError: string | null,
): CameraHubAction | null {
  if (state === 'needs_setup') {
    return { kind: 'link', label: 'Finish setup', href: '/camera/connect' };
  }
  if (state === 'paused') {
    return { kind: 'resume', label: 'Resume monitoring', cameraId };
  }
  if (state !== 'error') return null;
  if (helperState === 'update_required') {
    return { kind: 'link', label: 'Update ProcureMate Desktop', href: RUNTIME_UPDATE_HREF };
  }
  if (helperState === 'not_installed') {
    return { kind: 'link', label: 'Get ProcureMate Desktop', href: '/desktop' };
  }
  if (helperState === 'revoked') {
    // Re-pairing mints a new Helper identity. While its next heartbeat reclaims
    // the locally persisted camera ids, send the operator into the already-live
    // Helper instead of asking them to pair a second time.
    if (siteHelperState === 'online') {
      return { kind: 'link', label: 'Open camera setup', href: '/camera/connect' };
    }
    // When the whole site's runtime is revoked, the runtime card is the headline
    // and already shows the correct recovery — "Reconnect camera runtime", or
    // "Update ProcureMate Desktop first" when the newest runtime is unsupported. A per-row copy could
    // contradict it (pair vs update), so the row defers to the card.
    if (siteHelperState === 'revoked') return null;
    // Nothing on the camera is wrong; its only helper simply has no credentials left.
    return { kind: 'link', label: 'Reconnect camera runtime', href: '/camera/connect' };
  }
  if (helperState === 'offline') {
    // Nothing in the browser can restart a helper on another machine; offer the one
    // honest action — look again — rather than a link that cannot help.
    return { kind: 'recheck', label: 'Check again' };
  }
  return {
    kind: 'link',
    label: latestError ? 'Check camera' : 'Reconnect camera',
    href: '/camera/connect',
  };
}

/**
 * A network discovery its runtime stopped reporting. Legacy browser cameras are
 * exempt: no report ever covers them, and restore_camera puts a removed one back to
 * `discovered`, so it stays listed (as retired) until someone removes it.
 */
function isUnreportedDiscovery(camera: CameraHubInput['cameras'][number], now: Date): boolean {
  if (camera.status !== 'discovered' || camera.connectionType !== 'rtsp') return false;
  // Restore returns a saved camera to `discovered`, preserving its former room.
  // Keep that deliberate setup work reachable even without a fresh discovery
  // report. Visibility is not liveness: it still needs a room and decoded video.
  if (camera.removedRoomName?.trim()) return false;
  return !isRecent(
    camera.lastReportedAt ?? camera.createdAt ?? null,
    now,
    DISCOVERY_REPORT_WINDOW_MS,
  );
}

/**
 * A legacy webcam or phone camera that is not watching — the hub's Retired row.
 * Exported so Home, the Cameras page and Argus's list name the same cameras
 * Retired.
 */
export function isRetiredBrowserCamera(camera: {
  connectionType: string;
  state: CameraOperationalState;
}): boolean {
  return isBrowserCameraConnectionType(camera.connectionType) && !isWatching(camera);
}

/**
 * The rooms that already hold a network camera, paused ones included. Until
 * cross-camera event identity exists (PM-554) a room takes one: a second would
 * leave every reading there dismiss-only, and `set_room_camera` refuses it
 * (20261018190000). A retired browser camera watches nothing and does not count.
 */
export function roomsWithNetworkCamera(
  cameras: readonly { connectionType: string; room: { id: string } | null }[],
): Set<string> {
  return new Set(
    cameras.flatMap((camera) =>
      camera.room && !isBrowserCameraConnectionType(camera.connectionType) ? [camera.room.id] : [],
    ),
  );
}

/** Watching means a live eye on a shelf — connected counts, everything else does not. */
export function isWatching(camera: { state: CameraOperationalState }): boolean {
  return camera.state === 'monitoring' || camera.state === 'connected';
}

function timestamp(value: string | null): number {
  if (!value) return 0;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function isRecent(value: string | null, now: Date, windowMs: number): boolean {
  const at = timestamp(value);
  return at > 0 && now.getTime() - at <= windowMs;
}

const STATE_PRIORITY: Record<CameraOperationalState, number> = {
  error: 0,
  needs_setup: 1,
  paused: 2,
  connected: 3,
  monitoring: 4,
};
