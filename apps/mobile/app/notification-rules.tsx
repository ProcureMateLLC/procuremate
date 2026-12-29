import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { AppScreen } from '../src/components/ui/app-screen';
import { Button } from '../src/components/ui/button';
import { StatePanel } from '../src/components/ui/state-panel';
import { NotificationRulesScreen } from '../src/features/settings/notification-rules-screen';
import { loadNotificationRules, saveNotificationRules } from '../src/lib/api/notification-rules';
import { isApiProblem } from '../src/lib/api/envelope';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../src/lib/query/query-key';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function NotificationRulesRoute() {
  const { state } = useSessionBootstrap();
  const router = useRouter();
  const onBack = () => goBackOrReplace(router, '/settings');
  if (
    (state.status !== 'ready' && state.status !== 'offline_cached') ||
    state.bootstrap.organization === null
  )
    return null;
  if (state.bootstrap.role === 'staff')
    return (
      <AppScreen>
        <StatePanel
          title="Manager access required"
          description="Ask a manager to change team alerts."
          actionLabel="Back to Settings"
          onAction={onBack}
        />
      </AppScreen>
    );
  return (
    <RulesWorkspace
      key={`${state.bootstrap.user.id}:${state.bootstrap.organization.id}`}
      bootstrap={state.bootstrap}
      online={state.status === 'ready'}
      onBack={onBack}
    />
  );
}

function RulesWorkspace({
  bootstrap,
  online,
  onBack,
}: Readonly<{ bootstrap: ReadyMobileBootstrap; online: boolean; onBack: () => void }>) {
  const client = useQueryClient();

  const query = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'notification-rules',
    ),
    queryFn: ({ signal }) => loadNotificationRules({ signal }),
    enabled: online,
  });
  if (!query.data)
    return (
      <AppScreen>
        <StatePanel
          title={
            query.isError
              ? 'Notification rules could not load'
              : online
                ? 'Loading notification rules'
                : 'Reconnect to view notification rules'
          }
          description="These preferences apply to your workspace."
          actionLabel="Back to Settings"
          onAction={onBack}
        />
        {query.isError ? (
          <Button
            label="Try again"
            onPress={async () => {
              await query.refetch();
            }}
          />
        ) : null}
      </AppScreen>
    );
  return (
    <NotificationRulesScreen
      initial={query.data}
      disabled={!online}
      onBack={onBack}
      onSave={async (value) => {
        try {
          const saved = await saveNotificationRules(value);
          client.setQueryData(
            mobileProductQueryKey(
              { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
              'notification-rules',
            ),
            saved,
          );
          return 'Notification rules saved.';
        } catch (error) {
          return isApiProblem(error)
            ? error.message
            : 'Could not save notification rules. Try again.';
        }
      }}
    />
  );
}
