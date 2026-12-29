export const BROWSER_CAMERA_CONNECTION_TYPES = ['webcam', 'phone'] as const;
export type BrowserCameraConnectionType = (typeof BROWSER_CAMERA_CONNECTION_TYPES)[number];

/** Cameras captured by the signed-in browser rather than the on-site Helper. */
export function isBrowserCameraConnectionType(value: string): value is BrowserCameraConnectionType {
  return (BROWSER_CAMERA_CONNECTION_TYPES as readonly string[]).includes(value);
}

/**
 * Browser capture was retired, so a legacy webcam or phone camera can never watch
 * again. Every surface that shows one gives this same plain-language reason.
 */
export const BROWSER_CAMERA_RETIRED_REASON =
  'Webcams and phones used as cameras in a web browser are no longer supported';

/** Plain-language hardware label; unknown future values stay neutral, never mislabeled. */
export function cameraConnectionTypeLabel(value: string): string {
  switch (value) {
    case 'rtsp':
      return 'Network camera';
    case 'webcam':
      return 'Webcam';
    case 'phone':
      return 'Phone camera';
    default:
      return 'Camera';
  }
}
