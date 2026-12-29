import { useRouter } from 'expo-router';

import { InvoicesScreen } from '../src/features/invoices/invoices-screen';
import { toRouterHref } from '../src/lib/navigation/destination';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function InvoicesRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  if (!ready || state.bootstrap.organization === null) return null;

  return (
    <InvoicesScreen
      bootstrap={state.bootstrap}
      onBack={() => {
        if (router.canGoBack()) router.back();
        else router.replace('/more');
      }}
      onInvoicePress={(invoiceId) => router.push(toRouterHref({ screen: 'invoice', invoiceId }))}
    />
  );
}
