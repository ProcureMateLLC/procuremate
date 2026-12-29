import { Text, View } from 'react-native';
import { Card } from '../../components/ui/card';
import { Icon } from '../../components/ui/icon';
import type { Billing } from '../../lib/api/billing';
import { useAppTheme } from '../../theme/use-app-theme';
import { billingPlanLabel, billingStatusLabels } from './billing-presentation';

export function BillingSummary({
  data,
  stale,
  onPress,
}: Readonly<{ data?: Billing; stale: boolean; onPress: () => void }>) {
  const theme = useAppTheme();
  return (
    <Card tone="aqua" accessibilityLabel="Billing & plan" onPress={onPress}>
      <View style={{ gap: 12 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <Icon name="billing" color={theme.colors.text} size={20} />
          <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
            Billing & plan
          </Text>
        </View>
        <Text style={[theme.typography.title, { color: theme.colors.text }]}>
          {data ? billingPlanLabel(data) : 'Plan and payment details'}
        </Text>
        {data && !stale ? (
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
            ${data.monthlyUsd.toLocaleString('en-US')} / month · {billingStatusLabels[data.status]}
          </Text>
        ) : null}
        {data && stale ? (
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            Saved billing — open to refresh
          </Text>
        ) : null}
      </View>
    </Card>
  );
}
