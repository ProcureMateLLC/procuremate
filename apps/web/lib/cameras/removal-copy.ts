/** Shared by the camera list and Argus's confirmation card. */
export const CAMERA_REMOVAL_DESCRIPTION =
  'Monitoring stops and the camera leaves the active list. Existing detection history, saved images and pending reviews are kept, and inventory counts stay unchanged. Cameras with history stay hidden until you restore them. A camera without history is deleted.';

/**
 * The same, for a legacy webcam or phone camera. It was not watching, so nothing
 * stops; and the hidden list offers it no Restore (it could only come back
 * retired), so the text promises none.
 */
export const BROWSER_CAMERA_REMOVAL_DESCRIPTION =
  'The camera leaves the active list. Existing detection history, saved images and pending reviews are kept, and inventory counts stay unchanged. Webcam and phone cameras can’t be restored. A camera without history is deleted.';
