import 'server-only';
import { createHmac, timingSafeEqual } from 'node:crypto';

/** P14 supplies registered URL/key; never derive either from incoming Host/body.
 * Authentication only. P14 still resolves merchant, persists and deduplicates. */
export function verifySquareSignature(
  rawBody: Uint8Array,
  signature: string | null,
  registration: { notificationUrl: string; signatureKey: string },
): boolean {
  if (
    !signature ||
    !registration.signatureKey ||
    rawBody.byteLength > 1048576 ||
    !/^[A-Za-z0-9+/]{43}=$/.test(signature)
  )
    return false;
  try {
    const url = new URL(registration.notificationUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return false;
    const expected = createHmac('sha256', registration.signatureKey)
      .update(registration.notificationUrl)
      .update(rawBody)
      .digest();
    const received = Buffer.from(signature, 'base64');
    return (
      received.length === expected.length &&
      received.toString('base64') === signature &&
      timingSafeEqual(received, expected)
    );
  } catch {
    return false;
  }
}
