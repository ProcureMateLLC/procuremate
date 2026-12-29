import { getEnv } from '@/lib/env';

/**
 * Ordering is an all-or-nothing capability: placing orders without being able
 * to verify the webhooks that report their outcome would leave orders stuck in
 * `placing` forever, so both vars are required together.
 */

export function zincApiKey(): string {
  const key = getEnv().ZINC_API_KEY;
  if (!key) throw new Error('ZINC_API_KEY is not set');
  return key;
}

export function zincWebhookSecret(): string {
  const secret = getEnv().ZINC_WEBHOOK_SECRET;
  if (!secret) throw new Error('ZINC_WEBHOOK_SECRET is not set');
  return secret;
}

/** Catalogue reads do not depend on order-status webhooks. */
export function catalogueEnabled(): boolean {
  return Boolean(getEnv().ZINC_API_KEY);
}

/** Name of the first missing var, so a 503 tells the operator what to set. */
export function missingOrderingEnv(): string | null {
  const env = getEnv();
  if (!env.ZINC_API_KEY) return 'ZINC_API_KEY';
  if (!env.ZINC_WEBHOOK_SECRET) return 'ZINC_WEBHOOK_SECRET';
  return null;
}

export function orderingEnabled(): boolean {
  return missingOrderingEnv() === null;
}

/** Zinc puts sandbox mode on the key prefix; surfaced as a UI banner. */
export function isZincTestMode(): boolean {
  return (getEnv().ZINC_API_KEY ?? '').startsWith('zn_test_');
}
