import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { buildMobileNotifications, mobileNotificationTargets } from '@/lib/mobile/notifications';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { mobileWebDestinationAllowed } from '@/lib/mobile/web-handoff';
import { loadNotifications, loadUnreadNotificationState } from '@/lib/notifications/feed-load';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';
const PAGE_SIZE = 40;
const cursorQuerySchema = z.union([
  z.object({}).strict(),
  z.object({ before: z.string().datetime({ offset: true }), beforeId: z.string().uuid() }).strict(),
]);

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const parsedCursor = cursorQuerySchema.parse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    const cursor =
      'before' in parsedCursor
        ? { createdAt: parsedCursor.before, id: parsedCursor.beforeId }
        : undefined;
    const sb = await createClient();
    const projectionOptions = {
      allowCameraHandoff: mobileWebDestinationAllowed('camera', session.role),
    };
    const targets = mobileNotificationTargets(projectionOptions);
    const [loadedItems, unread] = await Promise.all([
      loadNotifications(sb, session.organizationId, session.userId, {
        cursor,
        limit: PAGE_SIZE + 1,
        targets,
      }),
      loadUnreadNotificationState(sb, session.organizationId, session.userId, targets),
    ]);
    const items = loadedItems.slice(0, PAGE_SIZE);
    const lastItem = items.at(-1);
    const nextCursor =
      loadedItems.length > PAGE_SIZE && lastItem !== undefined
        ? { createdAt: lastItem.createdAt, id: lastItem.id }
        : null;
    const unreadSnapshotIds = new Set(unread.ids);
    const snapshotWasCapped = unread.count > unread.ids.length;
    const unreadIds = items
      .filter(
        (item) => item.readAt === null && (snapshotWasCapped || unreadSnapshotIds.has(item.id)),
      )
      .map((item) => item.id);
    return ok(
      buildMobileNotifications(items, unread.count, projectionOptions, unreadIds, nextCursor),
    );
  } catch (error) {
    return fromError(error);
  }
}
