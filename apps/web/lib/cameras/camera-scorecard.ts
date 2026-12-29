import type { Json } from '@procuremate/shared-types/database.types';

/**
 * The weekly count-only camera scorecard (WS12-T12): which documented queries
 * run, for which organizations and over which window. Pure: the cron route
 * (`app/api/cron/camera-scorecard`) does the IO, and `public.camera_scorecard`
 * runs the SQL from fixtures/camera/production-scorecard.md
 * (`scripts/camera-scorecard-sql.mjs` keeps the two the same).
 */

/** One organization's queries, in the order the doc lists them. */
export const SCORECARD_ORG_QUERIES = [
  'S0',
  'S1',
  'S2',
  'S2_near_pairs',
  'S3',
  'S3_by_stamp',
  'S4',
  'S4_automatic_writes',
  'S7',
  'S8',
  'S8_taught_by',
] as const;

/** Every organization's Gemini totals: run once, stored without an organization. */
export const SCORECARD_TOTALS_QUERY = 'S5';

export type ScorecardQueryId =
  (typeof SCORECARD_ORG_QUERIES)[number] | typeof SCORECARD_TOTALS_QUERY;

/** How long a run's rows are kept. */
export const SCORECARD_RETENTION_DAYS = 180;

const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMMIT = /^[0-9a-f]{7,40}$/;

export interface ScorecardRun {
  queryId: ScorecardQueryId;
  /** Null only for S5. */
  organizationId: string | null;
  from: string;
  to: string;
}

/**
 * The ISO week before the one `now` falls in: Monday 00:00 UTC (included) to
 * the next Monday 00:00 UTC (excluded), the scorecard's `<from>` and `<to>`.
 */
export function previousIsoWeek(now: Date): { from: string; to: string } {
  const sinceMonday = (now.getUTCDay() + 6) % 7;
  const thisMonday = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() - sinceMonday,
  );
  return {
    from: new Date(thisMonday - 7 * DAY_MS).toISOString(),
    to: new Date(thisMonday).toISOString(),
  };
}

/**
 * `CAMERA_SCORECARD_ORG_IDS` (comma-separated, validated in lib/env.ts) as
 * lowercase ids, each once. Unset or blank means no organization: S5 only.
 */
export function scorecardOrgIds(value: string | undefined): string[] {
  const ids = (value ?? '')
    .split(',')
    .map((id) => id.trim().toLowerCase())
    .filter((id) => UUID.test(id));
  return [...new Set(ids)];
}

/** S5 once, then every organization query for each listed organization. */
export function planScorecardRuns(orgIds: readonly string[], now: Date): ScorecardRun[] {
  const { from, to } = previousIsoWeek(now);
  return [
    { queryId: SCORECARD_TOTALS_QUERY, organizationId: null, from, to },
    ...orgIds.flatMap((organizationId) =>
      SCORECARD_ORG_QUERIES.map((queryId) => ({ queryId, organizationId, from, to })),
    ),
  ];
}

/** The deployed commit for `repo_commit`, or null when it is not a git sha. */
export function scorecardRepoCommit(value: string | undefined): string | null {
  const commit = value?.trim().toLowerCase();
  return commit && COMMIT.test(commit) ? commit : null;
}

/** What `camera_scorecard` answers: the counted rows and which migration's SQL produced them. */
export interface ScorecardAnswer {
  sqlVersion: string;
  rows: Json[];
}

const SQL_VERSION = /^\d{14}_[a-z0-9_]{1,80}$/;

/** The function's `{ sql_version, rows }`, or null for anything else. */
export function parseScorecardAnswer(data: unknown): ScorecardAnswer | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const { sql_version: sqlVersion, rows } = data as Record<string, unknown>;
  if (typeof sqlVersion !== 'string' || !SQL_VERSION.test(sqlVersion)) return null;
  if (!Array.isArray(rows)) return null;
  return { sqlVersion, rows: rows as Json[] };
}

/** Runs recorded before this are pruned. */
export function scorecardPruneCutoff(now: Date): string {
  return new Date(now.getTime() - SCORECARD_RETENTION_DAYS * DAY_MS).toISOString();
}
