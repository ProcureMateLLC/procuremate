import type { CameraHelperStatus, ElectronAPI } from '@/lib/platform';

/**
 * The one routine that switches this computer's camera monitoring to another
 * workspace, shared by the Desktop runtime card and camera setup. Desktop
 * shows its own native confirmation before it unlinks anything.
 */

export type WorkspaceSwitchRefusalReason =
  'pending_evidence' | 'capture_wont_stop' | 'not_paired' | 'internal';

export const WORKSPACE_SWITCH_REFUSAL_REASONS = [
  'pending_evidence',
  'capture_wont_stop',
  'not_paired',
  'internal',
] as const satisfies readonly WorkspaceSwitchRefusalReason[];

export function workspaceSwitchRefusalReason(error: unknown): WorkspaceSwitchRefusalReason {
  const message = error instanceof Error ? error.message : '';
  return (
    WORKSPACE_SWITCH_REFUSAL_REASONS.find((reason) =>
      message.includes(`workspace_switch_refused:${reason}`),
    ) ?? 'internal'
  );
}

/**
 * `linkedElsewhere`: the computer is linked to another workspace and this one
 * is asking for it, so "this workspace remains linked" would be the wrong one.
 */
export function workspaceSwitchRefusalCopy(
  reason: WorkspaceSwitchRefusalReason,
  { linkedElsewhere = false }: { linkedElsewhere?: boolean } = {},
): string {
  switch (reason) {
    // Desktop refuses while it holds results the cloud has not accepted, held for a
    // lapsed plan or parked for days; waiting alone may never clear them.
    case 'pending_evidence':
      return linkedElsewhere
        ? 'This computer is still linked to the other workspace because it holds camera results ProcureMate hasn’t accepted yet. Someone in that workspace can check its plan and connection. If the results still cannot be sent, contact ProcureMate support.'
        : 'Camera monitoring remains linked to this workspace because this computer still holds camera results ProcureMate hasn’t accepted yet. Check the workspace’s plan and connection, then try again. If results still cannot be sent, contact ProcureMate support.';
    case 'capture_wont_stop':
      return linkedElsewhere
        ? 'Camera monitoring could not pause safely, so this computer is still linked to the other workspace. Restart ProcureMate Desktop and try again. If it still fails, contact ProcureMate support.'
        : 'Camera monitoring could not pause safely, so this workspace remains linked. Restart ProcureMate Desktop and try again. If it still fails, contact ProcureMate support.';
    case 'not_paired':
      return 'Camera monitoring is not linked yet. Open Camera setup and link this computer before switching workspaces.';
    case 'internal':
      return 'ProcureMate could not safely switch workspaces. Restart ProcureMate Desktop and try again. If it still fails, contact ProcureMate support.';
  }
}

export type WorkspaceSwitchResult =
  | { ok: true; status: CameraHelperStatus }
  /** The person chose Cancel in Desktop's confirmation: nothing changed, nothing to say. */
  | { ok: false; canceled: true; status: CameraHelperStatus }
  | { ok: false; canceled?: false; status: CameraHelperStatus | null; message: string };

/**
 * A completed switch leaves the runtime unlinked, waiting to be linked again.
 * Desktop answers its own Cancel (and a stopped runtime) with the unchanged
 * status instead of an error, so a resolved call alone is not a switch.
 */
function switched(status: CameraHelperStatus): boolean {
  return status.relinkReason === 'workspace_switch' || !status.paired;
}

/**
 * Switch, and recover from a thrown IPC the way the card always has: a switch
 * that completed before the reply was lost reads back with relinkReason
 * 'workspace_switch', which is success, never a failure to report.
 */
export async function runWorkspaceSwitch(
  api: Pick<ElectronAPI, 'switchCameraWorkspace' | 'getCameraStatus'>,
  options: { linkedElsewhere?: boolean } = {},
): Promise<WorkspaceSwitchResult> {
  try {
    const status = await api.switchCameraWorkspace();
    return switched(status) ? { ok: true, status } : { ok: false, canceled: true, status };
  } catch (error) {
    const reason = workspaceSwitchRefusalReason(error);
    let status: CameraHelperStatus | null = null;
    try {
      status = await api.getCameraStatus();
      if (status.relinkReason === 'workspace_switch') return { ok: true, status };
    } catch {
      // The closed refusal reason still gives a safe recovery action even if
      // the follow-up status read cannot reach the embedded runtime.
    }
    return { ok: false, status, message: workspaceSwitchRefusalCopy(reason, options) };
  }
}
