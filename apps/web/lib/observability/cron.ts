import * as Sentry from '@sentry/nextjs';

/**
 * Crontab schedule for each cron slug, mirroring `vercel.json` `crons[]`.
 * Passing this as the check-in's monitor config makes Sentry auto-create the
 * monitor fully configured, so a *missed* run (Vercel never invoked the route)
 * alerts — not just a failed one. Keep in sync with `vercel.json`.
 */
export const CRON_SCHEDULES: Record<string, string> = {
  'urgency-sweep': '*/30 * * * *',
  notifications: '0 14 * * *',
  'opportunistic-buy': '0 4 * * *',
  'par-tuning-proposals': '0 5 * * *',
  'pricing-sweep': '0 3 * * 1',
  'savings-snapshot': '30 3 * * 1',
  'vendor-universe-refresh': '0 3 1 */6 *',
  'retailer-order-sync': '* * * * *',
  // The live low-stock alert's only clock for most count writes: if it stops, the
  // bell and Desktop stay quiet about shortages until the daily digest.
  'low-stock-sweep': '* * * * *',
  // Monitored because a silently-missed run means a customer stays charged for
  // credit they never received, with no other signal that it happened.
  'reconcile-ai-credit': '45 2 * * *',
  // The watchdog needs a watchdog: if this stops running, sites go dark again with
  // nothing to notice it — which is the exact failure it was built to end.
  'helper-health': '*/15 * * * *',
  'camera-health': '7 * * * *',
  'camera-results-sweep': '7,22,37,52 * * * *',
  // Monitored because the weekly scorecard is the one record nobody else keeps:
  // it exists so the ledger no longer depends on someone remembering (WS12-T12).
  'camera-scorecard': '30 6 * * 1',
  // Monitored because a missed run is a broken legal commitment, not a late
  // email: the Auto Renewal Disclosure promises a reminder every 12 months, and
  // nothing else would notice this job going quiet.
  'auto-renewal-reminder': '0 7 * * *',
  // The only detector of Stripe dashboard drift (webhook event list, Price roles)
  // and of a dead webhook secret; if it stops running, drift is invisible again.
  'stripe-webhook-health': '0 */6 * * *',
};

/**
 * Wrap a cron's work in a Sentry check-in so a failed OR missed run alerts.
 * Fails open: if Sentry is uninitialized, captureCheckIn is a no-op shim and
 * this just runs `fn`. Always re-throws so the route still returns its own 5xx.
 */
export async function withCronMonitor<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  const schedule = CRON_SCHEDULES[slug];
  // monitorConfig upserts the monitor with its schedule on check-in. UTC to
  // match Vercel cron, with a margin/runtime buffer before flagging missed/timeout.
  const monitorConfig = schedule
    ? {
        schedule: { type: 'crontab' as const, value: schedule },
        checkinMargin: 5,
        maxRuntime: 30,
        timezone: 'Etc/UTC',
      }
    : undefined;

  let checkInId: string | undefined;
  try {
    checkInId = Sentry.captureCheckIn({ monitorSlug: slug, status: 'in_progress' }, monitorConfig);
  } catch {
    /* no-op: telemetry must never break the cron */
  }
  try {
    const result = await fn();
    await finishCheckIn(slug, 'ok', checkInId);
    return result;
  } catch (err) {
    await finishCheckIn(slug, 'error', checkInId);
    throw err;
  }
}

/**
 * Send the terminal check-in and FLUSH before returning. Vercel freezes the
 * function the instant the route responds, which drops the buffered check-in
 * before it reaches Sentry — so the monitor only ever sees `in_progress` and
 * raises a false "timeout check-in" (PM-234 / PM-236). Awaiting flush delivers
 * the `ok`/`error` first. Fails open: telemetry must never break the cron.
 */
async function finishCheckIn(
  slug: string,
  status: 'ok' | 'error',
  checkInId: string | undefined,
): Promise<void> {
  try {
    Sentry.captureCheckIn({ monitorSlug: slug, status, checkInId });
    await Sentry.flush(2000);
  } catch {
    /* no-op */
  }
}
