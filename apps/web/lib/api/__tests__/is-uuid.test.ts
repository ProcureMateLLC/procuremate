import { describe, expect, it } from 'vitest';

import { isUuid } from '../is-uuid';

describe('isUuid', () => {
  it('accepts canonical uuids', () => {
    expect(isUuid('11111111-1111-4111-8111-111111111111')).toBe(true);
    expect(isUuid('3f2a9c7e-0b1d-4c2e-9a3b-1c2d3e4f5a6b')).toBe(true);
  });

  it('accepts uppercase uuids', () => {
    expect(isUuid('3F2A9C7E-0B1D-4C2E-9A3B-1C2D3E4F5A6B')).toBe(true);
  });

  it('rejects non-uuid [id] path segments (PM-280 class → 404, not a 500)', () => {
    // These are the literal shapes that reached Postgres as `id = '…'` and threw
    // "invalid input syntax for type uuid" before the route guards.
    for (const bad of [
      'attribution',
      'undefined',
      'null',
      '',
      '123',
      'not-a-uuid',
      'name:paper-towels',
    ]) {
      expect(isUuid(bad)).toBe(false);
    }
  });
});
