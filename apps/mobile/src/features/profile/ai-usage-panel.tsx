import { formatArgusTokens } from '@procuremate/shared-types';
import { StyleSheet, Text, View } from 'react-native';

import { Card } from '../../components/ui/card';
import { StatePanel } from '../../components/ui/state-panel';
import { aiUsagePercent, aiUsageResetAt, type AiUsage } from '../../lib/api/ai-usage';
import { useAppTheme } from '../../theme/use-app-theme';

export function AiUsagePanel({
  usage,
  error = null,
  onRetry,
}: Readonly<{ usage: AiUsage | null; error?: string | null; onRetry?: () => void }>) {
  if (usage !== null) return <UsageCard usage={usage} />;
  if (error !== null)
    return (
      <StatePanel
        actionLabel={onRetry === undefined ? undefined : 'Try again'}
        announce
        description={error}
        onAction={onRetry}
        title="AI usage could not load"
        tone="error"
      />
    );
  return (
    <StatePanel
      description="Checking this workspace's current usage and monthly cap."
      title="Loading AI usage"
    />
  );
}

function UsageCard({ usage }: Readonly<{ usage: AiUsage }>) {
  const theme = useAppTheme();
  const percent = aiUsagePercent(usage);
  return (
    <Card>
      <View style={styles.group}>
        <View style={styles.row}>
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>AI usage</Text>
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
            {percent}%
          </Text>
        </View>
        <View
          accessibilityLabel={`${percent}% of monthly AI usage used`}
          style={[
            styles.track,
            { backgroundColor: theme.colors.surfaceMuted, borderRadius: theme.radii.pill },
          ]}
        >
          <View
            style={{
              backgroundColor: theme.colors.aqua,
              borderRadius: theme.radii.pill,
              height: 8,
              width: `${percent}%`,
            }}
          />
        </View>
        <Text style={[theme.typography.body, { color: theme.colors.text }]}>
          {formatArgusTokens(usage.included_used_micros)} of{' '}
          {formatArgusTokens(usage.included_micros)} monthly Argus tokens used
        </Text>
        {usage.blocked ? (
          <Text style={[theme.typography.caption, { color: theme.colors.criticalText }]}>
            AI features are paused until credit is added or the month resets.
          </Text>
        ) : null}
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          Resets{' '}
          {aiUsageResetAt(usage.period_start).toLocaleDateString(undefined, {
            month: 'long',
            day: 'numeric',
            timeZone: 'UTC',
          })}
        </Text>
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  group: { gap: 12 },
  row: { alignItems: 'center', flexDirection: 'row', gap: 12, justifyContent: 'space-between' },
  track: { height: 8, overflow: 'hidden', width: '100%' },
});
