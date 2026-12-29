import type { MobileRoom } from '@procuremate/shared-types';

import type { StatusPresentation } from '../inventory/presentation';

type RoomAttentionCounts = Pick<
  MobileRoom,
  'inventoryCount' | 'criticalCount' | 'moveCount' | 'lowCount'
>;

export function roomAttentionPresentation(counts: RoomAttentionCounts): StatusPresentation {
  if (counts.inventoryCount === 0) return { kind: 'neutral', label: 'No inventory yet' };

  const parts = [
    counts.criticalCount > 0 ? `${counts.criticalCount} critical` : null,
    counts.moveCount > 0
      ? `${counts.moveCount} ${counts.moveCount === 1 ? 'move' : 'moves'}`
      : null,
    counts.lowCount > 0 ? `${counts.lowCount} low` : null,
  ].filter((part): part is string => part !== null);

  if (counts.criticalCount > 0) return { kind: 'critical', label: parts.join(' · ') };
  if (counts.moveCount > 0) return { kind: 'move', label: parts.join(' · ') };
  if (counts.lowCount > 0) return { kind: 'low', label: parts.join(' · ') };
  return { kind: 'healthy', label: 'No items need attention' };
}

export function roomSignalLabel(cameraLive: boolean): string {
  return cameraLive ? 'Live camera signal' : 'No live camera signal';
}

export function reservedRoomLabel(reservedKind: MobileRoom['reservedKind']): string | null {
  switch (reservedKind) {
    case 'unassigned':
      return 'Unassigned room';
    case 'receiving':
      return 'Receiving room';
    case null:
      return null;
  }
}
