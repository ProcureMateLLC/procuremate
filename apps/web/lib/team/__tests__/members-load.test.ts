import { describe, it, expect, vi } from 'vitest';
import { loadTeamMembers } from '../members-load';

/**
 * Records the filters applied so the test can assert the org scope AND the
 * soft-delete filter are both present — the Settings page used to omit the
 * latter and listed revoked teammates as active.
 */
function sbWith(rows: unknown[], error: { message: string } | null = null) {
  const calls: { fn: string; args: unknown[] }[] = [];
  const builder: Record<string, unknown> = {};
  for (const fn of ['select', 'eq', 'is', 'order']) {
    builder[fn] = (...args: unknown[]) => {
      calls.push({ fn, args });
      return fn === 'order' ? Promise.resolve({ data: rows, error }) : builder;
    };
  }
  return { sb: { from: vi.fn(() => builder) } as never, calls };
}

describe('loadTeamMembers', () => {
  it('excludes soft-removed teammates', async () => {
    const { sb, calls } = sbWith([]);
    await loadTeamMembers(sb, 'org-1');
    expect(calls).toContainEqual({ fn: 'is', args: ['removed_at', null] });
  });

  it('scopes to the caller organization', async () => {
    const { sb, calls } = sbWith([]);
    await loadTeamMembers(sb, 'org-1');
    expect(calls).toContainEqual({ fn: 'eq', args: ['organization_id', 'org-1'] });
  });

  it('returns the rows it was given', async () => {
    const row = {
      id: 'u1',
      email: 'a@b.co',
      name: 'A',
      role: 'manager',
      created_at: '2026-01-01T00:00:00Z',
    };
    const { sb } = sbWith([row]);
    await expect(loadTeamMembers(sb, 'org-1')).resolves.toEqual([row]);
  });

  it('returns an empty list rather than null when there are no rows', async () => {
    const { sb } = sbWith([]);
    await expect(loadTeamMembers(sb, 'org-1')).resolves.toEqual([]);
  });

  it('throws on a read error instead of silently showing an empty team', async () => {
    const { sb } = sbWith([], { message: 'boom' });
    await expect(loadTeamMembers(sb, 'org-1')).rejects.toThrow('boom');
  });
});
