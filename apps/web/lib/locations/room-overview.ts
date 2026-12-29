import type { DisplaySeverity } from '@/lib/design/severity';
import type { LastActivity } from '@/lib/locations/activity-load';

export interface RoomRowData {
  id: string;
  name: string;
  critCount: number;
  moveCount: number;
  lowCount: number;
  itemCount: number;
  parSet: number;
  parTotal: number;
  cameraLive: boolean;
  cameraLastSeenAt: string | null;
  /** A retired browser camera is assigned here (`LocationRow.cameraRetired`). */
  cameraRetired?: boolean;
  buildingName: string | null;
  lastActivity: LastActivity | null;
  lastActivityUnavailable?: boolean;
}

export interface BuildingRollup {
  key: string;
  /** Null for unassigned groups, which cannot be managed as buildings. */
  buildingId: string | null;
  buildingName: string | null;
  rooms: RoomRowData[];
  critical: number;
  move: number;
  low: number;
  items: number;
  parSet: number;
  parTotal: number;
}

/** Presentation of the existing boardSeverity counts; never a second buy/move decision. */
export function describeRoomStock(room: RoomRowData): {
  severity: DisplaySeverity;
  label: string;
  hint: string;
  needsAttention: boolean;
} {
  if (room.critCount > 0)
    return {
      severity: 'crit',
      label: `${room.critCount} critical ${room.critCount === 1 ? 'item' : 'items'}`,
      hint: 'See what needs restocking',
      needsAttention: true,
    };
  if (room.moveCount > 0)
    return {
      severity: 'move',
      label: `${room.moveCount} ${room.moveCount === 1 ? 'item' : 'items'} to move`,
      hint: 'Stock is available in this building',
      needsAttention: true,
    };
  if (room.lowCount > 0)
    return {
      severity: 'low',
      label: `${room.lowCount} low ${room.lowCount === 1 ? 'item' : 'items'}`,
      hint: 'See what needs attention',
      needsAttention: true,
    };
  if (room.itemCount === 0)
    return {
      severity: 'no_target',
      label: 'No items yet',
      hint: 'Open the room to get started',
      needsAttention: false,
    };
  if (room.parSet === 0)
    return {
      severity: 'no_target',
      label: 'No targets set',
      hint: 'Stock levels have not been measured',
      needsAttention: false,
    };
  if (room.parSet < room.parTotal)
    return {
      severity: 'no_target',
      label: 'Some targets missing',
      hint: `${room.parSet} of ${room.parTotal} items have targets`,
      needsAttention: false,
    };
  return {
    severity: 'ok',
    label: 'Fully stocked',
    hint: 'All targets are met',
    needsAttention: false,
  };
}
