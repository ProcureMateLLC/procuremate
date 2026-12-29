import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The Stripe webhook receiver had no tests at all (PM-355) — 770 lines carrying
 * every billing state transition in the product, and the one seam whose silent
 * failure caused a multi-week prod outage.
 *
 * These cover the RECEIVER contract: signature verification, the idempotency
 * guard, and the reprocessing rule. That guard is the subtle one — it has to
 * tell "already handled, skip" apart from "seen but processing never finished",
 * because getting it wrong drops an event's side-effects permanently, and a
 * Stripe retry cannot rescue it. The individual handlers' billing behaviour is
 * covered against real Stripe by tests/e2e/billing/lifecycle.spec.ts.
 */

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  getClientIp: () => '1.2.3.4',
  rateLimiters: { webhook: {} },
}));

// vi.mock factories are hoisted above every const, so anything they close over
// has to be created inside vi.hoisted.
const { logger, constructEvent, insertResult, processedRead, updateSpy } = vi.hoisted(() => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
  constructEvent: vi.fn<(...a: unknown[]) => { id: string; type: string; data: unknown }>(),
  // `insert` and the processed_at read are the only calls these tests steer;
  // everything else resolves empty so a handler that does run cannot explode the
  // test for unrelated reasons.
  insertResult: vi.fn<() => { error: { code?: string; message?: string } | null }>(),
  processedRead: vi.fn<() => { data: { processed_at: string | null } | null; error: unknown }>(),
  updateSpy: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({ logger }));

vi.mock('@/lib/stripe/client', () => ({
  getStripe: () => ({ webhooks: { constructEvent: (...a: unknown[]) => constructEvent(...a) } }),
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    from: () => {
      const chain: Record<string, unknown> = {
        insert: (row: unknown) => Promise.resolve({ ...insertResult(), row }),
        update: (patch: unknown) => {
          updateSpy(patch);
          return { eq: () => Promise.resolve({ error: null }) };
        },
        select: () => chain,
        eq: () => chain,
        in: () => chain,
        is: () => chain,
        maybeSingle: () => Promise.resolve(processedRead()),
        single: () => Promise.resolve(processedRead()),
      };
      return chain;
    },
  }),
}));

import { POST } from '../webhook/route';

/** A type the switch deliberately ignores, so only the receiver is under test. */
const NOOP_EVENT = { id: 'evt_1', type: 'invoice.created', data: { object: {} } };

function req(signature: string | null = 'sig_ok') {
  return {
    headers: new Headers(signature ? { 'stripe-signature': signature } : {}),
    text: () => Promise.resolve('{"raw":"body"}'),
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
  constructEvent.mockReturnValue(NOOP_EVENT);
  insertResult.mockReturnValue({ error: null });
  processedRead.mockReturnValue({ data: null, error: null });
});

describe('POST /api/stripe/webhook', () => {
  it('400s a request with no stripe-signature header', async () => {
    const res = await POST(req(null));
    expect(res.status).toBe(400);
    expect(constructEvent).not.toHaveBeenCalled();
  });

  it('500s when STRIPE_WEBHOOK_SECRET is not configured', async () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    expect((await POST(req())).status).toBe(500);
  });

  // The 2026-06-10 outage: a wrong secret makes every delivery fail here, and
  // without the log the resulting Stripe↔DB desync is completely invisible.
  it('400s and LOGS when signature verification fails', async () => {
    constructEvent.mockImplementation(() => {
      throw new Error('no signatures found matching the expected signature');
    });
    const res = await POST(req('sig_bad'));
    expect(res.status).toBe(400);
    expect(logger.error).toHaveBeenCalledWith(
      'stripe webhook signature verification failed',
      expect.objectContaining({ error: expect.stringContaining('no signatures') }),
    );
  });

  it('records the event and marks it processed on success', async () => {
    const res = await POST(req());
    expect(res.status).toBe(200);
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ processed_at: expect.any(String) }),
    );
  });

  it('returns 200 without reprocessing an event already completed', async () => {
    insertResult.mockReturnValue({ error: { code: '23505', message: 'duplicate key' } });
    processedRead.mockReturnValue({ data: { processed_at: '2026-08-01T00:00:00Z' }, error: null });

    const res = await POST(req());
    expect(res.status).toBe(200);
    // Crucially it does NOT re-mark it — that would be the tell that it ran again.
    expect(updateSpy).not.toHaveBeenCalled();
  });

  // The case that makes the guard worth having: a prior attempt inserted the row
  // then threw before finishing. Treating that as a duplicate would drop the
  // event's side-effects forever, since Stripe's retry hits the same row.
  it('REPROCESSES an event that was seen but never finished', async () => {
    insertResult.mockReturnValue({ error: { code: '23505', message: 'duplicate key' } });
    processedRead.mockReturnValue({ data: { processed_at: null }, error: null });

    const res = await POST(req());
    expect(res.status).toBe(200);
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ processed_at: expect.any(String) }),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      'stripe webhook: reprocessing an unfinished event',
      expect.objectContaining({ eventId: 'evt_1' }),
    );
  });

  it('500s (so Stripe retries) when the idempotency insert fails for a real reason', async () => {
    insertResult.mockReturnValue({ error: { code: '08006', message: 'connection failure' } });
    const res = await POST(req());
    expect(res.status).toBe(500);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('500s when the duplicate follow-up read fails, rather than guessing', async () => {
    insertResult.mockReturnValue({ error: { code: '23505', message: 'duplicate key' } });
    processedRead.mockReturnValue({ data: null, error: { message: 'db down' } });
    expect((await POST(req())).status).toBe(500);
  });

  it('never echoes a raw database message back to the caller', async () => {
    insertResult.mockReturnValue({
      error: { code: '08006', message: 'FATAL: password auth failed' },
    });
    const res = await POST(req());
    expect(await res.text()).not.toContain('password');
  });

  it('200s an event type it deliberately does not handle', async () => {
    constructEvent.mockReturnValue({
      id: 'evt_x',
      type: 'radar.early_fraud_warning.created',
      data: { object: {} },
    });
    expect((await POST(req())).status).toBe(200);
  });
});
