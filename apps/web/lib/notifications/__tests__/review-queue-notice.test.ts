import { beforeEach, describe, expect, it, vi } from 'vitest';

const { loggerErrorMock } = vi.hoisted(() => ({ loggerErrorMock: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: { error: loggerErrorMock, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { REVIEW_ALERT_MIN_INTERVAL_MS } from '@/lib/notifications/review-notice';
import { refreshReviewQueueNotice } from '@/lib/notifications/write';

type Row = Record<string, unknown>;

/**
 * An in-memory stand-in for the service-role client: enough PostgREST surface
 * (select/insert/update/delete with eq/in/is/lte filters) to run the writer
 * against real row state, including two writers interleaving.
 */
function makeDb(seed: { users?: Row[]; notifications?: Row[]; roleCapabilities?: Row[] }) {
  const tables: Record<string, Row[]> = {
    users: seed.users ?? [],
    role_capabilities: seed.roleCapabilities ?? GRANTS,
    notifications: (seed.notifications ?? []).map((row) => ({ ...row })),
  };
  let generated = 0;
  /** Updates that changed a row's id: one per OS notification the Desktop would show. */
  const rekeys: { from: unknown; to: unknown }[] = [];

  function from(table: string) {
    let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
    let payload: unknown = null;
    let returning = false;
    const filters: ((row: Row) => boolean)[] = [];
    const exec = () => {
      const rows = tables[table] ?? [];
      const matched = rows.filter((row) => filters.every((f) => f(row)));
      if (op === 'select') return { data: matched.map((row) => ({ ...row })), error: null };
      if (op === 'insert') {
        const added = (payload as Row[]).map((row) => ({
          id: `generated-${++generated}`,
          read_at: null,
          ...row,
        }));
        rows.push(...added);
        tables[table] = rows;
        return { data: returning ? added : null, error: null };
      }
      if (op === 'update') {
        const patch = payload as Row;
        for (const row of matched) {
          if ('id' in patch) rekeys.push({ from: row.id, to: patch.id });
          Object.assign(row, patch);
        }
        return { data: returning ? matched.map((row) => ({ ...row })) : null, error: null };
      }
      tables[table] = rows.filter((row) => !matched.includes(row));
      return { data: returning ? matched : null, error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => {
        if (op !== 'select') returning = true;
        return builder;
      },
      insert: (rows: Row[]) => ((op = 'insert'), (payload = rows), builder),
      update: (patch: Row) => ((op = 'update'), (payload = patch), builder),
      delete: () => ((op = 'delete'), builder),
      eq: (col: string, val: unknown) => (filters.push((row) => row[col] === val), builder),
      in: (col: string, vals: unknown[]) => (
        filters.push((row) => vals.includes(row[col])),
        builder
      ),
      is: (col: string, val: unknown) => (
        filters.push((row) => (row[col] ?? null) === val),
        builder
      ),
      lte: (col: string, val: string) => (filters.push((row) => String(row[col]) <= val), builder),
      order: () => builder,
      limit: () => builder,
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(exec()).then(resolve, reject),
    };
    return builder;
  }

  return { service: { from } as never, tables, rekeys };
}

const ORG = 'org-1';
/** Production's grants (0029_role_capabilities.sql): every role can answer camera cards. */
const GRANTS: Row[] = [
  { role: 'owner', capability: 'vision.accept', granted: true },
  { role: 'manager', capability: 'vision.accept', granted: true },
  { role: 'staff', capability: 'vision.accept', granted: true },
  { role: 'staff', capability: 'settings.write', granted: false },
];
const USERS: Row[] = [
  { id: 'owner-1', email: 'owner@example.com', role: 'owner', organization_id: ORG },
  { id: 'manager-1', email: 'manager@example.com', role: 'manager', organization_id: ORG },
  { id: 'staff-1', email: 'staff@example.com', role: 'staff', organization_id: ORG },
  { id: 'other-owner', email: 'o@example.com', role: 'owner', organization_id: 'org-2' },
];
const CARD_ID = '0f0e0d0c-0b0a-4908-8706-050403020100';
const NOW = new Date('2026-10-12T12:00:00.000Z');
const later = (ms: number) => new Date(NOW.getTime() + ms);
const reviewRows = (tables: Record<string, Row[]>) =>
  (tables.notifications ?? []).filter(
    (row) => row.organization_id === ORG && row.kind === 'needs_review',
  );

beforeEach(() => loggerErrorMock.mockReset());

describe('refreshReviewQueueNotice', () => {
  it('gives everyone who can answer camera cards one unread notice describing the first card', async () => {
    const { service, tables } = makeDb({ users: USERS });
    await refreshReviewQueueNotice(service, ORG, {
      count: 1,
      card: { resultId: CARD_ID, title: 'New item on the shelf in Supply room' },
      now: NOW,
    });
    const rows = reviewRows(tables);
    expect(rows.map((row) => row.user_id).sort()).toEqual(['manager-1', 'owner-1', 'staff-1']);
    for (const row of rows) {
      expect(row).toMatchObject({
        organization_id: ORG,
        kind: 'needs_review',
        collapse_key: 'needs_review',
        title: 'New item on the shelf in Supply room',
        href: `/inventory/review#camera-review-${CARD_ID}`,
        context: null,
        read_at: null,
        created_at: NOW.toISOString(),
      });
    }
  });

  it('folds a second card inside the window into the same row: new words, no new banner', async () => {
    const { service, tables, rekeys } = makeDb({ users: USERS });
    await refreshReviewQueueNotice(service, ORG, {
      count: 1,
      card: { resultId: CARD_ID, title: 'New item on the shelf in Supply room' },
      now: NOW,
    });
    const firstIds = reviewRows(tables)
      .map((row) => row.id)
      .sort();
    // Someone already opened theirs; a new card makes it unread again.
    for (const row of reviewRows(tables)) row.read_at = NOW.toISOString();

    await refreshReviewQueueNotice(service, ORG, { count: 2, now: later(60_000) });

    const rows = reviewRows(tables);
    expect(rows.map((row) => row.id).sort()).toEqual(firstIds);
    expect(rekeys).toEqual([]);
    for (const row of rows) {
      expect(row).toMatchObject({
        title: 'Camera: 2 changes to review',
        href: '/inventory/review',
        read_at: null,
        // The window's clock is not moved by an in-place update.
        created_at: NOW.toISOString(),
      });
    }
  });

  it('re-issues the notice under a new id once the window has passed', async () => {
    const { service, tables, rekeys } = makeDb({ users: USERS });
    await refreshReviewQueueNotice(service, ORG, { count: 1, now: NOW });
    const firstIds = new Set(reviewRows(tables).map((row) => row.id));

    const next = later(REVIEW_ALERT_MIN_INTERVAL_MS);
    await refreshReviewQueueNotice(service, ORG, { count: 4, now: next });

    const rows = reviewRows(tables);
    expect(rows).toHaveLength(3);
    expect(rekeys).toHaveLength(3);
    for (const row of rows) {
      expect(firstIds.has(row.id)).toBe(false);
      expect(row).toMatchObject({
        title: 'Camera: 4 changes to review',
        created_at: next.toISOString(),
        read_at: null,
      });
    }
  });

  it('re-issues each notice at most once when two instances refresh at the same moment', async () => {
    const { service, tables, rekeys } = makeDb({ users: USERS });
    await refreshReviewQueueNotice(service, ORG, { count: 1, now: NOW });
    const next = later(REVIEW_ALERT_MIN_INTERVAL_MS + 1);

    await Promise.all([
      refreshReviewQueueNotice(service, ORG, { count: 2, now: next }),
      refreshReviewQueueNotice(service, ORG, { count: 2, now: next }),
    ]);

    expect(reviewRows(tables)).toHaveLength(3);
    // One new id per person: the Desktop shows one banner, not two.
    expect(rekeys).toHaveLength(3);
    expect(new Set(rekeys.map((rekey) => rekey.from)).size).toBe(3);
  });

  it('leaves one row per person when two first cards race to insert', async () => {
    const { service, tables } = makeDb({ users: USERS });
    await Promise.all([
      refreshReviewQueueNotice(service, ORG, { count: 1, now: NOW }),
      refreshReviewQueueNotice(service, ORG, { count: 1, now: NOW }),
    ]);
    const rows = reviewRows(tables);
    expect(rows.map((row) => row.user_id).sort()).toEqual(['manager-1', 'owner-1', 'staff-1']);
  });

  it('clears the notice for everyone in the organization once nothing waits', async () => {
    const { service, tables } = makeDb({
      users: USERS,
      notifications: [
        { id: 'n-1', organization_id: ORG, user_id: 'owner-1', kind: 'needs_review' },
        // A member who has since lost the role still loses the stale row.
        { id: 'n-2', organization_id: ORG, user_id: 'staff-1', kind: 'needs_review' },
        { id: 'n-3', organization_id: ORG, user_id: 'owner-1', kind: 'low_stock' },
        { id: 'n-4', organization_id: 'org-2', user_id: 'other-owner', kind: 'needs_review' },
      ],
    });
    await refreshReviewQueueNotice(service, ORG, { count: 0, now: NOW });
    expect((tables.notifications ?? []).map((row) => row.id).sort()).toEqual(['n-3', 'n-4']);
  });

  it('removes the row of someone outside the audience on the next refresh', async () => {
    const { service, tables } = makeDb({
      users: [
        ...USERS,
        // Removed from the workspace after the notice was written.
        {
          id: 'gone-1',
          email: 'gone@example.com',
          role: 'staff',
          organization_id: ORG,
          removed_at: later(-30 * 60_000).toISOString(),
        },
      ],
      notifications: [
        {
          id: 'n-gone',
          organization_id: ORG,
          user_id: 'gone-1',
          kind: 'needs_review',
          created_at: later(-60 * 60_000).toISOString(),
        },
      ],
    });
    await refreshReviewQueueNotice(service, ORG, { count: 1, now: NOW });
    expect(
      reviewRows(tables)
        .map((row) => row.user_id)
        .sort(),
    ).toEqual(['manager-1', 'owner-1', 'staff-1']);
  });

  it('follows the capability table: staff get the notice, a role that cannot answer cards does not', async () => {
    const { service, tables } = makeDb({
      users: USERS,
      roleCapabilities: [
        { role: 'owner', capability: 'vision.accept', granted: true },
        { role: 'staff', capability: 'vision.accept', granted: true },
        { role: 'manager', capability: 'vision.accept', granted: false },
      ],
    });
    await refreshReviewQueueNotice(service, ORG, { count: 1, now: NOW });
    expect(
      reviewRows(tables)
        .map((row) => row.user_id)
        .sort(),
    ).toEqual(['owner-1', 'staff-1']);
  });

  it('reaches a staff-only organization, with or without an email on file', async () => {
    const { service, tables } = makeDb({
      users: [{ id: 'staff-1', email: null, role: 'staff', organization_id: ORG }],
    });
    await refreshReviewQueueNotice(service, ORG, { count: 1, now: NOW });
    expect(reviewRows(tables).map((row) => row.user_id)).toEqual(['staff-1']);
  });

  describe("after a decision ('decided')", () => {
    const seeded = (readAt: string | null, userId: string, id: string) => ({
      id,
      organization_id: ORG,
      user_id: userId,
      kind: 'needs_review',
      collapse_key: 'needs_review',
      title: 'Camera: 3 changes to review',
      href: '/inventory/review',
      context: null,
      read_at: readAt,
      // Long past the quiet window: a new card would re-issue these.
      created_at: later(-60 * 60_000).toISOString(),
    });

    it('rewrites the count on the same row and leaves read and unread rows as they were', async () => {
      const readAt = later(-30 * 60_000).toISOString();
      const { service, tables, rekeys } = makeDb({
        users: USERS,
        notifications: [
          seeded(null, 'owner-1', 'n-owner'),
          seeded(readAt, 'manager-1', 'n-manager'),
        ],
      });
      const updates: Row[] = [];
      const from = (service as { from: (table: string) => Record<string, unknown> }).from;
      const spied = {
        from: (table: string) => {
          const builder = from(table);
          const update = builder.update as (patch: Row) => unknown;
          builder.update = (patch: Row) => (updates.push(patch), update(patch));
          return builder;
        },
      } as never;

      await refreshReviewQueueNotice(spied, ORG, { count: 2, now: NOW, mode: 'decided' });

      expect(rekeys).toEqual([]);
      expect(updates).toHaveLength(1);
      expect(updates[0]).not.toHaveProperty('read_at');
      const rows = reviewRows(tables);
      // Nobody new is told: answering a card is not news.
      expect(rows.map((row) => row.id).sort()).toEqual(['n-manager', 'n-owner']);
      expect(rows.find((row) => row.id === 'n-owner')).toMatchObject({
        title: 'Camera: 2 changes to review',
        read_at: null,
      });
      expect(rows.find((row) => row.id === 'n-manager')).toMatchObject({
        title: 'Camera: 2 changes to review',
        read_at: readAt,
      });
    });

    it('removes every row once the last card is answered', async () => {
      const { service, tables } = makeDb({
        users: USERS,
        notifications: [seeded(null, 'owner-1', 'n-owner'), seeded(null, 'staff-1', 'n-staff')],
      });
      await refreshReviewQueueNotice(service, ORG, { count: 0, now: NOW, mode: 'decided' });
      expect(reviewRows(tables)).toEqual([]);
    });
  });

  describe("the daily pass ('daily')", () => {
    it('corrects the words in place and raises no new banner for an unchanged backlog', async () => {
      const readAt = later(-12 * 60 * 60_000).toISOString();
      const { service, tables, rekeys } = makeDb({
        users: USERS,
        notifications: [
          {
            id: 'n-owner',
            organization_id: ORG,
            user_id: 'owner-1',
            kind: 'needs_review',
            title: 'Camera: 5 changes to review',
            read_at: readAt,
            created_at: later(-24 * 60 * 60_000).toISOString(),
          },
        ],
      });

      await refreshReviewQueueNotice(service, ORG, { count: 4, now: NOW, mode: 'daily' });

      expect(rekeys).toEqual([]);
      const rows = reviewRows(tables);
      expect(rows.find((row) => row.id === 'n-owner')).toMatchObject({
        title: 'Camera: 4 changes to review',
        read_at: readAt,
      });
      // People who never had a row are still told once.
      expect(
        rows
          .filter((row) => row.id !== 'n-owner')
          .map((row) => row.user_id)
          .sort(),
      ).toEqual(['manager-1', 'staff-1']);
    });
  });

  it('logs and swallows a failed write so the caller is never failed', async () => {
    const service = {
      from: () => {
        throw new Error('database unavailable');
      },
    } as never;
    await expect(
      refreshReviewQueueNotice(service, ORG, { count: 1, now: NOW }),
    ).resolves.toBeUndefined();
    expect(loggerErrorMock).toHaveBeenCalledWith(
      'notifications: refreshReviewQueueNotice failed',
      expect.objectContaining({ orgId: ORG, error: 'database unavailable' }),
    );
  });
});

describe('the Desktop banner rule', () => {
  type Step =
    { at: number; card: number } | { at: number; decided: number } | { at: number; poll: true };

  /**
   * Runs refreshes and Desktop polls in time order. The Desktop's rule
   * (`apps/desktop/src/notification-feed.ts`): every row the feed returns, read or
   * unread, is recorded as seen, and a banner is raised only for an unread id it has
   * not seen before.
   */
  async function bannersFor(steps: readonly Step[], userId = 'owner-1'): Promise<number> {
    const { service, tables } = makeDb({ users: USERS });
    const seen = new Set<unknown>();
    let banners = 0;
    for (const step of [...steps].sort((a, b) => a.at - b.at)) {
      if ('poll' in step) {
        const mine = reviewRows(tables).filter((row) => row.user_id === userId);
        banners += mine.filter((row) => row.read_at === null && !seen.has(row.id)).length;
        for (const row of mine) seen.add(row.id);
      } else if ('card' in step) {
        await refreshReviewQueueNotice(service, ORG, { count: step.card, now: later(step.at) });
      } else {
        await refreshReviewQueueNotice(service, ORG, {
          count: step.decided,
          now: later(step.at),
          mode: 'decided',
        });
      }
    }
    return banners;
  }

  const polls = (...seconds: number[]): Step[] =>
    seconds.map((s) => ({ at: s * 1000, poll: true }));
  const MIN = REVIEW_ALERT_MIN_INTERVAL_MS;

  describe('while cards keep waiting, one banner per 5 minutes', () => {
    // Five cards in about four minutes, one answered on the way; the queue never empties.
    const waiting: Step[] = [
      { at: 0, card: 1 },
      { at: 40_000, card: 2 },
      { at: 70_000, decided: 1 },
      { at: 130_000, card: 2 },
      { at: 250_000, card: 3 },
    ];

    it.each([
      ['every 30 s', polls(30, 60, 90, 120, 150, 180, 210, 240, 270, 299)],
      ['right after each refresh', polls(1, 41, 71, 131, 251)],
      ['at uneven times', polls(17, 95, 200, 288)],
      ['once, near the end', polls(299)],
    ])('gives one banner when the Desktop polls %s', async (_label, schedule) => {
      await expect(bannersFor([...waiting, ...schedule])).resolves.toBe(1);
    });

    it('gives the next banner only once the window has passed', async () => {
      const banners = await bannersFor([
        ...waiting,
        ...polls(30, 299),
        // Past the window: re-issued under a new id, one banner.
        { at: MIN + 20_000, card: 4 },
        ...polls((MIN + 25_000) / 1000),
        // Inside the new window: same row, no banner.
        { at: MIN + 80_000, card: 5 },
        ...polls((MIN + 90_000) / 1000, (MIN + 200_000) / 1000),
      ]);
      expect(banners).toBe(2);
    });
  });

  describe('a card filed after the queue was emptied always gets its own banner', () => {
    it('banners for the next card even when the Desktop polled while the queue was empty', async () => {
      // The sequence that a kept, read row would have silenced: the Desktop records
      // that row's id at 30 s, so an update in place for the next card never banners.
      const banners = await bannersFor([
        { at: 0, card: 1 },
        { at: 10_000, decided: 0 },
        { at: 60_000, card: 1 },
        ...polls(5, 30, 90),
      ]);
      expect(banners).toBe(2);
    });

    // Four cards, each answered 30 s after it arrived, all inside 5 minutes.
    const answeredAsTheyArrive: Step[] = [0, 60, 120, 180].flatMap((s) => [
      { at: s * 1000, card: 1 },
      { at: (s + 30) * 1000, decided: 0 },
    ]);

    it.each([
      ['while each card waits', polls(10, 70, 130, 190)],
      ['while waiting and while empty', polls(10, 35, 70, 95, 130, 155, 190, 215)],
      ['at uneven times while each waits', polls(29, 61, 125, 209)],
    ])('banners for every card when the Desktop polls %s', async (_label, schedule) => {
      await expect(bannersFor([...answeredAsTheyArrive, ...schedule])).resolves.toBe(4);
    });
  });
});
