import { describe, it, expect } from 'vitest';
import { loadOrgAlertAudience, loadReviewNoticeAudience, lowStockAudience } from '../audience';

interface Row {
  id: string;
  email: string | null;
  role: string;
}

function service(result: { data: Row[] | null; error: { message: string } | null }) {
  const chain = {
    select: () => chain,
    eq: () => chain,
    is: () => Promise.resolve(result),
  };
  return { from: () => chain } as never;
}

describe('loadOrgAlertAudience', () => {
  it('prefers owners and managers, and returns ids and emails for the SAME people', async () => {
    const audience = await loadOrgAlertAudience(
      service({
        data: [
          { id: 'u-1', email: 'owner@x.test', role: 'owner' },
          { id: 'u-2', email: 'mgr@x.test', role: 'manager' },
          { id: 'u-3', email: 'staff@x.test', role: 'staff' },
        ],
        error: null,
      }),
      'org-1',
    );
    expect(audience.tier).toBe('admin');
    expect(audience.userIds).toEqual(['u-1', 'u-2']);
    expect(audience.emails).toEqual(['owner@x.test', 'mgr@x.test']);
  });

  it('falls back to any active member when no admin is left', async () => {
    // A shelter whose last manager was soft-removed is better served by telling
    // the staff nurse than by telling nobody.
    const audience = await loadOrgAlertAudience(
      service({ data: [{ id: 'u-3', email: 'staff@x.test', role: 'staff' }], error: null }),
      'org-1',
    );
    expect(audience.tier).toBe('member');
    expect(audience.userIds).toEqual(['u-3']);
  });

  it('reports `none` when the org has nobody at all', async () => {
    const audience = await loadOrgAlertAudience(service({ data: [], error: null }), 'org-1');
    expect(audience).toEqual({ userIds: [], emails: [], tier: 'none' });
  });

  it('reports `none` when the only members have no address', async () => {
    const audience = await loadOrgAlertAudience(
      service({ data: [{ id: 'u-1', email: null, role: 'owner' }], error: null }),
      'org-1',
    );
    expect(audience.tier).toBe('none');
  });

  it('throws on a read failure so callers can tell it apart from "nobody on file"', async () => {
    await expect(
      loadOrgAlertAudience(service({ data: null, error: { message: 'boom' } }), 'org-1'),
    ).rejects.toThrow('boom');
  });
});

interface Result {
  data: unknown[] | null;
  error: { message: string } | null;
}

/** Answers each table from its own result and records every filter it was given. */
function tables(results: { users: Result; role_capabilities: Result }) {
  const calls: { table: string; method: string; args: unknown[] }[] = [];
  const from = (table: 'users' | 'role_capabilities') => {
    const chain: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'is']) {
      chain[method] = (...args: unknown[]) => (calls.push({ table, method, args }), chain);
    }
    chain.then = (resolve: (value: Result) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(results[table]).then(resolve, reject);
    return chain;
  };
  return { service: { from } as never, calls };
}

const MEMBERS = [
  { id: 'owner-1', role: 'owner' },
  { id: 'manager-1', role: 'manager' },
  { id: 'staff-1', role: 'staff' },
];

describe('loadReviewNoticeAudience', () => {
  it('gives the notice to every active member whose role can answer camera cards', async () => {
    const { service } = tables({
      users: { data: MEMBERS, error: null },
      role_capabilities: {
        data: [{ role: 'owner' }, { role: 'manager' }, { role: 'staff' }],
        error: null,
      },
    });
    await expect(loadReviewNoticeAudience(service, 'org-1')).resolves.toEqual([
      'owner-1',
      'manager-1',
      'staff-1',
    ]);
  });

  it('leaves out a role the capability table does not grant', async () => {
    const { service } = tables({
      users: { data: MEMBERS, error: null },
      role_capabilities: { data: [{ role: 'owner' }, { role: 'manager' }], error: null },
    });
    await expect(loadReviewNoticeAudience(service, 'org-1')).resolves.toEqual([
      'owner-1',
      'manager-1',
    ]);
  });

  it('reads active members of this organization and only granted vision.accept rows', async () => {
    const { service, calls } = tables({
      users: { data: MEMBERS, error: null },
      role_capabilities: { data: [{ role: 'staff' }], error: null },
    });
    await loadReviewNoticeAudience(service, 'org-1');
    const filters = (table: string) =>
      calls.filter((call) => call.table === table && call.method !== 'select');
    expect(filters('users').map((call) => [call.method, ...call.args])).toEqual(
      expect.arrayContaining([
        ['eq', 'organization_id', 'org-1'],
        ['is', 'removed_at', null],
      ]),
    );
    expect(filters('role_capabilities').map((call) => [call.method, ...call.args])).toEqual(
      expect.arrayContaining([
        ['eq', 'capability', 'vision.accept'],
        ['eq', 'granted', true],
      ]),
    );
  });

  it('throws when the members cannot be read', async () => {
    const { service } = tables({
      users: { data: null, error: { message: 'users down' } },
      role_capabilities: { data: [{ role: 'owner' }], error: null },
    });
    await expect(loadReviewNoticeAudience(service, 'org-1')).rejects.toThrow('users down');
  });

  it('throws when the capability table cannot be read', async () => {
    const { service } = tables({
      users: { data: MEMBERS, error: null },
      role_capabilities: { data: null, error: { message: 'capabilities down' } },
    });
    await expect(loadReviewNoticeAudience(service, 'org-1')).rejects.toThrow('capabilities down');
  });
});

describe('lowStockAudience', () => {
  const members = [
    { id: 'o', email: 'o@test', role: 'owner' },
    { id: 'm', email: 'm@test', role: 'manager' },
    { id: 's', email: 's@test', role: 'staff' },
    { id: 'v', email: 'v@test', role: 'viewer' },
    { id: 'm', email: 'm@test', role: 'manager' },
  ];

  it('gives the notice to every counting role once, and email to owners and managers only', () => {
    expect(
      lowStockAudience(members, ['owner', 'manager', 'staff'], (m) => m.role === 'owner'),
    ).toEqual([
      { userId: 'o', email: 'o@test', canRestock: true, getsEmail: true },
      { userId: 'm', email: 'm@test', canRestock: false, getsEmail: true },
      { userId: 's', email: 's@test', canRestock: false, getsEmail: false },
    ]);
  });
});
