import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SCORECARD_ORG_QUERIES,
  SCORECARD_TOTALS_QUERY,
  parseScorecardAnswer,
  planScorecardRuns,
  previousIsoWeek,
  scorecardOrgIds,
  scorecardPruneCutoff,
  scorecardRepoCommit,
} from '../camera-scorecard';

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';

describe('previousIsoWeek', () => {
  it('is last Monday to this Monday, UTC, whatever the hour', () => {
    // The cron fires Mondays at 06:30 UTC.
    expect(previousIsoWeek(new Date('2026-10-26T06:30:00Z'))).toEqual({
      from: '2026-10-19T00:00:00.000Z',
      to: '2026-10-26T00:00:00.000Z',
    });
    // A late or manual run in the same week reads the same window.
    expect(previousIsoWeek(new Date('2026-11-01T23:59:59Z'))).toEqual({
      from: '2026-10-19T00:00:00.000Z',
      to: '2026-10-26T00:00:00.000Z',
    });
  });

  it('crosses month and year ends', () => {
    expect(previousIsoWeek(new Date('2027-01-04T06:30:00Z'))).toEqual({
      from: '2026-12-28T00:00:00.000Z',
      to: '2027-01-04T00:00:00.000Z',
    });
  });
});

describe('scorecardOrgIds', () => {
  it('reads nothing from an unset or blank list', () => {
    expect(scorecardOrgIds(undefined)).toEqual([]);
    expect(scorecardOrgIds('  ')).toEqual([]);
  });

  it('lowercases, trims and keeps each organization once', () => {
    expect(scorecardOrgIds(` ${ORG_A.toUpperCase()}, ${ORG_B},${ORG_A}`)).toEqual([ORG_A, ORG_B]);
  });

  it('never passes something that is not an organization id on to the database', () => {
    expect(scorecardOrgIds(`${ORG_A},not-a-uuid,'; drop table cameras`)).toEqual([ORG_A]);
  });
});

describe('planScorecardRuns', () => {
  const now = new Date('2026-10-26T06:30:00Z');
  const window = { from: '2026-10-19T00:00:00.000Z', to: '2026-10-26T00:00:00.000Z' };

  it('runs only the all-organization totals when no organization is listed', () => {
    expect(planScorecardRuns([], now)).toEqual([
      { queryId: 'S5', organizationId: null, ...window },
    ]);
  });

  it('runs S0-S4, S7 and S8 for each listed organization, after S5 once', () => {
    const runs = planScorecardRuns([ORG_A, ORG_B], now);
    expect(runs).toHaveLength(1 + 2 * SCORECARD_ORG_QUERIES.length);
    expect(runs[0]).toEqual({ queryId: SCORECARD_TOTALS_QUERY, organizationId: null, ...window });
    expect(runs.slice(1, 1 + SCORECARD_ORG_QUERIES.length)).toEqual(
      SCORECARD_ORG_QUERIES.map((queryId) => ({ queryId, organizationId: ORG_A, ...window })),
    );
    expect(runs.filter((run) => run.organizationId === null)).toHaveLength(1);
  });
});

describe('parseScorecardAnswer', () => {
  const version = '20261022110000_camera_scorecard_runs';

  it('reads the rows and the migration whose SQL produced them', () => {
    expect(parseScorecardAnswer({ sql_version: version, rows: [{ cards: 2 }] })).toEqual({
      sqlVersion: version,
      rows: [{ cards: 2 }],
    });
    expect(parseScorecardAnswer({ sql_version: version, rows: [] })).toEqual({
      sqlVersion: version,
      rows: [],
    });
  });

  it('refuses anything else, including the bare list an older function answered', () => {
    for (const data of [
      null,
      [],
      [{ cards: 2 }],
      { rows: [] },
      { sql_version: 'main', rows: [] },
      { sql_version: version, rows: {} },
      { sql_version: 42, rows: [] },
    ])
      expect(parseScorecardAnswer(data), JSON.stringify(data)).toBeNull();
  });
});

describe('scorecardRepoCommit', () => {
  it('keeps a git sha and drops anything else', () => {
    expect(scorecardRepoCommit('E2C3051604A4BB36B0236F3E259A1B0EC36369BF')).toBe(
      'e2c3051604a4bb36b0236f3e259a1b0ec36369bf',
    );
    expect(scorecardRepoCommit(undefined)).toBeNull();
    expect(scorecardRepoCommit('main')).toBeNull();
    expect(scorecardRepoCommit('abc')).toBeNull();
  });
});

describe('scorecardPruneCutoff', () => {
  it('keeps 180 days', () => {
    expect(scorecardPruneCutoff(new Date('2026-10-26T06:30:00Z'))).toBe('2026-04-29T06:30:00.000Z');
  });
});

describe('camera_scorecard_runs constraint', () => {
  it('allows exactly the queries the cron runs', () => {
    const dir = resolve(process.cwd(), '../../supabase/migrations');
    const file = readdirSync(dir).find((name) => name.endsWith('_camera_scorecard_runs.sql'));
    const sql = readFileSync(resolve(dir, file ?? 'missing'), 'utf8');
    const listed = /query_id text not null check \(query_id in \(([^)]*)\)\)/s.exec(sql)?.[1];
    expect(listed, 'query_id check constraint').toBeDefined();
    expect([...listed!.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort()).toEqual(
      [SCORECARD_TOTALS_QUERY, ...SCORECARD_ORG_QUERIES].sort(),
    );
  });
});
