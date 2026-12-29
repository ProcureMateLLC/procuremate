/**
 * Receiving reconciliation (PM-266 Phase 3, pure). Compares what a recommendation
 * expected against what an invoice line actually delivered and reports whether it
 * matched, came up short, or ran over — plus whether the gap warrants a
 * `count_mismatch` discrepancy.
 *
 * Supabase-free so the decision is unit-tested directly; the invoice-approve route
 * reads `expected_qty` off the matched rec, calls this, then drives the rec's
 * terminal state (`match` -> reconciled, else received) and the discrepancy write
 * via the `rec_receive` RPC from this one result.
 */

export type ReconcileStatus = 'match' | 'short' | 'over';

export interface ReconcileResult {
  status: ReconcileStatus;
  /** received − expected: negative = short, positive = over. */
  variance: number;
  /** True for any non-match — a receiving variance to record. */
  makeDiscrepancy: boolean;
}

export function reconcileReceipt(expected: number, received: number): ReconcileResult {
  const variance = received - expected;
  const status: ReconcileStatus = variance === 0 ? 'match' : variance < 0 ? 'short' : 'over';
  return { status, variance, makeDiscrepancy: status !== 'match' };
}
