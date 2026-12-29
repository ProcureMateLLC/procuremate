import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * `sendEmail` is the single point every email in the product leaves through, and
 * it had no tests. Suppression, the deliverable/asked-for distinction, and the
 * permanent-vs-transient signal all live in these ~30 lines — delete them and
 * the rest of the suite stays green while we resume mailing addresses that filed
 * spam complaints.
 */

const { emailsSend, suppressionRows } = vi.hoisted(() => ({
  emailsSend:
    vi.fn<(...a: unknown[]) => Promise<{ data: { id: string } | null; error: unknown }>>(),
  suppressionRows: vi.fn<() => { data: { email: string }[] | null; error: unknown }>(),
}));

vi.mock('resend', () => ({
  Resend: class {
    emails = { send: (...a: unknown[]) => emailsSend(...a) };
  },
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    from: () => ({ select: () => Promise.resolve(suppressionRows()) }),
  }),
}));

vi.mock('@/lib/env', () => ({
  getEnv: () => ({ NEXT_PUBLIC_APP_URL: 'https://www.procuremateai.com' }),
}));

vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { resolveFromEmail, sendEmail } from '../resend';
import { resetSuppressionCache } from '../suppression';

const BODY = { subject: 'Camera offline', html: '<p>hi</p>', text: 'hi' };

describe('sender identity', () => {
  it('retires the old production noreply override', () => {
    expect(resolveFromEmail('ProcureMate <noreply@procuremateai.com>')).toBe(
      'ProcureMate <support@procuremateai.com>',
    );
    expect(resolveFromEmail('noreply@procuremateai.com')).toBe(
      'ProcureMate <support@procuremateai.com>',
    );
  });

  it('preserves an intentional custom sender', () => {
    expect(resolveFromEmail('ProcureMate Alerts <alerts@procuremateai.com>')).toBe(
      'ProcureMate Alerts <alerts@procuremateai.com>',
    );
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  // Required, not hygiene: `loadSuppressed` memoizes for 60s, so without this
  // every case after the first would silently assert against the first case's
  // suppression list instead of its own.
  resetSuppressionCache();
  process.env.RESEND_API_KEY = 're_test_key';
  emailsSend.mockResolvedValue({ data: { id: 'msg_1' }, error: null });
  suppressionRows.mockReturnValue({ data: [], error: null });
});

describe('sendEmail suppression gate', () => {
  it('sends to everyone when nobody is suppressed', async () => {
    const res = await sendEmail({ to: ['a@x.test', 'b@x.test'], ...BODY });
    expect(res.ok).toBe(true);
    expect(res.delivered).toBe(2);
    expect(emailsSend.mock.calls[0]?.[0]).toMatchObject({ to: ['a@x.test', 'b@x.test'] });
    expect(emailsSend.mock.calls[0]?.[0]).toMatchObject({
      from: 'ProcureMate <support@procuremateai.com>',
      replyTo: 'ProcureMate Support <support@procuremateai.com>',
    });
  });

  it('passes a deterministic idempotency key through to Resend', async () => {
    await sendEmail({ to: 'a@x.test', ...BODY, idempotencyKey: 'low-stock/org-1/user-1' });
    expect(emailsSend.mock.calls[0]?.[1]).toEqual({
      idempotencyKey: 'low-stock/org-1/user-1',
    });
  });

  it('drops only the suppressed recipient and reports the real reach', async () => {
    suppressionRows.mockReturnValue({ data: [{ email: 'bounced@x.test' }], error: null });
    const res = await sendEmail({ to: ['keep@x.test', 'bounced@x.test'], ...BODY });

    expect(emailsSend.mock.calls[0]?.[0]).toMatchObject({ to: ['keep@x.test'] });
    expect(res.ok).toBe(true);
    // Two were asked for, one was reached. A caller reporting the length of its
    // own list would over-report by one.
    expect(res.delivered).toBe(1);
  });

  // NOT a reproduction of a live bug — `/api/webhooks/resend` normalizes before
  // it upserts, so no row looks like this today. It pins the robustness the
  // read-and-normalize strategy buys: `email_suppressions.email` has no
  // lowercase constraint, so nothing stops a second writer (a manual insert, an
  // import, another ESP) from storing one, and the failure it would cause —
  // mail continuing to a complained address — is invisible until the sending
  // domain is already damaged.
  it('matches a suppression row stored with different casing or whitespace', async () => {
    suppressionRows.mockReturnValue({ data: [{ email: '  ADMIN@Harbor.test ' }], error: null });
    const res = await sendEmail({ to: 'admin@harbor.test', ...BODY });

    expect(emailsSend).not.toHaveBeenCalled();
    expect(res.ok).toBe(false);
    expect(res.suppressed).toBe(true);
  });

  it('never calls Resend when every recipient is suppressed', async () => {
    suppressionRows.mockReturnValue({ data: [{ email: 'a@x.test' }], error: null });
    const res = await sendEmail({ to: ['a@x.test'], ...BODY });

    expect(emailsSend).not.toHaveBeenCalled();
    expect(res).toMatchObject({ ok: false, suppressed: true, delivered: 0 });
  });

  // Fail-open is deliberate and load-bearing: a suppression-table hiccup must
  // not silently swallow every alert in the product.
  it('still sends when the suppression table cannot be read', async () => {
    suppressionRows.mockReturnValue({ data: null, error: { message: 'db down' } });
    const res = await sendEmail({ to: 'a@x.test', ...BODY });

    expect(emailsSend).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
  });

  it('distinguishes a provider failure from a suppression', async () => {
    emailsSend.mockResolvedValue({ data: null, error: { message: 'rate limited' } });
    const res = await sendEmail({ to: 'a@x.test', ...BODY });

    expect(res.ok).toBe(false);
    // NOT suppressed — this one is transient and a caller should retry it.
    expect(res.suppressed).toBeUndefined();
    expect(res.delivered).toBe(0);
  });

  it('reports an unconfigured Resend rather than pretending to send', async () => {
    delete process.env.RESEND_API_KEY;
    const res = await sendEmail({ to: 'a@x.test', ...BODY });
    expect(res).toMatchObject({ ok: false, delivered: 0 });
    expect(emailsSend).not.toHaveBeenCalled();
  });
});

/**
 * Centralizing suppression inside `sendEmail` meant the whole table was read
 * once per MESSAGE. The camera-offline sweep sends one message per offline
 * camera per admin, so a single nightly run went from a handful of reads to
 * thousands. These pin the memo that fixed it.
 */
describe('sendEmail suppression read cost', () => {
  it('reads the table once across many sends, not once per message', async () => {
    for (let i = 0; i < 5; i += 1) {
      await sendEmail({ to: `admin${i}@x.test`, ...BODY });
    }
    expect(emailsSend).toHaveBeenCalledTimes(5);
    expect(suppressionRows).toHaveBeenCalledTimes(1);
  });

  it('still applies the list to every message it short-circuits', async () => {
    suppressionRows.mockReturnValue({ data: [{ email: 'bounced@x.test' }], error: null });
    const first = await sendEmail({ to: 'bounced@x.test', ...BODY });
    const second = await sendEmail({ to: 'bounced@x.test', ...BODY });

    // The saving is the READ, never the rule — a memoized set must not become a
    // memoized decision.
    expect(first).toMatchObject({ ok: false, suppressed: true });
    expect(second).toMatchObject({ ok: false, suppressed: true });
    expect(emailsSend).not.toHaveBeenCalled();
  });

  it('does not memoize a failed read, so an outage cannot blind the next minute', async () => {
    suppressionRows.mockReturnValue({ data: null, error: { message: 'db down' } });
    await sendEmail({ to: 'a@x.test', ...BODY });

    suppressionRows.mockReturnValue({ data: [{ email: 'a@x.test' }], error: null });
    const afterRecovery = await sendEmail({ to: 'a@x.test', ...BODY });

    expect(suppressionRows).toHaveBeenCalledTimes(2);
    expect(afterRecovery).toMatchObject({ ok: false, suppressed: true });
  });
});
