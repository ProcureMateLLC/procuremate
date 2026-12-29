import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { loadPosShadowReview } from '../shadow-load';

describe('POS shadow reader', () => {
  it('uses authenticated org scope and never reports failure as an empty observation set', async () => {
    const query = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({ data: [], error: null }),
    };
    const from = vi.fn().mockReturnValue(query);
    const sb = { from } as unknown as SupabaseClient<Database>;
    expect(await loadPosShadowReview(sb, 'org')).toMatchObject({
      mode: 'shadow',
      stockEffects: 0,
      revisions: [],
    });
    expect(from).toHaveBeenCalledWith('pos_shadow_observations');
    expect(query.eq).toHaveBeenCalledWith('organization_id', 'org');
    query.limit.mockResolvedValueOnce({ data: null, error: { message: 'unavailable' } });
    await expect(loadPosShadowReview(sb, 'org')).rejects.toThrow('unavailable');
    query.limit.mockResolvedValueOnce({
      data: [{ id: 'row', organization_id: 'other-org' }],
      error: null,
    });
    await expect(loadPosShadowReview(sb, 'org')).rejects.toThrow('scope mismatch');
  });
});
