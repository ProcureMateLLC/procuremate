import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { verticalSchema } from '@/lib/validation/schemas';
import { fail, fromError, ok, failInternal, fromRpcError } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { audit } from '@/lib/audit/log';
import { scheduleLowStockRefresh } from '@/lib/notifications/low-stock-alert';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

const patchSchema = z
  .strictObject({
    name: z.string().min(1).optional(),
    vertical: verticalSchema.optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    address: z.string().optional(),
    tax_id: z.string().optional(),
    capacity: z.number().int().min(0).max(2147483647).nullable().optional(),
    hub_location_id: z.string().uuid().nullable().optional(),
    monitoring_paused: z.boolean().optional(),
    notify_low_stock: z.boolean().optional(),
    notify_camera_offline: z.boolean().optional(),
    notify_review_queue: z.boolean().optional(),
    notify_daily_summary: z.boolean().optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0);

export async function GET() {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const supabase = await createClient();
    const { data, error } = await supabase
      .from('organizations')
      .select('*')
      .eq('id', session.organizationId)
      .single();
    if (error) return failInternal(error);
    return ok(data);
  } catch (error) {
    return fromError(error);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (!canAdminister(session.role)) return fail('Forbidden', 403);

    const body = patchSchema.parse(await req.json());
    const supabase = await createClient();

    // The RPC derives the tenant from the caller, validates the hub in that
    // tenant, and leaves the direct table UPDATE/billing protections intact.
    const { data, error } = await supabase.rpc('update_organization_settings', { p_patch: body });
    if (error) return fromRpcError(error);

    // Audit: split into the most useful action types so the log reads cleanly.
    if (typeof body.monitoring_paused === 'boolean') {
      await audit(session, body.monitoring_paused ? 'monitoring_paused' : 'monitoring_resumed', {
        target_type: 'organization',
        target_id: session.organizationId,
      });
    }
    if (
      body.notify_low_stock !== undefined ||
      body.notify_camera_offline !== undefined ||
      body.notify_review_queue !== undefined ||
      body.notify_daily_summary !== undefined
    ) {
      await audit(session, 'notification_prefs_updated', {
        target_type: 'organization',
        target_id: session.organizationId,
        metadata: {
          notify_low_stock: body.notify_low_stock,
          notify_camera_offline: body.notify_camera_offline,
          notify_review_queue: body.notify_review_queue,
          notify_daily_summary: body.notify_daily_summary,
        },
      });
    }
    // Off clears everyone's low-stock row and on brings it back, now rather than
    // at the next count change.
    if (body.notify_low_stock !== undefined) scheduleLowStockRefresh(session.organizationId);
    if (
      body.name ||
      body.vertical ||
      body.city !== undefined ||
      body.state !== undefined ||
      body.address !== undefined ||
      body.tax_id !== undefined ||
      body.capacity !== undefined ||
      body.hub_location_id !== undefined
    ) {
      await audit(session, 'org_settings_updated', {
        target_type: 'organization',
        target_id: session.organizationId,
        metadata: {
          name: body.name,
          vertical: body.vertical,
          city: body.city,
          state: body.state,
          address: body.address,
          tax_id: body.tax_id,
          capacity: body.capacity,
          hub_location_id: body.hub_location_id,
        },
      });
    }

    return ok(data);
  } catch (err) {
    return fromError(err);
  }
}
