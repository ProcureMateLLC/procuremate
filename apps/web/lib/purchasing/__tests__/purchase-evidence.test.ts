import { logger } from '@/lib/logger';
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import {
  postPurchaseEvidenceV1,
  purchaseEvidenceSchema,
  PURCHASE_CONTRACT_VERSION,
} from '../purchase-evidence';

const id = '00000000-0000-4000-8000-000000000001';
function evidence() {
  return {
    version: PURCHASE_CONTRACT_VERSION,
    source: { provider: 'manual', connectionId: null, objectId: 'purchase-1', revision: '1' },
    evidence: {
      documentId: 'invoice-1',
      documentType: 'invoice',
      invoiceId: null,
      transformVersion: 'manual-v1',
    },
    businessDate: '2025-02-28',
    occurredAt: null,
    buyerUserId: null,
    eligibility: {
      ownAnalytics: true,
      ownPersonalization: false,
      crossOrg: false,
      modelTraining: false,
    },
    facts: [
      {
        lineId: 'line-1',
        measureKind: 'verified_purchase',
        money: { amountMinor: '100', currency: 'USD', exponent: 2 },
        amountBasis: 'gross',
        quantity: null,
        unit: null,
        inventoryItemId: null,
        itemName: 'Unmatched cable',
        vendorName: null,
        category: null,
        originalEventId: null,
        merchandiseMinor: null,
        adjustments: [],
        allocations: [
          {
            evidenceLineId: '1',
            amountMinor: '100',
            quantity: null,
            orderLineId: null,
            inventoryChangeId: null,
          },
        ],
        unallocatedMinor: '0',
        mapping: null,
      },
    ],
  };
}

describe('purchase evidence domain boundary (test-double RPC)', () => {
  it('does not report a committed purchase as failed when the logging sink throws', async () => {
    const receipt = {
      version: 1,
      claimId: id,
      evidenceId: id,
      projectionId: id,
      events: [{ lineId: 'line-1', eventId: id }],
    };
    const rpc = vi.fn().mockResolvedValue({ data: receipt, error: null });
    const client = { rpc } as unknown as Pick<SupabaseClient<Database>, 'rpc'>;
    const log = vi.spyOn(logger, 'info').mockImplementation(() => {
      throw new Error('Log sink offline');
    });
    try {
      await expect(postPurchaseEvidenceV1(client, evidence())).resolves.toEqual(receipt);
      expect(rpc).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
    }
  });
  it('posts one validated transaction and preserves unknown quantity and original date', async () => {
    const receipt = {
      version: 1,
      claimId: id,
      evidenceId: id,
      projectionId: id,
      events: [{ lineId: 'line-1', eventId: id }],
    };
    const rpc = vi.fn().mockResolvedValue({ data: receipt, error: null });
    const client = { rpc } as unknown as Pick<SupabaseClient<Database>, 'rpc'>;
    await expect(postPurchaseEvidenceV1(client, evidence())).resolves.toEqual(receipt);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('post_purchase_evidence_v1', {
      p_input: evidence(),
    });
  });

  it('refuses an arbitrary organization, provider connection or expanded evidence rights before IO', async () => {
    const rpc = vi.fn();
    const client = { rpc } as unknown as Pick<SupabaseClient<Database>, 'rpc'>;
    await expect(
      postPurchaseEvidenceV1(client, { ...evidence(), organizationId: id }),
    ).rejects.toThrow();
    const connected = evidence();
    connected.source.provider = 'imaginary-provider';
    await expect(postPurchaseEvidenceV1(client, connected)).rejects.toThrow();
    const rights = evidence();
    rights.eligibility.crossOrg = true;
    await expect(postPurchaseEvidenceV1(client, rights)).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('does not accept rounding, allocation leakage, guessed units or a cash/purchase conflation', () => {
    const invalid = [
      { money: { amountMinor: '1.5', currency: 'USD', exponent: 2 } },
      { unallocatedMinor: '1' },
      { quantity: '1.25', unit: null },
      { measureKind: 'cash_settlement' },
      { measureKind: 'supplier_credit' },
      { merchandiseMinor: '1000' },
    ];
    for (const patch of invalid) {
      const input = evidence();
      expect(
        purchaseEvidenceSchema.safeParse({ ...input, facts: [{ ...input.facts[0], ...patch }] })
          .success,
      ).toBe(false);
    }
    expect(
      purchaseEvidenceSchema.safeParse({ ...evidence(), businessDate: '2025-02-30' }).success,
    ).toBe(false);
  });

  it('reconciles document discounts, tax and shipping without converting money to numbers', () => {
    const input = evidence();
    const line = input.facts[0]!;
    const gross = {
      ...line,
      money: { ...line.money, amountMinor: '10000' },
      merchandiseMinor: '10000',
      adjustments: [
        { kind: 'document_discount', amountMinor: '-1000' },
        { kind: 'tax', amountMinor: '900' },
        { kind: 'shipping', amountMinor: '100' },
      ],
      allocations: [],
      unallocatedMinor: '10000',
    };
    expect(purchaseEvidenceSchema.safeParse({ ...input, facts: [gross] }).success).toBe(true);
  });

  it('surfaces a failed transaction and refuses a malformed success receipt', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({
        data: null,
        error: { message: 'Purchase revision already has different evidence' },
      })
      .mockResolvedValueOnce({ data: {}, error: null });
    const client = { rpc } as unknown as Pick<SupabaseClient<Database>, 'rpc'>;
    await expect(postPurchaseEvidenceV1(client, evidence())).rejects.toThrow('different evidence');
    await expect(postPurchaseEvidenceV1(client, evidence())).rejects.toThrow();
  });
});
