import { describe, it, expect } from 'vitest';
import {
  notifyRequestsAsked,
  notifyRequestAnswered,
  syncStandingNotifications,
} from '@/lib/notifications/write';

/**
 * A minimal fake of the service-role client's query surface used by write.ts. It
 * records inserts/deletes and answers reads from a per-test fixture. Enough to exercise
 * the fan-out targeting (resolveAskTargets), self-exclusion, and the standing
 * delete-then-insert idempotency without a database.
 */
interface Fixture {
  requests?: Record<string, unknown>[];
  rooms?: Record<string, unknown>[];
  admins?: string[];
  /** userIds whose home_location_id equals the key (building cover). */
  coverByLocation?: Record<string, string[]>;
}

function makeService(fx: Fixture) {
  const inserted: Record<string, unknown>[] = [];
  const deletes: { kind?: unknown; userIds?: unknown }[] = [];

  function from(table: string) {
    const state: {
      isDelete: boolean;
      eq: Record<string, unknown>;
      in: Record<string, unknown>;
    } = { isDelete: false, eq: {}, in: {} };

    function resolveRows(): Record<string, unknown>[] {
      if (table === 'stock_requests') {
        const all = fx.requests ?? [];
        if (state.in.id)
          return all.filter((r) => (state.in.id as string[]).includes(r.id as string));
        if (state.eq.id) return all.filter((r) => r.id === state.eq.id);
        return all;
      }
      if (table === 'rooms') {
        const all = fx.rooms ?? [];
        return state.in.id
          ? all.filter((r) => (state.in.id as string[]).includes(r.id as string))
          : all;
      }
      if (table === 'users') {
        // Building-cover read filters on home_location_id; the admin read filters on role.
        if (state.eq.home_location_id) {
          return (fx.coverByLocation?.[state.eq.home_location_id as string] ?? []).map((id) => ({
            id,
          }));
        }
        return (fx.admins ?? []).map((id) => ({ id }));
      }
      return [];
    }

    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: (col: string, val: unknown) => ((state.eq[col] = val), chain),
      in: (col: string, val: unknown) => ((state.in[col] = val), chain),
      is: () => chain,
      order: () => chain,
      limit: () => chain,
      maybeSingle: () => Promise.resolve({ data: resolveRows()[0] ?? null, error: null }),
      insert: (rows: Record<string, unknown>[]) => {
        inserted.push(...rows);
        return Promise.resolve({ error: null });
      },
      delete: () => ((state.isDelete = true), chain),
      then: (onF: (v: { data: unknown; error: null }) => unknown) => {
        if (state.isDelete) {
          deletes.push({ kind: state.eq.kind, userIds: state.in.user_id });
          return Promise.resolve({ error: null }).then(onF as never);
        }
        return Promise.resolve({ data: resolveRows(), error: null }).then(onF);
      },
    };
    return chain;
  }

  return { service: { from } as never, inserted, deletes };
}

const ROOMS = [
  { id: 'room-1', name: 'Room 3', location_id: 'bldg-sat', locations: { name: 'Satellite' } },
];

function askRow(over: Record<string, unknown> = {}) {
  return {
    id: 'req-1',
    organization_id: 'org-1',
    room_id: 'room-1',
    display_name: 'Gloves',
    quantity: 12,
    requested_by: null,
    requested_by_name: 'Alex',
    recipient_user_id: null,
    recipient_location_id: null,
    ...over,
  };
}

describe('notifyRequestsAsked — targeting', () => {
  it('addresses a named person AND their building cover (fallback)', async () => {
    const { service, inserted } = makeService({
      requests: [askRow({ recipient_user_id: 'person-1', recipient_location_id: 'bldg-x' })],
      rooms: ROOMS,
      coverByLocation: { 'bldg-x': ['cover-1'] },
    });
    await notifyRequestsAsked(service, ['req-1']);
    const targets = new Set(inserted.map((n) => n.user_id));
    expect(targets).toEqual(new Set(['person-1', 'cover-1']));
    expect(inserted.every((n) => n.kind === 'request_asked')).toBe(true);
  });

  it('addresses a building to its cover', async () => {
    const { service, inserted } = makeService({
      requests: [askRow({ recipient_location_id: 'bldg-x' })],
      rooms: ROOMS,
      coverByLocation: { 'bldg-x': ['cover-1', 'cover-2'] },
    });
    await notifyRequestsAsked(service, ['req-1']);
    expect(new Set(inserted.map((n) => n.user_id))).toEqual(new Set(['cover-1', 'cover-2']));
  });

  it('falls back to admins when the addressed building has no cover', async () => {
    const { service, inserted } = makeService({
      requests: [askRow({ recipient_location_id: 'bldg-empty' })],
      rooms: ROOMS,
      coverByLocation: {},
      admins: ['admin-1'],
    });
    await notifyRequestsAsked(service, ['req-1']);
    expect(inserted.map((n) => n.user_id)).toEqual(['admin-1']);
  });

  it('routes an unaddressed ask to the admins', async () => {
    const { service, inserted } = makeService({
      requests: [askRow()],
      rooms: ROOMS,
      admins: ['admin-1', 'admin-2'],
    });
    await notifyRequestsAsked(service, ['req-1']);
    expect(new Set(inserted.map((n) => n.user_id))).toEqual(new Set(['admin-1', 'admin-2']));
  });

  it('never notifies the asker about their own ask', async () => {
    const { service, inserted } = makeService({
      requests: [askRow({ requested_by: 'admin-1' })],
      rooms: ROOMS,
      admins: ['admin-1', 'admin-2'],
    });
    await notifyRequestsAsked(service, ['req-1']);
    expect(inserted.map((n) => n.user_id)).toEqual(['admin-2']);
  });

  it('does nothing for an empty id list', async () => {
    const { service, inserted } = makeService({ admins: ['admin-1'] });
    await notifyRequestsAsked(service, []);
    expect(inserted).toHaveLength(0);
  });
});

describe('notifyRequestAnswered', () => {
  it('notifies the signed-in asker of the decision', async () => {
    const { service, inserted } = makeService({
      requests: [
        {
          id: 'req-9',
          organization_id: 'org-1',
          room_id: 'room-1',
          display_name: 'Masks',
          requested_by: 'asker-1',
          rooms: { name: 'Room 3' },
        },
      ],
    });
    await notifyRequestAnswered(service, {
      requestId: 'req-9',
      decision: 'approved',
      deciderName: 'Julia',
    });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ user_id: 'asker-1', kind: 'request_answered' });
  });

  it('no-ops for a guest asker (no user to reach)', async () => {
    const { service, inserted } = makeService({
      requests: [
        {
          id: 'req-9',
          organization_id: 'org-1',
          room_id: 'room-1',
          display_name: 'Masks',
          requested_by: null,
          rooms: { name: 'Room 3' },
        },
      ],
    });
    await notifyRequestAnswered(service, {
      requestId: 'req-9',
      decision: 'denied',
      deciderName: 'Chris',
    });
    expect(inserted).toHaveLength(0);
  });
});

describe('syncStandingNotifications — idempotency + partial signals', () => {
  it('deletes the prior standing rows then inserts a fresh one', async () => {
    const { service, inserted, deletes } = makeService({ admins: ['admin-1'] });
    await syncStandingNotifications(service, 'org-1', { camera_offline: 2 });
    // The present kind is deleted first (clear the pile-up), then re-inserted.
    expect(deletes.map((d) => d.kind)).toEqual(['camera_offline']);
    expect(inserted.map((n) => n.kind)).toEqual(['camera_offline']);
  });

  it('clears a kind at zero and inserts nothing', async () => {
    const { service, inserted, deletes } = makeService({ admins: ['admin-1'] });
    await syncStandingNotifications(service, 'org-1', { camera_offline: 0 });
    expect(deletes.map((d) => d.kind)).toEqual(['camera_offline']);
    expect(inserted).toHaveLength(0);
  });

  it('leaves a kind untouched when its read failed (omitted, not zero)', async () => {
    const { service, inserted, deletes } = makeService({ admins: ['admin-1'] });
    await syncStandingNotifications(service, 'org-1', {});
    expect(deletes).toHaveLength(0);
    expect(inserted).toHaveLength(0);
  });

  it('never touches the review-queue or low-stock notices, which have their own writers', async () => {
    const { service, deletes } = makeService({ admins: ['admin-1'] });
    await syncStandingNotifications(service, 'org-1', { camera_offline: 0 });
    expect(deletes.map((d) => d.kind)).not.toContain('needs_review');
    expect(deletes.map((d) => d.kind)).not.toContain('low_stock');
  });

  it('does nothing when the org has no admins', async () => {
    const { service, inserted, deletes } = makeService({ admins: [] });
    await syncStandingNotifications(service, 'org-1', { camera_offline: 5 });
    expect(inserted).toHaveLength(0);
    expect(deletes).toHaveLength(0);
  });
});
