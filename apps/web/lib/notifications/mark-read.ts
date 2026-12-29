import type { MobileNotificationReadReceipt } from '@procuremate/shared-types';
import type { SupabaseClient } from '@supabase/supabase-js';

interface NotificationClient {
  from: SupabaseClient['from'];
}

export async function markNotificationsRead(
  sb: NotificationClient,
  input: Readonly<{
    organizationId: string;
    userId: string;
    ids: string[];
    readAt: string;
  }>,
): Promise<MobileNotificationReadReceipt> {
  const ids = [...new Set(input.ids)];
  if (ids.length === 0) return { updated: 0 };

  const { data, error } = await sb
    .from('notifications')
    .update({ read_at: input.readAt })
    .eq('organization_id', input.organizationId)
    .eq('user_id', input.userId)
    .in('id', ids)
    .is('read_at', null)
    .select('id');
  if (error) throw new Error(error.message);
  return { updated: data?.length ?? 0 };
}
