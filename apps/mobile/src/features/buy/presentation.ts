import type { MobileOrderStatus } from '@procuremate/shared-types';

import type { StatusKind } from '../../theme/tokens';

export function formatQuantity(value: number): string {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(value);
}

export function formatMoney(value: number): string {
  return new Intl.NumberFormat('en-US', {
    currency: 'USD',
    maximumFractionDigits: 2,
    minimumFractionDigits: 2,
    style: 'currency',
  }).format(value);
}

/**
 * What to call `count` of the things bought: packs when the item comes in
 * packs, units when it is sold singly — the web's `packNoun`, so no surface
 * counts a single bottle as a pack.
 */
export function packNoun(count: number, packSize: number): string {
  const inPacks = packSize > 1;
  if (count === 1) return inPacks ? 'pack' : 'unit';
  return inPacks ? 'packs' : 'units';
}

export function orderStatusPresentation(
  status: MobileOrderStatus,
): Readonly<{ kind: StatusKind; label: string }> {
  switch (status) {
    case 'accepted':
      return { kind: 'review', label: 'Approved' };
    case 'purchased':
      return { kind: 'low', label: 'Purchased' };
    case 'awaiting_receipt':
      return { kind: 'low', label: 'Awaiting receipt' };
    case 'received':
      return { kind: 'healthy', label: 'Received' };
    case 'reconciled':
      return { kind: 'neutral', label: 'Reconciled' };
  }
}
