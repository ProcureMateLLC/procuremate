import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ZincEventName } from './status';

/**
 * Verifies a Zinc webhook signature: HMAC-SHA256 of the raw request body, keyed
 * by the webhook secret, hex-encoded, compared constant-time. Mirrors the
 * Resend/Stripe receivers — the signature check is the real defense, so it runs
 * before the body is ever parsed as JSON.
 */
export function verifyZincSignature(
  rawBody: string,
  signature: string | null | undefined,
  secret: string,
): boolean {
  if (!signature) return false;

  const expected = createHmac('sha256', secret).update(rawBody).digest();

  let provided: Buffer;
  try {
    provided = Buffer.from(signature, 'hex');
  } catch {
    return false;
  }

  // timingSafeEqual throws on a length mismatch; a wrong length is a non-match
  // regardless, so gate on length first.
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

const ZINC_EVENT_NAMES: readonly ZincEventName[] = [
  'order.started',
  'order.placed',
  'order.failed',
  'order.tracking_received',
  'order.delivered',
  'order.cancelled',
];

export const zincWebhookSchema = z.object({
  event: z.enum(ZINC_EVENT_NAMES as unknown as [ZincEventName, ...ZincEventName[]]),
  order_id: z.string().min(1),
  // Zinc sends a per-delivery event id when available; fall back to a synthetic
  // one so dedupe still works. Kept optional so a missing field never rejects a
  // legitimate, already-verified event.
  id: z.string().min(1).optional(),
  status: z.string().optional(),
  timestamp: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

export type ZincWebhookPayload = z.infer<typeof zincWebhookSchema>;

/**
 * A stable dedupe id for an event. Zinc's own event id when present; otherwise
 * a deterministic composite so the same delivery can't be processed twice.
 */
export function webhookDedupeId(payload: ZincWebhookPayload): string {
  return payload.id ?? `${payload.event}:${payload.order_id}:${payload.timestamp ?? ''}`;
}
