import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: vi.fn() }));

import { assertAiCredit, hasAiCredit } from '../gate';
import { AI_CREDIT_EXHAUSTED_CODE } from '../exhausted';
import { DEFAULT_INCLUDED_MICROS } from '../balance';

/** Minimal client whose ai_credit_state RPC returns the given ledger sums. */
function clientWith(state: {
  included?: number;
  includedUsed?: number;
  purchasedGranted?: number;
  purchasedSpent?: number;
}) {
  return {
    rpc: vi.fn().mockResolvedValue({
      data: [
        {
          included_micros: state.included ?? DEFAULT_INCLUDED_MICROS,
          included_used_micros: state.includedUsed ?? 0,
          purchased_granted_micros: state.purchasedGranted ?? 0,
          purchased_spent_micros: state.purchasedSpent ?? 0,
        },
      ],
      error: null,
    }),
  } as never;
}

beforeEach(() => vi.clearAllMocks());

describe('assertAiCredit', () => {
  it('allows an org with allowance left', async () => {
    const res = await assertAiCredit('org-1', clientWith({ includedUsed: 4_000_000 }));
    expect(res).toBeNull();
  });

  it('refuses with 402 when both buckets are empty', async () => {
    const res = await assertAiCredit(
      'org-1',
      clientWith({ includedUsed: DEFAULT_INCLUDED_MICROS }),
    );
    expect(res).not.toBeNull();
    // 402, not 403: the caller IS authorized — the account has no credit. The
    // client shows "add credit" for 402 and "no access" for 403.
    expect(res!.status).toBe(402);
    const body = (await res!.json()) as { ok: boolean; error: { code?: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe(AI_CREDIT_EXHAUSTED_CODE);
  });

  it('allows an exhausted org that bought credit', async () => {
    const res = await assertAiCredit(
      'org-1',
      clientWith({
        includedUsed: DEFAULT_INCLUDED_MICROS,
        purchasedGranted: 25_000_000,
        purchasedSpent: 1_000_000,
      }),
    );
    expect(res).toBeNull();
  });

  it('refuses once purchased credit is also spent', async () => {
    const res = await assertAiCredit(
      'org-1',
      clientWith({
        includedUsed: DEFAULT_INCLUDED_MICROS,
        purchasedGranted: 25_000_000,
        purchasedSpent: 25_000_000,
      }),
    );
    expect(res!.status).toBe(402);
  });

  it('fails OPEN when the balance read THROWS, not just when it errors', async () => {
    // A cron sweep passes a client whose rpc can reject outright. Before this
    // was handled, the throw propagated and every org was skipped silently.
    const throwing = {
      rpc: vi.fn().mockRejectedValue(new Error('connection reset')),
    } as never;
    expect(await assertAiCredit('org-1', throwing)).toBeNull();
    expect(await hasAiCredit('org-1', throwing)).toBe(true);
  });

  it('fails OPEN when the balance read errors', async () => {
    // A metering outage must not lock an org out of AI it has already paid for.
    // Spend is still recorded, so the next successful read corrects the picture.
    const broken = {
      rpc: vi.fn().mockResolvedValue({ data: null, error: { message: 'boom' } }),
    } as never;
    expect(await assertAiCredit('org-1', broken)).toBeNull();
  });
});

describe('the read is wired to the right RPC', () => {
  it('calls ai_credit_state by name with the org', async () => {
    // clientWith() answers any rpc name, so renaming the function in
    // balance-load.ts would otherwise leave every gate test green.
    const c = clientWith({ includedUsed: 0 });
    await assertAiCredit('org-77', c);
    expect((c as unknown as { rpc: ReturnType<typeof vi.fn> }).rpc).toHaveBeenCalledWith(
      'ai_credit_state',
      { p_org: 'org-77' },
    );
  });
});

describe('hasAiCredit', () => {
  it('mirrors assertAiCredit as a boolean for non-route callers', async () => {
    expect(await hasAiCredit('org-1', clientWith({ includedUsed: 0 }))).toBe(true);
    expect(await hasAiCredit('org-1', clientWith({ includedUsed: DEFAULT_INCLUDED_MICROS }))).toBe(
      false,
    );
  });
});
