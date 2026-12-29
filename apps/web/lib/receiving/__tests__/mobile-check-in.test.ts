import { beforeEach, describe, expect, it, vi } from 'vitest';

const stockDelivery = vi.hoisted(() => vi.fn());
vi.mock('@/lib/receiving/stock-delivery-load', () => ({ stockDelivery }));

import { MobileCheckInError, checkInDelivery } from '../mobile-check-in';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const CLAIM_ID = '22222222-2222-4222-8222-222222222222';

function client(rpc: ReturnType<typeof vi.fn>) {
  return { rpc } as never;
}

const lines = [{ mode: 'existing' as const, inventory_item_id: ITEM_ID, quantity: 12 }];

const input = {
  organizationId: 'org-1',
  vertical: 'homeless_shelter',
  lines,
  requestId: 'checkin-abc',
};

beforeEach(() => {
  vi.clearAllMocks();
  stockDelivery.mockResolvedValue({
    unmatched: [],
    linesApplied: 1,
    receivedMatched: 1,
    pricedLines: [],
  });
});

describe('checkInDelivery', () => {
  it('claims the request id BEFORE stocking anything', async () => {
    const order: string[] = [];
    const rpc = vi.fn((name: string) => {
      order.push(name);
      return name === 'mobile_write_claim'
        ? Promise.resolve({ data: CLAIM_ID, error: null })
        : Promise.resolve({ data: null, error: null });
    });
    stockDelivery.mockImplementationOnce(() => {
      order.push('stockDelivery');
      return Promise.resolve({
        unmatched: [],
        linesApplied: 1,
        receivedMatched: 1,
        pricedLines: [],
      });
    });

    await checkInDelivery(client(rpc), input);

    // The ordering IS the guarantee: claiming after the write would let two
    // concurrent retries both stock the pallet before either conflicted.
    expect(order).toEqual(['mobile_write_claim', 'stockDelivery', 'mobile_write_complete']);
  });

  it('stocks through the shared engine, staged into Receiving, with user_confirmed proof', async () => {
    const rpc = vi.fn((name: string) =>
      Promise.resolve(
        name === 'mobile_write_claim'
          ? { data: CLAIM_ID, error: null }
          : { data: null, error: null },
      ),
    );

    await expect(checkInDelivery(client(rpc), input)).resolves.toEqual({
      lines_applied: 1,
      received_matched: 1,
    });
    expect(stockDelivery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        organizationId: 'org-1',
        vertical: 'homeless_shelter',
        proof: { kind: 'user_confirmed', ref_id: null },
        invoiceId: null,
        stageAllInReceiving: true,
      }),
    );
  });

  it('returns the stored receipt and stocks NOTHING when the key was already spent', async () => {
    const stored = { lines_applied: 3, received_matched: 2 };
    const rpc = vi.fn((name: string) => {
      if (name === 'mobile_write_receipt') return Promise.resolve({ data: stored, error: null });
      return Promise.resolve({ data: null, error: null });
    });

    await expect(checkInDelivery(client(rpc), input)).resolves.toEqual(stored);
    expect(stockDelivery).not.toHaveBeenCalled();
  });

  // The engine is a sequence of writes, not one transaction. A half-applied
  // pallet must not be retried into a double-stock, so the key stays claimed and
  // the next attempt is refused rather than replayed.
  it('leaves the key claimed when stocking fails part way', async () => {
    const rpc = vi.fn((name: string) =>
      Promise.resolve(
        name === 'mobile_write_claim'
          ? { data: CLAIM_ID, error: null }
          : { data: null, error: null },
      ),
    );
    stockDelivery.mockRejectedValueOnce(new Error('storage unavailable'));

    await expect(checkInDelivery(client(rpc), input)).rejects.toThrow('storage unavailable');
    expect(rpc).not.toHaveBeenCalledWith('mobile_write_complete', expect.anything());
  });

  it('surfaces an unresolvable in-flight claim as a conflict, not a success', async () => {
    const rpc = vi.fn((name: string) =>
      name === 'mobile_write_claim'
        ? Promise.resolve({ data: null, error: null })
        : Promise.resolve({
            data: null,
            error: { message: 'conflict: command in flight, please retry' },
          }),
    );

    await expect(checkInDelivery(client(rpc), input)).rejects.toMatchObject({
      name: 'MobileCheckInError',
      kind: 'conflict',
    });
    expect(stockDelivery).not.toHaveBeenCalled();
  });

  it('reports unmatched product names only when there are some', async () => {
    const rpc = vi.fn((name: string) =>
      Promise.resolve(
        name === 'mobile_write_claim'
          ? { data: CLAIM_ID, error: null }
          : { data: null, error: null },
      ),
    );
    stockDelivery.mockResolvedValueOnce({
      unmatched: ['Mystery box'],
      linesApplied: 2,
      receivedMatched: 0,
      pricedLines: [],
    });

    await expect(checkInDelivery(client(rpc), input)).resolves.toEqual({
      lines_applied: 2,
      received_matched: 0,
      unmatched: ['Mystery box'],
    });
  });

  it('raises a typed error when the claim itself fails', async () => {
    const rpc = vi.fn(() => Promise.resolve({ data: null, error: { message: 'boom' } }));
    await expect(checkInDelivery(client(rpc), input)).rejects.toBeInstanceOf(MobileCheckInError);
    expect(stockDelivery).not.toHaveBeenCalled();
  });
});
