import { describe, expect, it, vi, beforeEach } from 'vitest';

const { loggerError } = vi.hoisted(() => ({ loggerError: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: { error: loggerError },
}));
vi.mock('@/lib/dates', () => ({
  isoDaysAgo: () => '2026-09-26T00:00:00.000Z',
}));

import { loadPilotActivity } from '../activity-load';

interface CountResult {
  count: number | null;
  error: { message: string } | null;
}

function createFakeClient(byTable: Record<string, CountResult>) {
  const queries: { table: string; org: string; since: string }[] = [];
  return {
    queries,
    client: {
      from(table: string) {
        let org = '';
        return {
          select(_columns: string, opts: { head: boolean; count: string }) {
            if (opts.head !== true || opts.count !== 'exact') {
              throw new Error('Pilot counts must be exact head requests');
            }
            return {
              eq(key: string, value: string) {
                if (key !== 'organization_id') throw new Error('Missing organization scope');
                org = value;
                return {
                  gte(field: string, since: string): Promise<CountResult> {
                    if (field !== 'created_at') throw new Error('Missing date scope');
                    queries.push({ table, org, since });
                    return Promise.resolve(
                      byTable[table] ?? { count: null, error: { message: 'Not found' } },
                    );
                  },
                };
              },
            };
          },
        };
      },
    },
  };
}

describe('pilot activity counts', () => {
  beforeEach(() => vi.clearAllMocks());

  it('uses exact org-scoped counts over the same 30-day window', async () => {
    const { client, queries } = createFakeClient({
      inventory_changes: { count: 17, error: null },
      invoices: { count: 3, error: null },
      stock_requests: { count: 2, error: null },
    });
    const result = await loadPilotActivity(client as never, 'org-1');
    expect(result.inventoryMovements.value).toBe(17);
    expect(result.invoiceDocuments.value).toBe(3);
    expect(result.requestLines.value).toBe(2);
    expect(queries).toHaveLength(3);
    expect(queries.every((q) => q.org === 'org-1')).toBe(true);
    expect(queries.every((q) => q.since === result.since)).toBe(true);
  });

  it('distinguishes zero actual records from a failed query', async () => {
    const { client } = createFakeClient({
      inventory_changes: { count: 0, error: null },
      invoices: { count: null, error: { message: 'Read failed' } },
      stock_requests: { count: null, error: null },
    });
    const result = await loadPilotActivity(client as never, 'org-1');
    expect(result.inventoryMovements.value).toBe(0);
    expect(result.invoiceDocuments.value).toBeNull();
    expect(result.requestLines.value).toBeNull();
    expect(loggerError).toHaveBeenCalledTimes(2);
  });
});
