import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { loadPurchaseReconciliation } from '../purchase-confirmation-load';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const fact = (
  n: number,
  measureKind: string,
  amountMinor: string,
  originalEventId: string | null = null,
) => ({
  id: id(n),
  measureKind,
  amountMinor,
  currency: 'USD',
  exponent: 2,
  originalEventId,
  amountBasis: measureKind.startsWith('cash') ? 'cash' : 'gross',
});
const link = (n: number, source: number, target: number, amountMinor: string) => ({
  id: id(n),
  sourceEventId: id(source),
  targetEventId: id(target),
  amountMinor,
});
const db = (data: unknown, error: unknown = null) => {
  const rpc = vi.fn().mockResolvedValue({ data, error });
  return { rpc, sb: { rpc } as unknown as SupabaseClient<Database> };
};
describe('single-snapshot financial loader (RPC fixtures; traversal verified in pgTAP)', () => {
  it('uses one session-scoped RPC and reconciles all separate measures', async () => {
    const client = db({
      facts: [
        fact(1, 'verified_purchase', '10000'),
        fact(2, 'order_commitment', '15000'),
        fact(3, 'cash_settlement', '7000'),
        fact(4, 'supplier_credit', '-2000', id(1)),
        fact(5, 'cash_refund', '-2000', id(3)),
      ],
      allocations: [link(21, 1, 2, '10000'), link(22, 3, 1, '7000'), link(23, 5, 1, '-2000')],
    });
    expect(await loadPurchaseReconciliation(client.sb, id(11))).toMatchObject({
      netPurchasedMinor: '8000',
      paidMinor: '5000',
      remainingPayableMinor: '3000',
      remainingCommitmentMinor: '5000',
    });
    expect(client.rpc).toHaveBeenCalledExactlyOnceWith('load_purchase_reconciliation_v1', {
      p_claim: id(11),
    });
  });
  it('never turns a failed snapshot or missing linked fact into zero', async () => {
    const failed = db(null, new Error('snapshot unavailable'));
    await expect(loadPurchaseReconciliation(failed.sb, id(11))).rejects.toThrow(
      'snapshot unavailable',
    );
    const incomplete = db({
      facts: [fact(1, 'verified_purchase', '10000')],
      allocations: [link(21, 3, 1, '7000')],
    });
    await expect(loadPurchaseReconciliation(incomplete.sb, id(11))).rejects.toThrow('unavailable');
  });
  it('rejects oversized or incompatible responses instead of rendering a partial total', async () => {
    const client = db({
      facts: Array.from({ length: 1001 }, (_, n) => fact(n + 1, 'verified_purchase', '1')),
      allocations: [],
    });
    await expect(loadPurchaseReconciliation(client.sb, id(1101))).rejects.toThrow();
  });
  it('returns unavailable for an inaccessible purchase, not a zero amount', async () => {
    expect(await loadPurchaseReconciliation(db(null).sb, id(11))).toBeNull();
  });
});
