import { describe, it, expect } from 'vitest';
import { reconcileReceipt } from '../reconcile';

describe('reconcileReceipt', () => {
  it('reports a match when received equals expected', () => {
    expect(reconcileReceipt(10, 10)).toEqual({
      status: 'match',
      variance: 0,
      makeDiscrepancy: false,
    });
  });

  it('reports short when fewer received than expected', () => {
    expect(reconcileReceipt(10, 7)).toEqual({
      status: 'short',
      variance: -3,
      makeDiscrepancy: true,
    });
  });

  it('reports over when more received than expected', () => {
    expect(reconcileReceipt(10, 13)).toEqual({
      status: 'over',
      variance: 3,
      makeDiscrepancy: true,
    });
  });

  it('treats receiving nothing against an expectation as short', () => {
    expect(reconcileReceipt(5, 0)).toEqual({
      status: 'short',
      variance: -5,
      makeDiscrepancy: true,
    });
  });

  it('matches a zero-expectation zero-receipt (no variance, no discrepancy)', () => {
    expect(reconcileReceipt(0, 0)).toEqual({
      status: 'match',
      variance: 0,
      makeDiscrepancy: false,
    });
  });
});
