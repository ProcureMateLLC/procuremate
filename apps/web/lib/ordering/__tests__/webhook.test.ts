import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyZincSignature, webhookDedupeId, zincWebhookSchema } from '../webhook';

const SECRET = 'zn_whsec_abcdefghijklmnopqrstuvwx';
const body = JSON.stringify({ event: 'order.placed', order_id: 'ord_1' });
const sign = (b: string, s = SECRET) => createHmac('sha256', s).update(b).digest('hex');

describe('verifyZincSignature', () => {
  it('accepts a correct signature', () => {
    expect(verifyZincSignature(body, sign(body), SECRET)).toBe(true);
  });

  it('rejects a tampered body', () => {
    expect(verifyZincSignature(body.replace('ord_1', 'ord_2'), sign(body), SECRET)).toBe(false);
  });

  it('rejects a signature made with the wrong secret', () => {
    expect(verifyZincSignature(body, sign(body, 'zn_whsec_wrongwrongwrongwrong'), SECRET)).toBe(
      false,
    );
  });

  it('rejects a missing or malformed signature without throwing', () => {
    expect(verifyZincSignature(body, null, SECRET)).toBe(false);
    expect(verifyZincSignature(body, undefined, SECRET)).toBe(false);
    expect(verifyZincSignature(body, 'not-hex-!!!', SECRET)).toBe(false);
    expect(verifyZincSignature(body, '', SECRET)).toBe(false);
    // A valid-hex-but-wrong-length signature must not throw in timingSafeEqual.
    expect(verifyZincSignature(body, 'abcd', SECRET)).toBe(false);
  });
});

describe('zincWebhookSchema', () => {
  it('parses a known event', () => {
    const res = zincWebhookSchema.safeParse({ event: 'order.tracking_received', order_id: 'o1' });
    expect(res.success).toBe(true);
  });

  it('rejects an unknown event name', () => {
    const res = zincWebhookSchema.safeParse({ event: 'order.exploded', order_id: 'o1' });
    expect(res.success).toBe(false);
  });
});

describe('webhookDedupeId', () => {
  it('prefers the provider event id when present', () => {
    expect(webhookDedupeId({ event: 'order.placed', order_id: 'o1', id: 'evt_9' })).toBe('evt_9');
  });

  it('falls back to a deterministic composite so a delivery cannot double-process', () => {
    const p = { event: 'order.placed', order_id: 'o1', timestamp: '2026-01-01T00:00:00Z' } as const;
    expect(webhookDedupeId(p)).toBe('order.placed:o1:2026-01-01T00:00:00Z');
    expect(webhookDedupeId(p)).toBe(webhookDedupeId(p));
  });
});
