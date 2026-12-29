import type { MobileReceivingDelivery, MobileReceivingStockItem } from '@procuremate/shared-types';
import { useQuery } from '@tanstack/react-query';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { ProductImage } from '../../components/ui/product-image';
import { Icon } from '../../components/ui/icon';
import { StatePanel } from '../../components/ui/state-panel';
import { StatusPill } from '../../components/ui/status-pill';
import { isApiProblem } from '../../lib/api/envelope';
import { loadReceiving } from '../../lib/api/receiving';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { DeliveryExceptionsList } from './delivery-exceptions-list';
import { expectedQuantityLabel, stockQuantityLabel } from './presentation';

export function ReceivingScreen({
  bootstrap,
  online = true,
  onBack,
  onDeliveryPress,
  onStockPress,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  online?: boolean;
  onBack: () => void;
  onDeliveryPress: (id: string) => void;
  onStockPress: (id: string) => void;
}>) {
  const theme = useAppTheme();
  const query = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'receiving',
    ),
    queryFn: ({ signal }) => loadReceiving({ signal }),
  });
  const retry = () => void query.refetch();

  if (query.data === undefined) {
    if (query.isPending) return <Loading onBack={onBack} />;
    return <Failure error={query.error} onBack={onBack} onRetry={retry} />;
  }

  const { deliveries, receivingRoom, receivingStock } = query.data;
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.xl, padding: theme.spacing.xl }}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.heading}>
          <ScreenHeader title="Receiving" onBack={onBack} />
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {deliveries.length} awaiting check-in · {receivingStock.length} in Receiving
          </Text>
        </View>

        {query.isError ? (
          <StatePanel
            actionLabel="Try again"
            description={
              problemMessage(query.error) ?? 'Showing the last Receiving update available.'
            }
            onAction={retry}
            title={isOffline(query.error) ? "You're offline" : 'Receiving may be out of date'}
            tone={isOffline(query.error) ? 'offline' : 'empty'}
          />
        ) : null}

        <Section title="Awaiting check-in">
          {deliveries.length === 0 ? (
            <StatePanel
              description="New expected deliveries will appear here when an approved order is ready to receive."
              title="No deliveries waiting"
            />
          ) : (
            deliveries.map((delivery) => (
              <DeliveryCard delivery={delivery} key={delivery.id} onPress={onDeliveryPress} />
            ))
          )}
        </Section>

        <DeliveryExceptionsList bootstrap={bootstrap} online={online} />

        <Section title="In the Receiving room">
          {receivingRoom === null ? (
            <StatePanel
              description="Receiving staging is not available for this workspace. Ask an administrator to review workspace setup."
              title="Receiving room unavailable"
            />
          ) : receivingStock.length === 0 ? (
            <StatePanel
              description="Nothing is waiting to be placed. Your Receiving room is clear."
              title="Everything is put away"
            />
          ) : (
            receivingStock.map((stock) => (
              <StockCard key={stock.id} onPress={onStockPress} stock={stock} />
            ))
          )}
        </Section>
      </ScrollView>
    </AppScreen>
  );
}

function DeliveryCard({
  delivery,
  onPress,
}: Readonly<{ delivery: MobileReceivingDelivery; onPress: (id: string) => void }>) {
  const theme = useAppTheme();
  const quantity = expectedQuantityLabel(delivery.expectedQuantity);
  return (
    <Pressable
      accessibilityRole="button"
      style={({ pressed }) => ({
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        paddingVertical: theme.spacing.lg,
        flexDirection: 'row',
        alignItems: 'center',
        gap: theme.spacing.md,
        opacity: pressed ? 0.8 : 1,
      })}
      accessibilityLabel={`${delivery.productName}. ${quantity}. Awaiting check-in.`}
      onPress={() => onPress(delivery.id)}
    >
      <ProductImage name={delivery.productName} sourceUrl={null} size={64} />
      <View style={{ flex: 1, gap: theme.spacing.sm }}>
        <View style={styles.cardTop}>
          <Text
            style={[theme.typography.bodyStrong, styles.cardTitle, { color: theme.colors.text }]}
          >
            {delivery.productName}
          </Text>
          <StatusPill kind="review" label="Awaiting" />
        </View>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {quantity}
        </Text>
        {delivery.category === null ? null : (
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {delivery.category}
          </Text>
        )}
      </View>
      <Icon name="chevron" color={theme.colors.textMuted} size={18} />
    </Pressable>
  );
}

function StockCard({
  onPress,
  stock,
}: Readonly<{ onPress: (id: string) => void; stock: MobileReceivingStockItem }>) {
  const theme = useAppTheme();
  const quantity = stockQuantityLabel(stock.quantityOnHand);
  return (
    <Pressable
      accessibilityRole="button"
      style={({ pressed }) => ({
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        paddingVertical: theme.spacing.lg,
        flexDirection: 'row',
        alignItems: 'center',
        gap: theme.spacing.md,
        opacity: pressed ? 0.8 : 1,
      })}
      accessibilityLabel={`${stock.productName}. ${quantity}. ${stock.canPlace ? 'Ready to place.' : 'Needs product match.'}`}
      onPress={() => onPress(stock.id)}
    >
      <ProductImage name={stock.productName} sourceUrl={null} size={64} />
      <View style={{ flex: 1, gap: theme.spacing.sm }}>
        <View style={styles.cardTop}>
          <Text
            style={[theme.typography.bodyStrong, styles.cardTitle, { color: theme.colors.text }]}
          >
            {stock.productName}
          </Text>
          <StatusPill
            kind={stock.canPlace ? 'neutral' : 'review'}
            label={stock.canPlace ? 'Tracked' : 'Needs match'}
          />
        </View>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {quantity}
        </Text>
      </View>
      <Icon name="chevron" color={theme.colors.textMuted} size={18} />
    </Pressable>
  );
}

function Section({ children, title }: Readonly<{ children: React.ReactNode; title: string }>) {
  const theme = useAppTheme();
  return (
    <View style={styles.section}>
      <Text style={[theme.typography.title, { color: theme.colors.text }]}>{title}</Text>
      {children}
    </View>
  );
}

function Loading({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.loading, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <View
          accessibilityLabel="Loading Receiving"
          accessibilityRole="progressbar"
          style={{ gap: theme.spacing.lg }}
        >
          <Text style={[theme.typography.title, { color: theme.colors.text }]}>Receiving</Text>
          {[0, 1, 2].map((index) => (
            <View
              key={index}
              style={[
                styles.skeleton,
                { backgroundColor: theme.colors.surfaceMuted, borderRadius: theme.radii.lg },
              ]}
            />
          ))}
        </View>
      </View>
    </AppScreen>
  );
}

function Failure({
  error,
  onBack,
  onRetry,
}: Readonly<{ error: unknown; onBack: () => void; onRetry: () => void }>) {
  const theme = useAppTheme();
  const offline = isOffline(error);
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <StatePanel
          actionLabel="Try again"
          description={
            offline
              ? 'Connect to the internet to load current Receiving work.'
              : (problemMessage(error) ?? 'ProcureMate could not load Receiving.')
          }
          onAction={onRetry}
          title={offline ? "You're offline" : 'Receiving could not load'}
          tone={offline ? 'offline' : 'error'}
        />
      </View>
    </AppScreen>
  );
}

function isOffline(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'offline';
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

const styles = StyleSheet.create({
  cardTitle: { flex: 1 },
  cardTop: { alignItems: 'flex-start', gap: 8 },
  centered: { flex: 1, justifyContent: 'center' },
  heading: { gap: 4 },
  loading: { flex: 1 },
  section: { gap: 12 },
  skeleton: { height: 108 },
});
