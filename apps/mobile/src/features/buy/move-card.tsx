import type { MobileMoveAction } from '@procuremate/shared-types';
import { StyleSheet, Text, View } from 'react-native';

import { ProductImage } from '../../components/ui/product-image';
import { Icon } from '../../components/ui/icon';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { useAppTheme } from '../../theme/use-app-theme';
import { formatQuantity } from './presentation';

export function MoveCard({
  canMove,
  move,
  onMove,
}: Readonly<{ canMove: boolean; move: MobileMoveAction; onMove: () => void }>) {
  const theme = useAppTheme();
  return (
    <Card>
      <View style={{ gap: theme.spacing.md }}>
        <View style={styles.topRow}>
          <ProductImage name={move.productName} sourceUrl={null} size={56} />
          <View style={styles.copy}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {move.productName}
            </Text>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {move.buildingName ?? 'Building unavailable'}
            </Text>
          </View>
        </View>
        <Text style={[theme.typography.body, { color: theme.colors.text }]}>
          {`Move ${formatQuantity(move.quantity)} from ${move.fromRoomName} to ${move.toRoomName}`}
        </Text>
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: theme.spacing.md,
            backgroundColor: theme.colors.aquaSoft,
            borderRadius: theme.radii.md,
            padding: theme.spacing.lg,
          }}
        >
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>From</Text>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {move.fromRoomName}
            </Text>
          </View>
          <Icon name="chevron" color={theme.colors.move} />
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>To</Text>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {move.toRoomName}
            </Text>
          </View>
        </View>
        {canMove ? (
          <Button
            label={`Move ${formatQuantity(move.quantity)} ${move.productName}`}
            onPress={onMove}
            variant="primary"
          />
        ) : null}
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  copy: { flex: 1, gap: 2 },
  topRow: { alignItems: 'flex-start', flexDirection: 'row', gap: 8 },
});
