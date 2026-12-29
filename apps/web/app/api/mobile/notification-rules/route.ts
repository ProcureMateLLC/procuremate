import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { PATCH as updateOrganization } from '@/app/api/org/route';
import { fail, fromError, ok } from '@/lib/api/respond';
import { canAdminister } from '@/lib/auth/permissions';
import { getSession } from '@/lib/auth/session';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

const preferencesSchema = z.object({
  notify_low_stock: z.boolean(),
  notify_camera_offline: z.boolean(),
  notify_review_queue: z.boolean(),
  notify_daily_summary: z.boolean(),
});

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (!canAdminister(session.role)) return fail('Only managers can change team alerts', 403);

    const sb = await createClient();
    const { data, error } = await sb
      .from('organizations')
      .select('notify_low_stock, notify_camera_offline, notify_review_queue, notify_daily_summary')
      .eq('id', session.organizationId)
      .single();
    if (error) throw error;
    return ok(
      preferencesSchema.parse({
        notify_low_stock: data?.notify_low_stock ?? true,
        notify_camera_offline: data?.notify_camera_offline ?? true,
        notify_review_queue: data?.notify_review_queue ?? true,
        notify_daily_summary: data?.notify_daily_summary ?? false,
      }),
    );
  } catch (error) {
    return fromError(error);
  }
}

export async function PATCH(request: NextRequest) {
  try {
    if (!(await getSession())) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    // This native endpoint can change only these four preferences. The shared
    // handler owns org permissions, persistence, audit, and CSRF checks.
    preferencesSchema.strict().parse(await request.clone().json());
    const response = await updateOrganization(request);
    if (!response.ok) return response;
    const envelope: unknown = await response.json();
    const parsed = z.object({ ok: z.literal(true), data: preferencesSchema }).parse(envelope);
    return ok(parsed.data);
  } catch (error) {
    return fromError(error);
  }
}
