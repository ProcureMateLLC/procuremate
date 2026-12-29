import type { MobileInventoryItem } from '@procuremate/shared-types';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { ProductImage } from '../../components/ui/product-image';
import { Icon } from '../../components/ui/icon';
import { StatusPill } from '../../components/ui/status-pill';
import { useAppTheme } from '../../theme/use-app-theme';
import { formatInventoryQuantity, inventoryStatusPresentation } from './presentation';

type InventoryRowProps = Readonly<{
  item: MobileInventoryItem;
  onPress: (itemId: string) => void;
}>;

export function InventoryRow({ item, onPress }: InventoryRowProps) {
  const theme = useAppTheme();
  const status = inventoryStatusPresentation(item);
  const location = [item.room?.name, item.building?.name].filter(Boolean).join(' · ');
  const label = [item.displayName, status.label, location].filter(Boolean).join(', ');

  return (
    <Pressable
      accessibilityHint="Opens this item's current inventory details"
      accessibilityLabel={label}
      accessibilityRole="button"
      onPress={() => onPress(item.id)}
      style={({ pressed }) => [
        styles.row,
        {
          borderBottomColor: theme.colors.border,
          minHeight: theme.sizing.minimumTouchTarget,
          opacity: pressed ? 0.82 : 1,
          paddingVertical: theme.spacing.md,
        },
      ]}
    >
      <ProductImage name={item.displayName} sourceUrl={null} size={64} />
      <View style={styles.copy}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {item.displayName}
        </Text>
        {location === '' ? null : (
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {location}
          </Text>
        )}
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {`${formatInventoryQuantity(item.quantityOnHand, item.unit)} on hand${item.par === null ? '' : ` · target level ${formatInventoryQuantity(item.par, item.unit)}`}`}
        </Text>
        <View style={styles.badges}>
          <StatusPill kind={status.kind} label={status.label} />
          {item.pendingReviewCount > 0 ? (
            <StatusPill
              kind="review"
              label={`${item.pendingReviewCount} pending review${item.pendingReviewCount === 1 ? '' : 's'}`}
            />
          ) : null}
          {item.conflictOpenId === null ? null : (
            <StatusPill kind="critical" label="Open conflict" />
          )}
        </View>
      </View>
      <Icon name="chevron" size={16} color={theme.colors.textMuted} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  badges: {
    alignItems: 'flex-start',
    marginTop: 5,
    gap: 6,
  },
  copy: {
    flex: 1,
    gap: 3,
  },
  row: {
    alignItems: 'center',
    borderBottomWidth: 1,
    flexDirection: 'row',
    gap: 12,
  },
});
