import type { MobileMoveAction } from '@procuremate/shared-types';
import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { ProductImage } from '../../components/ui/product-image';
import { Icon } from '../../components/ui/icon';
import { useAppTheme } from '../../theme/use-app-theme';

export type TransferConfirmationIntent = Readonly<{
  fromRoomName: string;
  productName: string;
  quantity: number;
  toRoomName: string;
}>;

/**
 * The Buy board's Move action carries ids and a building the question never
 * mentions; the confirmation only needs what a person reads back.
 */
export function moveConfirmationIntent(move: MobileMoveAction): TransferConfirmationIntent {
  return {
    fromRoomName: move.fromRoomName,
    productName: move.productName,
    quantity: move.quantity,
    toRoomName: move.toRoomName,
  };
}

export function TransferConfirmation({
  intent,
  onCancel,
  onConfirm,
  pending,
  problem,
}: Readonly<{
  intent: TransferConfirmationIntent;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
  pending: boolean;
  problem: string | null;
}>) {
  const theme = useAppTheme();
  return (
    <Card>
      <View accessibilityViewIsModal style={{ gap: theme.spacing.lg }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.spacing.md }}>
          <ProductImage name={intent.productName} sourceUrl={null} size={80} />
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text, flex: 1 }]}>
            {intent.productName}
          </Text>
        </View>
        <View style={{ gap: theme.spacing.sm }}>
          <Text
            accessibilityRole="header"
            style={[theme.typography.title, { color: theme.colors.text }]}
          >
            {`Move ${intent.quantity} ${intent.productName} from ${intent.fromRoomName} to ${intent.toRoomName}?`}
          </Text>
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            Counts change only after ProcureMate confirms the transfer.
          </Text>
        </View>
        <View
          accessibilityLabel={`${intent.fromRoomName}: minus ${intent.quantity}. ${intent.toRoomName}: plus ${intent.quantity}.`}
          accessible
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: theme.spacing.md,
            borderRadius: theme.radii.lg,
            backgroundColor: theme.colors.surfaceMuted,
            padding: theme.spacing.lg,
          }}
        >
          <View style={{ flex: 1, gap: theme.spacing.sm }}>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>From</Text>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {intent.fromRoomName}
            </Text>
            <Text
              style={[theme.typography.title, { color: theme.colors.move }]}
            >{`−${intent.quantity}`}</Text>
          </View>
          <Icon name="chevron" color={theme.colors.move} size={24} />
          <View style={{ flex: 1, gap: theme.spacing.sm }}>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>To</Text>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {intent.toRoomName}
            </Text>
            <Text
              style={[theme.typography.title, { color: theme.colors.move }]}
            >{`+${intent.quantity}`}</Text>
          </View>
        </View>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          Confirm once the stock is in its new room.
        </Text>
        {problem === null ? null : (
          <Text
            accessibilityLiveRegion="polite"
            accessibilityRole="alert"
            style={[theme.typography.body, { color: theme.colors.critical }]}
          >
            {problem}
          </Text>
        )}
        <View style={styles.actions}>
          <View style={styles.action}>
            <Button disabled={pending} label="Cancel" onPress={onCancel} variant="quiet" />
          </View>
          <View style={styles.actionWide}>
            <Button
              label={`Move ${intent.quantity}`}
              loading={pending}
              loadingLabel={`Moving ${intent.quantity}`}
              onPress={onConfirm}
            />
          </View>
        </View>
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  action: { flex: 1 },
  actions: { flexDirection: 'row', gap: 8 },
  actionWide: { flex: 2 },
});
