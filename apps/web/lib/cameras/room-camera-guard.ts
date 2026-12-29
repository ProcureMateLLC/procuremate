import { isBrowserCameraConnectionType } from '@/lib/cameras/connection-type';

/**
 * One network camera per room until cross-camera event identity exists
 * (PM-554). The database enforces it: `set_room_camera` (20261018190000), which
 * every assignment path reaches (room moves, activation and replacement, the
 * phone setup commit), refuses a second network camera. This module only
 * explains that refusal and the rooms that already hold two. Pure.
 */

/** The 409 code every assignment route answers when the room already has a camera. */
export const ROOM_HAS_CAMERA_CODE = 'room_has_camera';

/** The 409 code `/api/agent/recognize` answers for a clip from a room with two cameras. */
export const ROOM_HAS_MULTIPLE_CAMERAS_CODE = 'room_has_multiple_cameras';

export const ROOM_HAS_MULTIPLE_CAMERAS_MESSAGE =
  'More than one camera watches this room, so its readings can’t change counts. Move or remove one camera.';

const REFUSAL_PREFIX = 'conflict: ';
const REFUSAL_SUFFIX = ' already has a camera. Replace it or choose another room.';

/**
 * Whether a camera counts as a view of its room. Any status counts, paused and
 * discovered included, exactly as the review gate counts them; a retired
 * browser camera watches nothing.
 */
export function countsAsRoomView(connectionType: string): boolean {
  return !isBrowserCameraConnectionType(connectionType);
}

/**
 * The database's "already has a camera" sentence without its `conflict: `
 * prefix, or null for any other error.
 */
export function roomHasCameraRefusal(message: string | null | undefined): string | null {
  const text = (message ?? '').trim();
  if (!text.startsWith(REFUSAL_PREFIX) || !text.endsWith(REFUSAL_SUFFIX)) return null;
  const sentence = text.slice(REFUSAL_PREFIX.length);
  return sentence.length > REFUSAL_SUFFIX.length ? sentence : null;
}

/** A room that already holds two network cameras (other environments or direct SQL). */
export function sharedRoomMessage(roomName: string): string {
  return `${roomName} has more than one camera, so readings here can’t change counts. Move or remove one camera.`;
}
