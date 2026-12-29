import type { MobileBootstrap } from '@procuremate/shared-types';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { SessionContext } from '@/lib/auth/session';
import { mobileNotificationTargets } from '@/lib/mobile/notifications';
import { mobileWebDestinationAllowed } from '@/lib/mobile/web-handoff';
import { loadUnreadNotificationCount } from '@/lib/notifications/feed-load';
import { buildMobileBootstrap, deriveDisplayName } from './bootstrap';

export async function loadMobileBootstrap(
  sb: Pick<SupabaseClient, 'from'>,
  session: SessionContext,
  now: string,
): Promise<MobileBootstrap> {
  const userRead = sb
    .from('users')
    .select('name')
    .eq('id', session.userId)
    .eq('organization_id', session.organizationId)
    .is('removed_at', null)
    .maybeSingle() as unknown as Promise<{
    data: { name: string | null } | null;
    error: { message: string } | null;
  }>;
  const [{ data: user, error: userError }, unreadNotifications] = await Promise.all([
    userRead,
    loadUnreadNotificationCount(
      sb,
      session.organizationId,
      session.userId,
      mobileNotificationTargets({
        allowCameraHandoff: mobileWebDestinationAllowed('camera', session.role),
      }),
    ),
  ]);
  if (userError) throw new Error(userError.message);
  const storedName = user?.name?.trim() ?? '';
  const displayName = storedName === '' ? deriveDisplayName(session.email) : storedName;

  return buildMobileBootstrap({
    userId: session.userId,
    email: session.email,
    displayName,
    organizationId: session.organizationId,
    organizationName: session.organizationName,
    vertical: session.vertical,
    role: session.role,
    onboarding: { state: 'ready', organizationId: session.organizationId },
    unreadNotifications,
    now,
  });
}
