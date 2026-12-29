import type { NextRequest } from 'next/server';

import { isUuid } from '@/lib/api/is-uuid';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { buildMobileNotificationDetail } from '@/lib/mobile/notifications';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { mobileWebDestinationAllowed } from '@/lib/mobile/web-handoff';
import { loadNotificationById } from '@/lib/notifications/feed-load';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) return fail('Notification not found', 404, 'not_found');

    const sb = await createClient();
    const source = await loadNotificationById(sb, session.organizationId, session.userId, id);
    if (source === null) return fail('Notification not found', 404, 'not_found');
    const detail = buildMobileNotificationDetail(source, {
      allowCameraHandoff: mobileWebDestinationAllowed('camera', session.role),
    });
    return detail === null ? fail('Notification not found', 404, 'not_found') : ok(detail);
  } catch (error) {
    return fromError(error);
  }
}
