import { useLocalSearchParams, useRouter } from 'expo-router';

import { InvoiceDetailScreen } from '../../src/features/invoices/invoice-detail-screen';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function InvoiceDetailRoute() {
  const router = useRouter();
  const { invoiceId } = useLocalSearchParams<{ invoiceId?: string | string[] }>();
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  if (!ready || state.bootstrap.organization === null) return null;

  return (
    <InvoiceDetailScreen
      bootstrap={state.bootstrap}
      invoiceId={invoiceId}
      onBack={() => {
        if (router.canGoBack()) router.back();
        else router.replace('/invoices');
      }}
    />
  );
}
