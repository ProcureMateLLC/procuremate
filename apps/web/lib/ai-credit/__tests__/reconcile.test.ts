import { describe, it, expect, vi, beforeEach } from 'vitest';

const grantPurchasedCredit = vi.hoisted(() => vi.fn());
vi.mock('../grant', () => ({ grantPurchasedCredit }));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { sweepUngrantedCredit } from '../reconcile';
import { AI_CREDIT_SESSION_KIND } from '../packs';
import { logger } from '@/lib/logger';

function creditSession(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    payment_status: 'paid',
    metadata: {
      kind: AI_CREDIT_SESSION_KIND,
      organization_id: 'org-1',
      amount_micros: '10000000',
    },
    ...over,
  };
}

/** A Stripe stub that serves the given pages in order. */
function stripeWith(...pages: { data: unknown[]; has_more?: boolean }[]) {
  const list = vi.fn();
  pages.forEach((p) => list.mockResolvedValueOnce({ data: p.data, has_more: p.has_more ?? false }));
  return { stripe: { checkout: { sessions: { list } } } as never, list };
}

const sb = {} as never;

beforeEach(() => {
  vi.clearAllMocks();
  grantPurchasedCredit.mockResolvedValue({ granted: true, alreadyGranted: false });
});

describe('sweepUngrantedCredit', () => {
  it('grants a paid session that never got its credit', async () => {
    const { stripe } = stripeWith({ data: [creditSession('cs_1')] });
    const res = await sweepUngrantedCredit(sb, stripe);

    expect(grantPurchasedCredit).toHaveBeenCalledWith(sb, {
      orgId: 'org-1',
      amountMicros: 10_000_000,
      stripeSessionId: 'cs_1',
    });
    expect(res.granted).toBe(1);
  });

  it('leaves sessions that are not AI-credit purchases alone', async () => {
    // The same Checkout endpoint carries subscription sessions. Granting credit
    // for a $250 base-plan payment would be inventing money.
    const { stripe } = stripeWith({
      data: [creditSession('cs_sub', { metadata: { kind: 'subscription_base' } })],
    });
    const res = await sweepUngrantedCredit(sb, stripe);
    expect(grantPurchasedCredit).not.toHaveBeenCalled();
    expect(res.granted).toBe(0);
  });

  it('leaves an unsettled payment for a later run instead of granting it', async () => {
    const { stripe } = stripeWith({
      data: [creditSession('cs_ach', { payment_status: 'unpaid' })],
    });
    const res = await sweepUngrantedCredit(sb, stripe);
    expect(grantPurchasedCredit).not.toHaveBeenCalled();
    expect(res.pending).toBe(1);
  });

  it('counts an already-granted session without double-granting', async () => {
    // The overwhelmingly common case: the return URL already granted it. The
    // UNIQUE constraint is what makes this safe, so the sweep can be dumb.
    grantPurchasedCredit.mockResolvedValue({ granted: false, alreadyGranted: true });
    const { stripe } = stripeWith({ data: [creditSession('cs_1')] });
    const res = await sweepUngrantedCredit(sb, stripe);
    expect(res.granted).toBe(0);
    expect(res.alreadyGranted).toBe(1);
  });

  it('reports a paid session with unusable metadata at ERROR — someone paid and is owed credit', async () => {
    const { stripe } = stripeWith({
      data: [
        creditSession('cs_bad', {
          metadata: { kind: AI_CREDIT_SESSION_KIND, organization_id: 'org-1', amount_micros: '7' },
        }),
      ],
    });
    const res = await sweepUngrantedCredit(sb, stripe);
    expect(grantPurchasedCredit).not.toHaveBeenCalled();
    expect(res.invalid).toBe(1);
    expect(logger.error).toHaveBeenCalled();
  });

  it('keeps going when one session fails to grant', async () => {
    // A sweep that aborts on the first failure would never reach the sessions
    // after it — and would fail identically on every subsequent run.
    grantPurchasedCredit
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce({ granted: true, alreadyGranted: false });
    const { stripe } = stripeWith({ data: [creditSession('cs_1'), creditSession('cs_2')] });

    const res = await sweepUngrantedCredit(sb, stripe);
    expect(res.failed).toBe(1);
    expect(res.granted).toBe(1);
    expect(logger.error).toHaveBeenCalled();
  });

  it('follows pagination to the end', async () => {
    const { stripe, list } = stripeWith(
      { data: [creditSession('cs_1')], has_more: true },
      { data: [creditSession('cs_2')], has_more: false },
    );
    const res = await sweepUngrantedCredit(sb, stripe);
    expect(res.granted).toBe(2);
    expect(list).toHaveBeenCalledTimes(2);
    // Page 2 must resume after the last id of page 1, or the sweep re-reads
    // page 1 forever and never reaches the older sessions.
    expect((list.mock.calls[1]?.[0] as { starting_after?: string }).starting_after).toBe('cs_1');
  });

  it('stops at the page cap and says so rather than silently truncating', async () => {
    const pages = Array.from({ length: 5 }, (_, i) => ({
      data: [creditSession(`cs_${i}`)],
      has_more: true,
    }));
    const { stripe, list } = stripeWith(...pages);
    const res = await sweepUngrantedCredit(sb, stripe, { maxPages: 2 });
    expect(list).toHaveBeenCalledTimes(2);
    expect(res.truncated).toBe(true);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('only looks back over a bounded window', async () => {
    // Unbounded, this walks every Checkout session the account has ever had on
    // every run. Sessions older than the window are a support case, not a sweep.
    const { stripe, list } = stripeWith({ data: [] });
    await sweepUngrantedCredit(sb, stripe, { now: 1_000_000_000_000, lookbackDays: 7 });
    const params = list.mock.calls[0]?.[0] as { created?: { gte?: number } };
    expect(params.created?.gte).toBe(Math.floor(1_000_000_000_000 / 1000) - 7 * 86_400);
  });

  it('returns a zeroed result instead of throwing when Stripe itself fails', async () => {
    // This runs on a cron. Throwing here fails the whole job and buries the
    // reason; the caller needs a result it can log.
    const stripe = {
      checkout: { sessions: { list: vi.fn().mockRejectedValue(new Error('stripe 503')) } },
    } as never;
    const res = await sweepUngrantedCredit(sb, stripe);
    expect(res.scanned).toBe(0);
    expect(res.failed).toBe(1);
    expect(logger.error).toHaveBeenCalled();
  });
});
