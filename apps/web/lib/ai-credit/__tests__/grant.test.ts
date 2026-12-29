import { describe, it, expect, vi } from 'vitest';
import { grantPurchasedCredit } from '../grant';

function clientInserting(error: { code?: string; message: string } | null) {
  const insert = vi.fn().mockResolvedValue({ error });
  return { client: { from: vi.fn(() => ({ insert })) } as never, insert };
}

describe('grantPurchasedCredit', () => {
  it('grants on a fresh session', async () => {
    const { client, insert } = clientInserting(null);
    const res = await grantPurchasedCredit(client, {
      orgId: 'org-1',
      amountMicros: 25_000_000,
      stripeSessionId: 'cs_test_1',
    });
    expect(res).toEqual({ granted: true, alreadyGranted: false });
    expect(insert).toHaveBeenCalledWith({
      organization_id: 'org-1',
      amount_micros: 25_000_000,
      stripe_session_id: 'cs_test_1',
    });
  });

  it('treats a duplicate session as success, not failure', async () => {
    // The webhook and the checkout-return verifier both grant. Whichever loses
    // the race MUST NOT surface an error — the customer has their credit.
    const { client } = clientInserting({ code: '23505', message: 'duplicate key' });
    const res = await grantPurchasedCredit(client, {
      orgId: 'org-1',
      amountMicros: 10_000_000,
      stripeSessionId: 'cs_test_dup',
    });
    expect(res).toEqual({ granted: false, alreadyGranted: true });
  });

  it('throws on a real database failure so Stripe retries', async () => {
    // Anything other than a unique violation means the customer paid and has
    // nothing. Swallowing it would silently keep their money.
    const { client } = clientInserting({ code: '08006', message: 'connection failure' });
    await expect(
      grantPurchasedCredit(client, {
        orgId: 'org-1',
        amountMicros: 10_000_000,
        stripeSessionId: 'cs_test_boom',
      }),
    ).rejects.toThrow(/Could not grant AI credit/);
  });
});
