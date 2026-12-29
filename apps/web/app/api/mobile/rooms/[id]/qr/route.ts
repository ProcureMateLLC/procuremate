import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { getEnv } from '@/lib/env';
import { buildMobileRoomQr } from '@/lib/mobile/room-qr';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import {
  changeRoomQr,
  ensureRoomQr,
  loadRoomQr,
  RoomQrError,
  roomQrUpdateSchema,
} from '@/lib/room-qr/manage';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';
interface Context {
  params: Promise<{ id: string }>;
}

export function GET(request: NextRequest, context: Context) {
  return handle(request, context, 'GET');
}
export function POST(request: NextRequest, context: Context) {
  return handle(request, context, 'POST');
}
export function PATCH(request: NextRequest, context: Context) {
  return handle(request, context, 'PATCH');
}

async function handle(request: NextRequest, context: Context, method: 'GET' | 'POST' | 'PATCH') {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (method !== 'GET') {
      const locked = await requireUnlockedWorkspace();
      if (locked) return locked;
    }
    if (session.role === 'staff')
      return fail('Only managers can manage QR codes', 403, 'forbidden');

    const roomId = z.uuid().parse((await context.params).id);
    const command = method === 'PATCH' ? roomQrUpdateSchema.parse(await request.json()) : null;
    const sb = await createClient();
    const room =
      method === 'GET'
        ? await loadRoomQr(sb, session.organizationId, roomId)
        : command === null
          ? await ensureRoomQr(sb, session, roomId)
          : await changeRoomQr(sb, session, roomId, command);
    return ok(buildMobileRoomQr(room, getEnv().NEXT_PUBLIC_APP_URL || new URL(request.url).origin));
  } catch (error) {
    if (error instanceof RoomQrError) return fail(error.message, error.status, error.code);
    return fromError(error);
  }
}
