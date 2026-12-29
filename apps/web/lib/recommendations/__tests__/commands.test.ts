import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  recordAcceptedRecSpend: vi.fn(),
}));

vi.mock('@/lib/reports/spend-events', () => ({
  recordAcceptedRecSpend: mocks.recordAcceptedRecSpend,
}));

import {
  acceptRecommendation,
  dismissRecommendation,
  markRecommendationPurchased,
  recommendationIdSchema,
  recommendationPurchaseBodySchema,
  recommendationNoteBodySchema,
} from '../commands';

const recommendationId = '11111111-1111-4111-8111-111111111111';
const organizationId = '22222222-2222-4222-8222-222222222222';

function commandClient(
  statuses: (string | null)[],
  rpcResults: { data: null; error: { message: string } | null }[] = [{ data: null, error: null }],
) {
  const maybeSingle = vi.fn(() => {
    const status = statuses.shift() ?? null;
    return Promise.resolve({ data: status === null ? null : { status }, error: null });
  });
  const organizationEq = vi.fn(() => ({ maybeSingle }));
  const idEq = vi.fn(() => ({ eq: organizationEq }));
  const select = vi.fn(() => ({ eq: idEq }));
  const from = vi.fn((table: string) => {
    expect(table).toBe('recommendations');
    return { select };
  });
  const rpc = vi.fn(() => Promise.resolve(rpcResults.shift() ?? { data: null, error: null }));

  return { client: { from, rpc }, from, idEq, organizationEq, rpc };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recordAcceptedRecSpend.mockResolvedValue(undefined);
});

describe('recommendation command schemas', () => {
  it('requires UUID identifiers and exact bounded bodies', () => {
    expect(recommendationIdSchema.safeParse(recommendationId).success).toBe(true);
    expect(recommendationIdSchema.safeParse('rec-1').success).toBe(false);
    expect(recommendationNoteBodySchema.safeParse({ note: 'Approved' }).success).toBe(true);
    expect(recommendationNoteBodySchema.safeParse({ note: 'x'.repeat(281) }).success).toBe(false);
    expect(recommendationNoteBodySchema.safeParse({ organizationId }).success).toBe(false);
    expect(recommendationPurchaseBodySchema.safeParse({ expectedQty: 24 }).success).toBe(true);
    expect(recommendationPurchaseBodySchema.safeParse({ expectedQty: 0 }).success).toBe(false);
    expect(recommendationPurchaseBodySchema.safeParse({ organizationId }).success).toBe(false);
  });
});

describe('acceptRecommendation', () => {
  it('scopes the state read, transitions once, and records spend only for the fresh accept', async () => {
    const { client, idEq, organizationEq, rpc } = commandClient(['active']);

    await expect(
      acceptRecommendation(client as never, { recommendationId, organizationId, note: 'Approved' }),
    ).resolves.toEqual({ accepted: true });

    expect(idEq).toHaveBeenCalledWith('id', recommendationId);
    expect(organizationEq).toHaveBeenCalledWith('organization_id', organizationId);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('accept_recommendation', {
      p_rec: recommendationId,
      p_note: 'Approved',
    });
    expect(mocks.recordAcceptedRecSpend).toHaveBeenCalledTimes(1);
    expect(mocks.recordAcceptedRecSpend).toHaveBeenCalledWith(client, {
      recId: recommendationId,
      organizationId,
    });
  });

  it('reconciles an already-accepted sequential replay without RPC or duplicate spend', async () => {
    const { client, rpc } = commandClient(['accepted']);

    await expect(
      acceptRecommendation(client as never, { recommendationId, organizationId }),
    ).resolves.toEqual({ accepted: true });
    expect(rpc).not.toHaveBeenCalled();
    expect(mocks.recordAcceptedRecSpend).not.toHaveBeenCalled();
  });

  it.each(['purchased', 'awaiting_receipt', 'received', 'reconciled'])(
    'treats the legal descendant %s as a completed accept replay',
    async (status) => {
      const { client, rpc } = commandClient([status]);

      await expect(
        acceptRecommendation(client as never, { recommendationId, organizationId }),
      ).resolves.toEqual({ accepted: true });
      expect(rpc).not.toHaveBeenCalled();
      expect(mocks.recordAcceptedRecSpend).not.toHaveBeenCalled();
    },
  );

  it('reconciles a concurrent winner after the conditional RPC rejects', async () => {
    const { client, rpc } = commandClient(
      ['active', 'accepted'],
      [{ data: null, error: { message: 'forbidden: rec not active or not in org' } }],
    );

    await expect(
      acceptRecommendation(client as never, { recommendationId, organizationId }),
    ).resolves.toEqual({ accepted: true });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(mocks.recordAcceptedRecSpend).not.toHaveBeenCalled();
  });
});

describe('dismissRecommendation', () => {
  it('transitions active recommendations and treats dismissed state as a replay', async () => {
    const fresh = commandClient(['active']);
    await expect(
      dismissRecommendation(fresh.client as never, { recommendationId, organizationId }),
    ).resolves.toEqual({ dismissed: true });
    expect(fresh.rpc).toHaveBeenCalledWith('dismiss_recommendation', {
      p_rec: recommendationId,
      p_note: undefined,
    });

    const replay = commandClient(['dismissed']);
    await expect(
      dismissRecommendation(replay.client as never, { recommendationId, organizationId }),
    ).resolves.toEqual({ dismissed: true });
    expect(replay.rpc).not.toHaveBeenCalled();
  });
});

describe('markRecommendationPurchased', () => {
  it('scopes the accepted recommendation and advances it with the expected quantity', async () => {
    const { client, idEq, organizationEq, rpc } = commandClient(['accepted']);

    await expect(
      markRecommendationPurchased(client as never, {
        recommendationId,
        organizationId,
        expectedQty: 24,
      }),
    ).resolves.toEqual({ purchased: true });

    expect(idEq).toHaveBeenCalledWith('id', recommendationId);
    expect(organizationEq).toHaveBeenCalledWith('organization_id', organizationId);
    expect(rpc).toHaveBeenCalledWith('rec_lifecycle_mark_purchased', {
      p_rec: recommendationId,
      p_expected_qty: 24,
    });
  });

  it.each(['purchased', 'awaiting_receipt', 'received', 'reconciled'])(
    'treats the legal descendant %s as a completed replay',
    async (status) => {
      const { client, rpc } = commandClient([status]);

      await expect(
        markRecommendationPurchased(client as never, { recommendationId, organizationId }),
      ).resolves.toEqual({ purchased: true });
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  it('rejects a stale lifecycle instead of calling the RPC', async () => {
    const { client, rpc } = commandClient(['active']);

    await expect(
      markRecommendationPurchased(client as never, { recommendationId, organizationId }),
    ).rejects.toMatchObject({ kind: 'conflict' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('reconciles a concurrent purchaser after the conditional RPC rejects', async () => {
    const { client, rpc } = commandClient(
      ['accepted', 'awaiting_receipt'],
      [{ data: null, error: { message: 'forbidden: rec not accepted or not in org' } }],
    );

    await expect(
      markRecommendationPurchased(client as never, { recommendationId, organizationId }),
    ).resolves.toEqual({ purchased: true });
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});
