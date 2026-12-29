// @vitest-environment node
import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';

const { createServiceRoleClientMock, checkRateLimitMock, upsertMock } = vi.hoisted(() => {
  const upsert = vi.fn().mockResolvedValue({ error: null });
  return {
    createServiceRoleClientMock: vi.fn(() => ({ from: () => ({ upsert }) })),
    checkRateLimitMock: vi.fn(),
    upsertMock: upsert,
  };
});

vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: createServiceRoleClientMock }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { webhook: {} },
  checkRateLimit: checkRateLimitMock,
  getClientIp: () => '1.2.3.4',
}));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { POST } from '../route';

// A real Svix secret: `whsec_` + base64 key bytes. The route strips the prefix and
// base64-decodes the rest to the HMAC key, so we sign the same way here.
const SECRET = `whsec_${Buffer.from('resend-webhook-test-key-0123456789').toString('base64')}`;
const ORIGINAL = process.env.RESEND_WEBHOOK_SECRET;

function sign(secret: string, id: string, ts: string, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const sig = crypto.createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
  return `v1,${sig}`;
}

function makeReq(
  body: string,
  opts: { id?: string; ts?: string; signature?: string; omitHeaders?: boolean } = {},
): NextRequest {
  const id = opts.id ?? 'msg_test';
  const ts = opts.ts ?? String(Math.floor(Date.now() / 1000));
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (!opts.omitHeaders) {
    headers['svix-id'] = id;
    headers['svix-timestamp'] = ts;
    headers['svix-signature'] = opts.signature ?? sign(SECRET, id, ts, body);
  }
  return new Request('http://test/api/webhooks/resend', {
    method: 'POST',
    headers,
    body,
  }) as unknown as NextRequest;
}

function payload(type: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, data: { to: ['bounced@example.com'], ...extra } });
}

beforeEach(() => {
  vi.clearAllMocks();
  upsertMock.mockResolvedValue({ error: null });
  checkRateLimitMock.mockResolvedValue(null);
  process.env.RESEND_WEBHOOK_SECRET = SECRET;
});
afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.RESEND_WEBHOOK_SECRET;
  else process.env.RESEND_WEBHOOK_SECRET = ORIGINAL;
});

describe('POST /api/webhooks/resend — signature verification', () => {
  it('accepts a valid signature and upserts a HARD bounce as reason "bounce"', async () => {
    const body = payload('email.bounced', { bounce: { type: 'Permanent' } });
    const res = await POST(makeReq(body));
    expect(res.status).toBe(200);
    expect(upsertMock).toHaveBeenCalledWith([{ email: 'bounced@example.com', reason: 'bounce' }], {
      onConflict: 'email',
    });
  });

  it('upserts a complaint as reason "complaint"', async () => {
    const body = payload('email.complained');
    const res = await POST(makeReq(body));
    expect(res.status).toBe(200);
    expect(upsertMock).toHaveBeenCalledWith(
      [{ email: 'bounced@example.com', reason: 'complaint' }],
      { onConflict: 'email' },
    );
  });

  it('ignores a SOFT (Transient) bounce — no suppression', async () => {
    const body = payload('email.bounced', { bounce: { type: 'Transient' } });
    const res = await POST(makeReq(body));
    expect(res.status).toBe(200);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('ignores unrelated event types (e.g. email.delivered)', async () => {
    const res = await POST(makeReq(payload('email.delivered')));
    expect(res.status).toBe(200);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('rejects a signature made with the WRONG secret (401, no write)', async () => {
    const body = payload('email.complained');
    const wrong = `whsec_${Buffer.from('a-totally-different-key-9876543210').toString('base64')}`;
    const id = 'msg_test';
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await POST(makeReq(body, { id, ts, signature: sign(wrong, id, ts, body) }));
    expect(res.status).toBe(401);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('rejects a tampered body (signature no longer matches)', async () => {
    const signed = payload('email.complained');
    const id = 'msg_test';
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = sign(SECRET, id, ts, signed);
    // Deliver a DIFFERENT body under the signature computed for `signed`.
    const tampered = payload('email.complained', { to: ['attacker@evil.com'] });
    const res = await POST(makeReq(tampered, { id, ts, signature }));
    expect(res.status).toBe(401);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('rejects an expired timestamp (outside ±5 min) even with a valid HMAC', async () => {
    const body = payload('email.complained');
    const id = 'msg_test';
    const ts = String(Math.floor(Date.now() / 1000) - 10 * 60); // 10 min ago
    const res = await POST(makeReq(body, { id, ts, signature: sign(SECRET, id, ts, body) }));
    expect(res.status).toBe(401);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('fails closed with 401 when RESEND_WEBHOOK_SECRET is unset', async () => {
    delete process.env.RESEND_WEBHOOK_SECRET;
    const res = await POST(makeReq(payload('email.complained')));
    expect(res.status).toBe(401);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('rejects a request missing the svix headers (401)', async () => {
    const res = await POST(makeReq(payload('email.complained'), { omitHeaders: true }));
    expect(res.status).toBe(401);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('returns 500 (so Resend retries) when the suppression upsert faults', async () => {
    upsertMock.mockResolvedValueOnce({ error: { message: 'boom: pk conflict detail' } });
    const body = payload('email.bounced', { bounce: { type: 'Permanent' } });
    const res = await POST(makeReq(body));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('boom'); // never leak the raw DB detail
  });
});
