import { describe, it, expect } from 'vitest';
import { readCreditSession } from '../session';
import { AI_CREDIT_SESSION_KIND, CREDIT_PACKS_MICROS } from '../packs';

const paidCredit = {
  payment_status: 'paid',
  metadata: {
    kind: AI_CREDIT_SESSION_KIND,
    organization_id: 'org-1',
    amount_micros: '25000000',
  },
};

describe('readCreditSession', () => {
  it('grants a paid credit session with the amount from Stripe metadata', () => {
    expect(readCreditSession(paidCredit)).toEqual({
      kind: 'grant',
      orgId: 'org-1',
      amountMicros: 25_000_000,
    });
  });

  it.each([
    ['a subscription session', { kind: 'subscription_base' }],
    ['a session with no metadata at all', undefined],
    ['a session with metadata but no kind', { organization_id: 'org-1' }],
  ])('ignores %s', (_label, metadata) => {
    expect(readCreditSession({ payment_status: 'paid', metadata }).kind).toBe('not_credit');
  });

  it('reports an unsettled payment as pending, not invalid', () => {
    // ACH and Bacs redirect back 'unpaid' and settle minutes-to-days later.
    // Treating that as invalid would make the webhook throw and Stripe retry a
    // session that is doing exactly what it is supposed to.
    expect(readCreditSession({ ...paidCredit, payment_status: 'unpaid' }).kind).toBe('pending');
  });

  it('treats a fully-discounted session as pending rather than granting it free credit', () => {
    // 'no_payment_required' means a 100% coupon covered it. Nobody paid, so
    // nobody is owed credit — and it must not look like a settled purchase.
    expect(readCreditSession({ ...paidCredit, payment_status: 'no_payment_required' }).kind).toBe(
      'pending',
    );
  });

  it('flags a paid session with no organization as invalid', () => {
    const v = readCreditSession({
      payment_status: 'paid',
      metadata: { kind: AI_CREDIT_SESSION_KIND, amount_micros: '25000000' },
    });
    expect(v).toEqual({ kind: 'invalid', reason: 'no_org' });
  });

  it.each([
    ['an off-allowlist amount', '999'],
    ['a tampered huge amount', '999999999999'],
    ['a non-numeric amount', 'lots'],
    ['a missing amount', undefined],
  ])('flags %s as invalid rather than granting it', (_label, amount_micros) => {
    // The allowlist is what stops a session from granting an arbitrary sum. A
    // paid session whose amount we cannot recognize is a support case, never a
    // silent grant of whatever number the metadata happens to hold.
    const v = readCreditSession({
      payment_status: 'paid',
      metadata: {
        kind: AI_CREDIT_SESSION_KIND,
        organization_id: 'org-1',
        ...(amount_micros ? { amount_micros } : {}),
      },
    });
    expect(v).toEqual({ kind: 'invalid', reason: 'bad_amount' });
  });

  it('accepts every allowlisted pack', () => {
    for (const micros of CREDIT_PACKS_MICROS) {
      expect(
        readCreditSession({
          payment_status: 'paid',
          metadata: {
            kind: AI_CREDIT_SESSION_KIND,
            organization_id: 'org-1',
            amount_micros: String(micros),
          },
        }),
      ).toEqual({ kind: 'grant', orgId: 'org-1', amountMicros: micros });
    }
  });

  it('checks kind before payment status, so a foreign unpaid session is not "pending"', () => {
    // Ordering matters: a caller that retries everything 'pending' would
    // otherwise keep re-examining unrelated subscription sessions forever.
    expect(
      readCreditSession({ payment_status: 'unpaid', metadata: { kind: 'subscription_base' } }).kind,
    ).toBe('not_credit');
  });
});
