import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  getClientIp: () => '127.0.0.1',
  rateLimiters: { webhook: {} },
}));

const SECRET = 'zn_whsec_test_secret_abcdefghijkl';
vi.mock('@/lib/ordering/config', () => ({
  missingOrderingEnv: () => null,
  zincApiKey: () => 'zn_test_key',
  zincWebhookSecret: () => SECRET,
  isZincTestMode: () => true,
}));

const applyZincEvent = vi.fn();
vi.mock('@/lib/ordering/webhook-apply', () => ({
  applyZincEvent: (...a: unknown[]) => applyZincEvent(...a),
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Controllable zinc_events table double.
let insertError: { code?: string; message?: string } | null = null;
let existingRow: { processed_at: string | null } | null = null;
const updateStamp = vi.fn().mockResolvedValue({ error: null });

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    from: () => ({
      insert: () => Promise.resolve({ error: insertError }),
      select: () => ({
        eq: () => ({ maybeSingle: () => Promise.resolve({ data: existingRow, error: null }) }),
      }),
      update: () => ({ eq: (...a: unknown[]) => updateStamp(...a) }),
    }),
  }),
}));

import { POST } from '../route';

const sign = (b: string, s = SECRET) => createHmac('sha256', s).update(b).digest('hex');

function webhookReq(bodyObj: unknown, signature?: string) {
  const raw = JSON.stringify(bodyObj);
  return {
    headers: new Headers(signature ? { 'x-webhook-signature': signature } : {}),
    text: () => Promise.resolve(raw),
  } as never;
}

const placedEvent = { event: 'order.placed', order_id: 'ord_1', id: 'evt_1' };

beforeEach(() => {
  vi.clearAllMocks();
  insertError = null;
  existingRow = null;
  applyZincEvent.mockResolvedValue(undefined);
});

afterEach(() => vi.restoreAllMocks());

describe('POST /api/webhooks/zinc', () => {
  it('rejects a request with no signature header', async () => {
    const res = await POST(webhookReq(placedEvent));
    expect(res.status).toBe(400);
    expect(applyZincEvent).not.toHaveBeenCalled();
  });

  it('rejects a tampered body and never processes it', async () => {
    const goodSig = sign(JSON.stringify(placedEvent));
    const tampered = { ...placedEvent, order_id: 'ord_ATTACKER' };
    const res = await POST(webhookReq(tampered, goodSig));
    expect(res.status).toBe(400);
    expect(applyZincEvent).not.toHaveBeenCalled();
  });

  it('processes a correctly-signed event and stamps processed_at', async () => {
    const raw = JSON.stringify(placedEvent);
    const res = await POST(webhookReq(placedEvent, sign(raw)));
    expect(res.status).toBe(200);
    expect(applyZincEvent).toHaveBeenCalledOnce();
    expect(updateStamp).toHaveBeenCalled();
  });

  it('no-ops a replay of an already-processed event', async () => {
    insertError = { code: '23505', message: 'duplicate key' };
    existingRow = { processed_at: '2026-01-01T00:00:00Z' };
    const raw = JSON.stringify(placedEvent);
    const res = await POST(webhookReq(placedEvent, sign(raw)));
    expect(res.status).toBe(200);
    expect(applyZincEvent).not.toHaveBeenCalled();
  });

  it('REPROCESSES a duplicate that was seen but never finished', async () => {
    insertError = { code: '23505', message: 'duplicate key' };
    existingRow = { processed_at: null };
    const raw = JSON.stringify(placedEvent);
    const res = await POST(webhookReq(placedEvent, sign(raw)));
    expect(res.status).toBe(200);
    expect(applyZincEvent).toHaveBeenCalledOnce();
  });

  it('ignores (200) a signed but unrecognised payload without retrying', async () => {
    const bad = { event: 'order.exploded', order_id: 'x' };
    const raw = JSON.stringify(bad);
    const res = await POST(webhookReq(bad, sign(raw)));
    expect(res.status).toBe(200);
    expect(applyZincEvent).not.toHaveBeenCalled();
  });
});
