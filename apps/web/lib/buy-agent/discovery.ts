/**
 * Price-discovery sweep (PM-248) — the scheduled counterpart to the opportunistic
 * module. Opportunistic REFRESHES prices on already-priced, well-stocked items;
 * discovery DISCOVERS prices for never-priced items so a below-par item stops
 * showing "no price yet" without anyone clicking "Find prices".
 *
 * It reuses the proven manual-research path (runUrgencySweep → runResearchSweep →
 * runVerdictSweep) rather than re-implementing selection: `selectEligibleItems`
 * already researches never-priced items FIRST (`selectCoverage`) and caches a
 * price even when no savings rec is defensible. Bounded per run by the coverage
 * budget/cap, so one sweep can't fire unbounded research calls.
 *
 * Gates (mirrors opportunistic):
 *   1. PRICE_DISCOVERY_ENABLED killswitch.
 *   2. missingResearchEnv() — unlike opportunistic (which "runs" and swallows the
 *      per-item Tavily throw → silent created:0), discovery refuses to run without
 *      Tavily/Anthropic and logs a loud structured warning, so a prod misconfig is
 *      observable (PM-248 root cause: prices never load because research no-ops).
 *   3. Minimum interval between sweeps per org (org_settings `buy.last_discovery_at`).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { getEnv } from '@/lib/env';
import { logger } from '@/lib/logger';
import { missingResearchEnv } from './research-config';
import { runUrgencySweep, runResearchSweep } from './engine';
import { runVerdictSweep } from './verdict-sweep';

type ServiceClient = SupabaseClient<Database>;

export interface DiscoveryResult {
  ran: boolean;
  reason?: 'disabled' | 'missing_env' | 'too_soon';
  researched: number;
  created: number;
}

export interface DiscoveryDeps {
  /** Override "now" for testing the interval gate. */
  now?: number;
  /** Research-env probe. Default: missingResearchEnv (ANTHROPIC + TAVILY). */
  missingEnv?: () => string | null;
  getLastSweepAt?: (sb: ServiceClient, orgId: string) => Promise<number>;
  markSwept?: (sb: ServiceClient, orgId: string, now: number) => Promise<void>;
  /** The research pass for one org. Default: urgency → research → verdict. */
  runSweep?: (sb: ServiceClient, orgId: string) => Promise<{ researched: number; created: number }>;
}

/** The `org_settings` stamp of a workspace's last discovery run; the cron rotates by it. */
export const DISCOVERY_LAST_SWEEP_KEY = 'buy.last_discovery_at';
// Slack keeps a daily cron from skipping every other day: each run lands seconds
// after the previous run's timestamp, so an exact >= interval check would read the
// next day's run as "too soon". Mirrors the opportunistic sweep.
const SCHEDULE_SLACK_MS = 30 * 60_000;

/**
 * Run one discovery sweep for an org. Returns immediately (ran:false) when the
 * flag is off, research env is unset, or the interval hasn't elapsed.
 */
export async function runDiscoverySweep(
  sb: ServiceClient,
  orgId: string,
  deps: DiscoveryDeps = {},
): Promise<DiscoveryResult> {
  const env = getEnv();
  const result: DiscoveryResult = { ran: false, researched: 0, created: 0 };

  // Gate 1 — killswitch. When off, NO research runs.
  if (env.PRICE_DISCOVERY_ENABLED !== 'true') {
    return { ...result, reason: 'disabled' };
  }

  // Gate 2 — research env. Loud, not silent: a missing Tavily/Anthropic key is
  // the difference between "prices load" and "every item stuck at no price yet".
  const missing = (deps.missingEnv ?? missingResearchEnv)();
  if (missing) {
    logger.warn('price-discovery skipped — research env not configured', {
      subsystem: 'web:discovery',
      organization_id: orgId,
      missing,
    });
    return { ...result, reason: 'missing_env' };
  }

  const now = deps.now ?? Date.now();
  const getLastSweepAt = deps.getLastSweepAt ?? defaultGetLastSweepAt;
  const markSwept = deps.markSwept ?? markSweep;

  // Gate 3 — minimum interval between sweeps.
  const lastAt = await getLastSweepAt(sb, orgId);
  if (
    lastAt &&
    now - lastAt < env.PRICE_DISCOVERY_MIN_INTERVAL_HOURS * 3_600_000 - SCHEDULE_SLACK_MS
  ) {
    return { ...result, reason: 'too_soon' };
  }

  const runSweep = deps.runSweep ?? defaultRunSweep;
  const { researched, created } = await runSweep(sb, orgId);
  result.researched = researched;
  result.created = created;

  await markSwept(sb, orgId, now);
  return { ...result, ran: true };
}

/**
 * The real research pass: urgency first (so recs carry burn-rate-based annual
 * savings + urgency), then the coverage-ordered research sweep, then refresh
 * verdicts when anything new was written. Mirrors POST /api/buy/research.
 */
async function defaultRunSweep(
  sb: ServiceClient,
  orgId: string,
): Promise<{ researched: number; created: number }> {
  const urgency = await runUrgencySweep(sb, orgId);
  const res = await runResearchSweep(sb, orgId, { urgencyContext: urgency.byItem });
  if (res.created > 0) await runVerdictSweep(sb, orgId);
  return { researched: res.researched, created: res.created };
}

async function defaultGetLastSweepAt(sb: ServiceClient, orgId: string): Promise<number> {
  const { data } = await sb
    .from('org_settings')
    .select('value')
    .eq('organization_id', orgId)
    .eq('key', DISCOVERY_LAST_SWEEP_KEY)
    .maybeSingle();
  const raw = (data as { value?: unknown } | null)?.value;
  return typeof raw === 'string' ? new Date(raw).getTime() : 0;
}

async function markSweep(sb: ServiceClient, orgId: string, now: number): Promise<void> {
  // eslint-disable-next-line no-restricted-syntax
  await sb.from('org_settings').upsert(
    {
      organization_id: orgId,
      key: DISCOVERY_LAST_SWEEP_KEY,
      value: new Date(now).toISOString(),
      updated_at: new Date(now).toISOString(),
    },
    { onConflict: 'organization_id,key' },
  );
}
