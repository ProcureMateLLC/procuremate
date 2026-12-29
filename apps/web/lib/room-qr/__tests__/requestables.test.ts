import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildGuestRequestables,
  type RequestableCatalogRow,
  type RequestableHistoryRow,
} from '../requestables';

const ROOM = 'room-1';

function catalog(rows: Partial<RequestableCatalogRow>[]): RequestableCatalogRow[] {
  return rows.map((r) => ({ canonical_item_id: null, display_name: null, ...r }));
}

afterEach(() => vi.useRealTimers());

describe('buildGuestRequestables', () => {
  it('drops catalogue products with no canonical_item_id — they are unfulfillable', () => {
    // The whole bug: a product with a null canonical_item_id used to be offered with
    // a `name:<name>` key, which the request RPC then crashed on (its param is a uuid)
    // and which fulfilment (receive_request) can never match. It must never appear.
    const out = buildGuestRequestables(
      [],
      catalog([
        { canonical_item_id: 'c-soap', display_name: 'Soap' },
        { canonical_item_id: null, display_name: 'Bottled Water' },
      ]),
      ROOM,
    );
    expect(out.map((i) => i.productName)).toEqual(['Soap']);
    expect(out.map((i) => i.productName)).not.toContain('Bottled Water');
  });

  it('never emits a non-uuid productKey (no `name:` keys reach the RPC)', () => {
    const out = buildGuestRequestables(
      [],
      catalog([
        { canonical_item_id: 'c-1', display_name: 'A' },
        { canonical_item_id: null, display_name: 'B' },
      ]),
      ROOM,
    );
    expect(out.every((i) => !i.productKey.startsWith('name:'))).toBe(true);
    expect(out.map((i) => i.productKey)).toEqual(['c-1']);
  });

  it('ignores history rows with no canonical_item_id when building usuals', () => {
    const history: RequestableHistoryRow[] = [
      {
        canonical_item_id: null,
        display_name: 'Ghost',
        quantity: 5,
        to_room_id: ROOM,
        created_at: '2026-07-01T00:00:00.000Z',
      },
    ];
    const out = buildGuestRequestables(history, catalog([]), ROOM);
    expect(out).toEqual([]);
  });

  it('leads with usuals, then the rest of the catalogue name-sorted, deduped', () => {
    vi.useFakeTimers({ now: new Date('2026-07-20T00:00:00.000Z') });
    // Three recent moves of the same product into this room → a real "usual".
    const history: RequestableHistoryRow[] = [1, 2, 3].map((d) => ({
      canonical_item_id: 'c-gloves',
      display_name: 'Gloves',
      quantity: 10,
      to_room_id: ROOM,
      created_at: `2026-07-1${d}T00:00:00.000Z`,
    }));
    const out = buildGuestRequestables(
      history,
      catalog([
        { canonical_item_id: 'c-gloves', display_name: 'Gloves' }, // already a usual → deduped
        { canonical_item_id: 'c-zinc', display_name: 'Zinc' },
        { canonical_item_id: 'c-apples', display_name: 'Apples' },
      ]),
      ROOM,
    );
    const usualsFirst = out[0];
    expect(usualsFirst?.productKey).toBe('c-gloves');
    expect(usualsFirst?.suggested?.basis).toBe('usual');
    // Catalogue remainder follows, name-sorted, without a second Gloves row.
    expect(out.slice(1).map((i) => i.productName)).toEqual(['Apples', 'Zinc']);
    expect(out.filter((i) => i.productKey === 'c-gloves')).toHaveLength(1);
  });
});
