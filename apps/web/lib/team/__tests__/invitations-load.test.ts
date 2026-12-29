import { describe, it, expect, vi } from 'vitest';
import { loadPendingInvites } from '../invitations-load';

function sb(rows: unknown[] | null, error: unknown = null) {
  return {
    from: vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: rows, error }),
    })),
  };
}

describe('loadPendingInvites', () => {
  it('maps pending invitation rows to the UI shape', async () => {
    const rows = [
      {
        id: 'inv-1',
        email: 'a@b.com',
        role: 'manager',
        token: 'tok-1',
        created_at: '2026-07-01T00:00:00Z',
        expires_at: '2026-07-08T00:00:00Z',
      },
    ];
    const out = await loadPendingInvites(sb(rows) as never, 'o1');
    expect(out).toEqual([
      {
        id: 'inv-1',
        email: 'a@b.com',
        role: 'manager',
        token: 'tok-1',
        invitedAt: '2026-07-01T00:00:00Z',
        expiresAt: '2026-07-08T00:00:00Z',
      },
    ]);
  });

  it('returns [] when RLS denies the read (non-owner)', async () => {
    const out = await loadPendingInvites(sb(null, { message: 'permission denied' }) as never, 'o1');
    expect(out).toEqual([]);
  });
});
