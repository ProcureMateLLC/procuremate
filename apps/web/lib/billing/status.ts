/**
 * The five values `organizations.billing_status` can hold.
 *
 * The DB column is a plain text column (no Postgres enum — see migration
 * 20260630120000), so this app-layer type is the ONLY guard against a typo
 * silently corrupting an org's billing state. Route every write and read of
 * `billing_status` through `BillingStatus` (and `isBillingStatus` at trust
 * boundaries where the value arrives as a raw `string` from the DB).
 */
export type BillingStatus = 'trialing' | 'active' | 'past_due' | 'canceled' | 'locked';

const ALL: readonly BillingStatus[] = ['trialing', 'active', 'past_due', 'canceled', 'locked'];

/** Narrow an unknown/`string` (e.g. a raw DB value) to a `BillingStatus`. */
export function isBillingStatus(value: unknown): value is BillingStatus {
  return typeof value === 'string' && (ALL as readonly string[]).includes(value);
}
