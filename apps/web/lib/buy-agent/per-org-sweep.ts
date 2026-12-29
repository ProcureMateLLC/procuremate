import { failInternal, ok } from '@/lib/api/respond';
import { asUpstreamQuotaError, isUpstreamQuotaError } from '@/lib/api/upstream-quota';
import { hasAiCredit } from '@/lib/ai-credit/gate';
import { getEnv } from '@/lib/env';
import { logger } from '@/lib/logger';
import type { createServiceRoleClient } from '@/lib/supabase/service';
import { planResearchSweep, type ResearchSweepPlan } from './research-sweep-orgs';
import { loadResearchSweepFacts, loadSweepStamps } from './research-sweep-orgs-load';

type ServiceClient = ReturnType<typeof createServiceRoleClient>;

/** Workspaces handed to the sweep per run, so one run stays inside the function timeout. */
export const MAX_ORGS_PER_RUN = 20;

export interface PerOrgSweepOutcome {
  ran: boolean;
  created: number;
}

/**
 * The IO shell shared by the scheduled AI research crons (`discover-prices`,
 * `opportunistic-buy`). It researches only workspaces someone uses
 * (`planResearchSweep`: not deleted, subscription not ended, at least one
 * active member), least recently swept first by the stamp the sweep itself
 * writes, so the per-run cap rotates through every workspace instead of
 * starving the ones a fixed order never reaches. A workspace whose AI credit is
 * exhausted is skipped without using one of the run's places. Background
 * research is the largest AI spender, so the credit check here is what keeps a
 * cron from quietly blowing past an org's ceiling. Upstream-quota errors abort
 * the whole run (the caller turns them into a 503); any other per-org failure
 * is logged and the sweep moves on.
 */
export async function runPerOrgAiSweep(
  supabase: ServiceClient,
  opts: {
    /** Env flag for the module; when off, nothing is even listed. */
    enabled: boolean;
    sweep: (sb: ServiceClient, orgId: string) => Promise<PerOrgSweepOutcome>;
    /** Runs after a sweep that created recommendations (e.g. the verdict sweep). */
    afterCreate?: (sb: ServiceClient, orgId: string) => Promise<unknown>;
    /** The `org_settings` key the sweep stamps when it runs for an org; the rotation reads it. */
    lastSweptKey: string;
    /** Log fields: `subsystem` tag and a human label for the warn line. */
    subsystem: string;
    label: string;
  },
): Promise<Response> {
  if (!opts.enabled) return ok({ enabled: false, swept: 0 });

  let plan: ResearchSweepPlan;
  try {
    const [facts, stamps] = await Promise.all([
      loadResearchSweepFacts(supabase),
      loadSweepStamps(supabase, opts.lastSweptKey),
    ]);
    plan = planResearchSweep(
      facts.map((org) => ({ ...org, lastSweptAt: stamps.get(org.id) ?? null })),
      { billingEnforced: getEnv().BILLING_ENFORCEMENT_ENABLED === 'true' },
    );
  } catch (err) {
    return failInternal(err);
  }

  let swept = 0;
  // Orgs skipped because their AI credit is exhausted — surfaced in the cron
  // result so a silently-shrinking sweep is visible, not mysterious.
  let noCredit = 0;
  let created = 0;
  let handedToSweep = 0;
  // Eligible orgs left for the next run because this one reached its cap.
  let deferred = 0;
  for (const [index, orgId] of plan.queue.entries()) {
    if (handedToSweep === MAX_ORGS_PER_RUN) {
      deferred = plan.queue.length - index;
      break;
    }
    try {
      if (!(await hasAiCredit(orgId, supabase))) {
        noCredit++;
        continue;
      }
      handedToSweep++;
      const res = await opts.sweep(supabase, orgId);
      if (res.ran) {
        swept++;
        created += res.created;
        if (res.created > 0 && opts.afterCreate) await opts.afterCreate(supabase, orgId);
      }
    } catch (err) {
      if (isUpstreamQuotaError(err)) throw asUpstreamQuotaError(err);
      logger.warn(`${opts.label} cron sweep failed for org`, {
        subsystem: opts.subsystem,
        organization_id: orgId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return ok({ enabled: true, swept, created, noCredit, deferred, skipped: plan.skipped });
}
