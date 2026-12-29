import { ScrollView, Text } from 'react-native';

import { AppScreen } from '../../components/ui/app-screen';
import { ScreenHeader } from '../../components/ui/screen-header';
import { StatePanel } from '../../components/ui/state-panel';
import type { ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { AiUsagePanel } from './ai-usage-panel';
import { useAiUsage } from './use-ai-usage';

export function AiUsageScreen({
  bootstrap,
  offline,
  onRetryConnection,
  onBack,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  offline: boolean;
  onRetryConnection: () => void;
  onBack: () => void;
}>) {
  const theme = useAppTheme();
  const usage = useAiUsage(bootstrap, !offline);
  return (
    <AppScreen>
      <ScreenHeader title="AI usage" onBack={onBack} backLabel="Back to Settings" />
      <ScrollView contentContainerStyle={{ gap: 20, paddingHorizontal: 22, paddingBottom: 24 }}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {bootstrap.organization.name}
        </Text>
        {offline ? (
          <StatePanel
            title={usage.data ? 'Showing saved AI usage' : 'AI usage is unavailable offline'}
            description="Reconnect to check this workspace's current usage."
            actionLabel="Try again"
            onAction={onRetryConnection}
          />
        ) : usage.isError && usage.data ? (
          <StatePanel
            title="Showing saved AI usage"
            description="Current usage could not load. Try again to refresh it."
            actionLabel="Try again"
            onAction={() => void usage.refetch()}
          />
        ) : null}
        {!offline || usage.data ? (
          <AiUsagePanel
            usage={usage.data ?? null}
            error={usage.isError ? 'Check your connection and try again.' : null}
            onRetry={() => void usage.refetch()}
          />
        ) : null}
      </ScrollView>
    </AppScreen>
  );
}
