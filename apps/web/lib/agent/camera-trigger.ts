/**
 * Placement events a Helper reports inside its per-camera heartbeat counters.
 *
 * `scene_moves` counts the times the Helper confirmed the camera's view moved
 * since its area was drawn; `static_palms` counts still hand-like spots it
 * ignored. Both are rare, so each one is worth one server log line. The camera
 * ids come from the Helper: the heartbeat route only logs ids it has matched to
 * the agent's own organization.
 */

export interface PlacementEvent {
  cameraId: string;
  count: number;
}

export interface PlacementEvents {
  viewMoved: PlacementEvent[];
  stillPalms: PlacementEvent[];
}

function positiveCount(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

export function placementEvents(
  byCamera: Readonly<Record<string, Readonly<Record<string, number>>>>,
): PlacementEvents {
  const events: PlacementEvents = { viewMoved: [], stillPalms: [] };
  for (const [cameraId, counters] of Object.entries(byCamera)) {
    const moves = positiveCount(counters.scene_moves);
    if (moves !== null) events.viewMoved.push({ cameraId, count: moves });
    const palms = positiveCount(counters.static_palms);
    if (palms !== null) events.stillPalms.push({ cameraId, count: palms });
  }
  return events;
}

/** Every camera named by an event, once, in first-seen order. */
export function placementCameraIds(events: PlacementEvents): string[] {
  return [...new Set([...events.viewMoved, ...events.stillPalms].map((event) => event.cameraId))];
}
