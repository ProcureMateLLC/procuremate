import { deviceInfoText, isSetupDismissed } from './device-info';

export interface ViewOnlyCamera {
  id: string;
  agent_ref: string | null;
  status: string;
  device_info: unknown;
}

/** Viewing never adopts a stale owner or revives a removed/replaced camera. */
export function canViewSiblingCamera(camera: ViewOnlyCamera, recipientAgentId: string): boolean {
  return Boolean(
    camera.id &&
    camera.agent_ref &&
    camera.agent_ref !== recipientAgentId &&
    (camera.status === 'active' || camera.status === 'paused') &&
    !isSetupDismissed(camera.device_info) &&
    !deviceInfoText(camera.device_info, 'reassociated_to'),
  );
}
