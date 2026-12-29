import { beforeEach, describe, expect, it, vi } from 'vitest';
import { roomQrTokenHash } from '../grant';
import { isGuestGrantActive } from '../grant-state';

const db = vi.hoisted(() => ({
  eq: vi.fn(),
  select: vi.fn(),
  maybeSingle: vi.fn(),
  from: vi.fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => db }));

const grant = {
  roomId: 'room',
  orgId: 'org',
  name: 'Sam',
  vertical: 'other',
  tokenHash: roomQrTokenHash('original'),
  iat: 1,
  exp: 9999999999,
};

beforeEach(() => {
  vi.clearAllMocks();
  db.from.mockReturnValue(db);
  db.select.mockReturnValue(db);
  db.eq.mockReturnValue(db);
  db.maybeSingle.mockResolvedValue({ data: { qr_token: 'original' }, error: null });
});

describe('current room QR grant state', () => {
  it('allows the current code and scopes the read to its enabled room and org', async () => {
    expect(await isGuestGrantActive(grant)).toBe(true);
    expect(db.eq.mock.calls).toEqual([
      ['id', 'room'],
      ['organization_id', 'org'],
      ['qr_enabled', true],
    ]);
  });
  it('revokes existing sessions immediately when the code rotates', async () => {
    db.maybeSingle.mockResolvedValue({ data: { qr_token: 'replacement' }, error: null });
    expect(await isGuestGrantActive(grant)).toBe(false);
  });
  it.each([
    { data: null, error: null },
    { data: null, error: { message: 'unavailable' } },
  ])('denies disabled, removed, or unreadable rooms', async (result) => {
    db.maybeSingle.mockResolvedValue(result);
    expect(await isGuestGrantActive(grant)).toBe(false);
  });
});
