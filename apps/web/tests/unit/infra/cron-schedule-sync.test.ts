import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CRON_SCHEDULES } from '@/lib/observability/cron';

/**
 * Guard against the "keep in sync" comment in cron.ts silently rotting: the
 * Sentry cron monitor's schedule (CRON_SCHEDULES) must match the actual Vercel
 * cron schedule in vercel.json, or a *missed* run alerts against the wrong
 * cadence. Only the MONITORED crons live in CRON_SCHEDULES (it's intentionally a
 * subset), and their slugs don't always equal the path's last segment
 * (pricing-sweep -> /api/pricing/sweep), so the mapping is explicit.
 */
const MONITORED_SLUG_TO_PATH: Record<string, string> = {
  'urgency-sweep': '/api/cron/urgency-sweep',
  notifications: '/api/cron/notifications',
  'opportunistic-buy': '/api/cron/opportunistic-buy',
  'par-tuning-proposals': '/api/cron/par-tuning-proposals',
  'pricing-sweep': '/api/pricing/sweep',
  'savings-snapshot': '/api/cron/savings-snapshot',
  'vendor-universe-refresh': '/api/cron/vendor-universe-refresh',
  'retailer-order-sync': '/api/cron/retailer-order-sync',
  'low-stock-sweep': '/api/cron/low-stock-sweep',
  'reconcile-ai-credit': '/api/cron/reconcile-ai-credit',
  'helper-health': '/api/cron/helper-health',
  'camera-health': '/api/cron/camera-health',
  'camera-results-sweep': '/api/cron/camera-results-sweep',
  'camera-scorecard': '/api/cron/camera-scorecard',
  'auto-renewal-reminder': '/api/cron/auto-renewal-reminder',
  'stripe-webhook-health': '/api/cron/stripe-webhook-health',
};

interface VercelCrons {
  crons?: { path: string; schedule: string }[];
}

function loadCrons(relPath: string): Map<string, string> {
  const raw = readFileSync(resolve(process.cwd(), relPath), 'utf8');
  const parsed = JSON.parse(raw) as VercelCrons;
  return new Map((parsed.crons ?? []).map((c) => [c.path, c.schedule]));
}

describe('cron schedule sync (Sentry monitor <-> vercel.json)', () => {
  it('every monitored slug has a known vercel.json path', () => {
    for (const slug of Object.keys(CRON_SCHEDULES)) {
      expect(MONITORED_SLUG_TO_PATH, `slug "${slug}" is monitored but unmapped`).toHaveProperty(
        slug,
      );
    }
  });

  it('monitored schedules match vercel.json', () => {
    // Vercel reads the repo-root vercel.json: the `frontend` project's Root
    // Directory is the repository root (`.vercel/project.json` → rootDirectory
    // null; the production build log runs the root package.json's `build`).
    const crons = loadCrons('../../vercel.json');

    for (const [slug, schedule] of Object.entries(CRON_SCHEDULES)) {
      const path = MONITORED_SLUG_TO_PATH[slug]!;
      expect(crons.get(path), `path ${path} missing from vercel.json`).toBeDefined();
      expect(crons.get(path), `schedule drift for ${slug} (${path})`).toBe(schedule);
    }
  });
});
