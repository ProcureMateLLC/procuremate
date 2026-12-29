/**
 * One user-facing description of the on-site runtime's privacy boundary.
 *
 * Keep the migration download and final camera acknowledgement on this shared
 * copy: this is a legally sensitive fact, and setup surfaces must not drift
 * back to the retired promise that camera imagery could not leave this computer.
 * Since 2026-09-24 the runtime may send short image clips of a detected shelf
 * action to ProcureMate's cloud AI for identification; continuous video and
 * camera credentials stay on the facility computer. Authorized phone setup can
 * show live preview images over the facility network; it is not cloud video.
 */
export const CAMERA_PRIVACY_HEADING = 'Camera clips may be analyzed in ProcureMate’s cloud';

export const CAMERA_CLIP_ANALYSIS_DETAIL =
  'When someone reaches into the shelf area you choose, short image clips of that action, including nearby context around the shelf, may be sent through ProcureMate’s cloud to Google Gemini to identify the product. These images can include hands or people near the shelf.';

export const CAMERA_LIVE_VIEW_DETAIL =
  'Anyone signed in to ProcureMate Desktop on the facility computer can see each camera’s live view there; the live view is not recorded or sent to ProcureMate’s cloud.';

export const CAMERA_CLIP_NOTICE_SENTENCE =
  'When someone reaches into a watched shelf, short image clips may be sent to ProcureMate and Google to identify the product; people near the shelf can appear in them. Continuous video is not recorded.';

export const CAMERA_PRIVACY_DETAIL = `${CAMERA_CLIP_ANALYSIS_DETAIL} Continuous video is not sent to ProcureMate’s cloud. Authorized camera setup can show preview images on a phone over the facility network. Camera credentials stay in the facility computer’s operating-system keychain, and proposed changes still pass through ProcureMate’s review and confidence gate before counts update. ${CAMERA_LIVE_VIEW_DETAIL}`;
