'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CheckCircle2, MonitorCog, RefreshCw, TriangleAlert } from 'lucide-react';
import type { CameraHelperStatus, StartupPreferenceState } from '@/lib/platform';
import { isElectron } from '@/lib/platform';
import { CAMERA_SETUP_NOT_ON_TITLE, CAMERA_SETUP_SUPPORT_MAILTO } from '@/lib/camera/availability';
import {
  runtimeWorkspaceLink,
  type RuntimeWorkspaceLink,
} from '@/lib/cameras/runtime-workspace-link';
import { runWorkspaceSwitch } from '@/lib/cameras/workspace-switch';
import { CLIP_NOTICE_ACTION_LABEL } from '@/lib/cameras/camera-hub';

function unavailableStatus(): CameraHelperStatus {
  return {
    phase: 'degraded',
    version: null,
    paired: false,
    discoveredCameraCount: 0,
    configuredCameraCount: 0,
    monitoringFault: 'ProcureMate could not reach built-in camera monitoring. Try restarting it.',
    cloudError: null,
    storageWarning: null,
    authenticationRequired: null,
    relinkReason: null,
    pairingCodeExpired: false,
    droppedResultsTotal: 0,
    droppedResultsSinceReport: 0,
    runtimeWarning: null,
    restartCount: 0,
    updatedAt: new Date().toISOString(),
  };
}

function startupPreferenceFromEnabled(enabled: boolean): StartupPreferenceState {
  return { enabled, status: enabled ? 'enabled' : 'disabled' };
}

function startupButtonLabel(state: StartupPreferenceState): string {
  if (state.status === 'needs_approval') return 'Allow start at login in system settings';
  if (state.status === 'disabled_by_os') return 'Open Startup Apps settings';
  if (state.status === 'unavailable_location') return 'Move to Applications to start at login';
  if (state.status === 'misconfigured') return 'Repair start at login';
  return state.enabled ? 'Starts with this computer: On' : 'Starts with this computer: Off';
}

function startupActionCopy(state: StartupPreferenceState): string {
  if (state.status === 'unavailable_location') {
    return 'Move ProcureMate to Applications, reopen it there, then turn on start at login.';
  }
  if (state.status === 'needs_approval' || state.status === 'disabled_by_os') {
    return 'Allow ProcureMate in your computer’s Login Items or Startup Apps settings.';
  }
  return 'ProcureMate could not change start at login. Your previous setting is unchanged.';
}

function statusCopy(
  status: CameraHelperStatus,
  canManage: boolean,
  monitoringBlocked: boolean,
  {
    link,
    workspaceName,
    helperSetupEnabled,
    consentHeldCount = 0,
  }: {
    link: RuntimeWorkspaceLink;
    workspaceName: string;
    helperSetupEnabled: boolean;
    consentHeldCount?: number;
  },
) {
  // An admin whose Camera setup is not switched on yet: setup opens the gated
  // page, so every "open Camera setup" becomes the support path, and nothing
  // offers a switch that would leave this computer unlinked with no way back.
  const setupGated = canManage && !helperSetupEnabled;
  // Linked to another workspace: nothing below describes this workspace's
  // cameras, so it leads. The other workspace is never named (D-WS7-7).
  if (link === 'other_workspace') {
    return {
      tone: 'is-warn',
      label: 'Other workspace',
      title: 'This computer is watching cameras for a different workspace',
      description: !canManage
        ? `Camera monitoring on this computer is linked to another ProcureMate workspace. Ask an admin to switch it to ${workspaceName}.`
        : setupGated
          ? `Camera monitoring on this computer is linked to another ProcureMate workspace, so it is not watching ${workspaceName}’s cameras. Camera setup isn’t switched on for you yet, so switching now would leave this computer unlinked. Email support@procuremateai.com and ProcureMate will move it to ${workspaceName} with you.`
          : `Camera monitoring on this computer is linked to another ProcureMate workspace, so it is not watching ${workspaceName}’s cameras. Switch it to ${workspaceName} to set up cameras here. The other workspace’s cameras on this computer will stop being watched.`,
      icon: TriangleAlert,
    };
  }
  const setupAction = !canManage
    ? 'Ask an admin to open Camera setup and fix the connection.'
    : setupGated
      ? 'Email support@procuremateai.com and ProcureMate will fix the connection with you.'
      : 'Open Camera setup to fix the connection.';
  if (status.storageWarning) {
    return {
      tone: 'is-warn',
      label: 'Needs attention',
      title: 'Camera evidence needs attention',
      description: `${status.storageWarning} ${setupAction}`,
      icon: TriangleAlert,
    };
  }
  if (monitoringBlocked) {
    return {
      tone: 'is-warn',
      label: 'Paused',
      title: 'Camera monitoring is paused by your plan',
      description: canManage
        ? 'Check your workspace’s camera allowance in Billing to resume monitoring.'
        : 'Ask an admin to check the workspace’s camera allowance in Billing to resume monitoring.',
      icon: TriangleAlert,
    };
  }
  if (status.runtimeWarning) {
    return {
      tone: 'is-warn',
      label: 'Needs attention',
      title: 'Built-in camera monitoring needs attention',
      description: canManage
        ? status.runtimeWarning
        : 'Built-in camera monitoring needs an admin to recover it. Ask an admin to open Camera settings and use the recovery controls.',
      icon: TriangleAlert,
    };
  }
  if (status.monitoringFault) {
    return {
      tone: 'is-warn',
      label: 'Needs attention',
      title: 'Built-in camera monitoring is recovering',
      description: status.monitoringFault,
      icon: TriangleAlert,
    };
  }
  if (status.authenticationRequired || status.relinkReason) {
    const workspaceSwitch = status.relinkReason === 'workspace_switch';
    return {
      tone: 'is-warn',
      label: 'Link required',
      title: workspaceSwitch
        ? 'Link camera monitoring to its new workspace'
        : 'Link camera monitoring again',
      description: workspaceSwitch
        ? `You chose to switch workspaces after ProcureMate finished sending all queued camera evidence. Camera settings and camera logins remain on this computer. ${setupAction}`
        : status.authenticationRequired
          ? `${status.authenticationRequired} ${setupAction}`
          : `ProcureMate stopped accepting this computer’s secure link. Camera settings and pending results remain on this computer. ${setupAction}`,
      icon: TriangleAlert,
    };
  }
  if (status.pairingCodeExpired) {
    return {
      tone: 'is-warn',
      label: 'Link required',
      title: 'The camera setup link expired',
      description: setupGated
        ? setupAction
        : `${setupAction} A fresh setup link will be created there.`,
      icon: TriangleAlert,
    };
  }
  if (status.droppedResultsSinceReport > 0) {
    const resultLabel = status.droppedResultsSinceReport === 1 ? 'result was' : 'results were';
    return {
      tone: 'is-warn',
      label: 'Needs review',
      title: 'Some camera results could not be delivered',
      description: `${status.droppedResultsSinceReport} queued camera ${resultLabel} removed after delivery could not complete. ${setupAction}`,
      icon: TriangleAlert,
    };
  }
  if (status.cloudError) {
    return {
      tone: 'is-warn',
      label: 'Connecting',
      title: 'Camera monitoring is reconnecting to ProcureMate',
      description: status.cloudError,
      icon: TriangleAlert,
    };
  }
  if (status.phase === 'degraded') {
    return {
      tone: 'is-warn',
      label: 'Needs attention',
      title: 'Built-in camera monitoring is recovering',
      description: 'ProcureMate is restarting camera monitoring automatically.',
      icon: TriangleAlert,
    };
  }
  if (status.phase === 'starting') {
    return {
      tone: 'is-aqua',
      label: 'Starting',
      title: 'Starting built-in camera monitoring',
      description:
        'ProcureMate is reconnecting to the cameras on this network and getting product recognition ready.',
      icon: MonitorCog,
    };
  }
  if (status.phase === 'stopped') {
    return {
      tone: 'is-warn',
      label: 'Stopped',
      title: 'Camera monitoring is stopped',
      description: canManage
        ? 'Restart monitoring here—there is no separate Camera Helper to open.'
        : 'Ask an admin to restart camera monitoring from this computer.',
      icon: TriangleAlert,
    };
  }
  if (!status.paired && setupGated) {
    // The gated page says the same thing; a setup button would only lead there.
    // Staff never link a computer themselves, so they still ask an admin below.
    return {
      tone: 'is-aqua',
      label: 'Setup needed',
      title: CAMERA_SETUP_NOT_ON_TITLE,
      description:
        'Email support@procuremateai.com and ProcureMate will switch it on and connect your camera with you.',
      icon: MonitorCog,
    };
  }
  if (!status.paired) {
    return {
      tone: 'is-aqua',
      label: 'Setup needed',
      title: 'Link built-in camera monitoring',
      description: canManage
        ? 'Open Camera setup to connect this computer to your workspace.'
        : 'Ask an admin to link this computer to your workspace.',
      icon: MonitorCog,
    };
  }
  if (status.diagnostics?.warning) {
    const descriptions = {
      login: `A camera refused its saved login, so ProcureMate now tries it only every 10 minutes to avoid locking the camera. ${
        !canManage
          ? 'If its password did not change, unplug the camera for 10 seconds. Otherwise, ask an admin to enter the new login in Camera setup.'
          : setupGated
            ? 'If its password did not change, unplug the camera for 10 seconds. Otherwise, email support@procuremateai.com and ProcureMate will enter the new login with you.'
            : 'If its password changed, open Camera setup, choose Check live view, and enter the new login. If not, unplug the camera for 10 seconds, then choose Check live view.'
      }`,
      stalled: `A camera has stopped delivering usable video. ProcureMate will reconnect automatically. Check its power and network connection. ${setupAction}`,
      overloaded:
        'This computer is falling behind on camera processing. Some actions may need review. Reduce the number of active cameras and check Review changes before trusting counts.',
      delayed:
        'Product recognition is taking longer than two minutes. Keep ProcureMate open and check Review changes. Contact ProcureMate if the delay continues.',
      failed:
        'Some camera processing failed. Check Review changes and the shelf counts. If this keeps happening, restart monitoring or contact ProcureMate.',
      unavailable:
        'ProcureMate could not read camera health. Restart monitoring to check video and product recognition again.',
    };
    return {
      tone: 'is-warn',
      label: 'Needs attention',
      title:
        status.diagnostics.warning === 'login' ? 'Camera login needed' : 'Check camera monitoring',
      description: descriptions[status.diagnostics.warning],
      icon: TriangleAlert,
    };
  }
  if (status.configuredCameraCount === 0 && consentHeldCount > 0) {
    // Nothing is paused: these cameras wait for their clip OK, so name that instead.
    const cameras = consentHeldCount === 1 ? 'A camera is' : `${consentHeldCount} cameras are`;
    return {
      tone: 'is-warn',
      label: 'Needs your OK',
      title: `${cameras} waiting for the camera notice`,
      description: canManage
        ? `${CLIP_NOTICE_ACTION_LABEL} on the Cameras page. Watching starts the next time ProcureMate Desktop checks in.`
        : 'Ask an owner or manager to confirm the camera notice on the Cameras page.',
      icon: TriangleAlert,
    };
  }
  if (status.configuredCameraCount === 0) {
    return {
      tone: 'is-aqua',
      label: 'Idle',
      title: 'Camera monitoring is idle',
      description: !canManage
        ? 'Ask an admin to resume monitoring or connect a camera.'
        : setupGated
          ? 'Resume a paused camera below, or email support@procuremateai.com and ProcureMate will connect a camera with you.'
          : 'Resume a paused camera below, or open Camera setup to connect a camera.',
      icon: MonitorCog,
    };
  }
  return {
    tone: 'is-pos',
    label: 'Running',
    title: 'Camera monitoring is built into ProcureMate',
    description: `${status.configuredCameraCount} ${status.configuredCameraCount === 1 ? 'camera is' : 'cameras are'} configured for monitoring.${link === 'this_workspace' ? ` Linked to ${workspaceName}.` : ''}`,
    icon: CheckCircle2,
  };
}

export function DesktopRuntimeStatus({
  canManage,
  cameraNames = {},
  monitoringBlocked = false,
  onStatusChange,
  compact = false,
  workspaceName = 'this workspace',
  workspaceAgentIds,
  helperSetupEnabled = true,
  consentHeldCount = 0,
}: {
  canManage: boolean;
  compact?: boolean;
  /** Active cameras held for their clip OK; Desktop is idle because of them, not a pause. */
  consentHeldCount?: number;
  /** The signed-in workspace, named in the link and switch copy. */
  workspaceName?: string;
  /** `CameraHubModel.workspaceAgentIds`: every runtime id this workspace owns. */
  workspaceAgentIds?: readonly string[];
  /** Whether this person may run Helper setup; gated sessions get the support path. */
  helperSetupEnabled?: boolean;
  cameraNames?: Readonly<Record<string, string>>;
  monitoringBlocked?: boolean;
  onStatusChange?: (status: CameraHelperStatus | null) => void;
}) {
  const [status, setStatus] = useState<CameraHelperStatus | null>(null);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [startupPreference, setStartupPreference] = useState<StartupPreferenceState | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false);
  const [updatingStartup, setUpdatingStartup] = useState(false);
  const [openingSetup, setOpeningSetup] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const router = useRouter();
  const [refreshPending, startRefresh] = useTransition();
  const [confirmedAgentId, setConfirmedAgentId] = useState<string | null>(null);
  // One fresh read per runtime id, however often this re-renders meanwhile.
  const refreshRequestedFor = useRef<string | null>(null);

  // The page's agent ids were read when it rendered; right after this computer
  // links a new identity they are stale. Before saying "other workspace" (and
  // offering a switch that unlinks it), confirm with a fresh server read.
  const rawLink = runtimeWorkspaceLink(status, workspaceAgentIds);
  const agentId = status?.agentId ?? null;
  useEffect(() => {
    if (rawLink !== 'other_workspace' || !agentId || refreshRequestedFor.current === agentId) {
      return;
    }
    refreshRequestedFor.current = agentId;
    startRefresh(() => {
      setConfirmedAgentId(agentId);
      router.refresh();
    });
  }, [rawLink, agentId, router]);
  const link: RuntimeWorkspaceLink =
    rawLink === 'other_workspace' && (refreshPending || confirmedAgentId !== agentId)
      ? 'unknown'
      : rawLink;

  useEffect(() => {
    if (!isElectron()) return;
    let active = true;
    let receivedUpdate = false;
    const desktop = window.electronAPI!;
    const unsubscribe = desktop.onCameraUpdate((next) => {
      receivedUpdate = true;
      if (active) setStatus(next);
    });
    void desktop
      .getCameraStatus()
      .then((next) => {
        if (active && !receivedUpdate) setStatus(next);
      })
      .catch(() => {
        if (active && !receivedUpdate) setStatus(unavailableStatus());
      });
    void desktop
      .getAppVersion()
      .then((version) => {
        if (active) setAppVersion(version);
      })
      .catch(() => undefined);
    const startupPreferencePromise = desktop.getStartupPreference
      ? desktop.getStartupPreference()
      : desktop.getOpenAtLogin().then(startupPreferenceFromEnabled);
    void startupPreferencePromise
      .then((preference) => {
        if (active) setStartupPreference(preference);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    onStatusChange?.(status);
  }, [onStatusChange, status]);

  if (!status) return null;
  const copy = statusCopy(status, canManage, monitoringBlocked, {
    link,
    workspaceName,
    helperSetupEnabled,
    consentHeldCount,
  });
  const linkedElsewhere = link === 'other_workspace';
  const Icon = copy.icon;

  const restart = async () => {
    setActionError(null);
    setRestarting(true);
    try {
      setStatus(await window.electronAPI!.restartCameraHelper());
    } catch {
      setStatus(unavailableStatus());
    } finally {
      setRestarting(false);
    }
  };

  const switchWorkspace = async () => {
    setActionError(null);
    setSwitchingWorkspace(true);
    try {
      const result = await runWorkspaceSwitch(window.electronAPI!, { linkedElsewhere });
      if (result.status) setStatus(result.status);
      // Cancel in Desktop's confirmation changes nothing and needs no message.
      if (!result.ok && !result.canceled) setActionError(result.message);
    } finally {
      setSwitchingWorkspace(false);
    }
  };

  const toggleStartup = async () => {
    if (startupPreference === null) return;
    setActionError(null);
    setUpdatingStartup(true);
    try {
      if (
        startupPreference.status === 'needs_approval' ||
        startupPreference.status === 'disabled_by_os'
      ) {
        if (!window.electronAPI!.openStartupSettings) {
          throw new Error('This desktop release cannot open startup settings');
        }
        await window.electronAPI!.openStartupSettings();
        setActionError(startupActionCopy(startupPreference));
        return;
      }
      if (startupPreference.status === 'unavailable_location') {
        setActionError(startupActionCopy(startupPreference));
        return;
      }

      const enabled = await window.electronAPI!.setOpenAtLogin(
        startupPreference.status === 'misconfigured' ? true : !startupPreference.enabled,
      );
      const confirmed = window.electronAPI!.getStartupPreference
        ? await window.electronAPI!.getStartupPreference()
        : startupPreferenceFromEnabled(enabled);
      setStartupPreference(confirmed);
    } catch {
      let confirmed = startupPreference;
      try {
        if (window.electronAPI!.getStartupPreference) {
          confirmed = await window.electronAPI!.getStartupPreference();
          setStartupPreference(confirmed);
        }
      } catch {
        // Keep the last confirmed setting if the native refresh also fails.
      }
      setActionError(startupActionCopy(confirmed));
    } finally {
      setUpdatingStartup(false);
    }
  };

  const openSetup = async () => {
    setActionError(null);
    setOpeningSetup(true);
    try {
      await window.electronAPI!.openCameraSetup();
    } catch {
      setActionError(
        'ProcureMate could not open camera setup. Try again, or restart monitoring if setup still will not open.',
      );
    } finally {
      setOpeningSetup(false);
    }
  };

  if (compact) {
    if (copy.tone === 'is-pos') return null;
    return (
      <div className="pm-home-camera-notice" role="status">
        <Icon size={16} aria-hidden="true" />
        <span>{copy.title}</span>
        <Link href="/settings/cameras" className="pm-teal-link">
          {canManage ? 'Open settings' : 'View status'}
        </Link>
      </div>
    );
  }

  return (
    <section className="cam-helper" aria-labelledby="desktop-camera-runtime-title">
      <div className="cam-card-heading">
        <span className={`cam-card-icon ${copy.tone}`} aria-hidden="true">
          <Icon />
        </span>
        <div className="min-w-0 flex-1">
          <div className="cam-card-kicker">
            <span>ProcureMate desktop</span>
            <span className={`pm-pill ${copy.tone}`}>{copy.label}</span>
          </div>
          <h2 id="desktop-camera-runtime-title" className="cam-card-title">
            {copy.title}
          </h2>
        </div>
      </div>
      <p className="cam-card-copy">{copy.description}</p>
      {!monitoringBlocked &&
        !linkedElsewhere &&
        status.diagnostics?.cameras.map((camera) => (
          <p key={camera.cameraId} className="cam-card-copy">
            {cameraNames[camera.cameraId] ?? 'Local camera'}
            {' · '}
            <span
              className={`pm-pill ${camera.state === 'live' ? 'is-pos' : camera.state === 'stalled' ? 'is-warn' : 'is-aqua'}`}
            >
              {camera.state === 'live'
                ? 'Live video'
                : camera.loginNeeded
                  ? 'Login needed'
                  : camera.state === 'stalled'
                    ? 'Video interrupted'
                    : 'Waiting for video'}
            </span>
            {camera.frameAgeSeconds !== null
              ? ` · Last frame ${Math.floor(camera.frameAgeSeconds)}s ago`
              : null}
          </p>
        ))}
      {!linkedElsewhere && status.diagnostics?.frames && status.diagnostics.events ? (
        <details className="cam-card-copy">
          <summary>Camera processing details</summary>
          <p>{status.diagnostics.events.queued} recognition tasks waiting.</p>
          <p>
            {status.diagnostics.events.dropped} recognition tasks could not enter the queue this
            run.
          </p>
          <p>
            {status.diagnostics.frames.dropped} frame samples skipped, including{' '}
            {status.diagnostics.frames.replaced} replaced by newer frames.
          </p>
          <p>
            {status.diagnostics.lastResultSeconds === null
              ? 'No local result timing measured this run.'
              : `Latest action reached the local delivery queue in ${status.diagnostics.lastResultSeconds.toFixed(1)}s. Cloud delivery and inventory approval are separate.`}
          </p>
        </details>
      ) : null}
      {appVersion || status.version ? (
        <p className="cam-card-copy text-xs">
          {appVersion ? `Desktop v${appVersion}` : 'ProcureMate Desktop'}
          {status.version ? ` · Camera runtime v${status.version}` : ''}
        </p>
      ) : null}
      {actionError ? (
        <p className="cam-card-copy" role="alert">
          {actionError}
        </p>
      ) : null}
      {canManage ? (
        <div className="cam-helper-actions">
          {linkedElsewhere && helperSetupEnabled ? (
            // One way: this button. The separate Switch workspace is hidden below.
            <button
              type="button"
              className="pm-btn is-aqua"
              onClick={() => void switchWorkspace()}
              disabled={switchingWorkspace || restarting}
            >
              {switchingWorkspace ? 'Switching…' : `Switch to ${workspaceName}`}
            </button>
          ) : monitoringBlocked ? (
            <Link href="/settings?tab=billing" className="pm-btn is-aqua">
              Check camera allowance
            </Link>
          ) : linkedElsewhere || (!status.paired && !helperSetupEnabled) ? (
            <a href={CAMERA_SETUP_SUPPORT_MAILTO} className="pm-btn is-aqua">
              Email ProcureMate
            </a>
          ) : (
            <>
              <button
                type="button"
                className="pm-btn"
                onClick={() => void restart()}
                disabled={restarting || switchingWorkspace}
              >
                <RefreshCw aria-hidden="true" className="h-4 w-4" />
                {restarting ? 'Restarting…' : 'Restart monitoring'}
              </button>
              {helperSetupEnabled ? (
                <button
                  type="button"
                  className="pm-btn is-aqua"
                  onClick={() => void openSetup()}
                  disabled={openingSetup || restarting || switchingWorkspace}
                >
                  {openingSetup ? 'Opening setup…' : 'Camera setup'}
                </button>
              ) : (
                // Camera setup would open the gated page; its one way forward is this.
                <a href={CAMERA_SETUP_SUPPORT_MAILTO} className="pm-btn is-aqua">
                  Email ProcureMate
                </a>
              )}
            </>
          )}
          {status.paired && !linkedElsewhere && helperSetupEnabled ? (
            <button
              type="button"
              className="pm-btn"
              onClick={() => void switchWorkspace()}
              disabled={switchingWorkspace || restarting}
            >
              {switchingWorkspace ? 'Switching…' : 'Switch workspace'}
            </button>
          ) : null}
          {startupPreference !== null ? (
            <button
              type="button"
              className="pm-btn"
              aria-pressed={startupPreference.enabled}
              onClick={() => void toggleStartup()}
              disabled={updatingStartup}
            >
              {updatingStartup ? 'Saving…' : startupButtonLabel(startupPreference)}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
