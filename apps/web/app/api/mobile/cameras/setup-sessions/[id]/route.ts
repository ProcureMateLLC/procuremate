import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { requirePhoneSetupAccess } from '@/lib/camera/phone-setup-access';
import { phoneSetupReceiptSchema } from '@/lib/camera/phone-setup';
import { ROOM_HAS_CAMERA_CODE, roomHasCameraRefusal } from '@/lib/cameras/room-camera-guard';

export const dynamic = 'force-dynamic';
interface Context {
  params: Promise<{ id: string }>;
}
const consentSchema = z.object({ monitoring_acknowledged: z.literal(true) }).strict();

async function execute(
  request: NextRequest,
  context: Context,
  operation: 'read' | 'commit' | 'revoke',
) {
  try {
    const access = await requirePhoneSetupAccess(request);
    if (access instanceof Response) return access;
    const id = z
      .string()
      .uuid()
      .parse((await context.params).id);
    if (operation === 'commit') consentSchema.parse(await readBoundedJson(request, 1024));
    const result =
      operation === 'commit'
        ? await access.supabase.rpc('phone_camera_setup_commit', {
            p_session_id: id,
            p_monitoring_acknowledged: true,
          })
        : operation === 'revoke'
          ? await access.supabase.rpc('phone_camera_setup_revoke', { p_session_id: id })
          : await access.supabase.rpc('phone_camera_setup_session', { p_session_id: id });
    if (result.error) {
      // Committing activates the camera in its room, which refuses a room that
      // already has one; a replay of a committed session never reaches it.
      const occupied = roomHasCameraRefusal(result.error.message);
      return occupied ? fail(occupied, 409, ROOM_HAS_CAMERA_CODE) : fromRpcError(result.error);
    }
    return ok(phoneSetupReceiptSchema.parse(result.data), {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return fromError(error);
  }
}

export function GET(request: NextRequest, context: Context) {
  return execute(request, context, 'read');
}
export function POST(request: NextRequest, context: Context) {
  return execute(request, context, 'commit');
}
export function DELETE(request: NextRequest, context: Context) {
  return execute(request, context, 'revoke');
}
