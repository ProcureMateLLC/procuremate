import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { describe, expect, it, vi } from 'vitest';
import { loadAuditActors, loadAuditLog } from '../audit-load';

function clientFor(data: unknown[], error: unknown = null) {
  const query = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    in: vi.fn().mockReturnThis(),
    not: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    range: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data, error }).then(resolve),
  };
  const from = vi.fn(() => query);
  return { sb: { from } as unknown as SupabaseClient<Database>, from, query };
}

describe('shared audit reads', () => {
  it('scopes and filters before paging, using the extra row only to detect more results', async () => {
    const rows = Array.from({ length: 51 }, (_, index) => ({ id: `row-${index}` }));
    const { sb, query } = clientFor(rows);
    const result = await loadAuditLog(sb, 'org-1', {
      category: 'team',
      actor: 'alex@example.com',
      location: 'room-1',
      page: 1,
      pageSize: 50,
    });
    expect(query.eq.mock.calls).toEqual([
      ['organization_id', 'org-1'],
      ['actor_email', 'alex@example.com'],
      ['target_id', 'room-1'],
    ]);
    expect(query.in).toHaveBeenCalledWith('action', [
      'team_member_invited',
      'team_member_removed',
      'team_role_changed',
    ]);
    expect(query.order.mock.calls).toEqual([
      ['occurred_at', { ascending: false }],
      ['id', { ascending: false }],
    ]);
    expect(query.range).toHaveBeenCalledWith(50, 100);
    expect(result).toEqual({ rows: rows.slice(0, 50), hasMore: true });
  });

  it('ends at a full final page and handles an empty audit', async () => {
    const { sb } = clientFor([{ id: 'only' }]);
    expect(await loadAuditLog(sb, 'org-1', { pageSize: 1 })).toEqual({
      rows: [{ id: 'only' }],
      hasMore: false,
    });
    expect(await loadAuditLog(clientFor([]).sb, 'org-1')).toEqual({ rows: [], hasMore: false });
  });

  it('loads only this organization’s recent distinct actors', async () => {
    const { sb, query } = clientFor([
      { actor_email: null },
      { actor_email: 'alex@example.com' },
      { actor_email: 'alex@example.com' },
      { actor_email: 'lee@example.com' },
    ]);
    expect(await loadAuditActors(sb, 'org-1')).toEqual(['alex@example.com', 'lee@example.com']);
    expect(query.eq).toHaveBeenCalledWith('organization_id', 'org-1');
    expect(query.limit).toHaveBeenCalledWith(500);
  });

  it('does not turn a failed read into an empty history', async () => {
    const { sb } = clientFor([], { message: 'connection lost' });
    await expect(loadAuditLog(sb, 'org-1')).rejects.toThrow('Audit history could not be loaded');
    await expect(loadAuditActors(sb, 'org-1')).rejects.toThrow('Audit people could not be loaded');
  });
});
