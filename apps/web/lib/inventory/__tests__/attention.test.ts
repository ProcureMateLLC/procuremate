import { describe, expect, it } from 'vitest';
import { buildReorderBoard } from '@/lib/buy/reorder-board';
import type { ProductRoomRecord } from '@/lib/inventory/reorder-engine';
import { buildInventoryAttention } from '../attention';

function record(
  productKey: string,
  roomName: string,
  onhand: number,
  par: number,
): ProductRoomRecord {
  return {
    productKey,
    productName: productKey,
    itemId: `item-${productKey}-${roomName}`,
    buildingId: 'building-1',
    buildingName: 'Main',
    roomId: `room-${roomName}`,
    roomName,
    onhand,
    par,
    parExplicit: true,
  };
}

describe('buildInventoryAttention', () => {
  it('uses the canonical engine output and leads with genuine buys', () => {
    const board = buildReorderBoard([
      record('Gloves', 'Clinic', 1, 8),
      record('Soap', 'Storage', 12, 4),
      record('Soap', 'Kitchen', 0, 6),
    ]);

    expect(buildInventoryAttention(board, true)).toEqual([
      expect.objectContaining({
        action: 'buy',
        productName: 'Gloves',
        buyQty: 7,
        actionLabel: 'See options',
        href: '/buy?q=Gloves&cart=Gloves',
      }),
      expect.objectContaining({
        action: 'move',
        productName: 'Soap',
        detail: 'Move 6 from Storage to Kitchen',
        actionLabel: 'Move it',
        href: '/buy?tab=move&focus=building-1%3ASoap',
      }),
    ]);
  });

  it('carries the transfer a move row would execute, so the row can finish the job', () => {
    // Without this the button can only navigate — the dead end PM-427 left behind.
    const board = buildReorderBoard([
      record('Soap', 'Storage', 12, 4),
      record('Soap', 'Kitchen', 0, 6),
    ]);
    const [move] = buildInventoryAttention(board, true);
    expect(move).toMatchObject({
      action: 'move',
      transfer: { fromItemId: 'item-Soap-Storage', toRoomId: 'room-Kitchen', quantity: 6 },
    });
  });

  it('shows what a buy would actually cost when a price is on file', () => {
    const board = buildReorderBoard([record('Gloves', 'Clinic', 1, 8)]);
    const offers = new Map([['Gloves', { vendorName: 'Amazon', landedCost: 4.2 }]]);
    expect(buildInventoryAttention(board, true, offers)[0]).toMatchObject({
      offer: { vendorName: 'Amazon', landedCost: 4.2 },
    });
  });

  it('leaves the offer null rather than inventing one when nothing is priced', () => {
    const board = buildReorderBoard([record('Gloves', 'Clinic', 1, 8)]);
    expect(buildInventoryAttention(board, true, new Map())[0]).toMatchObject({ offer: null });
  });

  it('keeps a gated or staff buy actionable without exposing a cart write', () => {
    const board = buildReorderBoard([record('Gloves', 'Clinic', 1, 8)]);
    expect(buildInventoryAttention(board, false)[0]).toMatchObject({
      actionLabel: 'See item',
      href: '/inventory/item-Gloves-Clinic',
    });
  });

  it('returns the healthy state when the engine has no actions', () => {
    const board = buildReorderBoard([record('Gloves', 'Clinic', 8, 8)]);
    expect(buildInventoryAttention(board, true)).toEqual([]);
  });
});
