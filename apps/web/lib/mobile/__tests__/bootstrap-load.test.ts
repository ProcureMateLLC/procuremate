import { describe, expect, it, vi } from 'vitest';
import type { SessionContext } from '@/lib/auth/session';
import { NOTIFICATION_KINDS } from '@/lib/notifications/feed-load';
import { loadMobileBootstrap } from '../bootstrap-load';

const session: SessionContext = {
  userId: 'user-1',
  email: 'alex@example.com',
  organizationId: 'org-from-session',
  organizationName: 'Harbor',
  vertical: 'homeless_shelter',
  role: 'staff',
};

function notificationCountClient(
  count: number | null,
  error: { message: string } | null = null,
  user: { name: string | null } | null = { name: 'Alex Stone' },
) {
  const calls: { fn: string; args: unknown[] }[] = [];
  const builder: Record<string, unknown> = {};
  const record =
    (fn: string) =>
    (...args: unknown[]) => {
      calls.push({ fn, args });
      return builder;
    };
  builder.select = record('select');
  builder.eq = record('eq');
  builder.in = record('in');
  builder.is = record('is');
  builder.or = record('or');
  builder.then = (resolve: (value: unknown) => unknown) => resolve({ count, error });

  const userBuilder = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data: user, error: null }),
  };
  const sb = {
    from: vi.fn((table: string) => {
      if (table === 'users') return userBuilder;
      expect(table).toBe('notifications');
      return builder;
    }),
  };

  return { sb, calls };
}

describe('loadMobileBootstrap', () => {
  it('loads unread notifications and returns the completed capability set', async () => {
    const { sb, calls } = notificationCountClient(3);

    const result = await loadMobileBootstrap(sb as never, session, '2026-07-28T12:00:00.000Z');

    expect(calls).toContainEqual({
      fn: 'select',
      args: ['id', { count: 'exact', head: true }],
    });
    expect(calls).toContainEqual({
      fn: 'eq',
      args: ['organization_id', 'org-from-session'],
    });
    expect(calls).toContainEqual({ fn: 'eq', args: ['user_id', 'user-1'] });
    expect(calls).toContainEqual({ fn: 'in', args: ['kind', NOTIFICATION_KINDS] });
    expect(calls).toContainEqual({ fn: 'is', args: ['read_at', null] });
    expect(calls).toContainEqual({
      fn: 'or',
      args: [expect.not.stringContaining('camera_offline')],
    });
    expect(result).toMatchObject({
      organization: { id: 'org-from-session', name: 'Harbor', vertical: 'homeless_shelter' },
      role: 'staff',
      onboarding: { state: 'ready', organizationId: 'org-from-session' },
      capabilities: {
        review_decision: true,
        atomic_scan_commit: true,
        atomic_receiving: true,
        push_ios: true,
        request_actions: true,
        internal_transfer: true,
        web_handoff: true,
        invoice_approval: true,
      },
      unreadNotifications: 3,
      user: { displayName: 'Alex Stone' },
    });
  });

  it('falls back to an email-derived display name when the stored name is null', async () => {
    const { sb } = notificationCountClient(0, null, { name: null });
    await expect(
      loadMobileBootstrap(sb as never, session, '2026-07-28T12:00:00.000Z'),
    ).resolves.toMatchObject({ user: { displayName: 'Alex' }, role: 'staff' });
  });

  it('treats a null unread count as zero', async () => {
    const { sb } = notificationCountClient(null);
    await expect(
      loadMobileBootstrap(sb as never, session, '2026-07-28T12:00:00.000Z'),
    ).resolves.toMatchObject({ unreadNotifications: 0 });
  });

  it('fails when the unread notification count cannot be loaded', async () => {
    const { sb } = notificationCountClient(null, { message: 'notification read failed' });
    await expect(
      loadMobileBootstrap(sb as never, session, '2026-07-28T12:00:00.000Z'),
    ).rejects.toThrow('notification read failed');
  });
});
