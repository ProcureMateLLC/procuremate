/** New purchase-only contract. Existing installed receiving payloads are unchanged. */
export type PurchaseMatchIdentityV1 = {
  supplier: string;
  reference: string | null;
  businessDate: string;
  currency: string;
  exponent: number;
  grossMinor: string;
};

export interface PurchaseMatchCandidateV1 {
  claimId: string;
  identity: PurchaseMatchIdentityV1;
  reason: 'supplier_reference' | 'supplier_date_amount';
}

export interface PurchaseFactV1 {
  id: string;
  measureKind:
    | 'verified_purchase'
    | 'supplier_credit'
    | 'order_commitment'
    | 'cash_settlement'
    | 'cash_refund';
  amountMinor: string;
  currency: string;
  exponent: number;
  originalEventId: string | null;
  amountBasis: 'gross' | 'merchandise_net' | 'cash';
}

/** An allocation relates facts; it never creates or mutates a stock movement. */
export interface PurchaseFactAllocationV1 {
  id: string;
  sourceEventId: string;
  targetEventId: string;
  amountMinor: string;
}

export interface PurchaseReconciliationV1 {
  version: 'purchase-reconciliation-v1';
  currency: string;
  exponent: number;
  amountBasis: 'gross' | 'merchandise_net' | null;
  purchasedMinor: string;
  creditedMinor: string;
  netPurchasedMinor: string;
  paidMinor: string;
  remainingPayableMinor: string;
  committedMinor: string;
  remainingCommitmentMinor: string;
  unallocatedCashMinor: string;
  factIds: string[];
  allocationIds: string[];
}
