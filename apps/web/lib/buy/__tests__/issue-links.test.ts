import { describe, expect, it } from 'vitest';
import { buyLinkFor, focusToken, matchesFocus, moveTargetFor } from '../issue-links';

describe('issue-links', () => {
  describe('buyLinkFor', () => {
    it('targets the Buy board pre-filtered by the product name', () => {
      expect(buyLinkFor({ productName: 'Gloves' })).toBe('/buy?q=Gloves');
    });

    it('URL-encodes names with spaces and special characters', () => {
      expect(buyLinkFor({ productName: 'Nitrile Gloves (M)' })).toBe(
        '/buy?q=Nitrile%20Gloves%20(M)',
      );
      expect(buyLinkFor({ productName: 'Soap & Water' })).toBe('/buy?q=Soap%20%26%20Water');
    });
  });

  describe('focusToken', () => {
    it('joins building and product into a stable composite key', () => {
      expect(focusToken({ buildingId: 'b1', productKey: 'p1' })).toBe('b1:p1');
    });
  });

  describe('matchesFocus', () => {
    const line = { buildingId: 'b1', productKey: 'p1' };

    it('matches when the focus token equals the line composite', () => {
      expect(matchesFocus(line, 'b1:p1')).toBe(true);
    });

    it('does not match a different building holding the same product', () => {
      expect(matchesFocus(line, 'b2:p1')).toBe(false);
    });

    it('does not match a different product in the same building', () => {
      expect(matchesFocus(line, 'b1:p2')).toBe(false);
    });

    it('is false for null/undefined/empty focus', () => {
      expect(matchesFocus(line, null)).toBe(false);
      expect(matchesFocus(line, undefined)).toBe(false);
      expect(matchesFocus(line, '')).toBe(false);
    });
  });
});

describe('moveTargetFor', () => {
  const base = { buildingId: 'b1', productKey: 'gloves', roomId: 'r1' };

  it('deep-links the Move card for a session that has the board', () => {
    expect(moveTargetFor({ ...base, restockEnabled: true })).toBe(
      '/buy?tab=move&focus=b1%3Agloves',
    );
  });

  it('sends a gated session to the room instead of the withheld board', () => {
    // Moving is the half that still works when buying is switched off, so this
    // must resolve somewhere real — never to /buy.
    expect(moveTargetFor({ ...base, restockEnabled: false })).toBe('/locations/r1');
  });

  it('falls back to Inventory for an item in no room', () => {
    expect(moveTargetFor({ ...base, restockEnabled: false, roomId: null })).toBe('/inventory');
  });

  it('falls back to the un-focused Move tab when the building is unknown', () => {
    expect(moveTargetFor({ ...base, restockEnabled: true, buildingId: null })).toBe(
      '/buy?tab=move',
    );
  });
});
