import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { ok, fail, fromError } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters, getClientIp } from '@/lib/rate-limit';
import { resolveRoomByToken, loadOrgVertical } from '@/lib/room-qr/load';
import { roomQrTokenHash, signGuestGrant } from '@/lib/room-qr/grant';
import { GRANT_COOKIE, grantCookieOptions } from '@/lib/room-qr/guest-auth';

const schema = z.object({ token: z.string().min(8), name: z.string().trim().min(1).max(80) });

export async function POST(req: NextRequest) {
  const csrf = assertSameOrigin(req);
  if (csrf) return csrf;
  const limited = await checkRateLimit(rateLimiters.auth, `roomqr:start:${getClientIp(req)}`);
  if (limited) return limited;
  try {
    const { token, name } = schema.parse(await req.json());
    const room = await resolveRoomByToken(token);
    if (!room) return fail('This code is no longer active', 404, 'room_qr_invalid');
    const vertical = (await loadOrgVertical(room.orgId)) ?? 'other';

    const grant = signGuestGrant({
      roomId: room.roomId,
      orgId: room.orgId,
      vertical,
      name,
      tokenHash: roomQrTokenHash(token),
    });
    const res = ok({ room: { id: room.roomId, name: room.roomName } });
    res.cookies.set(GRANT_COOKIE, grant, grantCookieOptions());
    return res;
  } catch (err) {
    return fromError(err);
  }
}
