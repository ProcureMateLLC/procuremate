import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/observability/cron', () => ({
  withCronMonitor: (_slug: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({}) }));

// Typed mocks so the assertions below stay type-checked rather than sliding
// through `any` — these are the seams the whole compliance guarantee rests on.
const subscriptionsList = vi.fn<(...a: unknown[]) => AsyncIterable<unknown>>();
const subscriptionsUpdate = vi.fn<(...a: unknown[]) => Promise<unknown>>();
vi.mock('@/lib/stripe/client', () => ({
  getStripe: () => ({
    subscriptions: {
      list: (...a: unknown[]) => subscriptionsList(...a),
      update: (...a: unknown[]) => subscriptionsUpdate(...a),
    },
  }),
}));

const resolveBillingRecipient = vi.fn<(...a: unknown[]) => Promise<unknown>>();
vi.mock('@/lib/billing/notify', () => ({
  resolveBillingRecipient: (...a: unknown[]) => resolveBillingRecipient(...a),
}));

const sendEmail =
  vi.fn<(...a: unknown[]) => Promise<{ ok: boolean; error?: string; suppressed?: boolean }>>();
vi.mock('@/lib/email/resend', () => ({ sendEmail: (...a: unknown[]) => sendEmail(...a) }));

// Hoisted so the assertions reach the same object the route calls. `alert` is
// the one that matters: it creates a Sentry ISSUE where `error` only writes a
// Log, so downgrading it would silently stop the compliance page from paging
// while every counter assertion below still passed.
const { logger } = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), alert: vi.fn() },
}));
vi.mock('@/lib/logger', () => ({ logger }));

import { POST } from '../route';

const DAY_MS = 86_400_000;
const secondsAgo = (days: number) => Math.floor((Date.now() - days * DAY_MS) / 1000);

/** The route consumes the list with `for await`, so the mock must be async-iterable. */
function listOf(subs: unknown[]) {
  return { [Symbol.asyncIterator]: () => subs.values() } as never;
}

function sub(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sub_1',
    customer: 'cus_1',
    start_date: secondsAgo(400),
    metadata: { organization_id: 'org_1' },
    items: { data: [{ current_period_end: Math.floor(Date.now() / 1000) + 5 * 86_400 }] },
    ...overrides,
  };
}

function req(auth = 'Bearer test-secret') {
  return { headers: new Headers({ authorization: auth }) } as never;
}

async function body(res: Response) {
  return (await res.json()) as { ok: boolean; data: Record<string, number | string> };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = 'test-secret';
  process.env.STRIPE_SECRET_KEY = 'sk_test_x';
  resolveBillingRecipient.mockResolvedValue({
    kind: 'ok',
    recipient: {
      organizationId: 'org_1',
      organizationName: 'Acme',
      email: 'owner@acme.test',
      appUrl: 'https://www.procuremateai.com',
    },
  });
  sendEmail.mockResolvedValue({ ok: true });
  subscriptionsUpdate.mockResolvedValue({});
});

describe('GET/POST /api/cron/auto-renewal-reminder', () => {
  it('401s without the cron secret', async () => {
    expect((await POST(req('Bearer nope'))).status).toBe(401);
    expect(subscriptionsList).not.toHaveBeenCalled();
  });

  it('skips cleanly when Stripe is not configured', async () => {
    delete process.env.STRIPE_SECRET_KEY;
    const res = await POST(req());
    expect((await body(res)).data.skipped).toBe('stripe not configured');
    expect(subscriptionsList).not.toHaveBeenCalled();
  });

  it('only asks Stripe for ACTIVE subscriptions', async () => {
    subscriptionsList.mockReturnValue(listOf([]));
    await POST(req());
    expect(subscriptionsList).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'active', limit: 100 }),
    );
  });

  it('does not email a subscriber who is not yet due', async () => {
    subscriptionsList.mockReturnValue(listOf([sub({ start_date: secondsAgo(30) })]));
    const res = await POST(req());
    expect(sendEmail).not.toHaveBeenCalled();
    expect((await body(res)).data).toMatchObject({ considered: 1, sent: 0 });
  });

  it('emails a subscriber past the interval and records the stamp', async () => {
    subscriptionsList.mockReturnValue(listOf([sub()]));
    const res = await POST(req());

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0]?.[0]).toMatchObject({ to: 'owner@acme.test' });
    expect(subscriptionsUpdate).toHaveBeenCalledWith(
      'sub_1',
      expect.objectContaining({
        metadata: expect.objectContaining({
          // Spread, not replaced — the consent stamp and org id must survive.
          organization_id: 'org_1',
          auto_renewal_reminder_sent_at: expect.any(String),
        }),
      }),
    );
    expect((await body(res)).data).toMatchObject({ sent: 1, failed: 0 });
  });

  it('measures from the last reminder, so a recently-reminded subscriber is skipped', async () => {
    subscriptionsList.mockReturnValue(
      listOf([
        sub({
          metadata: {
            organization_id: 'org_1',
            auto_renewal_reminder_sent_at: new Date(Date.now() - 10 * DAY_MS).toISOString(),
          },
        }),
      ]),
    );
    await POST(req());
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('treats a malformed stamp as never-reminded rather than skipping forever', async () => {
    subscriptionsList.mockReturnValue(
      listOf([sub({ metadata: { auto_renewal_reminder_sent_at: 'not-a-date' } })]),
    );
    await POST(req());
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  // The compliance crux: stamping a failed send would silently skip a whole year.
  it('does NOT stamp when the email fails to send, so the next run retries', async () => {
    sendEmail.mockResolvedValue({ ok: false, error: 'resend down' });
    subscriptionsList.mockReturnValue(listOf([sub()]));
    const res = await POST(req());

    expect(subscriptionsUpdate).not.toHaveBeenCalled();
    expect((await body(res)).data).toMatchObject({ sent: 0, failed: 1 });
  });

  // A lookup that COULD succeed later — a Supabase blip, a Stripe outage, an
  // unset NEXT_PUBLIC_APP_URL. Stamping here would skip a whole year of
  // reminders on one bad deploy, so it must stay retryable.
  it('does not stamp when the recipient lookup fails transiently', async () => {
    resolveBillingRecipient.mockResolvedValue({
      kind: 'lookup_failed',
      reason: 'organizations read failed — upstream connect error',
    });
    subscriptionsList.mockReturnValue(listOf([sub()]));
    const res = await POST(req());

    expect(sendEmail).not.toHaveBeenCalled();
    expect(subscriptionsUpdate).not.toHaveBeenCalled();
    expect((await body(res)).data).toMatchObject({ failed: 1 });
  });

  // The counterpart, and the bug that motivated splitting the two: a deleted
  // Stripe customer can NEVER resolve. Read as `failed` it was never stamped, so
  // it stayed past the overdue line and fired the compliance alarm every single
  // day, forever, drowning the signal the alarm exists to raise.
  it('stamps and alerts once when the contact can never be resolved', async () => {
    resolveBillingRecipient.mockResolvedValue({
      kind: 'no_contact',
      reason: 'Stripe customer is deleted',
    });
    subscriptionsList.mockReturnValue(listOf([sub({ start_date: secondsAgo(400) })]));
    const res = await POST(req());

    expect(sendEmail).not.toHaveBeenCalled();
    expect(subscriptionsUpdate).toHaveBeenCalledTimes(1);
    expect((await body(res)).data).toMatchObject({ unreachable: 1, failed: 0 });
    expect(logger.alert).toHaveBeenCalledWith(
      'auto-renewal-reminder: billing contact cannot be resolved — reminder owed',
      expect.objectContaining({ reason: 'Stripe customer is deleted' }),
    );
  });

  it('counts a subscriber past the 12-month promise as overdue', async () => {
    subscriptionsList.mockReturnValue(listOf([sub({ start_date: secondsAgo(400) })]));
    expect((await body(await POST(req()))).data).toMatchObject({ overdue: 1, sent: 1 });
    // The counter alone is not the guarantee — being past the promise has to
    // PAGE. Asserting only `overdue: 1` would let a downgrade to logger.warn
    // through, and the whole point is that this reaches a person.
    expect(logger.alert).toHaveBeenCalledWith(
      'auto-renewal-reminder: subscriber is past the 12-month reminder promise',
      expect.objectContaining({ subscriptionId: 'sub_1' }),
    );
  });

  // Sent, but we could not record that we sent. The customer HAS been reminded,
  // so this is not a delivery failure — but an unstamped subscriber is due again
  // tomorrow, and a STRUCTURAL cause (a restricted key without
  // subscriptions:write) re-mails the entire book daily until someone notices.
  it('reports a failure when the email sent but the stamp could not be written', async () => {
    subscriptionsUpdate.mockRejectedValue(new Error('no write access on this key'));
    subscriptionsList.mockReturnValue(listOf([sub()]));

    const res = await POST(req());
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect((await body(res)).data).toMatchObject({ sent: 0, failed: 1 });
    expect(logger.error).toHaveBeenCalledWith(
      'auto-renewal-reminder: sent but could not record the stamp',
      expect.objectContaining({ subscriptionId: 'sub_1' }),
    );
  });

  // Stripe moved the billing period off the subscription onto the item once
  // already. If it moves again, every subscriber silently loses the concrete
  // date from a legally-required notice — so the template must degrade to
  // "renews monthly" rather than the reminder failing or inventing a date.
  it('still sends when Stripe gives no current_period_end', async () => {
    subscriptionsList.mockReturnValue(listOf([sub({ items: { data: [] } })]));

    const res = await POST(req());
    expect((await body(res)).data).toMatchObject({ sent: 1, failed: 0 });
    expect(logger.warn).toHaveBeenCalledWith(
      'auto-renewal-reminder: no current_period_end on the subscription item',
      expect.objectContaining({ subscriptionId: 'sub_1' }),
    );
  });

  // Green everywhere it counts — HTTP 200 and an "ok" cron check-in — while not
  // one reminder went out. The body distinguished it; nothing reads the body.
  it('pages when a whole run could not send anything', async () => {
    sendEmail.mockResolvedValue({ ok: false, error: 'resend down' });
    subscriptionsList.mockReturnValue(listOf([sub({ id: 'sub_1' }), sub({ id: 'sub_2' })]));

    const res = await POST(req());
    expect(res.status).toBe(200);
    expect(logger.alert).toHaveBeenCalledWith(
      'auto-renewal-reminder: no reminder could be sent this run',
      expect.objectContaining({ considered: 2, failed: 2 }),
    );
  });

  it('does not page a run where everyone was simply not due yet', async () => {
    subscriptionsList.mockReturnValue(listOf([sub({ start_date: secondsAgo(10) })]));
    await POST(req());
    expect(logger.alert).not.toHaveBeenCalled();
  });

  // A TypeError is our bug, not Stripe's or Resend's. It recurs identically on
  // every run and is invisible among ordinary flakiness unless called out.
  it('escalates a code defect above ordinary delivery failure', async () => {
    sendEmail.mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'x')"));
    subscriptionsList.mockReturnValue(listOf([sub()]));

    await POST(req());
    expect(logger.alert).toHaveBeenCalledWith(
      'auto-renewal-reminder: crashed on a subscriber — this is a code defect',
      expect.objectContaining({ subscriptionId: 'sub_1' }),
    );
  });

  it('keeps going after one subscriber fails', async () => {
    sendEmail.mockResolvedValueOnce({ ok: false, error: 'nope' }).mockResolvedValue({ ok: true });
    subscriptionsList.mockReturnValue(listOf([sub({ id: 'sub_1' }), sub({ id: 'sub_2' })]));
    const res = await POST(req());
    expect((await body(res)).data).toMatchObject({ considered: 2, sent: 1, failed: 1 });
  });

  // A throw is the case that actually loses a run: nothing downstream is
  // stamped, so every remaining subscriber is skipped for the day — and a
  // deterministic fault would repeat that every day after.
  it('survives a subscriber that THROWS and still processes the rest', async () => {
    sendEmail.mockRejectedValueOnce(new Error('stripe exploded')).mockResolvedValue({ ok: true });
    subscriptionsList.mockReturnValue(listOf([sub({ id: 'sub_1' }), sub({ id: 'sub_2' })]));

    const res = await POST(req());
    expect(res.status).toBe(200);
    expect((await body(res)).data).toMatchObject({ considered: 2, sent: 1, failed: 1 });
    expect(subscriptionsUpdate).toHaveBeenCalledTimes(1);
  });

  // A hard-bounced billing contact is PERMANENT. Retrying it daily achieves
  // nothing and — because an unstamped subscriber keeps crossing the overdue
  // line — would fire the 12-month compliance alarm every day forever, drowning
  // the real "this job has been broken for a month" signal.
  it('stamps and reports an undeliverable billing contact instead of retrying forever', async () => {
    sendEmail.mockResolvedValue({ ok: false, suppressed: true, error: 'all suppressed' });
    subscriptionsList.mockReturnValue(listOf([sub()]));

    const res = await POST(req());
    expect(subscriptionsUpdate).toHaveBeenCalledTimes(1);
    expect((await body(res)).data).toMatchObject({ unreachable: 1, sent: 0, failed: 0 });
  });

  // A future stamp would make daysSinceLastReminder negative: never due, never
  // overdue — silently never reminded again, with the alarm disabled too.
  it('treats a stamp in the future as never-reminded', async () => {
    subscriptionsList.mockReturnValue(
      listOf([
        sub({
          metadata: {
            auto_renewal_reminder_sent_at: new Date(Date.now() + 400 * DAY_MS).toISOString(),
          },
        }),
      ]),
    );
    await POST(req());
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });
});
