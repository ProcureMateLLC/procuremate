import type { NextRequest } from 'next/server';
import { announceNewReviewCards, runResultGate } from '@/lib/agent/result-gate';
import {
  planStuckResultSweep,
  STUCK_RESULT_MAX_AGE_MS,
  STUCK_RESULT_MIN_AGE_MS,
  STUCK_RESULT_OVERDUE_REPORT_WINDOW_MS,
} from '@/lib/agent/stuck-results';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { ok } from '@/lib/api/respond';
import { loadCameraPlanAccess } from '@/lib/billing/camera-access';
import { logger } from '@/lib/logger';
import { withCronMonitor } from '@/lib/observability/cron';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { withTransientRetry, type PostgrestLikeError } from '@/lib/supabase/transient-retry';
import { refreshReviewNoticeAfterDecision } from '@/lib/notifications/review-alert';
import { HELD_REVIEW_REASONS, heldReleasePairs } from '@/lib/review/held-readings';
import { releaseHeldReadings } from '@/lib/review/release-held';

type ServiceClient = ReturnType<typeof createServiceRoleClient>;

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const CRON_RETRY_DELAYS_MS = [250, 1_000, 2_500];
const SWEEP_BUDGET_MS = 45_000;
const RESULT_COLUMNS = 'id, organization_id, created_at';

function readFailure(what: string, error: PostgrestLikeError): Error {
  return new Error(
    `camera-results-sweep: could not read ${what} — ${error.message ?? 'unknown error'}`,
  );
}

export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-camera-results-sweep:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  return withCronMonitor('camera-results-sweep', async () => {
    const startedAt = Date.now();
    const now = new Date(startedAt);
    const newestAllowed = new Date(startedAt - STUCK_RESULT_MIN_AGE_MS).toISOString();
    const oldestAllowed = new Date(startedAt - STUCK_RESULT_MAX_AGE_MS).toISOString();
    const crossingStart = new Date(
      startedAt - STUCK_RESULT_MAX_AGE_MS - STUCK_RESULT_OVERDUE_REPORT_WINDOW_MS,
    ).toISOString();
    const sb = createServiceRoleClient();
    const [oldest, newest, crossing] = await Promise.all([
      withTransientRetry(
        () =>
          sb
            .from('inference_results')
            .select(RESULT_COLUMNS)
            .eq('status', 'pending')
            .gt('created_at', oldestAllowed)
            .lte('created_at', newestAllowed)
            .order('created_at', { ascending: true })
            .limit(200),
        { delaysMs: CRON_RETRY_DELAYS_MS },
      ),
      withTransientRetry(
        () =>
          sb
            .from('inference_results')
            .select(RESULT_COLUMNS)
            .eq('status', 'pending')
            .gt('created_at', oldestAllowed)
            .lte('created_at', newestAllowed)
            .order('created_at', { ascending: false })
            .limit(50),
        { delaysMs: CRON_RETRY_DELAYS_MS },
      ),
      withTransientRetry(
        () =>
          sb
            .from('inference_results')
            .select(RESULT_COLUMNS)
            .eq('status', 'pending')
            .gt('created_at', crossingStart)
            .lte('created_at', oldestAllowed)
            .limit(100),
        { delaysMs: CRON_RETRY_DELAYS_MS },
      ),
    ]);
    if (oldest.error) throw readFailure('oldest pending results', oldest.error);
    if (newest.error) throw readFailure('newest pending results', newest.error);
    if (crossing.error) throw readFailure('overdue pending results', crossing.error);

    const rows = [
      ...new Map(
        [...oldest.data, ...newest.data, ...crossing.data].map((row) => [row.id, row]),
      ).values(),
    ];
    const orgIds = [...new Set(rows.map((row) => row.organization_id))];
    const eligibleOrgIds = new Set<string>();
    if (orgIds.length > 0) {
      const organizations = await withTransientRetry(
        () => sb.from('organizations').select('id, deleted_at').in('id', orgIds),
        { delaysMs: CRON_RETRY_DELAYS_MS },
      );
      if (organizations.error) throw readFailure('organizations', organizations.error);
      for (const organization of organizations.data) {
        if (organization.deleted_at !== null) continue;
        try {
          const access = await loadCameraPlanAccess(sb, organization.id);
          if (access.allowed) eligibleOrgIds.add(organization.id);
        } catch {
          logger.warn('camera results sweep: plan check failed', {
            organization_id: organization.id,
          });
        }
      }
    }

    const plan = planStuckResultSweep(rows, now, eligibleOrgIds);
    const reviewIdsByOrg = new Map<string, string[]>();
    let regated = 0;
    let needsReview = 0;
    let approved = 0;
    let failed = 0;
    for (const row of plan.regate) {
      const currentTime = Date.now();
      if (currentTime - startedAt >= SWEEP_BUDGET_MS) break;
      // A selected row can age out while an earlier gate is running.
      if (currentTime - Date.parse(row.created_at) >= STUCK_RESULT_MAX_AGE_MS) continue;
      let gated: Awaited<ReturnType<typeof runResultGate>>;
      try {
        gated = await runResultGate(sb, row.id);
      } catch {
        failed += 1;
        logger.warn('camera results sweep: gate failed', {
          result_id: row.id,
          organization_id: row.organization_id,
          code: 'unexpected_error',
        });
        continue;
      }
      if (!gated.ok) {
        failed += 1;
        logger.warn('camera results sweep: gate failed', {
          result_id: row.id,
          organization_id: row.organization_id,
          code: gated.error.code,
        });
        continue;
      }
      regated += 1;
      if (gated.status === 'needs_review') {
        needsReview += 1;
        const ids = reviewIdsByOrg.get(row.organization_id) ?? [];
        ids.push(row.id);
        reviewIdsByOrg.set(row.organization_id, ids);
      } else if (gated.status === 'approved') {
        approved += 1;
      }
    }

    const alertTasks: (() => Promise<void>)[] = [];
    for (const [organizationId, resultIds] of reviewIdsByOrg) {
      await announceNewReviewCards(sb, { organizationId, resultIds }, (task) =>
        alertTasks.push(task),
      );
    }
    await Promise.allSettled(alertTasks.map((task) => task()));

    const released = await releaseHeldPass(sb, startedAt);

    if (plan.overdue.length > 0) {
      logger.alert('camera result stuck in pending past 24h', {
        count: plan.overdue.length,
        result_ids: plan.overdue.slice(0, 20).map((row) => row.id),
        organization_ids: [...new Set(plan.overdue.map((row) => row.organization_id))],
      });
    }
    return ok({
      regated,
      needsReview,
      approved,
      failed,
      released,
      skippedOrgs: orgIds.length - eligibleOrgIds.size,
      overdue: plan.overdue.length,
    });
  });
}

/**
 * Readings held only behind an earlier waiting reading (PM-497 A2), in workspaces
 * whose automatic writes are on and whose plan still covers cameras. The decision routes release
 * them right away; this catches the rest, oldest first, within the sweep's budget.
 * A failed read skips the pass: the readings keep waiting for the next sweep.
 */
async function releaseHeldPass(sb: ServiceClient, startedAt: number): Promise<number> {
  const switchedOn = await sb
    .from('org_settings')
    .select('organization_id')
    .eq('key', 'vision.auto_apply_enabled')
    .eq('value', true);
  if (switchedOn.error) {
    logger.warn('camera results sweep: held release skipped', { code: switchedOn.error.code });
    return 0;
  }
  const orgIds = [...new Set(switchedOn.data.map((row) => row.organization_id))];
  if (orgIds.length === 0) return 0;
  const held = await sb
    .from('inference_results')
    .select('organization_id, summary, pending_deltas')
    .eq('status', 'needs_review')
    .in('organization_id', orgIds)
    .in('summary->>review_reason', [...HELD_REVIEW_REASONS])
    .order('created_at', { ascending: true })
    .limit(200);
  if (held.error) {
    logger.warn('camera results sweep: held release skipped', { code: held.error.code });
    return 0;
  }
  // One call per workspace, items oldest first; releaseHeldReadings checks the plan.
  const itemsByOrg = new Map<string, string[]>();
  for (const pair of heldReleasePairs(held.data)) {
    const items = itemsByOrg.get(pair.organizationId) ?? [];
    items.push(pair.itemId);
    itemsByOrg.set(pair.organizationId, items);
  }
  const until = startedAt + SWEEP_BUDGET_MS;
  let released = 0;
  for (const [organizationId, itemIds] of itemsByOrg) {
    if (Date.now() >= until) break;
    const count = await releaseHeldReadings(sb, organizationId, itemIds, { until });
    if (count > 0) {
      released += count;
      await refreshReviewNoticeAfterDecision(sb, organizationId);
    }
  }
  return released;
}

export { POST as GET };
