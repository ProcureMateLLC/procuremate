import type { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { ok } from '@/lib/api/respond';
import {
  parseScorecardAnswer,
  planScorecardRuns,
  scorecardOrgIds,
  scorecardPruneCutoff,
  scorecardRepoCommit,
  type ScorecardRun,
} from '@/lib/cameras/camera-scorecard';
import { getEnv } from '@/lib/env';
import { logger } from '@/lib/logger';
import { withCronMonitor } from '@/lib/observability/cron';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { createServiceRoleClient } from '@/lib/supabase/service';

interface FailedRun {
  query_id: string;
  organization_id: string | null;
  code: string;
}

type RunOutcome =
  { kind: 'recorded' } | { kind: 'already_recorded' } | { kind: 'failed'; code: string };

/** One query's rows into camera_scorecard_runs. */
async function recordRun(
  sb: SupabaseClient<Database>,
  run: ScorecardRun,
  repoCommit: string | null,
): Promise<RunOutcome> {
  const failed = (code: string): RunOutcome => ({ kind: 'failed', code });
  try {
    const { data, error } = await sb.rpc('camera_scorecard', {
      p_query: run.queryId,
      p_from: run.from,
      p_to: run.to,
      ...(run.organizationId ? { p_org: run.organizationId } : {}),
    });
    // Codes only: a PostgREST message can quote a value.
    if (error) return failed(error.code || 'query_failed');
    const answer = parseScorecardAnswer(data);
    if (!answer) return failed('unexpected_answer');
    const { error: insertError } = await sb.from('camera_scorecard_runs').insert({
      query_id: run.queryId,
      organization_id: run.organizationId,
      window_from: run.from,
      window_to: run.to,
      sql_version: answer.sqlVersion,
      repo_commit: repoCommit,
      rows: answer.rows,
    });
    // One stored run per query, organization and week (camera_scorecard_runs_once):
    // a repeated delivery or a manual re-run of the same week keeps the first.
    if (insertError?.code === '23505') {
      logger.info('camera scorecard already recorded', { query_id: run.queryId });
      return { kind: 'already_recorded' };
    }
    if (insertError) return failed(insertError.code || 'insert_failed');
    // How many rows, never what they say.
    logger.info('camera scorecard recorded', { query_id: run.queryId, rows: answer.rows.length });
    return { kind: 'recorded' };
  } catch {
    return failed('request_failed');
  }
}

/**
 * GET/POST /api/cron/camera-scorecard, Mondays at 06:30 UTC (WS12-T12).
 *
 * Runs the documented count-only scorecard queries for the previous ISO week
 * through `camera_scorecard`: S5 (every organization's Gemini totals) once, and
 * S0-S4, S7 and S8 for each organization in CAMERA_SCORECARD_ORG_IDS (none by
 * default, which runs S5 only). Each run's rows go into the service-role-only
 * `camera_scorecard_runs` with `sql_version`, the migration whose SQL produced
 * them, and `repo_commit`, the web deploy that ran them. Nothing they contain is
 * logged, emailed or committed. A week already stored for a query and
 * organization is kept, not stored twice. Runs older than 180 days are pruned.
 * A failed run does not stop the others: they are reported together in one issue.
 */
export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-camera-scorecard:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  return withCronMonitor('camera-scorecard', async () => {
    const sb = createServiceRoleClient();
    const now = new Date();
    const repoCommit = scorecardRepoCommit(process.env.VERCEL_GIT_COMMIT_SHA);
    const runs = planScorecardRuns(scorecardOrgIds(getEnv().CAMERA_SCORECARD_ORG_IDS), now);

    const failed: FailedRun[] = [];
    let recorded = 0;
    let alreadyRecorded = 0;
    for (const run of runs) {
      const outcome = await recordRun(sb, run, repoCommit);
      if (outcome.kind === 'recorded') recorded += 1;
      else if (outcome.kind === 'already_recorded') alreadyRecorded += 1;
      else
        failed.push({
          query_id: run.queryId,
          organization_id: run.organizationId,
          code: outcome.code,
        });
    }
    if (failed.length > 0)
      logger.alert(
        'camera scorecard: runs failed',
        { failed_runs: failed.length, runs: failed },
        { fingerprint: ['camera-scorecard', 'runs_failed'] },
      );

    const cutoff = scorecardPruneCutoff(now);
    let pruned: number | null = null;
    try {
      const { error, count } = await sb
        .from('camera_scorecard_runs')
        .delete({ count: 'exact' })
        .lt('ran_at', cutoff);
      if (error) throw error;
      pruned = count;
    } catch {
      logger.alert(
        'camera scorecard: prune failed',
        { cutoff },
        { fingerprint: ['camera-scorecard', 'prune_failed'] },
      );
    }

    return ok({
      runs: runs.length,
      recorded,
      alreadyRecorded,
      failed: failed.length,
      pruned,
    });
  });
}

export { POST as GET };
