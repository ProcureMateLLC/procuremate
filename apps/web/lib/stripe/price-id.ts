/**
 * Stripe Price id shape rules.
 *
 * Deliberately dependency-free — no Stripe SDK, no logger — because `lib/env.ts`
 * imports this at server boot to shape-check the Price env vars, and pulling the
 * SDK into that path would make env parsing depend on Stripe being installable.
 *
 * Why this exists at all: PM-426. `STRIPE_PRICE_LOCATION_ADDON` was set in Vercel
 * to the whole `.env` line — key, equals sign and all — so the *value* was
 * `STRIPE_PRICE_LOCATION_ADDON=price_1Ttam…`. A truthiness check and a
 * `z.string().min(5)` both accept that, and it only surfaced as a Stripe
 * `No such price` 400 deep inside the post-checkout apply, which then took the
 * whole subscription confirm down with it.
 */

/** A Stripe Price id: `price_` then an opaque alphanumeric handle. */
const PRICE_ID_RE = /^price_[A-Za-z0-9]+$/;

/**
 * Strip the two accidental wrappers a Price id picks up when it is copied by
 * hand: surrounding quotes/whitespace, and an echoed `NAME=` prefix.
 *
 * Reading through an unambiguous typo rather than dead-ending checkout is the
 * deliberate choice here; callers are expected to log loudly when the value had
 * to be changed, so the dashboard still gets fixed.
 */
export function normalizeStripePriceId(name: string, raw: string): string {
  let value = raw
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .trim();
  const echoedKey = new RegExp(`^${escapeRegExp(name)}\\s*=\\s*`);
  if (echoedKey.test(value)) value = value.replace(echoedKey, '').trim();
  return value;
}

export function isValidStripePriceId(value: string): boolean {
  return PRICE_ID_RE.test(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
