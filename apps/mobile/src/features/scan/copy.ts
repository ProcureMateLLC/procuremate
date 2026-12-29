import type { DevicePermission } from '../../lib/device/device-permission';

/**
 * The words the Scan screen uses around a shelf capture, shared with every
 * other surface that opens the same camera (the recount's "Capture shelf"),
 * so the permission ask and the hosted-vision disclosure read identically
 * wherever a photo is taken.
 */
export const CAMERA_ACCESS_OFF_TITLE = 'Access is off';
export const CAMERA_ACCESS_DESCRIPTION = 'ProcureMate needs camera access to read a shelf.';
export const PHOTO_ACCESS_DESCRIPTION =
  'ProcureMate needs access to your photos to read a shelf picture.';
export const CAPTURE_FAILED_TITLE = 'That capture did not finish';
export const HOSTED_VISION_DISCLOSURE =
  "Shelf photos are sent to ProcureMate's hosted vision service to be read, so they leave this building. Point the camera at stock, not at people.";

/** "Allow access" while the OS will still ask; "Open settings" once it will not. */
export function accessActionLabel(permission: DevicePermission | null): string {
  return permission?.canAskAgain === true ? 'Allow access' : 'Open settings';
}

/** The one gate the Scan screen applies before showing a camera. */
export function needsCameraAccess(permission: DevicePermission | null): boolean {
  return permission !== null && permission.status === 'denied';
}
