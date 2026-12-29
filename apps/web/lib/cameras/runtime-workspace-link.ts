import type { CameraHelperStatus } from '@/lib/platform';

/**
 * Which workspace this computer's camera runtime is linked to, as far as this
 * page can tell. Never names the other workspace (D-WS7-7): the web only knows
 * the runtime's id is not one of this workspace's. Pure.
 */
export type RuntimeWorkspaceLink = 'this_workspace' | 'other_workspace' | 'unknown';

type RuntimeIdentity = (Pick<CameraHelperStatus, 'paired'> & { agentId?: string | null }) | null;

export function runtimeWorkspaceLink(
  status: RuntimeIdentity,
  workspaceAgentIds: readonly string[] | undefined,
): RuntimeWorkspaceLink {
  if (!status?.paired || !status.agentId || workspaceAgentIds === undefined) return 'unknown';
  const agentId = status.agentId.toLowerCase();
  return workspaceAgentIds.some((id) => id.toLowerCase() === agentId)
    ? 'this_workspace'
    : 'other_workspace';
}

/**
 * Whether camera setup may offer "Switch" after a 409 `wrong_workspace`. The
 * server's 409 for that exact id is the workspace check; requiring this
 * computer's own runtime to report the same id is what makes a forged
 * `?agent_id=` (or a crafted deep link) unable to offer a one-tap unlink.
 */
export function canOfferWrongWorkspaceSwitch(
  status: RuntimeIdentity,
  failedAgentId: string,
): boolean {
  return (
    status !== null &&
    status.paired &&
    typeof status.agentId === 'string' &&
    status.agentId.toLowerCase() === failedAgentId.toLowerCase()
  );
}
