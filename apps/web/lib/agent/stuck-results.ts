export const STUCK_RESULT_MIN_AGE_MS = 10 * 60_000;
export const STUCK_RESULT_MAX_AGE_MS = 24 * 60 * 60_000;
export const STUCK_RESULT_OVERDUE_REPORT_WINDOW_MS = 20 * 60_000;
export const STUCK_RESULT_SWEEP_OLDEST = 40;
export const STUCK_RESULT_SWEEP_NEWEST = 10;

export interface StuckResultRow {
  id: string;
  organization_id: string;
  created_at: string;
}

/** Recover recent rows without letting a repeatedly failing backlog starve newer ones. */
export function planStuckResultSweep(
  rows: StuckResultRow[],
  now: Date,
  eligibleOrgIds: ReadonlySet<string>,
): { regate: StuckResultRow[]; overdue: StuckResultRow[] } {
  const nowMs = now.getTime();
  const eligible = rows
    .filter((row) => eligibleOrgIds.has(row.organization_id))
    .map((row) => ({ row, ageMs: nowMs - Date.parse(row.created_at) }));
  const candidates = eligible
    .filter(({ ageMs }) => ageMs >= STUCK_RESULT_MIN_AGE_MS && ageMs < STUCK_RESULT_MAX_AGE_MS)
    .sort((a, b) => b.ageMs - a.ageMs);

  // Select the newest from the remainder so a small backlog never repeats a row.
  const oldest = candidates.slice(0, STUCK_RESULT_SWEEP_OLDEST);
  const newest = candidates.slice(STUCK_RESULT_SWEEP_OLDEST).slice(-STUCK_RESULT_SWEEP_NEWEST);

  return {
    regate: [...oldest, ...newest].map(({ row }) => row),
    overdue: eligible
      .filter(
        ({ ageMs }) =>
          ageMs >= STUCK_RESULT_MAX_AGE_MS &&
          ageMs < STUCK_RESULT_MAX_AGE_MS + STUCK_RESULT_OVERDUE_REPORT_WINDOW_MS,
      )
      .map(({ row }) => row),
  };
}
