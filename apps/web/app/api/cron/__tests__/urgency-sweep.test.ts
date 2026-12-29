import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { matchesTestOr } from '@/tests/helpers/fake-supabase';

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  getClientIp: () => '127.0.0.1',
  rateLimiters: { webhook: {} },
}));
vi.mock('@/lib/observability/cron', () => ({
  withCronMonitor: (_slug: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@/lib/buy/product-image-load', () => ({
  resolveProductImage: vi.fn().mockResolvedValue(null),
}));

const rpc = vi.fn();
/** Orgs whose usage read (the stock decreases) fails. */
const failingUsage = new Set<string>();

/**
 * A service client serving two orgs, each with one item used three times and an
 * active rec, so a sweep that runs writes one urgency update per org.
 */
vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    rpc,
    from(table: string) {
      let columns = '';
      let orgId = '';
      let sourceFilter = '';
      const rows = (): unknown[] => {
        if (table === 'organizations') return [{ id: 'org-1' }, { id: 'org-2' }];
        if (table === 'inventory_items') {
          return [
            {
              id: `${orgId}-item`,
              quantity_on_hand: 5,
              category: null,
              primary_vendor: null,
              urgency_frozen: false,
              reorder_point: 10,
            },
          ];
        }
        if (table === 'inventory_changes') {
          if (columns === 'id, undo_of_change_id') return [];
          return [1, 2, 3].map((n) => ({
            id: `${orgId}-change-${n}`,
            inventory_item_id: `${orgId}-item`,
            quantity_delta: -2,
            source: 'manual',
            transfer_id: null,
            created_at: new Date(Date.now() - n * 86_400_000).toISOString(),
          }));
        }
        if (table === 'recommendations') return [{ inventory_item_id: `${orgId}-item` }];
        return [];
      };
      const chain: Record<string, unknown> = {
        or: (expression: string) => {
          sourceFilter = expression;
          return chain;
        },
        select: (c: string) => {
          columns = c;
          return chain;
        },
        eq: (col: string, value: string) => {
          if (col === 'organization_id') orgId = value;
          return chain;
        },
        then: (resolve: (v: unknown) => unknown) => {
          const usageRead = table === 'inventory_changes' && columns !== 'id, undo_of_change_id';
          return Promise.resolve(
            usageRead && failingUsage.has(orgId)
              ? { data: null, error: { message: 'statement timeout' } }
              : {
                  data: rows().filter(
                    (row) =>
                      !sourceFilter || matchesTestOr(row as Record<string, unknown>, sourceFilter),
                  ),
                  error: null,
                },
          ).then(resolve);
        },
      };
      for (const m of ['is', 'lt', 'gte', 'in', 'not', 'order', 'limit', 'gt']) {
        chain[m] = () => chain;
      }
      return chain;
    },
  }),
}));

import { POST } from '../urgency-sweep/route';

const ORIG = process.env.CRON_SECRET;
const req = () => ({ headers: new Headers({ authorization: 'Bearer secret' }) }) as never;

beforeEach(() => {
  process.env.CRON_SECRET = 'secret';
  rpc.mockReset();
  rpc.mockResolvedValue({ error: null });
  failingUsage.clear();
});
afterEach(() => {
  process.env.CRON_SECRET = ORIG;
});

describe('POST /api/cron/urgency-sweep', () => {
  it('sweeps every org', async () => {
    const res = await POST(req());

    expect(await res.json()).toEqual({
      ok: true,
      data: { updated: 2, thresholdProposals: 0, errors: [] },
    });
  });

  it('keeps sweeping the other orgs when one org’s usage read fails', async () => {
    failingUsage.add('org-1');

    const res = await POST(req());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      data: {
        updated: 1,
        thresholdProposals: 0,
        errors: [{ orgId: 'org-1', error: 'statement timeout' }],
      },
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith(
      'engine_update_rec_urgency',
      expect.objectContaining({ p_org: 'org-2', p_inventory_item: 'org-2-item' }),
    );
  });
});
