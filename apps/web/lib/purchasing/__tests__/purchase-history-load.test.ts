import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { loadPurchaseHistory, processPurchaseHistory } from '../purchase-history-load';

const id = '65800000-0000-4000-8000-000000000001';
const rpc = vi.fn();
const client = { rpc } as Pick<SupabaseClient<Database>, 'rpc'>;
const emptyPage = {
  version: 'purchase-history-v1',
  contractVersion: 'restock-v2-binding-2026-10-25-draft.1',
  runId: null,
  mode: 'dry_run',
  asOf: '2026-10-25T12:00:00Z',
  entries: [],
  nextCursor: null,
  summary: {
    complete: true,
    totalCount: 0,
    pendingCount: 0,
    excludedCount: 0,
    evidenceOnlyCount: 0,
    unknownCurrencyCount: 0,
    unknownAmountCount: 0,
    legacyTotalsComparable: false,
    amounts: [],
  },
};
beforeEach(() => {
  rpc.mockReset();
});
describe('history IO boundary', () => {
  it('defaults to read-only preview using one snapshot RPC with no organization input', async () => {
    rpc.mockResolvedValue({ data: emptyPage, error: null });
    expect((await loadPurchaseHistory(client, {})).ok).toBe(true);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('load_purchase_history_v1', { p_limit: 100 });
  });
  it('returns failures rather than empty totals and maps missing/forbidden runs', async () => {
    for (const [code, status] of [
      ['P0002', 404],
      ['42501', 403],
      ['XX000', 500],
    ] as const) {
      rpc.mockResolvedValue({ data: null, error: { code, message: 'not exposed' } });
      const result = await loadPurchaseHistory(client, { runId: id });
      expect(!result.ok && result.response.status).toBe(status);
    }
  });
  it('fails closed on malformed data and a different run', async () => {
    rpc.mockResolvedValue({ data: null, error: null });
    await expect(loadPurchaseHistory(client, {})).rejects.toThrow(
      'Incomplete purchase history response',
    );
    rpc.mockResolvedValue({ data: emptyPage, error: null });
    await expect(loadPurchaseHistory(client, { runId: id })).rejects.toThrow('different run');
  });
  it('rejects unknown org/options before database IO', async () => {
    await expect(loadPurchaseHistory(client, { organizationId: id })).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
  });
  it('starts and processes explicit stable retry IDs, validating server receipts', async () => {
    rpc.mockResolvedValue({
      error: null,
      data: { version: 'purchase-history-v1', runId: id, asOf: emptyPage.asOf, sourceCount: 3 },
    });
    expect(
      (
        await processPurchaseHistory(client, {
          version: 'purchase-history-v1',
          action: 'start',
          runId: id,
        })
      ).ok,
    ).toBe(true);
    expect(rpc).toHaveBeenLastCalledWith('start_purchase_history_v1', { p_run: id });
    rpc.mockResolvedValue({
      error: null,
      data: {
        version: 'purchase-history-v1',
        runId: id,
        batchId: id,
        processedCount: 0,
        remainingCount: 0,
        complete: true,
        processedKeys: [],
      },
    });
    expect(
      (
        await processPurchaseHistory(client, {
          version: 'purchase-history-v1',
          action: 'process',
          runId: id,
          batchId: id,
          limit: 2,
        })
      ).ok,
    ).toBe(true);
    expect(rpc).toHaveBeenLastCalledWith('process_purchase_history_v1', {
      p_run: id,
      p_batch: id,
      p_limit: 2,
    });
  });
  it('returns an altered-retry conflict and never claims success on malformed receipts', async () => {
    const command = { version: 'purchase-history-v1', action: 'process', runId: id, batchId: id };
    rpc.mockResolvedValue({ data: null, error: { code: '23505', message: 'changed' } });
    const result = await processPurchaseHistory(client, command);
    expect(!result.ok && result.response.status).toBe(409);
    rpc.mockResolvedValue({ data: {}, error: null });
    await expect(processPurchaseHistory(client, command)).rejects.toThrow('Incomplete');
  });
});
