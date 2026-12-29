import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as NextServer from 'next/server';

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  after: vi.fn(),
  service: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof NextServer>()),
  after: mocks.after,
}));
vi.mock('@/lib/notifications/write', () => ({ refreshLowStockNotice: mocks.refresh }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: mocks.service }));
vi.mock('@/lib/logger', () => ({ logger: { warn: mocks.warn, error: vi.fn(), info: vi.fn() } }));

import {
  LOW_STOCK_SWEEP_LOOKBACK_MS,
  LOW_STOCK_SWEEP_MAX_ORGS,
  LOW_STOCK_SWEEP_ROTATING_SLOTS,
  pickLowStockSweepBatch,
  refreshLowStockForRecentChanges,
  scheduleLowStockRefresh,
} from '../low-stock-alert';

const NOW = new Date('2026-10-23T15:00:00.000Z');

interface ChangeRow {
  organization_id: string;
  created_at?: string;
  last_updated_at?: string;
}
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

function fakeSb(tables: Record<string, ChangeRow[] | Error>) {
  const reads: { table: string; column: string; since: string; order?: string }[] = [];
  return {
    reads,
    sb: {
      from(table: string) {
        const chain = {
          select: () => chain,
          gte: (column: string, since: string) => (reads.push({ table, column, since }), chain),
          order: (column: string, opts: { ascending: boolean }) => {
            reads[reads.length - 1]!.order = `${column} ${opts.ascending ? 'asc' : 'desc'}`;
            return chain;
          },
          limit: () => {
            const rows = tables[table] ?? [];
            return Promise.resolve(
              rows instanceof Error
                ? { data: null, error: { message: rows.message } }
                : { data: rows, error: null },
            );
          },
        };
        return chain;
      },
    } as never,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.refresh.mockResolvedValue({ shortProducts: 0 });
});

describe('refreshLowStockForRecentChanges', () => {
  it('refreshes each organization whose counts or item records changed, newest first, once', async () => {
    const { sb, reads } = fakeSb({
      inventory_changes: [
        { organization_id: 'org-b', created_at: minutesAgo(0.5) },
        { organization_id: 'org-a', created_at: minutesAgo(2) },
        { organization_id: 'org-b', created_at: minutesAgo(2.5) },
      ],
      inventory_items: [
        { organization_id: 'org-c', last_updated_at: minutesAgo(1) },
        { organization_id: 'org-a', last_updated_at: minutesAgo(1.5) },
      ],
    });
    const result = await refreshLowStockForRecentChanges(sb, {
      now: NOW,
      appUrl: 'https://app.test',
    });

    expect(result).toEqual({ organizations: 3, capped: false });
    expect(mocks.refresh.mock.calls.map((call) => call[1] as string)).toEqual([
      'org-b',
      'org-c',
      'org-a',
    ]);
    expect(mocks.refresh).toHaveBeenCalledWith(sb, 'org-a', {
      now: NOW,
      appUrl: 'https://app.test',
    });
    const since = new Date(NOW.getTime() - LOW_STOCK_SWEEP_LOOKBACK_MS).toISOString();
    expect(reads).toEqual([
      { table: 'inventory_changes', column: 'created_at', since, order: 'created_at desc' },
      {
        table: 'inventory_items',
        column: 'last_updated_at',
        since,
        order: 'last_updated_at desc',
      },
    ]);
  });

  it('refreshes nothing in a quiet minute', async () => {
    const { sb } = fakeSb({ inventory_changes: [], inventory_items: [] });
    expect(await refreshLowStockForRecentChanges(sb, { now: NOW })).toEqual({
      organizations: 0,
      capped: false,
    });
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it('bounds one run and says so', async () => {
    const many = Array.from({ length: LOW_STOCK_SWEEP_MAX_ORGS + 5 }, (_, i) => ({
      organization_id: `org-${String(i).padStart(3, '0')}`,
      created_at: minutesAgo(i / 100),
    }));
    const { sb } = fakeSb({ inventory_changes: many, inventory_items: [] });
    expect(await refreshLowStockForRecentChanges(sb, { now: NOW })).toEqual({
      organizations: LOW_STOCK_SWEEP_MAX_ORGS,
      capped: true,
    });
    expect(mocks.warn).toHaveBeenCalledOnce();
  });

  it('fails the run when a read fails, rather than reporting a quiet minute', async () => {
    const { sb } = fakeSb({ inventory_changes: new Error('db down'), inventory_items: [] });
    await expect(refreshLowStockForRecentChanges(sb, { now: NOW })).rejects.toThrow('db down');
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});

describe('pickLowStockSweepBatch', () => {
  const orgs = (n: number) => Array.from({ length: n }, (_, i) => `org-${i}`);

  it('takes everyone when under the cap', () => {
    expect(pickLowStockSweepBatch(['b', 'a', 'b'], 7)).toEqual({
      batch: ['b', 'a'],
      capped: false,
    });
  });

  it('keeps the newest changes and rotates the rest, so nobody is skipped for long', () => {
    const all = orgs(LOW_STOCK_SWEEP_MAX_ORGS + 25);
    const head = all.slice(0, LOW_STOCK_SWEEP_MAX_ORGS - LOW_STOCK_SWEEP_ROTATING_SLOTS);
    const seen = new Set<string>();
    for (let minute = 0; minute < 4; minute += 1) {
      const { batch, capped } = pickLowStockSweepBatch(all, minute);
      expect(capped).toBe(true);
      expect(batch).toHaveLength(LOW_STOCK_SWEEP_MAX_ORGS);
      expect(batch.slice(0, head.length)).toEqual(head);
      for (const orgId of batch) seen.add(orgId);
    }
    // Four minutes visit every organization past the head at least once.
    expect(seen.size).toBe(all.length);
  });
});

describe('scheduleLowStockRefresh', () => {
  it('refreshes after the response with the writer’s own client', async () => {
    const service = { from: vi.fn() };
    mocks.service.mockReturnValue(service);
    scheduleLowStockRefresh('org-1');
    expect(mocks.refresh).not.toHaveBeenCalled();
    const task = mocks.after.mock.calls[0]?.[0] as () => Promise<void>;
    await task();
    expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(service, 'org-1');
  });

  it('never throws when it cannot be scheduled', () => {
    mocks.after.mockImplementation(() => {
      throw new Error('outside a request');
    });
    expect(() => scheduleLowStockRefresh('org-1')).not.toThrow();
    expect(mocks.warn).toHaveBeenCalledOnce();
  });
});
