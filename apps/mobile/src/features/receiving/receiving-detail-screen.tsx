import type {
  MobileReceivingCheckInResult,
  MobileReceivingDelivery,
  MobileReceivingDetail,
} from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { ProductImage } from '../../components/ui/product-image';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import { StatusPill } from '../../components/ui/status-pill';
import { isApiProblem } from '../../lib/api/envelope';
import { parseQuantityInput } from '../../lib/forms/quantity';
import { checkInDelivery, loadReceivingDetail } from '../../lib/api/receiving';
import { transferInventory } from '../../lib/api/transfer';
import { parseRouteUuid } from '../../lib/navigation/route-id';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import {
  TransferConfirmation,
  type TransferConfirmationIntent,
} from '../transfer/transfer-confirmation';
import { DeliveryExceptionForm } from './delivery-exception-form';
import { expectedQuantityLabel, stockQuantityLabel } from './presentation';

export function ReceivingDetailScreen({
  bootstrap,
  mutationsEnabled,
  onBack,
  onCheckIn = checkInDelivery,
  onTransfer = transferInventory,
  receivingId,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  mutationsEnabled: boolean;
  onBack: () => void;
  onCheckIn?: typeof checkInDelivery;
  onTransfer?: typeof transferInventory;
  receivingId: string | string[] | undefined;
}>) {
  const parsed = parseRouteUuid(receivingId);
  if (parsed === null) return <Invalid onBack={onBack} />;
  return (
    <Valid
      bootstrap={bootstrap}
      mutationsEnabled={mutationsEnabled}
      onBack={onBack}
      onCheckIn={onCheckIn}
      onTransfer={onTransfer}
      receivingId={parsed}
    />
  );
}

function Valid({
  bootstrap,
  mutationsEnabled,
  onBack,
  onCheckIn,
  onTransfer,
  receivingId,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  mutationsEnabled: boolean;
  onBack: () => void;
  onCheckIn: typeof checkInDelivery;
  onTransfer: typeof transferInventory;
  receivingId: string;
}>) {
  const query = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'receiving-detail',
      receivingId,
    ),
    queryFn: ({ signal }) => loadReceivingDetail(receivingId, { signal }),
  });
  const retry = () => void query.refetch();
  const mutationsAvailable = mutationsEnabled && !isOffline(query.error);

  if (query.data === undefined) {
    if (query.isPending) return <Loading onBack={onBack} />;
    return <Failure error={query.error} onBack={onBack} onRetry={retry} />;
  }

  return (
    <Detail
      bootstrap={bootstrap}
      detail={query.data}
      error={query.isError ? query.error : null}
      mutationsEnabled={mutationsAvailable}
      onBack={onBack}
      onCheckIn={onCheckIn}
      onRetry={retry}
      onTransfer={onTransfer}
    />
  );
}

function Detail({
  bootstrap,
  detail,
  error,
  mutationsEnabled,
  onBack,
  onCheckIn,
  onRetry,
  onTransfer,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  detail: MobileReceivingDetail;
  error: unknown;
  mutationsEnabled: boolean;
  onBack: () => void;
  onCheckIn: typeof checkInDelivery;
  onRetry: () => void;
  onTransfer: typeof transferInventory;
}>) {
  const theme = useAppTheme();
  const productName =
    detail.kind === 'delivery' ? detail.delivery.productName : detail.stock.productName;
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.lg, padding: theme.spacing.xl }}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.heading}>
          <ScreenHeader title="Receiving detail" onBack={onBack} />
          <View style={styles.titleRow}>
            <ProductImage name={productName} sourceUrl={null} size={64} />
            <Text
              accessibilityRole="header"
              style={[theme.typography.bodyStrong, styles.title, { color: theme.colors.text }]}
            >
              {productName}
            </Text>
            <StatusPill
              kind={detail.kind === 'delivery' || !detail.stock.canPlace ? 'review' : 'neutral'}
              label={
                detail.kind === 'delivery'
                  ? 'Awaiting'
                  : detail.stock.canPlace
                    ? 'Tracked'
                    : 'Needs match'
              }
            />
          </View>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {detail.kind === 'delivery' ? 'Expected delivery' : 'Receiving-room stock'}
          </Text>
        </View>

        {!mutationsEnabled && detail.kind === 'stock' ? (
          <StatePanel
            actionLabel={error !== null ? 'Try again' : undefined}
            description="Showing saved Receiving details. Reconnect before moving stock."
            onAction={error !== null ? onRetry : undefined}
            title="Connect to continue"
            tone="offline"
          />
        ) : error !== null ? (
          <StatePanel
            actionLabel="Try again"
            description={problemMessage(error) ?? 'Showing the last Receiving detail available.'}
            onAction={onRetry}
            title="Receiving detail may be out of date"
            tone="empty"
          />
        ) : null}

        {detail.kind === 'delivery' ? (
          <DeliveryDetail
            atomicReceiving={bootstrap.capabilities.atomic_receiving}
            bootstrap={bootstrap}
            detail={detail}
            mutationsEnabled={mutationsEnabled}
            onBack={onBack}
            onCheckIn={onCheckIn}
          />
        ) : (
          <StockDetail
            bootstrap={bootstrap}
            detail={detail}
            mutationsEnabled={mutationsEnabled}
            onTransfer={onTransfer}
          />
        )}
      </ScrollView>
    </AppScreen>
  );
}

function DeliveryDetail({
  atomicReceiving,
  bootstrap,
  detail,
  mutationsEnabled,
  onBack,
  onCheckIn,
}: Readonly<{
  atomicReceiving: boolean;
  bootstrap: ReadyMobileBootstrap;
  detail: Extract<MobileReceivingDetail, { kind: 'delivery' }>;
  mutationsEnabled: boolean;
  onBack: () => void;
  onCheckIn: typeof checkInDelivery;
}>) {
  const theme = useAppTheme();
  const delivery = detail.delivery;
  return (
    <>
      <View
        style={[
          styles.hero,
          {
            backgroundColor: theme.colors.aquaSoft,
            borderRadius: theme.radii.lg,
            padding: theme.spacing.xl,
          },
        ]}
      >
        <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
          Expected quantity
        </Text>
        <Text style={[theme.typography.display, { color: theme.colors.text }]}>
          {delivery.expectedQuantity ?? '—'}
        </Text>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          Awaiting check-in
        </Text>
      </View>
      <Card>
        <View style={styles.details}>
          <Line label="Quantity" value={expectedQuantityLabel(delivery.expectedQuantity)} />
          <Line label="Category" value={delivery.category ?? 'Not categorized'} />
        </View>
      </Card>
      {atomicReceiving && mutationsEnabled ? (
        <DeliveryCheckIn
          bootstrap={bootstrap}
          delivery={delivery}
          onCheckIn={onCheckIn}
          onDone={onBack}
        />
      ) : (
        <StatePanel
          description={
            mutationsEnabled
              ? 'Safe check-in is not enabled in this app version. Inventory has not changed.'
              : 'You do not have permission to check deliveries in.'
          }
          title="Check-in is unavailable"
        />
      )}
    </>
  );
}

/**
 * Record what actually arrived.
 *
 * The expected quantity is a starting point, not the answer — short and over
 * deliveries are the normal case, so the number is editable and what the person
 * types is what gets stocked. Everything lands in Receiving to be placed after.
 */
function DeliveryCheckIn({
  bootstrap,
  delivery,
  onCheckIn,
  onDone,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  delivery: MobileReceivingDelivery;
  onCheckIn: typeof checkInDelivery;
  onDone: () => void;
}>) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const [reportProblem, setReportProblem] = useState(false);
  const [draft, setDraft] = useState(
    delivery.expectedQuantity === null ? '' : String(delivery.expectedQuantity),
  );
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [result, setResult] = useState<MobileReceivingCheckInResult | null>(null);
  // Stable for the life of this screen, so a retry after a lost response is the
  // SAME check-in rather than a second one.
  const requestKey = useRef(createCheckInKey());
  const inFlight = useRef(false);

  const parsed = parseQuantityInput(draft);
  if (reportProblem)
    return (
      <DeliveryExceptionForm
        delivery={delivery}
        onCancel={() => setReportProblem(false)}
        onSaved={async () => {
          await Promise.all(
            mobileInvalidationPlan(
              { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
              'receiving',
            ).map((queryKey) => queryClient.invalidateQueries({ queryKey })),
          );
          onDone();
        }}
      />
    );

  if (result !== null) {
    return (
      <Card>
        <StatePanel
          description={`${result.lines_applied} line${result.lines_applied === 1 ? '' : 's'} stocked into Receiving. Place it into a room next.`}
          title="Delivery checked in"
          tone="success"
        />
        <Button label="Back to Receiving" onPress={onDone} variant="primary" />
      </Card>
    );
  }

  const submit = async () => {
    if (!parsed.ok || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setProblem(null);
    try {
      const receipt = await onCheckIn({
        lines: [
          {
            mode: 'existing',
            recommendation_id: delivery.id,
            inventory_item_id: delivery.inventoryItemId,
            quantity: parsed.value,
          },
        ],
        requestKey: requestKey.current,
      });
      setResult(receipt);
      // The delivery is now Receiving stock; everything that counted it as
      // inbound is stale.
      //
      // The identity is written out rather than aliased to a local `scope`: the
      // product-query contract requires that alias to be unique per file, and
      // this file already has one in StockDetail. A second would silently
      // invalidate the checks on BOTH.
      await Promise.all(
        mobileInvalidationPlan(
          { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
          'receiving',
        ).map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
    } catch (caught) {
      setProblem(checkInProblemCopy(caught));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  return (
    <Card>
      <Text style={[theme.typography.title, { color: theme.colors.text }]}>Check this in</Text>
      <Button
        label="Report a delivery problem"
        onPress={() => setReportProblem(true)}
        disabled={pending}
        variant="secondary"
      />
      {problem !== null ? (
        <StatePanel announce description={problem} title="Check-in did not finish" tone="error" />
      ) : null}
      <Input
        accessibilityLabel={`Quantity received for ${delivery.productName}`}
        error={draft === '' || parsed.ok ? undefined : parsed.reason}
        hint="Enter what actually arrived, even if it differs from the order."
        keyboardType="number-pad"
        label="Quantity received"
        onChangeText={setDraft}
        value={draft}
      />
      <Button
        disabled={!parsed.ok || pending}
        label={pending ? 'Checking in…' : 'Check in'}
        onPress={() => void submit()}
        variant="primary"
      />
    </Card>
  );
}

function checkInProblemCopy(error: unknown): string {
  if (isApiProblem(error) && error.kind === 'conflict') {
    return 'This check-in did not finish earlier. Open Receiving to see what arrived before trying again.';
  }
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return 'Something went wrong. Try again.';
}

function createCheckInKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `checkin-${globalThis.crypto.randomUUID()}`;
  }
  return `checkin-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function StockDetail({
  bootstrap,
  detail,
  mutationsEnabled,
  onTransfer,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  detail: Extract<MobileReceivingDetail, { kind: 'stock' }>;
  mutationsEnabled: boolean;
  onTransfer: typeof transferInventory;
}>) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const [intent, setIntent] = useState<ReceivingMoveIntent | null>(null);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<ReceivingMoveNotice | null>(null);
  const moveInFlight = useRef(false);
  const stock = detail.stock;
  const canMove =
    mutationsEnabled &&
    bootstrap.capabilities.internal_transfer &&
    stock.canPlace &&
    stock.quantityOnHand > 0 &&
    detail.receivingRoom !== null;
  const canMoveRef = useRef(canMove);

  useLayoutEffect(() => {
    canMoveRef.current = canMove;
  }, [canMove]);

  useEffect(() => {
    if (!canMove && !moveInFlight.current) {
      setIntent(null);
      setProblem(null);
    }
  }, [canMove]);
  const blockedCopy = placementBlockedCopy({
    canPlace: stock.canPlace,
    hasReceivingRoom: detail.receivingRoom !== null,
    internalTransfer: bootstrap.capabilities.internal_transfer,
    quantity: stock.quantityOnHand,
  });
  const beginMove = (destination: MobileReceivingDestination) => {
    if (!canMoveRef.current) return;
    setProblem(null);
    setNotice(null);
    setIntent({ destination, requestKey: createTransferKey() });
  };
  const confirmMove = async () => {
    if (
      !canMoveRef.current ||
      intent === null ||
      detail.receivingRoom === null ||
      moveInFlight.current
    )
      return;
    moveInFlight.current = true;
    setPending(true);
    setProblem(null);
    const { destination, requestKey } = intent;
    try {
      await onTransfer(
        {
          fromItemId: stock.id,
          quantity: stock.quantityOnHand,
          toRoomId: destination.id,
        },
        requestKey,
      );
      setIntent(null);
      setNotice({
        message: `${stock.quantityOnHand} ${stock.productName} moved from ${detail.receivingRoom.name} to ${destination.roomName}.`,
        title: 'Stock moved',
        tone: 'success',
      });
      await Promise.all(
        mobileInvalidationPlan(scope, 'transfer').map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      );
    } catch (error) {
      const message = problemMessage(error) ?? 'The stock could not be moved.';
      if (isRetryableTransferProblem(error)) {
        setProblem(message);
      } else {
        setIntent(null);
        setNotice({ message, title: 'Stock was not moved', tone: 'error' });
        await Promise.all(
          mobileInvalidationPlan(scope, 'transfer').map((queryKey) =>
            queryClient.invalidateQueries({ queryKey }),
          ),
        );
      }
    } finally {
      moveInFlight.current = false;
      setPending(false);
    }
  };
  return (
    <>
      <View
        style={[
          styles.hero,
          {
            backgroundColor: theme.colors.aquaSoft,
            borderRadius: theme.radii.lg,
            padding: theme.spacing.xl,
          },
        ]}
      >
        <Text style={[theme.typography.caption, { color: theme.colors.text }]}>In Receiving</Text>
        <Text style={[theme.typography.display, { color: theme.colors.text }]}>
          {stock.quantityOnHand}
        </Text>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {detail.receivingRoom?.name ?? 'Receiving room unavailable'}
        </Text>
      </View>
      <Card>
        <View style={styles.details}>
          <Line label="Quantity" value={stockQuantityLabel(stock.quantityOnHand)} />
          <Line label="Category" value={stock.category ?? 'Not categorized'} />
          <Line label="Product match" value={stock.canPlace ? 'Tracked item' : 'Needs matching'} />
        </View>
      </Card>
      {notice === null ? null : (
        <StatePanel announce description={notice.message} title={notice.title} tone={notice.tone} />
      )}
      {canMove && intent !== null && detail.receivingRoom !== null ? (
        <TransferConfirmation
          intent={receivingConfirmationIntent(
            stock.productName,
            stock.quantityOnHand,
            detail.receivingRoom.name,
            intent.destination.roomName,
          )}
          onCancel={() => {
            if (!moveInFlight.current) {
              setProblem(null);
              setIntent(null);
            }
          }}
          onConfirm={confirmMove}
          pending={pending}
          problem={problem}
        />
      ) : (
        <>
          <View style={styles.section}>
            <Text
              style={[theme.typography.caption, styles.eyebrow, { color: theme.colors.textMuted }]}
            >
              Available destinations
            </Text>
            {detail.destinations.length === 0 ? (
              <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                No destination rooms are available.
              </Text>
            ) : (
              detail.destinations.map((destination) => (
                <Card key={destination.id}>
                  <View style={styles.destination}>
                    <View style={styles.destinationCopy}>
                      <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                        {destination.roomName}
                      </Text>
                      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                        {destination.buildingName}
                      </Text>
                    </View>
                    {canMove ? (
                      <Button
                        label={`Move all ${stock.quantityOnHand} ${stock.productName} to ${destination.roomName}`}
                        onPress={() => beginMove(destination)}
                        variant="secondary"
                      />
                    ) : null}
                  </View>
                </Card>
              ))
            )}
          </View>
          {!mutationsEnabled || (canMove && detail.destinations.length > 0) ? null : (
            <StatePanel description={blockedCopy} title="Placement is unavailable" />
          )}
        </>
      )}
    </>
  );
}

type MobileReceivingDestination = Extract<
  MobileReceivingDetail,
  { kind: 'stock' }
>['destinations'][number];
type ReceivingMoveIntent = Readonly<{
  destination: MobileReceivingDestination;
  requestKey: string;
}>;
type ReceivingMoveNotice = Readonly<{
  message: string;
  title: string;
  tone: 'error' | 'success';
}>;

function receivingConfirmationIntent(
  productName: string,
  quantity: number,
  fromRoomName: string,
  toRoomName: string,
): TransferConfirmationIntent {
  return { fromRoomName, productName, quantity, toRoomName };
}

function placementBlockedCopy({
  canPlace,
  hasReceivingRoom,
  internalTransfer,
  quantity,
}: Readonly<{
  canPlace: boolean;
  hasReceivingRoom: boolean;
  internalTransfer: boolean;
  quantity: number;
}>): string {
  if (!canPlace) return 'Match this stock to a tracked product before choosing a destination.';
  if (!hasReceivingRoom) return 'A Receiving room is required before this stock can be moved.';
  if (quantity <= 0) return 'There is no stock in Receiving to move.';
  if (internalTransfer) return 'Choose a destination room to move this stock.';
  return 'Replay-safe stock movement is not enabled in this app version. Inventory has not changed.';
}

function isRetryableTransferProblem(error: unknown): boolean {
  return (
    isApiProblem(error) && ['offline', 'timeout', 'rate_limited', 'server'].includes(error.kind)
  );
}

function createTransferKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `transfer-${globalThis.crypto.randomUUID()}`;
  }
  return `transfer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function Line({ label, value }: Readonly<{ label: string; value: string }>) {
  const theme = useAppTheme();
  return (
    <View style={styles.line}>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>{label}</Text>
      <Text style={[theme.typography.bodyStrong, styles.value, { color: theme.colors.text }]}>
        {value}
      </Text>
    </View>
  );
}

function Invalid({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <StatePanel
          description="This Receiving link is invalid. Return to Receiving and choose the item again."
          title="Invalid Receiving link"
        />
      </View>
    </AppScreen>
  );
}

function Loading({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <View accessibilityLabel="Loading Receiving detail" accessibilityRole="progressbar">
          <Text style={[theme.typography.title, { color: theme.colors.text }]}>
            Loading Receiving item
          </Text>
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
  const notFound = isApiProblem(error) && error.kind === 'not_found';
  const offline = isOffline(error);
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <StatePanel
          actionLabel={notFound ? undefined : 'Try again'}
          description={
            notFound
              ? 'This Receiving item is unavailable or is not visible in your workspace.'
              : offline
                ? 'Connect to the internet to load this Receiving item.'
                : (problemMessage(error) ?? 'ProcureMate could not load this Receiving item.')
          }
          onAction={notFound ? undefined : onRetry}
          title={
            notFound
              ? 'Receiving item not found'
              : offline
                ? "You're offline"
                : 'Receiving item could not load'
          }
          tone={notFound ? 'empty' : offline ? 'offline' : 'error'}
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
  centered: { flex: 1, justifyContent: 'center' },
  destination: { gap: 12 },
  destinationCopy: { gap: 2 },
  details: { gap: 16 },
  eyebrow: { letterSpacing: 1.1, textTransform: 'uppercase' },
  heading: { gap: 4 },
  hero: { gap: 6 },
  line: { flexDirection: 'row', gap: 16, justifyContent: 'space-between' },
  section: { gap: 12 },
  title: { flex: 1 },
  titleRow: { alignItems: 'center', flexDirection: 'row', gap: 12 },
  value: { flex: 1, textAlign: 'right' },
});
