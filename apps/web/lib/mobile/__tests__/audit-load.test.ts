import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ loadAuditLog: vi.fn(), loadAuditActors: vi.fn() }));
vi.mock('@/lib/history/audit-load', () => mocks);

import { loadMobileAudit } from '../audit-load';

const sb = {} as SupabaseClient<Database>;
const row = {
  id: '1',
  action: 'room_deleted',
  actor_email: 'alex@example.com',
  target_type: 'room',
  target_id: 'room-1',
  occurred_at: '2026-09-03T12:00:00.000Z',
  metadata: { room_name: 'Supply', diff: { before: 'x' } },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadAuditLog.mockResolvedValue({ rows: [row, { ...row, id: '2' }], hasMore: true });
  mocks.loadAuditActors.mockResolvedValue(['alex@example.com']);
});

describe('mobile audit adapter', () => {
  it('uses the shared web labels and grouping and sends only presentation fields', async () => {
    const result = await loadMobileAudit(sb, 'org-1', { category: 'locations', cursor: 2 });
    expect(mocks.loadAuditLog).toHaveBeenCalledWith(sb, 'org-1', {
      category: 'locations',
      actor: undefined,
      page: 2,
      pageSize: 50,
    });
    expect(result.rows).toEqual([
      {
        id: '1',
        label: 'Deleted a room',
        category: 'Locations',
        actorEmail: 'alex@example.com',
        targetType: 'room',
        occurredAt: row.occurred_at,
        detail: 'room name: Supply',
        count: 2,
        destructive: true,
      },
    ]);
    expect(result.nextCursor).toBe('3');
    expect(result.categories).toContainEqual({ id: 'locations', label: 'Locations' });
    expect(JSON.stringify(result)).not.toContain('metadata');
  });

  it('ends pagination and skips non-object metadata', async () => {
    mocks.loadAuditLog.mockResolvedValue({
      rows: [{ ...row, metadata: ['private raw payload'] }],
      hasMore: false,
    });
    const result = await loadMobileAudit(sb, 'org-1', { cursor: 0 });
    expect(result.nextCursor).toBeNull();
    expect(result.rows[0]?.detail).toBeNull();
  });
});
