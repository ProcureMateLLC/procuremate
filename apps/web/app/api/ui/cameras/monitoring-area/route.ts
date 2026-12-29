import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { assertSameOrigin } from '@/lib/api/csrf';
import { fail, failInternal, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { boundingBoxSchema } from '@/lib/validation/schemas';
import { MONITORING_AREA_LABEL, isWholeFrameMonitoringBox } from '@/lib/cameras/monitoring-area';
import { audit } from '@/lib/audit/log';
import { logger } from '@/lib/logger';
import { readBoundedJson } from '@/lib/api/read-bounded-body';

const MAX_MONITORING_AREA_BODY_BYTES = 8 * 1024;

const monitoringAreaSchema = z.object({
  camera_id: z.string().uuid(),
  bounding_box: boundingBoxSchema
    .refine((box) => box.width >= 0.05 && box.height >= 0.05, 'Select a larger inventory area.')
    .refine(
      (box) => !isWholeFrameMonitoringBox(box),
      'Draw a box around just the shelf to watch — not the whole picture.',
    ),
});

export async function PUT(request: Request) {
  try {
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role)) {
      return fail('Only an admin can connect cameras.', 403, 'forbidden');
    }
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = monitoringAreaSchema.parse(
      await readBoundedJson(request, MAX_MONITORING_AREA_BODY_BYTES),
    );
    const supabase = await createClient();
    const { data: camera, error: cameraError } = await supabase
      .from('cameras')
      .select('id')
      .eq('id', body.camera_id)
      .eq('organization_id', session.organizationId)
      .maybeSingle();
    if (cameraError) return failInternal(cameraError);
    if (!camera) return fail('Camera not found.', 404, 'not_found');

    const { data: existing, error: existingError } = await supabase
      .from('zones')
      .select('id')
      .eq('camera_id', body.camera_id)
      .eq('organization_id', session.organizationId)
      .eq('label', MONITORING_AREA_LABEL)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (existingError) return failInternal(existingError);

    const mutation = existing
      ? supabase
          .from('zones')
          .update({ bounding_box: body.bounding_box })
          .eq('id', existing.id)
          .eq('organization_id', session.organizationId)
          .select('id, bounding_box')
          .single()
      : supabase
          .from('zones')
          .insert({
            camera_id: body.camera_id,
            organization_id: session.organizationId,
            label: MONITORING_AREA_LABEL,
            bounding_box: body.bounding_box,
          })
          .select('id, bounding_box')
          .single();
    const { data, error } = await mutation;
    if (error) return failInternal(error);
    if (!existing) {
      await audit(session, 'zone_added', {
        target_type: 'zone',
        target_id: data.id,
        metadata: { camera_id: body.camera_id, label: MONITORING_AREA_LABEL },
      });
    }
    return ok(data);
  } catch (error) {
    // The bounding-box refines carry user-facing copy ("Draw a box around just
    // the shelf…"); the generic fromError would collapse every one of them to
    // "Validation failed", which tells the person nothing about the fix. Only
    // the bounding_box issue is surfaced — a camera_id failure would expose
    // Zod's raw "Invalid uuid" phrasing, which helps nobody.
    if (error instanceof z.ZodError) {
      logger.warn('api validation error', { code: 'validation_error' });
      const boxIssue = error.issues.find((issue) => issue.path[0] === 'bounding_box');
      return fail(boxIssue?.message ?? 'Validation failed', 422, 'validation_error');
    }
    return fromError(error);
  }
}
