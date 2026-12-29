import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { ok } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { getStripe, STRIPE_PRICES } from '@/lib/stripe/client';
import { checkStripeWebhookHealth } from '@/lib/stripe/webhook-health';
import { checkStripeConfig } from '@/lib/stripe/config-health';
import { getEnv } from '@/lib/env';
import { logger } from '@/lib/logger';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';

/**
 * POST /api/cron/stripe-webhook-health
 *
 * Proactively detects a silently-failing Stripe integration, in two layers:
 *  - delivery: compares the events Stripe generated in the last 24h against what
 *    our handler recorded in `stripe_events` (a wrong STRIPE_WEBHOOK_SECRET →
 *    every delivery 400s → no Stripe↔DB sync);
 *  - configuration: the live endpoint must be sending every event type the
 *    handler acts on, and the three Price env vars must point at Prices carrying
 *    their role (`config-health.ts`) — the drift that code alone can't fix.
 * Each finding logs `error` (→ Sentry) so the outage surfaces instead of sitting
 * undetected. Skips STRIPE-unconfigured environments.
 *
 * Gated by CRON_SECRET. Schedule registered in vercel.json: "0 *\/6 * * *".
 */
export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-webhook-health:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  return withCronMonitor('stripe-webhook-health', async () => {
    if (!process.env.STRIPE_SECRET_KEY) return ok({ skipped: 'stripe not configured' });
    const sb = createServiceRoleClient();
    const stripe = getStripe();
    // Independent layers: a crash in one must not discard the other's findings.
    // Either failing still fails the run (→ Sentry check-in) after both report.
    const [delivery, config] = await Promise.allSettled([
      checkStripeWebhookHealth(stripe, sb),
      checkStripeConfig(stripe, {
        // Endpoint match is by host (www-insensitive) + path — see config-health.
        webhookUrl: `${getEnv().NEXT_PUBLIC_APP_URL.replace(/\/$/, '')}/api/stripe/webhook`,
        starterPriceId: STRIPE_PRICES.starter(),
        proPriceId: STRIPE_PRICES.pro(),
        cameraPriceId: STRIPE_PRICES.camera(),
      }),
    ]);
    if (delivery.status === 'rejected' || config.status === 'rejected') {
      logger.error('stripe health cron: a check layer failed', {
        delivery: delivery.status === 'rejected' ? String(delivery.reason) : 'ok',
        config: config.status === 'rejected' ? String(config.reason) : 'ok',
        configFindings: config.status === 'fulfilled' ? config.value : undefined,
      });
      throw new Error('stripe health cron: a check layer failed');
    }
    if (config.value.length > 0) {
      throw new Error('stripe health cron: billing configuration does not match the plan catalog');
    }
    return ok({ ...delivery.value, config: config.value });
  });
}

// Vercel Cron invokes scheduled paths with GET.
export { POST as GET };
