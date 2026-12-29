import { describe, it, expect } from 'vitest';
import { signGuestGrant, verifyGuestGrant, GRANT_TTL_SECONDS } from '../grant';

const base = {
  roomId: 'room-1',
  orgId: 'org-1',
  vertical: 'homeless_shelter',
  name: 'Jamie',
  tokenHash: 'a'.repeat(64),
};

describe('guest grant', () => {
  it('round-trips a signed grant', () => {
    const t = signGuestGrant(base, { now: 1000 });
    const g = verifyGuestGrant(t, { now: 1000 });
    expect(g).toMatchObject(base);
    expect(g?.exp).toBe(1000 + GRANT_TTL_SECONDS);
  });

  it('rejects a tampered payload', () => {
    const t = signGuestGrant(base, { now: 1000 });
    const [, sig] = t.split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...base, roomId: 'other', iat: 1000, exp: 9e9 }),
    ).toString('base64url');
    expect(verifyGuestGrant(`${forged}.${sig}`, { now: 1000 })).toBeNull();
  });

  it('rejects an expired grant', () => {
    const t = signGuestGrant(base, { now: 1000 });
    expect(verifyGuestGrant(t, { now: 1000 + GRANT_TTL_SECONDS + 1 })).toBeNull();
  });

  it('rejects garbage', () => {
    expect(verifyGuestGrant('not-a-token')).toBeNull();
    expect(verifyGuestGrant('')).toBeNull();
  });
});
