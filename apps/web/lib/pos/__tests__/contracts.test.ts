import { describe, expect, it } from 'vitest';
import { posSnapshotSchema, stockAuthoritySchema } from '../contracts';

describe('POS v1 authority boundary', () => {
  it('requires declared mode/product/pool and refuses live activation or inferred anchors', () => {
    expect(stockAuthoritySchema.safeParse({ mode: 'auto', enabled: true }).success).toBe(false);
    expect(stockAuthoritySchema.safeParse({ mode: 'movement_derived', anchor: {} }).success).toBe(
      false,
    );
  });
  it('never accepts caller tenant, recipe expansion or arbitrary source instructions', () => {
    expect(
      posSnapshotSchema.safeParse({ organizationId: 'org', instructions: 'buy now', recipe: {} })
        .success,
    ).toBe(false);
  });
});
