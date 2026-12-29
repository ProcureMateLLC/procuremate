import { describe, it, expect } from 'vitest';
import {
  pickHubRoomId,
  toStockRequest,
  recipientVisibilityFilter,
  type RawRequestRow,
} from '../hub-run-load';
import type { ProductRoomRecord } from '@/lib/inventory/reorder-engine';

const rec = (over: Partial<ProductRoomRecord>): ProductRoomRecord => ({
  productKey: 'p',
  productName: 'P',
  itemId: 'i',
  parExplicit: false,
  buildingId: 'b',
  buildingName: 'B',
  roomId: 'r',
  roomName: 'R',
  onhand: 0,
  par: 0,
  ...over,
});

describe('pickHubRoomId', () => {
  it('picks the room holding the most total stock', () => {
    const records = [
      rec({ roomId: 'hub', roomName: 'Warehouse', onhand: 40 }),
      rec({ roomId: 'hub', roomName: 'Warehouse', onhand: 30 }),
      rec({ roomId: 'sat', roomName: 'Floor 2', onhand: 12 }),
    ];
    expect(pickHubRoomId(records)).toBe('hub');
  });

  it('never picks the reserved Unassigned room even when it holds the most', () => {
    const records = [
      rec({ roomId: 'none', roomName: 'Unassigned', onhand: 999 }),
      rec({ roomId: 'sat', roomName: 'Floor 2', onhand: 5 }),
    ];
    expect(pickHubRoomId(records)).toBe('sat');
  });

  it('returns null when there is no stocked room to lend from', () => {
    expect(pickHubRoomId([])).toBeNull();
    expect(pickHubRoomId([rec({ roomId: 'none', roomName: 'Unassigned', onhand: 3 })])).toBeNull();
  });
});

describe('toStockRequest', () => {
  const row = (over: Partial<RawRequestRow>): RawRequestRow => ({
    id: 'req-1',
    canonical_item_id: 'canon-soap',
    display_name: 'Hand Soap',
    quantity: 12,
    requested_by_name: 'Maria',
    room_id: 'room-A',
    status: 'requested',
    created_at: '2026-07-21T09:00:00.000Z',
    ...over,
  });
  const meta = { name: 'Supply Room', buildingId: 'north', buildingName: 'North House' };

  it('keeps a catalog ask keyed on its canonical id, not freeform', () => {
    const req = toStockRequest(row({}), meta);
    expect(req.productKey).toBe('canon-soap');
    expect(req.isFreeform).toBe(false);
    expect(req.toRoomName).toBe('Supply Room');
  });

  it('gives a freeform ask a synthetic key that cannot collide with hub stock (PM-366)', () => {
    // A null canonical id is the freeform signal — it must map to a key no real
    // product carries, so buildHubRun never auto-covers it off unrelated stock.
    const req = toStockRequest(row({ id: 'req-9', canonical_item_id: null }), meta);
    expect(req.productKey).toBe('freeform:req-9');
    expect(req.isFreeform).toBe(true);
    expect(req.productName).toBe('Hand Soap');
  });

  it('falls back to safe labels when the room meta is missing', () => {
    const req = toStockRequest(row({ requested_by_name: null }), undefined);
    expect(req.toRoomName).toBe('a room');
    expect(req.requestedBy).toBe('Someone');
  });
});

describe('recipientVisibilityFilter (PM-363)', () => {
  const f = recipientVisibilityFilter('user-1', 'home-1');

  it('addresses the viewer by name and by their home building', () => {
    expect(f).toContain('recipient_user_id.eq.user-1');
    expect(f).toContain('recipient_location_id.eq.home-1');
  });

  it('includes the fulfilling-building clause so whoever can decide always sees it', () => {
    // Without this an ask fulfilled by the viewer's building but addressed elsewhere
    // would be invisible to the only person authorized to approve it (stranded).
    expect(f).toContain('fulfilling_location_id.eq.home-1');
  });

  it('always keeps unaddressed asks visible (both recipient columns null)', () => {
    expect(f).toContain('and(recipient_user_id.is.null,recipient_location_id.is.null)');
  });
});
