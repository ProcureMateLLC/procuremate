import { useRouter } from 'expo-router';

import { ReportsScreen } from '../src/features/reports/reports-screen';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function ReportsRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  if (!ready || state.bootstrap.organization === null) return null;
  return (
    <ReportsScreen
      bootstrap={state.bootstrap}
      onBack={() => {
        if (router.canGoBack()) router.back();
        else router.replace('/more');
      }}
      onReportPress={(reportKey) => router.push(`/reports/${reportKey}`)}
    />
  );
}
