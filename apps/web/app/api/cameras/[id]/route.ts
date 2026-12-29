import { type NextRequest } from 'next/server';
import { z } from 'zod';
import type { Json } from '@procuremate/shared-types/database.types';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import {
  fail,
  fromError,
  fromRpcError,
  ok,
  failInternal,
  rpcUserSentence,
} from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { assertSameOrigin } from '@/lib/api/csrf';
import { canAdminister } from '@/lib/auth/permissions';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { cameraDisplayName } from '@/lib/cameras/display-name';
import {
  CameraMonitoringError,
  ClipConsentRequiredError,
  setCameraMonitoring,
} from '@/lib/cameras/monitoring';
import { CLIP_CONSENT_REQUIRED_CODE } from '@/lib/cameras/monitoring-request';
import { CameraDeleteError, deleteCamera } from '@/lib/cameras/delete-camera';

const MAX_CAMERA_PATCH_BODY_BYTES = 8 * 1024;

const patchSchema = z
  .object({
    status: z.enum(['active', 'paused']).optional(),
    setup_dismissed: z.boolean().optional(),
  })
  .strict();
const cameraIdSchema = z.string().uuid();

function asDeviceInfo(value: Json | null): Record<string, Json | undefined> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!cameraIdSchema.safeParse(id).success) return fail('Camera not found', 404, 'not_found');
    const supabase = await createClient();
    const { data, error } = await supabase
      .from('cameras')
      .select(
        'id, connection_type, status, last_seen_at, brand, model, created_at, rooms!cameras_room_same_organization_fkey(name,cameras!cameras_room_same_organization_fkey(id,created_at))',
      )
      .eq('id', id)
      .eq('organization_id', session.organizationId)
      .maybeSingle();
    if (error) return failInternal(error);
    if (!data) return fail('Camera not found', 404, 'not_found');
    const { rooms, ...camera } = data;
    return ok({ ...camera, label: cameraDisplayName(rooms, camera.id) });
  } catch (error) {
    return fromError(error);
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role)) return fail('Forbidden', 403, 'forbidden');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!cameraIdSchema.safeParse(id).success) return fail('Camera not found', 404, 'not_found');

    const body = patchSchema.parse(await readBoundedJson(req, MAX_CAMERA_PATCH_BODY_BYTES));
    const supabase = await createClient();
    let dismissalResult: {
      id: string;
      status: string;
      rooms: { name: string; cameras: { id: string; created_at: string }[] } | null;
    } | null = null;
    if (body.setup_dismissed === false) {
      const { error } = await supabase.rpc('restore_camera', { p_camera_id: id });
      if (error) return fromRpcError(error);
    }
    if (body.setup_dismissed === true) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const { data: current, error: currentError } = await supabase
          .from('cameras')
          .select('id, status, device_info')
          .eq('id', id)
          .eq('organization_id', session.organizationId)
          .maybeSingle();
        if (currentError) return failInternal(currentError);
        if (!current) return fail('Camera not found', 404, 'not_found');
        if (current.status !== 'discovered') {
          return fail('Only cameras waiting for setup can be dismissed.', 409, 'invalid_state');
        }

        // Discovery also enriches this JSON. Compare the exact version we read so a
        // concurrent Helper sweep cannot restore a stale marker or lose a new identity.
        const deviceInfo = { ...asDeviceInfo(current.device_info) };
        deviceInfo.setup_dismissed_at = new Date().toISOString();
        const guardedUpdate = supabase
          .from('cameras')
          .update({ device_info: deviceInfo })
          .eq('id', id)
          .eq('organization_id', session.organizationId);
        const compare =
          current.device_info === null
            ? guardedUpdate.is('device_info', null)
            : guardedUpdate.filter('device_info', 'eq', JSON.stringify(current.device_info));
        const { data: updated, error: updateError } = await compare
          .select(
            'id, status, rooms!cameras_room_same_organization_fkey(name,cameras!cameras_room_same_organization_fkey(id,created_at))',
          )
          .maybeSingle();
        if (updateError) return failInternal(updateError);
        if (updated) {
          dismissalResult = updated;
          break;
        }
      }
      if (!dismissalResult) {
        return fail('Camera changed while it was being updated. Try again.', 409, 'conflict');
      }
    }
    // Pause/resume — and the read-back that names the camera — live in
    // `lib/cameras/monitoring`, shared with Argus's pause-camera/resume-camera
    // actions so the menu item and the chat card write the same thing.
    if (body.status !== undefined) {
      return ok(await setCameraMonitoring(supabase, session.organizationId, id, body.status));
    }
    const { data: camera, error: cameraError } = dismissalResult
      ? { data: dismissalResult, error: null }
      : await supabase
          .from('cameras')
          .select(
            'id, status, rooms!cameras_room_same_organization_fkey(name,cameras!cameras_room_same_organization_fkey(id,created_at))',
          )
          .eq('id', id)
          .eq('organization_id', session.organizationId)
          .single();
    if (cameraError) return failInternal(cameraError);
    const { rooms, ...result } = camera;
    return ok({ ...result, label: cameraDisplayName(rooms, camera.id) });
  } catch (err) {
    // A refusal the resume RPC authored keeps its status and sentence; anything
    // else is a fault (or a rejected body) and stays with `fromError`.
    // A missing clip OK keeps its own code, so a control that did not ask can ask now.
    if (err instanceof ClipConsentRequiredError) {
      return fail(rpcUserSentence(err.message) ?? err.message, 409, CLIP_CONSENT_REQUIRED_CODE);
    }
    if (err instanceof CameraMonitoringError) return fromRpcError({ message: err.message });
    return fromError(err);
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const csrf = assertSameOrigin(_req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (!canAdminister(session.role)) return fail('Forbidden', 403);
    const { id } = await params;
    if (!cameraIdSchema.safeParse(id).success) return fail('Camera not found', 404, 'not_found');
    const supabase = await createClient();
    // The guarded RPC, the audit row and the storage sweep live in
    // `lib/cameras/delete-camera`, shared with Argus's remove-camera action.

    const result = await deleteCamera(supabase, session, id);
    return ok({ removed: true, deleted: result.disposition === 'deleted' });
  } catch (err) {
    if (err instanceof CameraDeleteError) return fromRpcError({ message: err.message });
    return fromError(err);
  }
}
