/**
 * The Camera Helper's own placement sentences, shown on `/camera/connect` before
 * anyone sets up a camera.
 *
 * The Helper's setup page (`agent/procuremate_agent/bridge/server.py`) owns this
 * wording: it is what a person reads while drawing and checking the watched
 * area. The web repeats it verbatim so the advice never differs between the two
 * pages; `__tests__/camera-placement-copy.test.ts` fails if either side changes.
 * Shelf views need visible hands and product labels; the drawn box cannot
 * prove how far away the camera is mounted.
 * Clips go to Google Gemini, so the camera watches a staff-only supply shelf:
 * never a sales floor or a care area, and never a medication room, where
 * resident-labelled medicines would be sent too (WS6-D7).
 */
export const CAMERA_PLACEMENT_HEADING = 'Before you set up';

export const CAMERA_SHELF_SENTENCE =
  'Point the camera at a staff-only supply shelf, away from customers, residents and patients, and never at a medication room.';

export const CAMERA_POSITION_SENTENCE =
  'Keep hands and product labels clearly visible, with room around the box for items entering or leaving.';

export const CAMERA_AREA_CHECK_SENTENCE =
  'Check that the cabinet and the product label are inside the outlined area.';

/** In setup order: choose the shelf, place the camera, then check the outlined area. */
export const CAMERA_PLACEMENT_STEPS = [
  CAMERA_SHELF_SENTENCE,
  CAMERA_POSITION_SENTENCE,
  CAMERA_AREA_CHECK_SENTENCE,
] as const;
