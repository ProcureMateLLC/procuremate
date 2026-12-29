import { useLocalSearchParams, useRouter } from 'expo-router';

import { ReportDetailScreen } from '../../src/features/reports/report-detail-screen';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function ReportDetailRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const { reportKey } = useLocalSearchParams<{ reportKey?: string | string[] }>();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  if (!ready || state.bootstrap.organization === null) return null;
  return (
    <ReportDetailScreen
      bootstrap={state.bootstrap}
      onBack={() => {
        if (router.canGoBack()) router.back();
        else router.replace('/reports');
      }}
      reportKey={reportKey}
    />
  );
}
