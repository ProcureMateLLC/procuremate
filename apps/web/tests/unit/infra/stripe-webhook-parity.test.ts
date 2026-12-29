import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { HANDLED_STRIPE_EVENT_TYPES } from '@/lib/stripe/webhook-health';

/**
 * Guard the "MUST stay in sync" comment on HANDLED_STRIPE_EVENT_TYPES.
 *
 * The webhook health check compares what Stripe generated against what we
 * recorded, but only for the types in that list. A type the ROUTE handles and
 * the LIST omits is therefore invisible to the outage detector — which is
 * exactly what happened to `checkout.session.async_payment_succeeded`: delayed
 * ACH/Bacs payments could stop being delivered, leaving customers charged and
 * never granted access, and the health cron would report everything fine.
 *
 * Reading the route's own `case` labels is the only way to make the two
 * genuinely inseparable; the same file-parity approach guards vercel.json and
 * the cron schedules.
 */
const ROUTE = 'app/api/stripe/webhook/route.ts';

function handledCasesInRoute(): string[] {
  const src = readFileSync(resolve(process.cwd(), ROUTE), 'utf8');
  // Only the event switch uses `case '<dotted.event.name>':`.
  const matches = src.matchAll(/case\s+'([a-z_]+(?:\.[a-z_]+)+)'\s*:/g);
  return [...new Set([...matches].map((m) => m[1]!))];
}

describe('Stripe webhook ↔ health-check parity', () => {
  it('finds the route switch (the regex still matches something)', () => {
    expect(handledCasesInRoute().length).toBeGreaterThan(5);
  });

  it('every event the route handles is monitored by the health check', () => {
    for (const type of handledCasesInRoute()) {
      expect(
        HANDLED_STRIPE_EVENT_TYPES,
        `route handles "${type}" but the health check does not monitor it — a delivery outage for it would be invisible`,
      ).toContain(type);
    }
  });

  it('every monitored event is actually handled by the route', () => {
    const handled = handledCasesInRoute();
    for (const type of HANDLED_STRIPE_EVENT_TYPES) {
      expect(
        handled,
        `health check monitors "${type}" but the route no longer handles it — it would report false "missing" events forever`,
      ).toContain(type);
    }
  });

  it('includes the delayed-payment event the drift dropped', () => {
    expect(HANDLED_STRIPE_EVENT_TYPES).toContain('checkout.session.async_payment_succeeded');
  });
});
