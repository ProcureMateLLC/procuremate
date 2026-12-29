import type {
  MobileInventoryItem,
  MobileItemStatus,
  MobileItemVerdict,
} from '@procuremate/shared-types';

import type { StatusKind } from '../../theme/tokens';

export type StatusPresentation = Readonly<{ kind: StatusKind; label: string }>;

/** One stock decision per row; an unset target is never a healthy measurement. */
export function inventoryStatusPresentation(
  item: Pick<MobileInventoryItem, 'par' | 'status' | 'verdict'>,
): StatusPresentation {
  if (item.status === 'help_me') return itemStatusPresentation(item.status);
  if (item.par === null || item.par <= 0) return { kind: 'neutral', label: 'Set stock limit' };
  if (item.verdict !== 'ok') return itemVerdictPresentation(item.verdict);
  return itemStatusPresentation(item.status);
}

export function itemStatusPresentation(status: MobileItemStatus): StatusPresentation {
  switch (status) {
    case 'running_low':
      return { kind: 'critical', label: 'Critical' };
    case 'getting_low':
      return { kind: 'low', label: 'Low' };
    case 'plenty':
      return { kind: 'healthy', label: 'Good' };
    case 'overstocked':
      return { kind: 'healthy', label: 'Overstocked' };
    case 'help_me':
      return { kind: 'low', label: 'Needs help' };
  }
}

export function itemVerdictPresentation(verdict: MobileItemVerdict): StatusPresentation {
  switch (verdict) {
    case 'restock':
      return { kind: 'buy', label: 'Buy' };
    case 'move':
      return { kind: 'move', label: 'Move' };
    case 'ok':
      return { kind: 'healthy', label: 'OK' };
  }
}

export function formatInventoryQuantity(quantity: number, unit: string | null): string {
  const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(quantity);
  return unit === null ? number : `${number} ${unit}`;
}

/**
 * Cursor pages can repeat an item across page boundaries; keep the first copy so
 * a list never renders the same stock row twice.
 */
export function dedupeInventoryItems(items: readonly MobileInventoryItem[]): MobileInventoryItem[] {
  const itemById = new Map<string, MobileInventoryItem>();
  for (const item of items) {
    if (!itemById.has(item.id)) itemById.set(item.id, item);
  }
  return [...itemById.values()];
}
