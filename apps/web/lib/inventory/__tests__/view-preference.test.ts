import { describe, it, expect } from 'vitest';
import { resolveInventoryView } from '../view-preference';

describe('resolveInventoryView', () => {
  it('honors an explicit ?view=list', () => {
    expect(resolveInventoryView({ viewParam: 'list', hasListFilters: false })).toBe('list');
  });

  it('honors an explicit ?view=room even when a cookie says list', () => {
    expect(
      resolveInventoryView({ viewParam: 'room', cookieView: 'list', hasListFilters: true }),
    ).toBe('room');
  });

  it('treats the legacy ?view=all as the item list', () => {
    // The /locations redirect and existing bookmarks still emit view=all.
    expect(resolveInventoryView({ viewParam: 'all', hasListFilters: false })).toBe('list');
  });

  it('forces the item list when a list-only filter is present (e.g. tab=low)', () => {
    expect(resolveInventoryView({ hasListFilters: true })).toBe('list');
  });

  it('uses the persisted cookie when there is no param or filter', () => {
    expect(resolveInventoryView({ cookieView: 'list', hasListFilters: false })).toBe('list');
  });

  it('accepts the legacy spelling in the cookie too', () => {
    expect(resolveInventoryView({ cookieView: 'all', hasListFilters: false })).toBe('list');
  });

  it('falls back to room when nothing is set', () => {
    expect(resolveInventoryView({ hasListFilters: false })).toBe('room');
  });

  it('ignores an invalid cookie value', () => {
    expect(resolveInventoryView({ cookieView: 'banana', hasListFilters: false })).toBe('room');
  });
});
