import { encodeRouteUuid, parseRouteUuid } from '../route-id';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';

describe('route UUIDs', () => {
  it('accepts and encodes an exact UUID route identifier', () => {
    expect(parseRouteUuid(ITEM_ID)).toBe(ITEM_ID);
    expect(encodeRouteUuid(ITEM_ID)).toBe(ITEM_ID);
  });

  it('fails closed for non-UUID route identifiers', () => {
    expect(parseRouteUuid('item-1')).toBeNull();
    expect(() => encodeRouteUuid('item-1')).toThrow(
      expect.objectContaining({ kind: 'incompatible', message: 'Invalid route ID' }),
    );
  });
});
