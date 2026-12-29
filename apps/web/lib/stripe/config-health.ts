import type Stripe from 'stripe';
import { logger } from '@/lib/logger';
import { HANDLED_STRIPE_EVENT_TYPES } from './webhook-health';
import { isValidStripePriceId } from './price-id';
import { BILLING_PLANS, CAMERA_MONTHLY_USD } from '@/lib/billing/pricing';

/**
 * Detect Stripe DASHBOARD configuration drift that code cannot compensate for —
 * the class of outage where every line of the integration is correct and it
 * still doesn't work:
 *
 *  - The live webhook endpoint stops sending an event type the handler acts on
 *    (2026-08: `checkout.session.completed` was never enabled on the prod
 *    endpoint, so the double-bill supersede and the card flag never ran).
 *  - Plan or camera Prices drift from their promised amount, billing interval,
 *    currency, or purpose, charging customers incorrectly.
 *
 * Pure over the Stripe objects so it can be unit-tested; the cron wraps it with
 * the reads and logs `error` (→ Sentry) on any finding. Read-only: nothing here
 * writes to Stripe or the DB.
 */

/** Values the Price metadata `pm_purpose` carries in the dashboard, per role. */
export const PRICE_PURPOSE = {
  starter: 'starter_plan',
  pro: 'pro_plan',
  camera: 'camera_addon',
} as const;

export interface StripeConfigFinding {
  /** Stable machine key, one per check. */
  code:
    | 'webhook_endpoint_missing'
    | 'webhook_endpoint_disabled'
    | 'webhook_events_missing'
    | 'price_role_mismatch'
    | 'price_billing_mismatch'
    | 'price_inactive'
    | 'price_unretrievable'
    | 'price_malformed';
  message: string;
  detail?: Record<string, unknown>;
}

/**
 * Canonical form for comparing endpoint URLs: lower-cased host without a `www.`
 * prefix, path without a trailing slash. Apex vs `www` and a trailing slash are
 * dashboard-vs-env spelling differences, not drift — an exact-string compare
 * would report `webhook_endpoint_missing` every 6h and bury the real findings.
 */
export function canonicalWebhookUrl(url: string): string | null {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const path = u.pathname.replace(/\/+$/, '');
    return `${host}${path}`;
  } catch {
    return null;
  }
}

/**
 * Compare the endpoint that delivers to `webhookUrl` against the handler's event
 * list. Wildcard subscriptions (`*`, or a `checkout.*`-style prefix) count as
 * covering their events.
 */
export function checkWebhookEndpointCoverage(
  endpoints: Stripe.WebhookEndpoint[],
  webhookUrl: string,
  handledTypes: readonly string[] = HANDLED_STRIPE_EVENT_TYPES,
): StripeConfigFinding[] {
  const want = canonicalWebhookUrl(webhookUrl);
  const ours = endpoints.filter((e) => want !== null && canonicalWebhookUrl(e.url) === want);
  if (ours.length === 0) {
    return [
      {
        code: 'webhook_endpoint_missing',
        message: `No Stripe webhook endpoint delivers to ${webhookUrl}`,
        detail: { known: endpoints.map((e) => e.url) },
      },
    ];
  }
  const findings: StripeConfigFinding[] = [];
  const enabled = ours.filter((e) => e.status === 'enabled');
  if (enabled.length === 0) {
    findings.push({
      code: 'webhook_endpoint_disabled',
      message: `The Stripe webhook endpoint for ${webhookUrl} is disabled`,
      detail: { endpointIds: ours.map((e) => e.id) },
    });
    return findings;
  }
  // Union across enabled endpoints for the URL — two endpoints splitting the list
  // is unusual but valid.
  const covered = new Set(enabled.flatMap((e) => e.enabled_events));
  const isCovered = (type: string): boolean => {
    if (covered.has('*') || covered.has(type)) return true;
    for (const c of covered) {
      if (c.endsWith('.*') && type.startsWith(c.slice(0, -1))) return true;
    }
    return false;
  };
  const missing = handledTypes.filter((t) => !isCovered(t));
  if (missing.length > 0) {
    findings.push({
      code: 'webhook_events_missing',
      message: `Stripe webhook endpoint is not sending ${missing.length} event type(s) the handler acts on`,
      detail: { missing, endpointIds: enabled.map((e) => e.id) },
    });
  }
  return findings;
}

/**
 * Verify each configured Price is active and carries the metadata role its env
 * var promises (`pm_purpose`). A Price without the metadata is reported as a
 * mismatch too — the role can't be confirmed, and the dashboard setup guide
 * requires it.
 */
export function checkPriceRoles(
  prices: Partial<Record<keyof typeof PRICE_PURPOSE, Stripe.Price>>,
): StripeConfigFinding[] {
  const findings: StripeConfigFinding[] = [];
  for (const [role, price] of Object.entries(prices) as [
    keyof typeof PRICE_PURPOSE,
    Stripe.Price | undefined,
  ][]) {
    if (!price) continue;
    if (!price.active) {
      findings.push({
        code: 'price_inactive',
        message: `Stripe Price for ${role} is archived/inactive`,
        detail: { role, priceId: price.id },
      });
    }
    const expectedAmount =
      (role === 'camera' ? CAMERA_MONTHLY_USD : BILLING_PLANS[role].monthlyUsd) * 100;
    if (
      price.unit_amount !== expectedAmount ||
      price.currency !== 'usd' ||
      price.type !== 'recurring' ||
      price.recurring?.interval !== 'month' ||
      price.recurring.interval_count !== 1 ||
      price.recurring.usage_type !== 'licensed' ||
      price.billing_scheme !== 'per_unit' ||
      price.transform_quantity !== null
    ) {
      findings.push({
        code: 'price_billing_mismatch',
        message: `Stripe Price for ${role} must bill ${expectedAmount} USD cents per unit each month`,
        detail: {
          role,
          priceId: price.id,
          expectedUnitAmount: expectedAmount,
          unitAmount: price.unit_amount,
          currency: price.currency,
          type: price.type,
          recurring: price.recurring,
          billingScheme: price.billing_scheme,
          transformQuantity: price.transform_quantity,
        },
      });
    }
    const purpose = price.metadata?.pm_purpose;
    if (purpose !== PRICE_PURPOSE[role]) {
      findings.push({
        code: 'price_role_mismatch',
        message: `Stripe Price env for ${role} points at a Price whose pm_purpose is "${purpose ?? 'unset'}" (expected "${PRICE_PURPOSE[role]}")`,
        detail: { role, priceId: price.id, nickname: price.nickname, purpose: purpose ?? null },
      });
    }
  }
  return findings;
}

/**
 * Run both checks against live Stripe. Logs `error` per finding so each drift is
 * a distinct, Sentry-visible signal, and returns the findings for the cron result.
 *
 * A Price env var that points at a deleted / other-account Price makes
 * `prices.retrieve` throw — that is the very drift this exists to report, so it
 * becomes a `price_unretrievable` finding rather than crashing the check.
 */
export async function checkStripeConfig(
  stripe: Stripe,
  opts: { webhookUrl: string; starterPriceId: string; proPriceId: string; cameraPriceId: string },
): Promise<StripeConfigFinding[]> {
  // Shape first: a value that isn't a Price id at all (PM-426 shipped the whole
  // `NAME=price_…` line as the value) otherwise reads as a generic "could not be
  // retrieved" once Stripe rejects it, which sends you hunting for a deleted
  // Price instead of a mistyped env var. Name the actual problem.
  const shapeFindings: StripeConfigFinding[] = (
    [
      ['starter', opts.starterPriceId],
      ['pro', opts.proPriceId],
      ['camera', opts.cameraPriceId],
    ] as const
  )
    .filter(([, id]) => !isValidStripePriceId(id))
    .map(([role, id]) => ({
      code: 'price_malformed' as const,
      message: `Stripe Price env for ${role} is not a Price id — check the value in Vercel`,
      detail: { role, priceId: id },
    }));

  const retrievePrice = (role: keyof typeof PRICE_PURPOSE, id: string) =>
    stripe.prices.retrieve(id).then(
      (price) => ({ role, price, finding: null }),
      (err: unknown) => ({
        role,
        price: null,
        finding: {
          code: 'price_unretrievable' as const,
          message: `Stripe Price env for ${role} (${id}) could not be retrieved`,
          detail: { role, priceId: id, error: err instanceof Error ? err.message : String(err) },
        },
      }),
    );
  const [endpoints, starter, pro, camera] = await Promise.all([
    stripe.webhookEndpoints.list({ limit: 100 }),
    retrievePrice('starter', opts.starterPriceId),
    retrievePrice('pro', opts.proPriceId),
    retrievePrice('camera', opts.cameraPriceId),
  ]);
  const findings = [
    ...shapeFindings,
    ...checkWebhookEndpointCoverage(endpoints.data, opts.webhookUrl),
    ...[starter.finding, pro.finding, camera.finding].filter((f) => f !== null),
    ...checkPriceRoles({
      starter: starter.price ?? undefined,
      pro: pro.price ?? undefined,
      camera: camera.price ?? undefined,
    }),
  ];
  for (const f of findings) {
    logger.error(`stripe config: ${f.message}`, { code: f.code, ...f.detail });
  }
  return findings;
}
