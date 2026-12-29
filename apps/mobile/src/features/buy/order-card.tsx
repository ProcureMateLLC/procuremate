import type { MobileOrder } from '@procuremate/shared-types';
import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { ProductImage } from '../../components/ui/product-image';
import { StatusPill } from '../../components/ui/status-pill';
import { useAppTheme } from '../../theme/use-app-theme';
import { formatQuantity, orderStatusPresentation } from './presentation';

export function OrderCard({
  mutationsEnabled,
  onMarkPurchased,
  order,
}: Readonly<{
  mutationsEnabled: boolean;
  onMarkPurchased: (order: MobileOrder) => void;
  order: MobileOrder;
}>) {
  const theme = useAppTheme();
  const status = orderStatusPresentation(order.status);
  return (
    <View
      style={{
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        paddingVertical: theme.spacing.lg,
      }}
    >
      <View style={{ gap: theme.spacing.md }}>
        <View style={styles.topRow}>
          <ProductImage name={order.productName} sourceUrl={null} size={56} />
          <View style={styles.copy}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {order.productName}
            </Text>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {order.vendorName ?? 'Vendor unavailable'}
            </Text>
          </View>
        </View>
        <StatusPill kind={status.kind} label={status.label} />
        <Text style={[theme.typography.body, { color: theme.colors.text }]}>
          {order.expectedQuantity === null
            ? 'Expected quantity unavailable'
            : `${formatQuantity(order.expectedQuantity)} expected`}
          {order.receivedQuantity === null
            ? ''
            : ` · ${formatQuantity(order.receivedQuantity)} received`}
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {`Updated ${formatOrderDate(order.updatedAt)}`}
        </Text>
        {mutationsEnabled && order.allowedActions.includes('mark-purchased') ? (
          <Button
            label={`Mark ${order.productName} purchased`}
            onPress={() => onMarkPurchased(order)}
          />
        ) : null}
      </View>
    </View>
  );
}

function formatOrderDate(value: string): string {
  return new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(value));
}

const styles = StyleSheet.create({
  copy: { flex: 1, gap: 2 },
  topRow: { alignItems: 'flex-start', flexDirection: 'row', gap: 8 },
});
