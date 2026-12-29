import { PageHeader } from '@/components/design/page-header';
import { BackLink } from '@/components/design/back-link';
import { requireSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { NotificationPreferencesForm } from '@/components/settings/notification-preferences-form';

export default async function NotificationSettingsPage() {
  await requireSession();
  const supabase = await createClient();
  const { data: org } = await supabase
    .from('organizations')
    .select('notify_low_stock, notify_camera_offline, notify_review_queue, notify_daily_summary')
    .single();

  return (
    <div className="space-y-4">
      <PageHeader
        back={<BackLink href="/settings" label="Settings" />}
        title="Notification preferences"
        subtitle="Choose which alerts your team gets. Email goes to owners and managers; review-queue notices appear in the app."
      />
      <NotificationPreferencesForm
        initial={{
          notify_low_stock: org?.notify_low_stock ?? true,
          notify_camera_offline: org?.notify_camera_offline ?? true,
          notify_review_queue: org?.notify_review_queue ?? true,
          notify_daily_summary: org?.notify_daily_summary ?? false,
        }}
      />
    </div>
  );
}
