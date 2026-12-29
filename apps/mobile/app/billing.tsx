import { useQuery } from '@tanstack/react-query';
import * as WebBrowser from 'expo-web-browser';
import { useRouter } from 'expo-router';
import { AppScreen } from '../src/components/ui/app-screen';
import { Button } from '../src/components/ui/button';
import { StatePanel } from '../src/components/ui/state-panel';
import { BillingScreen } from '../src/features/settings/billing-screen';
import { createBillingSession, loadBilling } from '../src/lib/api/billing';
import { isApiProblem } from '../src/lib/api/envelope';
import { mobileWebHandoff } from '../src/lib/api/web-handoff';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../src/lib/query/query-key';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function BillingRoute() {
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
          description="Ask a manager to manage billing."
          actionLabel="Back to Settings"
          onAction={onBack}
        />
      </AppScreen>
    );
  return (
    <BillingWorkspace
      key={`${state.bootstrap.user.id}:${state.bootstrap.organization.id}`}
      bootstrap={state.bootstrap}
      online={state.status === 'ready'}
      onBack={onBack}
    />
  );
}

function BillingWorkspace({
  bootstrap,
  online,
  onBack,
}: Readonly<{ bootstrap: ReadyMobileBootstrap; online: boolean; onBack: () => void }>) {
  const query = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'billing',
    ),
    queryFn: ({ signal }) => loadBilling({ signal }),
    enabled: online,
    refetchOnWindowFocus: 'always',
  });
  if (!query.data)
    return (
      <AppScreen>
        <StatePanel
          title={
            query.isError
              ? 'Billing could not load'
              : online
                ? 'Loading billing'
                : 'Reconnect to view billing'
          }
          description="Load your current plan and payment status."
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
    <BillingScreen
      data={query.data}
      identity={bootstrap}
      online={online}
      stale={query.isError}
      onBack={onBack}
      onRefresh={async () => {
        const result = await query.refetch();
        if (result.isError) throw new Error('Billing refresh failed');
      }}
      onReviewPlan={
        bootstrap.capabilities.web_handoff
          ? async () => {
              try {
                await mobileWebHandoff.open('settings-billing');
                const result = await query.refetch();
                if (result.isError)
                  return 'Could not refresh billing. Your previous status is still shown; try refreshing again.';
                return 'Plan settings opened. Return here after reviewing your plan.';
              } catch (error) {
                return isApiProblem(error)
                  ? error.message
                  : 'Could not open plan settings. Try again.';
              }
            }
          : undefined
      }
      onManage={async (kind) => {
        try {
          const { url } = await createBillingSession(kind, query.data.details);
          const destination = new URL(url);
          if (
            destination.protocol !== 'https:' ||
            !['checkout.stripe.com', 'billing.stripe.com'].includes(destination.hostname) ||
            destination.username ||
            destination.password
          )
            throw new Error('Invalid billing destination');
          await WebBrowser.openBrowserAsync(url);
          const result = await query.refetch();
          if (result.isError)
            return 'Could not refresh billing. Your previous status is still shown; try refreshing again.';
          return 'Billing status refreshed. If your payment is still processing, refresh again shortly.';
        } catch (error) {
          return isApiProblem(error) ? error.message : 'Could not open secure billing. Try again.';
        }
      }}
    />
  );
}
