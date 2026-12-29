import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { loadCreditState, loadCreditStateStrict, loadSpendByKind } from '../balance-load';
import { DEFAULT_INCLUDED_MICROS } from '../balance';
import { logger } from '@/lib/logger';

function client(rpcImpl: (name: string) => unknown) {
  return { rpc: vi.fn((name: string) => Promise.resolve(rpcImpl(name))) } as never;
}

beforeEach(() => vi.clearAllMocks());

describe('loadCreditState', () => {
  it('maps the ledger sums onto derived credit state', async () => {
    const s = await loadCreditState(
      client(() => ({
        data: [
          {
            included_micros: 10_000_000,
            included_used_micros: 2_500_000,
            purchased_granted_micros: 25_000_000,
            purchased_spent_micros: 5_000_000,
          },
        ],
        error: null,
      })),
      'org-1',
    );
    expect(s.includedRemainingMicros).toBe(7_500_000);
    expect(s.purchasedRemainingMicros).toBe(20_000_000);
    expect(s.availableMicros).toBe(27_500_000);
    expect(s.blocked).toBe(false);
  });

  it('accepts a single row as well as an array', async () => {
    // PostgREST returns a bare object for some single-row shapes.
    const s = await loadCreditState(
      client(() => ({
        data: {
          included_micros: 10_000_000,
          included_used_micros: 10_000_000,
          purchased_granted_micros: 0,
          purchased_spent_micros: 0,
        },
        error: null,
      })),
      'org-1',
    );
    expect(s.blocked).toBe(true);
  });

  it('logs at ERROR and fails open when the read errors', async () => {
    // Fail-open means EVERY org is unmetered until this is fixed, and the
    // synthetic value is indistinguishable from a fresh month — so it has to be
    // an error, not a warn, or nobody ever finds out.
    const s = await loadCreditState(
      client(() => ({ data: null, error: { message: 'nope' } })),
      'o',
    );
    expect(s.includedMicros).toBe(DEFAULT_INCLUDED_MICROS);
    expect(s.blocked).toBe(false);
    expect(logger.error).toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('fails open when the client throws outright', async () => {
    const throwing = {
      rpc: vi.fn().mockRejectedValue(new Error('connection reset')),
    } as never;
    const s = await loadCreditState(throwing, 'o');
    expect(s.blocked).toBe(false);
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('loadCreditStateStrict', () => {
  it('uses the same ledger calculation without synthesizing a balance', async () => {
    const c = client(() => ({
      data: [
        {
          included_micros: 10_000_000,
          included_used_micros: 10_000_000,
          purchased_granted_micros: 0,
          purchased_spent_micros: 0,
        },
      ],
      error: null,
    }));
    expect(await loadCreditStateStrict(c, 'org-1')).toEqual(await loadCreditState(c, 'org-1'));
    expect((await loadCreditStateStrict(c, 'org-1')).blocked).toBe(true);
  });
  it.each([{ data: null }, { data: [] }])(
    'throws on missing data $data while current callers still fail open',
    async ({ data }) => {
      const c = client(() => ({ data, error: null }));
      await expect(loadCreditStateStrict(c, 'org-1')).rejects.toThrow('no row');
      expect((await loadCreditState(c, 'org-1')).blocked).toBe(false);
    },
  );
  it('preserves response error codes for retry classification', async () => {
    const c = client(() => ({ data: null, error: { message: 'table reload', code: 'PGRST205' } }));
    await expect(loadCreditStateStrict(c, 'org-1')).rejects.toMatchObject({
      message: 'table reload',
      code: 'PGRST205',
    });
    expect(logger.error).not.toHaveBeenCalled();
    expect((await loadCreditState(c, 'org-1')).blocked).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      'ai_credit_state read failed; failing open — AI is unmetered',
      expect.objectContaining({ error: 'table reload' }),
    );
  });
  it('propagates thrown transport errors; the existing seam still logs and fails open', async () => {
    const transportError = new Error('connection reset');
    const c = { rpc: vi.fn().mockRejectedValue(transportError) } as never;
    await expect(loadCreditStateStrict(c, 'org-1')).rejects.toBe(transportError);
    expect((await loadCreditState(c, 'org-1')).blocked).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      'ai_credit_state threw; failing open — AI is unmetered',
      expect.objectContaining({ error: 'connection reset' }),
    );
  });
});

describe('loadSpendByKind', () => {
  it('maps rows to the breakdown shape', async () => {
    const rows = await loadSpendByKind(
      client(() => ({
        data: [
          { kind: 'chat', cost_micros: 1_190_000, calls: 3 },
          { kind: 'research', cost_micros: 1_100_000, calls: 1 },
        ],
        error: null,
      })),
      'org-1',
    );
    expect(rows).toEqual([
      { kind: 'chat', costMicros: 1_190_000, calls: 3 },
      { kind: 'research', costMicros: 1_100_000, calls: 1 },
    ]);
  });

  it('labels a null kind as "other" rather than dropping the spend', async () => {
    const rows = await loadSpendByKind(
      client(() => ({ data: [{ kind: null, cost_micros: 5, calls: 1 }], error: null })),
      'org-1',
    );
    expect(rows[0]!.kind).toBe('other');
  });

  it('returns an empty breakdown rather than taking down the page it decorates', async () => {
    expect(
      await loadSpendByKind(
        client(() => ({ data: null, error: { message: 'boom' } })),
        'o',
      ),
    ).toEqual([]);
    const throwing = { rpc: vi.fn().mockRejectedValue(new Error('x')) } as never;
    expect(await loadSpendByKind(throwing, 'o')).toEqual([]);
  });

  it('calls ai_spend_by_kind by name', async () => {
    const c = client(() => ({ data: [], error: null }));
    await loadSpendByKind(c, 'org-9');
    expect((c as unknown as { rpc: ReturnType<typeof vi.fn> }).rpc).toHaveBeenCalledWith(
      'ai_spend_by_kind',
      { p_org: 'org-9' },
    );
  });
});
