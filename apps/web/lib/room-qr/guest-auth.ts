import { verifyGuestGrant, GRANT_TTL_SECONDS, type GuestGrant } from './grant';
import { isGuestGrantActive } from './grant-state';

export const GRANT_COOKIE = 'pm_room_qr_grant';

export function grantCookieOptions(maxAgeSeconds: number = GRANT_TTL_SECONDS) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
    maxAge: maxAgeSeconds,
  };
}

export async function readGuestGrant(req: Request): Promise<GuestGrant | null> {
  const header = req.headers.get('cookie');
  if (!header) return null;
  const match = header.split(/;\s*/).find((c) => c.startsWith(`${GRANT_COOKIE}=`));
  if (!match) return null;
  try {
    const value = decodeURIComponent(match.slice(GRANT_COOKIE.length + 1));
    const grant = verifyGuestGrant(value);
    if (!grant) return null;
    // Every guest entry point rechecks revocation before reads, AI spend or writes.
    if (!(await isGuestGrantActive(grant))) return null;
    return grant;
  } catch {
    return null;
  }
}
