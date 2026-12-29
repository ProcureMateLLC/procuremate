/**
 * The words the camera hub uses for the camera runtime — label, title and
 * description — and the one rule that picks them. Lifted out of the web's
 * `HelperStatusCard` so the handheld can say the same thing about the same
 * runtime (`lib/mobile/cameras.ts`); the card keeps only what is visual (the
 * icon) next to it. Pure + Supabase-free. Change the copy or the rule here,
 * and both surfaces change together.
 *
 * `HELPER_STATE_COPY` is the per-state baseline. `resolveHelperCopy` is what
 * a surface actually renders: the baseline, overridden for the situations the
 * web card decides on its own — a revoked runtime that must update before it
 * can pair again, two runtimes online at once, and an online runtime whose
 * description says how many cameras it is really watching.
 */
import type { AgentStopReason } from '@/lib/agent/heartbeat-telemetry';
import { CAMERA_PRIVACY_HEADING } from '@/lib/camera/camera-privacy-copy';
import { RUNTIME_UPDATE_HREF, type CameraHubModel, type HelperState } from './camera-hub';

export interface HelperStateCopy {
  /** The pill: "Online", "Offline", "Update required" … */
  label: string;
  title: string;
  description: string;
}

/** The pill tone class the web card paints the state with; the phone maps it to its own pill. */
export type HelperTone = 'is-pos' | 'is-aqua' | 'is-warn';

/**
 * Which branch chose the words. The five hub states, plus the two overrides
 * that are not states of their own: `update_first` (revoked, and too old to
 * pair again until updated) and `multiple_online`.
 */
export type HelperPresentation = HelperState | 'update_first' | 'multiple_online';

export interface HelperCopy extends HelperStateCopy {
  presentation: HelperPresentation;
  tone: HelperTone;
}

/**
 * The one get-ProcureMate-Desktop pitch: what the runtime does, and that clips may
 * leave. Shared by the not_installed card (web and phone) and connect-camera-callout.
 */
export const DESKTOP_RUNTIME_SUMMARY = `Its built-in camera runtime watches the shelf area you select and sends confirmed changes as proposed inventory updates for review. ${CAMERA_PRIVACY_HEADING}.`;

/**
 * How a camera runtime is updated, in the words of the button that exists. The
 * Desktop window has no "Update now": Desktop updates from its tray icon
 * (Windows) or app menu (Mac). The standalone Helper's update path is retired:
 * its last release is below the server minimum, so it moves to Desktop.
 */
export const RUNTIME_UPDATE_STEPS =
  'In ProcureMate Desktop, choose Check for updates… from the tray icon (Windows) or the ProcureMate menu (Mac). An older standalone Camera Helper can’t update itself: install ProcureMate Desktop on that computer.';

export const HELPER_STATE_COPY: Readonly<Record<HelperState, HelperStateCopy>> = {
  not_installed: {
    label: 'Not connected',
    title: 'Get ProcureMate Desktop',
    description: `Install it on one facility computer. ${DESKTOP_RUNTIME_SUMMARY}`,
  },
  online: {
    label: 'Online',
    title: 'Camera runtime is online',
    description: 'This workspace connection is ready to manage the location’s network cameras.',
  },
  offline: {
    label: 'Offline',
    title: 'Camera runtime is not reporting',
    description:
      'Turn on the facility computer and open the camera runtime. Monitoring resumes when it reconnects.',
  },
  update_required: {
    label: 'Update required',
    title: 'Update the camera runtime',
    description: `On the facility computer, update the camera runtime. ${RUNTIME_UPDATE_STEPS} Monitoring resumes after the update.`,
  },
  revoked: {
    label: 'Reconnect',
    title: 'Camera runtime was disconnected',
    description: 'Reconnect this workspace from the facility computer to restart monitoring.',
  },
};

export const HELPER_STATE_TONE: Readonly<Record<HelperState, HelperTone>> = {
  not_installed: 'is-aqua',
  online: 'is-pos',
  offline: 'is-warn',
  update_required: 'is-warn',
  revoked: 'is-warn',
};

/**
 * What an offline runtime's card says when its Helper reported why it stopped.
 * `{ago}` comes from the hub (`helper.lastStop.ago`), never a client clock.
 * A signal or an unknown reason keeps the generic offline sentence.
 */
const STOPPED_DESCRIPTION: Partial<Record<AgentStopReason, (ago: string) => string>> = {
  app_quit: (ago) =>
    `ProcureMate was closed on the facility computer ${ago}. Open ProcureMate there to resume monitoring.`,
  system_shutdown: (ago) =>
    `The facility computer was shut down ${ago}. Turn it on and open ProcureMate to resume monitoring.`,
  user_logoff: (ago) =>
    `The facility computer was signed out ${ago}. Sign back in and open ProcureMate to resume monitoring.`,
  update: (ago) =>
    `ProcureMate was installing an update on the facility computer ${ago}. If monitoring has not resumed, open ProcureMate there.`,
  restart: (ago) =>
    `Camera monitoring restarted on the facility computer ${ago} and has not reported since. Open ProcureMate there to check it.`,
};

export interface HelperCopyInput {
  helper: Pick<CameraHubModel['helper'], 'state' | 'nextAction' | 'lastStop'>;
  /** The roster — how many are online is said in the headline when more than one is. */
  helpers: readonly Pick<CameraHubModel['helpers'][number], 'state'>[];
  multipleHelpersOnline: boolean;
  /** Cameras past setup (`countConfiguredCameras`), the way the web page counts them. */
  configuredCameraCount: number;
  watchingCameraCount: number;
}

/**
 * A revoked runtime whose next step is the update link is one the server
 * refuses to pair until it updates (`buildHelper` sets that action only when
 * the version is below the minimum). Telling that person to reconnect sends
 * them into a pairing that fails closed — so the words say update first.
 */
export function helperNeedsUpdateBeforePairing(
  helper: Pick<CameraHubModel['helper'], 'state' | 'nextAction'>,
): boolean {
  return helper.state === 'revoked' && helper.nextAction?.href === RUNTIME_UPDATE_HREF;
}

export function resolveHelperCopy({
  helper,
  helpers,
  multipleHelpersOnline,
  configuredCameraCount,
  watchingCameraCount,
}: HelperCopyInput): HelperCopy {
  if (multipleHelpersOnline) {
    // Multiple computers can intentionally view a camera. Keep the single
    // counting-owner guidance and explicit roster controls without telling
    // an operator to disconnect their view-only computer.
    const onlineCount = helpers.filter((row) => row.state === 'online').length;
    return {
      presentation: 'multiple_online',
      tone: 'is-warn',
      label: `${onlineCount} online`,
      title: `${onlineCount} camera runtimes are online`,
      description:
        'Keep inventory counting on one computer per camera. On another computer, choose View camera only in Camera setup. Disconnect runtimes you no longer use.',
    };
  }
  if (helperNeedsUpdateBeforePairing(helper)) {
    return {
      presentation: 'update_first',
      tone: 'is-warn',
      label: 'Update first',
      title: 'Update before reconnecting',
      description: `Update this camera runtime on the facility computer, then reconnect it with this workspace. ${RUNTIME_UPDATE_STEPS}`,
    };
  }
  const base: HelperCopy = {
    presentation: helper.state,
    tone: HELPER_STATE_TONE[helper.state],
    ...HELPER_STATE_COPY[helper.state],
  };
  if (helper.state === 'offline' && helper.lastStop) {
    // Only the description changes, so the phone's runtime line keeps its shape.
    const stopped = STOPPED_DESCRIPTION[helper.lastStop.reason];
    return stopped ? { ...base, description: stopped(helper.lastStop.ago) } : base;
  }
  if (helper.state !== 'online') return base;
  if (configuredCameraCount === 0) {
    return {
      ...base,
      title: 'Camera runtime is online — no cameras connected',
      description: 'The runtime is ready. Add a camera and select its shelf area.',
    };
  }
  if (watchingCameraCount === 0) {
    return {
      ...base,
      description: `${configuredCameraCount} ${
        configuredCameraCount === 1 ? 'camera is' : 'cameras are'
      } configured, but none are actively watching right now.`,
    };
  }
  return {
    ...base,
    description: `${watchingCameraCount} of ${configuredCameraCount} ${
      configuredCameraCount === 1 ? 'camera' : 'cameras'
    } ${watchingCameraCount === 1 ? 'is' : 'are'} actively watching.`,
  };
}
