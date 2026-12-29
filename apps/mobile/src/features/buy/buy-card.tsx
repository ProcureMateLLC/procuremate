import type { MobileBuyAction } from '@procuremate/shared-types';
import { StyleSheet, Text, View } from 'react-native';

import { ProductImage } from '../../components/ui/product-image';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { StatusPill } from '../../components/ui/status-pill';
import { useAppTheme } from '../../theme/use-app-theme';
import { formatMoney, formatQuantity } from './presentation';

type BuyCardProps = Readonly<{
  buy: MobileBuyAction;
  mutationsEnabled: boolean;
  onApprove: (buy: MobileBuyAction) => void;
  onDismiss: (buy: MobileBuyAction) => void;
  onItemPress: (itemId: string) => void;
  onOpenOffer: (url: string) => Promise<void>;
}>;

export function BuyCard({
  buy,
  mutationsEnabled,
  onApprove,
  onDismiss,
  onItemPress,
  onOpenOffer,
}: BuyCardProps) {
  const theme = useAppTheme();
  const sourceUrl = buy.offer?.sourceUrl ?? null;
  const urgencyKind =
    buy.urgency === 'critical' ? 'critical' : buy.urgency === 'high' ? 'low' : 'buy';

  return (
    <Card>
      <View style={{ gap: theme.spacing.md }}>
        <View style={styles.topRow}>
          <ProductImage name={buy.productName} sourceUrl={sourceUrl} />
          <View style={styles.copy}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {buy.productName}
            </Text>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {buy.buildingName ?? 'Building unavailable'}
            </Text>
          </View>
          <StatusPill kind={urgencyKind} label={urgencyLabel(buy.urgency)} />
        </View>

        <View style={styles.quantities}>
          <View style={styles.quantity}>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>Buy</Text>
            <Text style={[theme.typography.title, { color: theme.colors.text }]}>
              {formatQuantity(buy.buyQuantity)}
            </Text>
          </View>
          <View style={styles.quantity}>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              On hand
            </Text>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {formatQuantity(buy.onHand)} / {formatQuantity(buy.par)} target level
            </Text>
          </View>
        </View>

        {buy.offer === null ? (
          <View style={{ gap: theme.spacing.sm }}>
            <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
              No verified vendor offer is available yet.
            </Text>
            <Button
              accessibilityLabel={`Review item details for ${buy.productName}`}
              label="Item details"
              onPress={() => onItemPress(buy.inventoryItemId)}
              variant="secondary"
            />
          </View>
        ) : (
          <View style={{ gap: theme.spacing.sm }}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {buy.offer.vendorName}
            </Text>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {`${formatMoney(buy.offer.unitPrice)} each · ${formatMoney(buy.offer.landedCost)} landed`}
            </Text>
            {buy.offer.estimatedAnnualSavings === null ? null : (
              <Text style={[theme.typography.caption, { color: theme.colors.healthy }]}>
                {`${formatMoney(buy.offer.estimatedAnnualSavings)} estimated annual savings`}
              </Text>
            )}
            {sourceUrl === null ? (
              <View style={{ gap: theme.spacing.sm }}>
                <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                  This offer does not have a verified vendor link.
                </Text>
                <Button
                  accessibilityLabel={`Review item details for ${buy.productName}`}
                  label="Item details"
                  onPress={() => onItemPress(buy.inventoryItemId)}
                  variant="secondary"
                />
              </View>
            ) : (
              <Button
                accessibilityLabel={`Open verified offer for ${buy.productName}`}
                label="View offer"
                onPress={() => onOpenOffer(sourceUrl)}
                variant="secondary"
              />
            )}
          </View>
        )}

        {!mutationsEnabled || buy.allowedActions.length === 0 ? null : (
          <View style={styles.actions}>
            {buy.allowedActions.includes('dismiss') ? (
              <View style={styles.action}>
                <Button
                  accessibilityLabel={`Dismiss recommendation for ${buy.productName}`}
                  label="Dismiss"
                  onPress={() => onDismiss(buy)}
                  variant="quiet"
                />
              </View>
            ) : null}
            {buy.allowedActions.includes('approve') ? (
              <View style={styles.actionWide}>
                <Button
                  accessibilityLabel={`Approve recommendation for ${buy.productName}`}
                  label="Approve"
                  onPress={() => onApprove(buy)}
                />
              </View>
            ) : null}
          </View>
        )}
      </View>
    </Card>
  );
}

function urgencyLabel(urgency: MobileBuyAction['urgency']): string {
  if (urgency === 'critical') return 'Critical';
  if (urgency === 'high') return 'High priority';
  if (urgency === 'medium') return 'Medium priority';
  return 'Low priority';
}

const styles = StyleSheet.create({
  action: { flex: 1 },
  actions: { flexDirection: 'row', gap: 8 },
  actionWide: { flex: 2 },
  copy: { flex: 1, gap: 2 },
  quantities: { flexDirection: 'row', gap: 16 },
  quantity: { flex: 1, gap: 2 },
  topRow: { alignItems: 'flex-start', flexDirection: 'row', gap: 8 },
});
