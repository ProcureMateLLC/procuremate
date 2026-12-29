import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GRANT_COOKIE, readGuestGrant, grantCookieOptions } from '../guest-auth';
import { roomQrTokenHash, signGuestGrant } from '../grant';

const state = vi.hoisted(() => ({ active: vi.fn() }));
vi.mock('../grant-state', () => ({ isGuestGrantActive: state.active }));
beforeEach(() => {
  state.active.mockReset().mockResolvedValue(true);
});

function reqWithCookie(value: string): Request {
  return new Request('https://x/api/room-qr/confirm', {
    headers: { cookie: `${GRANT_COOKIE}=${value}` },
  });
}

describe('guest-auth', () => {
  it('reads a valid grant from the request cookie', async () => {
    const t = signGuestGrant({
      roomId: 'r1',
      orgId: 'o1',
      vertical: 'pharmacy',
      name: 'Sam',
      tokenHash: roomQrTokenHash('current'),
    });
    expect((await readGuestGrant(reqWithCookie(t)))?.roomId).toBe('r1');
  });
  it('returns null when no cookie', async () => {
    expect(await readGuestGrant(new Request('https://x/'))).toBeNull();
  });
  it('returns null for a forged cookie', async () => {
    expect(await readGuestGrant(reqWithCookie('abc.def'))).toBeNull();
  });
  it('rejects a signed cookie immediately after revocation or a failed state read', async () => {
    const t = signGuestGrant({
      roomId: 'r1',
      orgId: 'o1',
      vertical: 'pharmacy',
      name: 'Sam',
      tokenHash: roomQrTokenHash('current'),
    });
    state.active.mockResolvedValue(false);
    expect(await readGuestGrant(reqWithCookie(t))).toBeNull();
    state.active.mockRejectedValue(new Error('database unavailable'));
    expect(await readGuestGrant(reqWithCookie(t))).toBeNull();
    expect(await readGuestGrant(reqWithCookie('%zz'))).toBeNull();
  });
  it('cookie options are httpOnly + lax', () => {
    const o = grantCookieOptions();
    expect(o.httpOnly).toBe(true);
    expect(o.sameSite).toBe('lax');
  });
});
