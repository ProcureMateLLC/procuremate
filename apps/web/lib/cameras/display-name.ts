import { isReservedRoomName } from '@/lib/locations/reserved';

interface CameraRoom {
  name: string;
  cameras?: readonly { id: string; created_at?: string }[];
}

/** A camera's current room is its name; saved hardware labels are never user-facing. */
export function cameraDisplayName(room: CameraRoom | null | undefined, cameraId?: string): string {
  const name = room?.name.trim();
  if (!name || isReservedRoomName(name)) return 'Unassigned camera';
  const siblings = [...(room?.cameras ?? [])].sort(
    (a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? '') || a.id.localeCompare(b.id),
  );
  const index = siblings.findIndex((camera) => camera.id === cameraId);
  return siblings.length > 1 && index >= 0 ? `${name} ${index + 1}` : name;
}
