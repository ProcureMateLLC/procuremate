import type { CameraHubCamera } from './camera-hub';
import { isBrowserCameraConnectionType } from './connection-type';

/**
 * How Home lays out its live camera tiles (PM-643). The camera hub renders this as its
 * grid's `data-home-layout`; the dashboard page reads the same rule, before the client
 * hub renders, to decide whether the camera row may widen past Home's 780px column.
 *
 * - one camera fills the row;
 * - two and four are pairs (four as a 2×2);
 * - three and five or more are threes, which needs a row of at least 1080px.
 */
export type HomeCameraLayout = 'single' | 'two' | 'three';

type HomeCameraCandidate = Pick<CameraHubCamera, 'state' | 'connectionType'>;

/** The cameras that get a live view tile: set up, and not a retired browser camera. */
export function homeCameraViews<T extends HomeCameraCandidate>(cameras: readonly T[]): T[] {
  return cameras.filter(
    (camera) =>
      camera.state !== 'needs_setup' && !isBrowserCameraConnectionType(camera.connectionType),
  );
}

export function homeCameraLayout(count: number): HomeCameraLayout | null {
  if (count <= 0) return null;
  if (count === 1) return 'single';
  return count === 3 || count > 4 ? 'three' : 'two';
}

/**
 * Whether Home's camera row may widen to fit three tiles across. Only a layout in
 * threes needs it: a 2×2 of four already has three-across tile sizes inside the
 * 780px column. A plan pause shows no tiles, so the row stays in the column.
 */
export function homeCameraRowIsWide({
  cameras,
  monitoringBlocked,
}: {
  cameras: readonly HomeCameraCandidate[];
  monitoringBlocked: boolean;
}): boolean {
  return !monitoringBlocked && homeCameraLayout(homeCameraViews(cameras).length) === 'three';
}
