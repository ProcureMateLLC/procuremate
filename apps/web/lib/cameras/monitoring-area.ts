/**
 * The zone label that carries a camera's monitoring area.
 *
 * One string, three consumers: the wizard writes it, the helper-config route
 * reads it, and the area editor updates it in place. A second spelling anywhere
 * would silently create a second, unread rectangle.
 */
export const MONITORING_AREA_LABEL = 'Inventory area';

export interface MonitoringBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Deterministic, opaque-to-the-helper identity of one inference target.
 *
 * This is deliberately a content revision rather than a catalog version. It
 * carries the room, watched rectangle and room's starting-stock capture epoch.
 * Moving the camera, changing the area or confirming starting stock invalidates
 * new facts captured under the prior revision and any accepted counted policy
 * bound to it. A stored replay is resolved before the capture-context check;
 * a model refresh must not change this revision. The server produces and
 * verifies this same string; Python only carries it.
 */
export function monitoringConfigRevision(
  roomId: string,
  box: MonitoringBox,
  captureEpoch?: string | null,
): string {
  // Normalize to nanoframe integer coordinates. Besides avoiding churn from
  // harmless JSON number spelling, this gives the database gate an exact,
  // language-independent algorithm for its transaction-time recheck.
  const coordinate = (value: number) => Math.round(value * 1_000_000_000);
  const revision = [
    'monitoring-v1',
    roomId,
    coordinate(box.x),
    coordinate(box.y),
    coordinate(box.width),
    coordinate(box.height),
  ].join(':');
  return captureEpoch ? `${revision}:stock:${captureEpoch}` : revision;
}

/**
 * True when a monitoring box covers (nearly) the entire picture.
 *
 * ≥95% of both dimensions is not a drawn area — it is what the pre-PM-450
 * Helper silently saved for every camera, and the whole-frame watch is the
 * single largest source of false detections (the motion gate scales with the
 * watched area — see event_monitor.py's area-scaled thresholds). The
 * monitoring-area route and the connect wizard call this function; the
 * Helper's setup page (`drawnAreaProblem`) and its /connect endpoint
 * (`_is_whole_frame_box` in bridge/server.py) are deliberate copies of the
 * same ≥0.95-both-dimensions rule across the JS/Python boundary — retune one
 * and you must retune all three, or "no client can reintroduce it" stops
 * being true.
 */
export function isWholeFrameMonitoringBox(box: { width: number; height: number }): boolean {
  return box.width >= 0.95 && box.height >= 0.95;
}
