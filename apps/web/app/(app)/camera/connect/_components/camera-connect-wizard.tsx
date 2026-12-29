'use client';

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ExternalLink, Loader2 } from 'lucide-react';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import {
  BRIDGE_SETUP_LAUNCH_HASH,
  BRIDGE_SETUP_LAUNCH_URL,
  BRIDGE_SETUP_URL,
} from '@/lib/camera/bridge-client';
import {
  CAMERA_PLACEMENT_HEADING,
  CAMERA_PLACEMENT_STEPS,
} from '@/lib/camera/camera-placement-copy';
import {
  CAMERA_CLIP_ANALYSIS_DETAIL,
  CAMERA_CLIP_CONSENT_VERSION,
  CAMERA_CONTINUOUS_VIDEO_NOTE,
  clipConsentDialog,
} from '@/lib/camera/camera-privacy-copy';
import type { HelperState } from '@/lib/cameras/camera-hub';
import { isWholeFrameMonitoringBox } from '@/lib/cameras/monitoring-area';
import { isDesktopCameraSetup } from '@/lib/platform';
import type { Vertical } from '@procuremate/shared-types';
import {
  noticeAsksToAcknowledge,
  type MonitoringNoticeStep as NoticeStep,
} from '@/lib/signage/notice-step';
import { MonitoringNoticeStep } from '@/components/signage/monitoring-notice-step';
import { PageHeader } from '@/components/design/page-header';
import { BackLink } from '@/components/design/back-link';
import { replaceCurrentLocation } from './camera-handoff-navigation';
import { StepCard } from './step-card';
import { reconnectRequestSchema, reconnectSnapshotSchema } from '@/lib/cameras/reassociation';
import { ROOM_HAS_CAMERA_CODE } from '@/lib/cameras/room-camera-guard';
import {
  allowanceReachedCopy,
  CAMERA_ALLOWANCE_REACHED_CODE,
  CAMERA_BILLING_HREF,
} from '@/lib/billing/camera-allowance-copy';
import { CameraPlanCallout } from '@/components/camera/camera-plan-callout';
import { isElectron } from '@/lib/platform';
import { canOfferWrongWorkspaceSwitch } from '@/lib/cameras/runtime-workspace-link';
import { runWorkspaceSwitch } from '@/lib/cameras/workspace-switch';

const emptySubscribe = () => () => {
  /* the snapshot never changes; nothing to unsubscribe */
};

/**
 * What the cloud knows about this org's Camera Helper (from the same hub model
 * `/camera` renders). It cannot tell whether the Helper is on *this* computer —
 * only whether one is heartbeating somewhere — which is exactly the distinction
 * the idle card needs: "install it" vs "open this on the Helper's computer".
 */
export interface ConnectHelperSummary {
  state: HelperState;
  version: string | null;
}

/** PM-641: the posting-notice step for this person, decided by the page. */
export interface ConnectMonitoringNotice {
  step: NoticeStep;
  vertical: Vertical;
  facilityName: string;
}

/**
 * Set when the user clicks the localhost setup link, read back on the next mount.
 * The handoff is a same-tab navigation (see #606 — no stale history loops), so when
 * nothing is listening on the loopback port the browser shows its own error page
 * and our guidance is gone. Landing back here within this window almost always
 * means that happened; a successful launch moves the user into the Helper flow.
 */
const AREA_EDIT_INTENT_KEY = 'pm-camera-area-edit-intent';
const RESTORE_INTENT_KEY = 'pm-camera-restore-intent';
const RECONNECT_INTENT_KEY = 'pm-camera-reconnect-intent';
const FINISH_INTENT_KEY = 'pm-camera-finish-intent';
const reconnectCallbackSchema = reconnectRequestSchema.extend({ token: z.string().uuid() });
const reconnectIntentSchema = z.object({
  token: z.string().uuid(),
  agentId: z.string().uuid(),
  expiresAt: z.number(),
  cameras: z.array(
    z.object({ id: z.string().uuid(), reconnect_snapshot: reconnectSnapshotSchema }),
  ),
});
const restoreSchema = z.object({
  agent_id: z.string().uuid(),
  camera_id: z.string().uuid(),
  token: z.string().uuid(),
});

const LAUNCH_ATTEMPT_KEY = 'pm-camera-helper-launch-attempted-at';
const LAUNCH_ATTEMPT_RETURN_WINDOW_MS = 60_000;

function rememberLaunchAttempt(): void {
  try {
    window.sessionStorage.setItem(LAUNCH_ATTEMPT_KEY, String(Date.now()));
  } catch {
    // Storage can be disabled; the click still navigates.
  }
}

/** True (and clears the marker) when a launch was attempted moments ago. */
function consumeRecentLaunchAttempt(now = Date.now()): boolean {
  try {
    const raw = window.sessionStorage.getItem(LAUNCH_ATTEMPT_KEY);
    if (raw === null) return false;
    window.sessionStorage.removeItem(LAUNCH_ATTEMPT_KEY);
    const at = Number(raw);
    return Number.isFinite(at) && now - at >= 0 && now - at <= LAUNCH_ATTEMPT_RETURN_WINDOW_MS;
  } catch {
    return false;
  }
}

interface ApiEnvelope<T> {
  ok?: boolean;
  data?: T;
  error?: { message?: string; code?: string };
}

type HandoffState =
  | { kind: 'idle' }
  | { kind: 'working'; message: string }
  | { kind: 'ready'; url: string; action: string; note?: string }
  | {
      kind: 'error';
      message: string;
      link?: HandoffLink;
      /** The server's code, when it named one (`wrong_workspace` changes the screen). */
      code?: string;
      /** This computer's own runtime is the one refused, so Switch may be offered. */
      switchOffer?: boolean;
      /** The refused runtime is not this computer's (a stale or crafted link). */
      staleLink?: boolean;
    };

interface HandoffLink {
  href: string;
  label: string;
}

/** A failure whose fix is one page away, shown as a button under the message. */
class HandoffLinkError extends Error {
  constructor(
    message: string,
    readonly link: HandoffLink,
  ) {
    super(message);
  }
}

/** A refusal from a setup route, keeping the code the screen depends on. */
class HandoffCodeError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
    readonly agentId: string,
  ) {
    super(message);
  }
}

const WRONG_WORKSPACE_CODE = 'wrong_workspace';

/**
 * The wrong_workspace screen. Inside Desktop, Switch is offered only when this
 * computer's own runtime reports the refused id: the id can come from the
 * page's query string or a crafted deep link, and a Switch there would unlink
 * a correctly linked computer. Older Desktops report no id and get only words.
 */
async function wrongWorkspaceState(
  agentId: string,
  workspaceName: string,
  inDesktop: boolean,
): Promise<HandoffState> {
  if (!inDesktop) {
    return {
      kind: 'error',
      code: WRONG_WORKSPACE_CODE,
      message:
        'Camera monitoring on the facility computer is linked to a different ProcureMate workspace. In ProcureMate Desktop on that computer, open Settings > Cameras and choose Switch workspace, then open camera setup again.',
    };
  }
  const status = isElectron()
    ? await window.electronAPI!.getCameraStatus().catch(() => null)
    : null;
  if (canOfferWrongWorkspaceSwitch(status, agentId)) {
    return {
      kind: 'error',
      code: WRONG_WORKSPACE_CODE,
      switchOffer: true,
      message: `Camera monitoring on this computer is linked to a different ProcureMate workspace. Switch it to ${workspaceName} to set up cameras here. The other workspace’s cameras on this computer will stop being watched.`,
    };
  }
  // Desktop says what it runs, and it is not the refused runtime: the link is
  // stale or crafted. Telling the person to switch would unlink a computer that
  // may be linked correctly, the very unlink this check exists to block.
  if (status && (!status.paired || typeof status.agentId === 'string')) {
    return {
      kind: 'error',
      code: WRONG_WORKSPACE_CODE,
      staleLink: true,
      message: status.paired
        ? 'This setup link names a camera runtime that isn’t the one on this computer, so nothing here needs switching. Open camera setup again from Cameras on this computer.'
        : 'Camera monitoring on this computer isn’t linked to a workspace yet. Open camera setup again from Cameras on this computer to link it.',
    };
  }
  // An older Desktop that reports no runtime id: instructions only.
  return {
    kind: 'error',
    code: WRONG_WORKSPACE_CODE,
    message:
      'Camera monitoring on this computer is linked to a different ProcureMate workspace. In ProcureMate, open Settings > Cameras and choose Switch workspace, then open camera setup again.',
  };
}

/** End a server sentence before appending ours, so two sentences never run together. */
function withSentenceStop(text: string): string {
  return /[.!?”"]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
}

type DesktopContext = 'checking' | 'desktop' | 'browser';

function normalizedUuid(value: string | null): string | null {
  if (!value) return null;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value
    : null;
}

async function readEnvelope<T>(response: Response): Promise<ApiEnvelope<T> | null> {
  return (await response.json().catch(() => null)) as ApiEnvelope<T> | null;
}

const finishSchema = z.object({
  agent_id: z.string().uuid(),
  camera_id: z.string().uuid(),
  key: z.string().min(1).max(500),
  room_id: z.string().uuid(),
  replace_camera_id: z.string().uuid().optional(),
  finish_token: z.string().uuid().optional(),
  consent_version: z.string().max(64).optional(),
  monitoring_box: z.object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().min(0.05).max(1),
    height: z.number().min(0.05).max(1),
  }),
});

function finishIntentValid(req: { agent_id: string; finish_token?: string }): boolean {
  try {
    const saved = z
      .object({
        token: z.string().uuid(),
        agentId: z.string().uuid(),
        expiresAt: z.number(),
      })
      .safeParse(JSON.parse(window.sessionStorage.getItem(FINISH_INTENT_KEY) ?? 'null') as unknown);
    return (
      saved.success &&
      saved.data.token === req.finish_token &&
      saved.data.agentId === req.agent_id &&
      saved.data.expiresAt > Date.now()
    );
  } catch {
    return false;
  }
}

const areaEditSchema = finishSchema
  .pick({ camera_id: true, key: true, monitoring_box: true })
  .extend({ edit_token: z.string().uuid() });

const replacementSetupSchema = z.object({
  cameras: z.array(z.object({ id: z.string().uuid(), room_id: z.string().uuid().nullable() })),
  rooms: z.array(z.object({ id: z.string().uuid(), name: z.string() })),
});

/**
 * The Helper's compensation path: its local commit failed AFTER the cloud
 * activated the camera, so the cloud must stop monitoring rather than report a
 * camera as watching that the Helper cannot serve.
 */
const pauseSchema = z.object({
  agent_id: z.string().uuid(),
  camera_id: z.string().uuid(),
  key: z.string().min(1).max(500),
});

function encodeFragmentData(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decodeFragmentData<Schema extends z.ZodType>(
  schema: Schema,
  value: string | null,
): z.infer<Schema> | null {
  if (!value) return null;
  try {
    const normalized = value.replaceAll('-', '+').replaceAll('_', '/');
    const decoded = Uint8Array.from(atob(normalized), (character) => character.charCodeAt(0));
    return schema.parse(JSON.parse(new TextDecoder().decode(decoded)) as unknown);
  } catch {
    return null;
  }
}

/**
 * Cloud half of Camera Helper setup — a single handoff card, not a step
 * sequence. Every "step" of camera setup happens in the Helper's local page;
 * this component only performs the signed-in pairing/assertion handoff and the
 * finish/pause commits the Helper sends back.
 *
 * This page deliberately never probes 127.0.0.1. Browsers treat public-site to
 * loopback fetches as a local-network permission boundary, which made a healthy
 * Helper look stopped. Camera setup opens the Helper as a top-level page.
 *
 * `monitoringNotice` (PM-641) is the posting-notice step the page decided. The
 * wizard shows it only where a person is looking, never over the clip-consent
 * dialog, and it never delays a hand-back:
 * - the plain setup card, before anyone opens setup;
 * - the `?pair=` leg, before anything is claimed, when an owner or manager has
 *   not acknowledged: this is the attended step Desktop's tray "Camera setup"
 *   reaches before linking, so the page holds there with a "Continue camera
 *   setup" button (the pairing link stays valid 15 minutes; nothing is signed
 *   until Continue, so no 5-minute assertion can lapse). Three paths reach it,
 *   and the held card's sentence is worded to be true on all of them, with no
 *   timing promise:
 *   - a first link: no camera watches until `?finish=`;
 *   - a re-link after a revoke, or after Desktop's "Switch workspace" back to
 *     the same workspace: this workspace's cameras that were watching come back
 *     on their own once the Helper reclaims them. The heartbeat route's
 *     revoked-agent reclaim moves them at once; after a switch that needs
 *     Desktop 1.1.62+ to have retired the old link (`/api/agent/unlink`, best
 *     effort), and otherwise the stale-window claim is the fallback (about 15
 *     minutes). Paused cameras stay paused;
 *   - "Switch workspace" to a different workspace: reclaim and
 *     `/api/agent/cameras` are organization-scoped, so cameras from the other
 *     workspace do not carry over and must be set up again here;
 * - the `?finish=` completion, as "Before you go: post this notice", rendered
 *   beside the ready card while the page hands straight back to the Helper.
 * The automatic legs (`?agent_id=`, pause, area, restore, reconnect, and the
 * finish leg's own progress and consent dialog) never show it. This is not a
 * hard gate: an older paired Helper goes straight to `?agent_id=`, and the
 * enforced check before a camera watches is the clip consent (#1021).
 */
export function CameraConnectWizard({
  helper,
  monitoringNotice,
  slotsFull = null,
  trialCamera = false,
  workspaceName = 'this workspace',
}: {
  helper?: ConnectHelperSummary;
  monitoringNotice?: ConnectMonitoringNotice;
  /** The signed-in workspace, named when this computer belongs to another. */
  workspaceName?: string;
  /** Every camera slot is in use (advisory; the database enforces it at Start watching). */
  slotsFull?: { trial: boolean } | null;
  /** The workspace's camera comes from the trial alone, so a refusal names what a second one needs. */
  trialCamera?: boolean;
} = {}) {
  const confirm = useConfirm();
  const searchParams = useSearchParams();
  // Only the context-isolated preload can establish desktop mode. A query
  // parameter is user-controlled and ordinary in-app links do not carry it.
  // The preload marker is set before hydration, so it is a store read: server
  // snapshot 'checking', client snapshot answers immediately.
  const desktopContext = useSyncExternalStore<DesktopContext>(
    emptySubscribe,
    () => (isDesktopCameraSetup() ? 'desktop' : 'browser'),
    () => 'checking',
  );
  const embeddedInDesktop = desktopContext === 'desktop';
  // A URL identifies a pending Helper; it does not authorize linking it.
  // The person must explicitly confirm before any claim is sent.
  const pairingAgentId = normalizedUuid(searchParams.get('pair'));
  const [desktopAgentId, setDesktopAgentId] = useState<string | null>(null);
  const requestedAgentId = normalizedUuid(searchParams.get('agent_id')) ?? desktopAgentId;
  const editCameraId = normalizedUuid(searchParams.get('edit_camera'));
  // Room context from a room page's "Connect a camera" link; forwarded to the
  // Helper so its local setup can preselect that room instead of dropping it.
  const preferredRoomId = normalizedUuid(searchParams.get('room'));
  const preferredRoomName = searchParams.get('roomName');
  const areaValue = searchParams.get('area');
  const restoreValue = searchParams.get('restore');
  const reconnectValue = searchParams.get('reconnect');
  const reconnectRequest = useMemo(
    () => decodeFragmentData(reconnectCallbackSchema, reconnectValue),
    [reconnectValue],
  );
  const restoreRequest = useMemo(
    () => decodeFragmentData(restoreSchema, restoreValue),
    [restoreValue],
  );
  const areaRequest = useMemo(() => decodeFragmentData(areaEditSchema, areaValue), [areaValue]);
  const finishValue = searchParams.get('finish');
  const finishRequest = useMemo(() => decodeFragmentData(finishSchema, finishValue), [finishValue]);
  const pauseValue = searchParams.get('pause');
  const pauseRequest = useMemo(() => decodeFragmentData(pauseSchema, pauseValue), [pauseValue]);
  const [launchAttempted, setLaunchAttempted] = useState(false);
  const [legacyHelperReturned, setLegacyHelperReturned] = useState(false);
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [handoff, setHandoff] = useState<HandoffState>(() =>
    pairingAgentId ||
    requestedAgentId ||
    finishRequest ||
    pauseRequest ||
    areaRequest ||
    restoreValue ||
    reconnectValue
      ? {
          kind: 'working',
          message: areaRequest
            ? 'Saving watched area…'
            : finishRequest
              ? 'Starting camera monitoring…'
              : pauseRequest
                ? 'Pausing camera monitoring…'
                : pairingAgentId
                  ? 'Linking camera runtime…'
                  : 'Authorizing setup…',
        }
      : { kind: 'idle' },
  );

  // The idle card only: the user clicked through to localhost moments ago and is
  // back here with no Helper round-trip marker — the local page did not open.
  const [returnedAfterLaunch, setReturnedAfterLaunch] = useState(false);
  const idle =
    !pairingAgentId &&
    !requestedAgentId &&
    !finishRequest &&
    !pauseRequest &&
    !areaRequest &&
    !restoreValue &&
    !reconnectValue;
  // PM-641: hold the `?pair=` leg on the notice until the person continues
  // (see the component comment). Only before anything is claimed or signed.
  const [pairHeld, setPairHeld] = useState(() => pairingAgentId !== null);

  useEffect(() => {
    if (!idle || !embeddedInDesktop || !window.electronAPI?.getCameraStatus) return;
    if (window.location.hash === BRIDGE_SETUP_LAUNCH_HASH) return;
    let active = true;
    // The native bridge identifies this computer; the cloud still authorizes
    // its workspace before issuing a short-lived local setup session.
    void window.electronAPI
      .getCameraStatus()
      .then((status) => {
        const agentId = normalizedUuid(status.agentId ?? null);
        if (active && status.paired && agentId) {
          setHandoff({ kind: 'working', message: 'Opening camera setup…' });
          setDesktopAgentId(agentId);
        }
      })
      .catch(() => {
        // Keep the existing manual recovery when the installed runtime is unavailable.
      });
    return () => {
      active = false;
    };
  }, [idle, embeddedInDesktop]);

  useEffect(() => {
    // Deferred one microtask so the effect body schedules no synchronous state
    // updates (react-hooks/set-state-in-effect); the URL/storage consume moves
    // with it, which changes nothing observable.
    queueMicrotask(() => {
      if (window.location.hash === BRIDGE_SETUP_LAUNCH_HASH) {
        window.history.replaceState(
          null,
          '',
          `${window.location.pathname}${window.location.search}`,
        );
        // A legacy Helper bounced us straight back; that is not a failed launch.
        consumeRecentLaunchAttempt();
        setLaunchAttempted(true);
        setLegacyHelperReturned(true);
        return;
      }
      if (idle && consumeRecentLaunchAttempt()) {
        setLaunchAttempted(true);
        setReturnedAfterLaunch(true);
      }
    });
  }, [idle]);

  useEffect(() => {
    if (desktopContext === 'checking') return;
    if (pairHeld) return;
    if (
      !pairingAgentId &&
      !requestedAgentId &&
      !finishRequest &&
      !pauseRequest &&
      !areaRequest &&
      !restoreValue &&
      !reconnectValue
    )
      return;
    let active = true;

    void (async () => {
      try {
        if (reconnectValue) {
          const saved = reconnectIntentSchema.safeParse(
            JSON.parse(window.sessionStorage.getItem(RECONNECT_INTENT_KEY) ?? 'null') as unknown,
          );
          if (
            !reconnectRequest ||
            !saved.success ||
            saved.data.token !== reconnectRequest.token ||
            saved.data.agentId !== reconnectRequest.agent_id ||
            saved.data.expiresAt <= Date.now()
          ) {
            throw new Error('Reopen camera setup to reconnect this camera securely.');
          }
          for (const [id, snapshot] of [
            [reconnectRequest.saved_camera_id, reconnectRequest.expected_saved],
            [reconnectRequest.candidate_camera_id, reconnectRequest.expected_candidate],
          ] as const) {
            const prior = saved.data.cameras.find((camera) => camera.id === id);
            if (!prior || JSON.stringify(prior.reconnect_snapshot) !== JSON.stringify(snapshot)) {
              throw new Error(
                'Camera details changed. Refresh workspace cameras, then confirm the live view again.',
              );
            }
          }
          const command = reconnectRequestSchema.strip().parse(reconnectRequest);
          const response = await fetch('/api/ui/cameras/reassociate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(command),
          });
          const result = await readEnvelope<unknown>(response);
          if (!response.ok || !result?.ok)
            throw new Error(
              result?.error?.message ?? 'Reconnect could not finish. Retry this page.',
            );
          // Retain the intent until fresh setup arrives, so a lost response can
          // replay exactly the same transaction instead of creating a new one.
        }
        if (restoreValue) {
          const saved = z
            .object({
              token: z.string().uuid(),
              agentId: z.string().uuid(),
              expiresAt: z.number(),
              cameraIds: z.array(z.string().uuid()),
            })
            .safeParse(
              JSON.parse(window.sessionStorage.getItem(RESTORE_INTENT_KEY) ?? 'null') as unknown,
            );
          if (
            !restoreRequest ||
            !saved.success ||
            saved.data.token !== restoreRequest.token ||
            saved.data.agentId !== restoreRequest.agent_id ||
            saved.data.expiresAt <= Date.now() ||
            !saved.data.cameraIds.includes(restoreRequest.camera_id)
          ) {
            throw new Error('Reopen camera setup to restore this camera securely.');
          }
          // Scope the intent to this handoff's helper and listed hidden camera.
          // The existing API rechecks current org/admin permissions and RLS.
          const response = await fetch(`/api/cameras/${restoreRequest.camera_id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ setup_dismissed: false }),
          });
          const result = await readEnvelope<unknown>(response);
          if (!response.ok || !result?.ok) {
            throw new Error(
              result?.error?.message ?? 'The camera could not be restored. Try again.',
            );
          }
          window.sessionStorage.removeItem(RESTORE_INTENT_KEY);
        }
        if (areaRequest) {
          // A shared/forged callback URL must not trigger a cookie-authenticated
          // write. Only this tab's local setup handoff receives this random token.
          if (window.sessionStorage.getItem(AREA_EDIT_INTENT_KEY) !== areaRequest.edit_token) {
            throw new Error('Reopen camera setup to edit the watched area securely.');
          }
          const response = await fetch('/api/ui/cameras/monitoring-area', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              camera_id: areaRequest.camera_id,
              bounding_box: areaRequest.monitoring_box,
            }),
          });
          const result = await readEnvelope<unknown>(response);
          if (!response.ok || !result?.ok) {
            throw new Error(
              result?.error?.message ??
                'The watched area could not be saved. Return to camera setup and try again.',
            );
          }
          if (active)
            setHandoff({
              kind: 'ready',
              action: embeddedInDesktop ? 'Return to desktop setup' : 'Return to camera setup',
              url: `${BRIDGE_SETUP_URL}#area_saved=${encodeFragmentData(areaRequest)}`,
            });
          return;
        }
        if (pauseRequest) {
          // Compensation for a Helper whose local commit failed after cloud
          // activation: pause monitoring (the same rollback the finish leg
          // uses), then hand the key back so the Helper knows it landed.
          const pauseResponse = await fetch(`/api/cameras/${pauseRequest.camera_id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: 'paused' }),
          });
          const paused = await readEnvelope<unknown>(pauseResponse);
          if (!pauseResponse.ok || !paused?.ok) {
            throw new Error(
              paused?.error?.message ??
                'Monitoring could not be paused. Open the camera hub and pause this camera there.',
            );
          }
          if (active) {
            setHandoff({
              kind: 'ready',
              action: embeddedInDesktop ? 'Return to desktop setup' : 'Return to camera setup',
              url: `${BRIDGE_SETUP_URL}#paused=${encodeURIComponent(pauseRequest.key)}`,
            });
          }
          return;
        }

        if (finishRequest) {
          // A whole-frame box is the pre-PM-450 Helper's silent default, not an
          // area anyone drew. Refuse it BEFORE anything is written, with the
          // one action that fixes it — otherwise this ships another camera that
          // watches everything and reports nothing useful.
          if (isWholeFrameMonitoringBox(finishRequest.monitoring_box)) {
            throw new Error(
              'This legacy Camera Helper is out of date — it cannot mark which shelf to watch, so the ' +
                'camera was not turned on. Install ProcureMate Desktop on that computer (it replaces the ' +
                'Helper), then run camera setup again.',
            );
          }

          const informed =
            finishIntentValid(finishRequest) &&
            finishRequest.consent_version === CAMERA_CLIP_CONSENT_VERSION;
          if (finishRequest.replace_camera_id || !informed) {
            // Share one current snapshot for replacement and clip consent.
            // Retrying activation must not disconnect the newly connected camera.
            const response = await fetch(
              `/api/ui/cameras/setup?agent_id=${finishRequest.agent_id}`,
            );
            const envelope = await readEnvelope<unknown>(response);
            const snapshot = replacementSetupSchema.safeParse(envelope?.data);
            if (!response.ok || !envelope?.ok || !snapshot.success) {
              throw new Error('Could not check the room. Reopen camera setup and try again.');
            }
            const room = snapshot.data.rooms.find(
              (candidate) => candidate.id === finishRequest.room_id,
            );
            const camera = snapshot.data.cameras.find(
              (candidate) => candidate.id === finishRequest.camera_id,
            );
            const previousCamera = snapshot.data.cameras.find(
              (candidate) => candidate.id === finishRequest.replace_camera_id,
            );
            if (
              !camera ||
              !room ||
              (finishRequest.replace_camera_id &&
                camera.room_id !== room.id &&
                previousCamera?.room_id !== room.id)
            ) {
              throw new Error(
                'The room or camera assignment changed. Reopen camera setup to choose again.',
              );
            }
            if (!active) return;
            const replacingPrevious =
              previousCamera?.room_id === room.id && previousCamera.id !== camera.id;
            // A URL can be shared or forged. Require intent on this authenticated
            // screen before a replacement may pause an existing camera.
            if (
              replacingPrevious &&
              !(await confirm({
                title: `Replace the camera in ${room.name}?`,
                description: `The camera now in ${room.name} will be paused and taken out of the room. Each room has one camera for now.`,
                confirmLabel: 'Replace camera',
              }))
            ) {
              throw new Error('Replacement canceled. The existing camera was not changed.');
            }
            if (!active) return;
            if (
              !informed &&
              !(await confirm({
                ...clipConsentDialog('Start watching'),
                title: `Start watching ${room.name}?`,
              }))
            ) {
              throw new Error('Camera setup was not finished. Nothing was changed.');
            }
            if (!active) return;
          }

          // The drawn area saves FIRST: a failure here leaves the camera
          // inactive (nothing to roll back), whereas activating first left a
          // brief window where a camera was live watching nothing in
          // particular.
          const areaResponse = await fetch('/api/ui/cameras/monitoring-area', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              camera_id: finishRequest.camera_id,
              bounding_box: finishRequest.monitoring_box,
            }),
          });
          const area = await readEnvelope<unknown>(areaResponse);
          if (!areaResponse.ok || !area?.ok) {
            throw new Error(area?.error?.message ?? 'The inventory area could not be saved.');
          }

          const activationResponse = await fetch('/api/ui/cameras/activate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              camera_id: finishRequest.camera_id,
              room_id: finishRequest.room_id,
              frame_egress_acknowledged: true,
              clip_consent_version: CAMERA_CLIP_CONSENT_VERSION,
              replace_camera_id: finishRequest.replace_camera_id,
            }),
          });
          const activation = await readEnvelope<unknown>(activationResponse);
          // Activation already succeeded in this one refusal. Complete the local
          // handoff instead of replaying activation and clearing its consent again.
          const consentNotRecorded =
            activationResponse.status === 409 &&
            activation?.error?.code === 'clip_consent_not_recorded';
          if ((!activationResponse.ok || !activation?.ok) && !consentNotRecorded) {
            // One camera per room for now: pressing Start watching again would be
            // refused the same way, so name the two ways out instead.
            if (activation?.error?.code === ROOM_HAS_CAMERA_CODE && activation.error.message) {
              throw new Error(
                `${activation.error.message} Choose another room in camera setup, or replace that camera.`,
              );
            }
            // The drawn area saved but the camera did not turn on — name the
            // state and the retry (the Helper kept its setup, so pressing
            // "Start watching" again replays this whole leg).
            if (
              activation?.error?.code === CAMERA_ALLOWANCE_REACHED_CODE &&
              activation.error.message
            ) {
              // The route's sentence is the paid plan's; a trial is told that a
              // second camera needs Pro with a card.
              const refusal = allowanceReachedCopy({ trial: trialCamera });
              throw new HandoffLinkError(trialCamera ? refusal.message : activation.error.message, {
                href: CAMERA_BILLING_HREF,
                label: refusal.label,
              });
            }
            throw new Error(
              `${withSentenceStop(activation?.error?.message ?? 'Camera activation could not be saved.')} Open camera setup and press "Start watching" again.`,
            );
          }
          if (active) {
            setHandoff({
              kind: 'ready',
              action: embeddedInDesktop ? 'Finish desktop setup' : 'Finish camera setup',
              note: consentNotRecorded ? activation?.error?.message : undefined,
              url: `${BRIDGE_SETUP_URL}#complete=${encodeFragmentData({
                key: finishRequest.key,
                camera_id: finishRequest.camera_id,
                monitoring_box: finishRequest.monitoring_box,
              })}`,
            });
          }
          return;
        }

        let agentId = reconnectRequest?.agent_id ?? restoreRequest?.agent_id ?? requestedAgentId;
        if (pairingAgentId) {
          const claimResponse = await fetch('/api/ui/cameras/pair/claim', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ agent_id: pairingAgentId, confirmed: true }),
          });
          const claim = await readEnvelope<{ agent_id?: string }>(claimResponse);
          if (!claimResponse.ok || !claim?.ok || !claim.data?.agent_id) {
            throw new Error(
              claim?.error?.message ??
                (embeddedInDesktop
                  ? 'This setup link expired. Open desktop camera setup again to get a fresh one.'
                  : 'This setup link expired. Open camera setup on the Helper computer again.'),
            );
          }
          agentId = claim.data.agent_id;
          if (active) setHandoff({ kind: 'working', message: 'Securing camera setup…' });
        }

        if (!agentId) {
          throw new Error(
            embeddedInDesktop
              ? 'Desktop camera identity is missing.'
              : 'Camera runtime identity is missing.',
          );
        }
        const assertionResponse = await fetch('/api/ui/cameras/bridge-session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agent_id: agentId }),
        });
        const assertion = await readEnvelope<{ assertion?: string }>(assertionResponse);
        if (!assertionResponse.ok || !assertion?.ok || !assertion.data?.assertion) {
          throw new HandoffCodeError(
            assertion?.error?.message ?? 'Secure camera setup could not be opened. Try again.',
            assertion?.error?.code,
            agentId,
          );
        }
        const setupResponse = await fetch(
          `/api/ui/cameras/setup?agent_id=${encodeURIComponent(agentId)}`,
        );
        const setup = await readEnvelope<unknown>(setupResponse);
        if (!setupResponse.ok || !setup?.ok || !setup.data) {
          throw new HandoffCodeError(
            setup?.error?.message ?? 'Camera and room setup could not be loaded.',
            setup?.error?.code,
            agentId,
          );
        }
        // Room context rides along in the setup payload so the Helper's local
        // page can preselect the room the user came from.
        const setupPayload =
          preferredRoomId &&
          setup.data &&
          typeof setup.data === 'object' &&
          !Array.isArray(setup.data)
            ? { ...(setup.data as Record<string, unknown>), preferred_room_id: preferredRoomId }
            : setup.data;
        if (active) {
          const editToken = crypto.randomUUID();
          window.sessionStorage.setItem(AREA_EDIT_INTENT_KEY, editToken);
          const finishToken = crypto.randomUUID();
          window.sessionStorage.setItem(
            FINISH_INTENT_KEY,
            JSON.stringify({
              token: finishToken,
              agentId,
              expiresAt: Date.now() + 30 * 60_000,
            }),
          );
          const restoreToken = crypto.randomUUID();
          const restoreCameras = z
            .object({
              cameras: z.array(
                z.object({ id: z.string().uuid(), dismissed: z.boolean().optional() }),
              ),
            })
            .safeParse(setupPayload);
          window.sessionStorage.setItem(
            RESTORE_INTENT_KEY,
            JSON.stringify({
              token: restoreToken,
              agentId,
              expiresAt: Date.now() + 30 * 60_000,
              cameraIds: restoreCameras.success
                ? restoreCameras.data.cameras
                    .filter((camera) => camera.dismissed)
                    .map((camera) => camera.id)
                : [],
            }),
          );
          const editableSetup = {
            ...(setupPayload as Record<string, unknown>),
            area_edit_token: editToken,
            ...(editCameraId ? { edit_camera_id: editCameraId } : {}),
            finish_token: finishToken,
            clip_consent: {
              version: CAMERA_CLIP_CONSENT_VERSION,
              detail: CAMERA_CLIP_ANALYSIS_DETAIL,
              video_note: CAMERA_CONTINUOUS_VIDEO_NOTE,
            },
            restore_token: restoreToken,
            reconnect_token: crypto.randomUUID(),
            reconnect_completed: !!reconnectRequest,
          };
          const reconnectCameras = z
            .object({ cameras: reconnectIntentSchema.shape.cameras })
            .safeParse(setupPayload);
          window.sessionStorage.setItem(
            RECONNECT_INTENT_KEY,
            JSON.stringify({
              token: editableSetup.reconnect_token,
              agentId,
              expiresAt: Date.now() + 30 * 60_000,
              cameras: reconnectCameras.success ? reconnectCameras.data.cameras : [],
            }),
          );
          setHandoff({
            kind: 'ready',
            action: embeddedInDesktop ? 'Return to desktop setup' : 'Return to camera setup',
            url: `${BRIDGE_SETUP_URL}#assertion=${encodeURIComponent(
              assertion.data.assertion,
            )}&setup=${encodeFragmentData(editableSetup)}`,
          });
        }
      } catch (error) {
        if (error instanceof HandoffCodeError && error.code === WRONG_WORKSPACE_CODE) {
          const state = await wrongWorkspaceState(error.agentId, workspaceName, embeddedInDesktop);
          if (active) setHandoff(state);
          return;
        }
        if (active) {
          setHandoff({
            kind: 'error',
            message: error instanceof Error ? error.message : 'Camera setup could not continue.',
            ...(error instanceof HandoffLinkError ? { link: error.link } : {}),
          });
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [
    workspaceName,
    trialCamera,
    confirm,
    desktopContext,
    embeddedInDesktop,
    finishRequest,
    areaRequest,
    pairHeld,
    pairingAgentId,
    pauseRequest,
    preferredRoomId,
    editCameraId,
    requestedAgentId,
    restoreRequest,
    restoreValue,
    reconnectRequest,
    reconnectValue,
  ]);

  useEffect(() => {
    if (handoff.kind !== 'ready') return;
    // This page was opened by the local Helper. Return to it as soon as the
    // signed handoff is ready; the visible link remains as recovery if the
    // browser declines the top-level navigation.
    replaceCurrentLocation(window.location, handoff.url);
  }, [handoff]);

  const wrongWorkspace = handoff.kind === 'error' && handoff.code === WRONG_WORKSPACE_CODE;
  // The one switch routine the Cameras page uses; Desktop confirms natively first.
  const switchToThisWorkspace = async () => {
    setSwitchError(null);
    setSwitchingWorkspace(true);
    try {
      const result = await runWorkspaceSwitch(window.electronAPI!, { linkedElsewhere: true });
      if (!result.ok) {
        // Cancel keeps this screen as it was; only a refusal has something to say.
        if (!result.canceled) setSwitchError(result.message);
        return;
      }
      await window.electronAPI!.openCameraSetup();
    } catch {
      setSwitchError(
        'This computer switched workspaces, but camera setup did not open. Open it from Cameras.',
      );
    } finally {
      setSwitchingWorkspace(false);
    }
  };
  const hasExistingRuntime =
    embeddedInDesktop || (helper !== undefined && helper.state !== 'not_installed');
  const showLocalSetup =
    !wrongWorkspace &&
    hasExistingRuntime &&
    !legacyHelperReturned &&
    handoff.kind !== 'ready' &&
    handoff.kind !== 'working';
  // The Helper's placement advice, before anyone opens setup. A return card or
  // an update prompt is past that point, so it is not repeated there.
  const showPlacementSteps =
    !legacyHelperReturned && handoff.kind !== 'ready' && handoff.kind !== 'working';

  // PM-641: the three places the notice step shows (see the component comment).
  const finishedBeforeNotice =
    finishRequest !== null &&
    handoff.kind === 'ready' &&
    noticeAsksToAcknowledge(monitoringNotice?.step);
  const notice =
    monitoringNotice && (idle || pairHeld || finishedBeforeNotice) ? (
      <MonitoringNoticeStep
        step={monitoringNotice.step}
        vertical={monitoringNotice.vertical}
        facilityName={monitoringNotice.facilityName}
        title={finishedBeforeNotice ? 'Before you go: post this notice' : undefined}
      />
    ) : null;

  const header = (
    <PageHeader
      back={<BackLink href="/camera" label="Cameras" />}
      title="Set up camera monitoring"
      subtitle={
        <>
          {preferredRoomName ? `You are connecting a camera for ${preferredRoomName}. ` : ''}
          Camera discovery, passwords, and live previews stay on the computer at your location.
        </>
      }
    />
  );

  if (pairHeld) {
    return (
      <div className="cam-onboarding-shell">
        {header}
        {notice}
        <StepCard
          title="Link this computer?"
          description={`Only continue if you just opened camera setup in ProcureMate Desktop on this computer. Linking gives that computer permission to send camera readings to ${workspaceName || 'your workspace'}. Do not continue from a setup link someone sent you.`}
        >
          <p>
            Cameras this computer was already watching for this workspace come back on their own
            after it’s linked; any other camera starts watching when you finish setting it up there.
          </p>
          <Button onClick={() => setPairHeld(false)}>Link this computer</Button>
        </StepCard>
      </div>
    );
  }

  return (
    <div className="cam-onboarding-shell">
      {header}

      {notice}

      {/* A warning before setup. On the ?finish= leg the camera is already set
          up: Start watching either succeeds or its refusal says the same thing
          with its own Billing link, so the notice would only repeat it. */}
      {slotsFull && !finishRequest ? <CameraPlanCallout allSlotsInUse={slotsFull} /> : null}

      <StepCard
        title={
          wrongWorkspace
            ? handoff.kind === 'error' && handoff.staleLink
              ? 'This setup link is out of date'
              : 'This computer belongs to another workspace'
            : legacyHelperReturned
              ? embeddedInDesktop
                ? 'Update ProcureMate Desktop'
                : 'Move to ProcureMate Desktop'
              : handoff.kind === 'ready'
                ? pauseRequest
                  ? 'Camera paused'
                  : embeddedInDesktop
                    ? 'Desktop connected'
                    : 'Camera runtime linked'
                : embeddedInDesktop
                  ? 'Open camera setup'
                  : hasExistingRuntime
                    ? 'Open camera setup'
                    : 'Get ProcureMate Desktop'
        }
        description={
          legacyHelperReturned
            ? embeddedInDesktop
              ? 'This desktop version cannot open the current camera setup.'
              : 'This legacy standalone version cannot open the current camera setup.'
            : embeddedInDesktop
              ? 'Camera monitoring is built into this app. Setup stays inside ProcureMate Desktop.'
              : hasExistingRuntime
                ? `The camera runtime ${helper?.state === 'online' ? 'is online' : 'is connected to this workspace'}${helper?.version ? ` (v${helper.version})` : ''}. Open setup on the facility computer where it is running.`
                : 'New installations use ProcureMate Desktop. Its embedded camera runtime keeps camera discovery, passwords, and live previews on the facility computer.'
        }
      >
        {handoff.kind === 'working' ? (
          <div className="flex items-center gap-3 py-4" role="status">
            <Loader2 className="h-5 w-5 animate-spin text-aqua" aria-hidden="true" />
            <span className="text-body-sm text-muted-foreground">{handoff.message}</span>
          </div>
        ) : null}

        {handoff.kind === 'error' ? (
          <p className="mb-4 text-body-sm text-destructive" role="alert">
            {handoff.message}
          </p>
        ) : null}
        {handoff.kind === 'error' && handoff.switchOffer ? (
          <div className="mb-4 flex flex-col items-start gap-2">
            <Button onClick={() => void switchToThisWorkspace()} disabled={switchingWorkspace}>
              {switchingWorkspace ? 'Switching…' : `Switch to ${workspaceName}`}
            </Button>
            {switchError ? (
              <p className="text-body-sm text-destructive" role="alert">
                {switchError}
              </p>
            ) : null}
          </div>
        ) : null}
        {handoff.kind === 'error' && handoff.link ? (
          <div className="mb-4">
            <Link href={handoff.link.href} className="pm-btn is-primary">
              {handoff.link.label}
            </Link>
          </div>
        ) : null}

        {legacyHelperReturned ? (
          <p className="mb-4 text-body-sm text-destructive" role="alert">
            {embeddedInDesktop
              ? 'ProcureMate Desktop is out of date. Install the latest signed version, then open setup again.'
              : 'This standalone Camera Helper can’t open the current camera setup. Install ProcureMate Desktop on this computer (it replaces the Helper), then open setup again.'}
          </p>
        ) : null}

        {showPlacementSteps ? (
          <section className="mb-5" aria-labelledby="camera-placement-heading">
            <h3 id="camera-placement-heading" className="cam-card-kicker">
              {CAMERA_PLACEMENT_HEADING}
            </h3>
            <ol className="cam-numbered-steps">
              {CAMERA_PLACEMENT_STEPS.map((sentence, index) => (
                <li key={sentence}>
                  <span>{index + 1}</span>
                  <p>{sentence}</p>
                </li>
              ))}
            </ol>
          </section>
        ) : null}

        {handoff.kind === 'ready' && handoff.note ? (
          <p className="mb-4 text-body-sm text-muted-foreground">{handoff.note}</p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {!legacyHelperReturned && handoff.kind === 'ready' ? (
            <Button asChild>
              <a href={handoff.url} onClick={() => setLaunchAttempted(true)}>
                {handoff.action}
                <ExternalLink className="ml-2 h-4 w-4" aria-hidden="true" />
              </a>
            </Button>
          ) : null}
          {showLocalSetup ? (
            <Button asChild>
              <a
                href={BRIDGE_SETUP_LAUNCH_URL}
                onClick={() => {
                  rememberLaunchAttempt();
                  setLaunchAttempted(true);
                }}
              >
                Open camera setup
                <ExternalLink className="ml-2 h-4 w-4" aria-hidden="true" />
              </a>
            </Button>
          ) : null}
          {/* Installs, updates and the move off a standalone Helper all use Desktop. */}
          {handoff.kind !== 'ready' && !wrongWorkspace ? (
            <Button
              asChild
              variant={legacyHelperReturned || !hasExistingRuntime ? 'default' : 'secondary'}
            >
              <Link href="/desktop">
                {legacyHelperReturned
                  ? embeddedInDesktop
                    ? 'Update ProcureMate Desktop'
                    : 'Get ProcureMate Desktop'
                  : hasExistingRuntime
                    ? 'Get the latest desktop app'
                    : 'Get ProcureMate Desktop'}
              </Link>
            </Button>
          ) : null}
        </div>

        {returnedAfterLaunch && !legacyHelperReturned ? (
          <p className="mt-4 text-body-sm text-destructive" role="status">
            {embeddedInDesktop
              ? 'Built-in camera setup did not open. Restart camera monitoring from the Cameras page, then try again.'
              : hasExistingRuntime
                ? helper?.state === 'online'
                  ? 'The local setup page did not open, so the camera runtime is not running on this computer. This workspace’s runtime is online on another computer — open camera setup there.'
                  : 'The local setup page did not open, so the camera runtime is not running on this computer. Open camera setup on the facility computer that runs ProcureMate Desktop.'
                : 'The local setup page did not open. Get ProcureMate Desktop on this facility computer, then open camera setup there.'}
          </p>
        ) : launchAttempted && !legacyHelperReturned ? (
          <p className="mt-4 text-caption text-muted-foreground" role="status">
            {embeddedInDesktop
              ? 'If setup returns here, restart camera monitoring from the Cameras page, then try again.'
              : 'If an existing standalone Helper sent you back here, install ProcureMate Desktop on this computer (it replaces the Helper), then open setup again.'}
          </p>
        ) : (
          <p className="mt-4 text-caption text-muted-foreground">
            {embeddedInDesktop
              ? 'Camera discovery, passwords, and live previews stay on this computer throughout setup.'
              : hasExistingRuntime
                ? 'Go to the facility computer running the camera runtime and open setup there.'
                : 'Install ProcureMate Desktop on the facility computer that will stay with these cameras.'}
          </p>
        )}
      </StepCard>
    </div>
  );
}
