import {
  MAX_PRICE_TOLERANCE,
  type MobileOrderingContext,
  type MobilePlacedOrder,
  type MobilePlaceOrderInput,
  type MobileStoreComparison,
} from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type ReactNode } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { ScreenHeader } from '../../components/ui/screen-header';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { loadOrderingContext, placeOrder as placeStoreOrder } from '../../lib/api/ordering';
import { getConnectivity as readConnectivity, type Connectivity } from '../../lib/device/network';
import { openVerifiedVendorOffer } from '../../lib/device/browser';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import {
  classifyOrderFailure,
  describePendingOrder,
  describePlacedOrder,
  OFFLINE_REFUSAL,
  type OrderOutcomeCopy,
} from './checkout-outcome';
import { formatMoney, packNoun } from './presentation';
import {
  buildPlaceOrderInput,
  cartTotals,
  groupCartByStore,
  type CartStoreGroup,
  type RestockCartLine,
} from './restock-cart';

// Matches the order route's per-line limit.
const MAX_PACKS = 100;
const TOLERANCE_PERCENT = Math.round(MAX_PRICE_TOLERANCE * 100);

type DeliveryBuilding = Readonly<{ locationId: string; name: string; address: string }>;

/** One store's order, frozen when the person asked to approve it. */
type Approval = Readonly<{
  building: DeliveryBuilding;
  input: MobilePlaceOrderInput;
  lines: readonly RestockCartLine[];
  maxCents: number;
  storeLabel: string;
  totalCents: number;
}>;

type Outcome = OrderOutcomeCopy &
  Readonly<{
    lines: readonly RestockCartLine[];
    maxCents: number;
    tone: 'empty' | 'success';
  }>;

type CheckoutScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  getConnectivity?: () => Promise<Connectivity>;
  lines: readonly RestockCartLine[];
  onBack: () => void;
  onRemove: (itemIds: readonly string[]) => Promise<unknown>;
  onSetPacks: (itemId: string, packs: number) => Promise<unknown>;
  onViewOrders: () => void;
  placeOrder?: (input: MobilePlaceOrderInput) => Promise<MobilePlacedOrder>;
}>;

/**
 * Checkout on the handheld (PM-537). The person reviews each store's order
 * before tax, approves a maximum, and the phone sends exactly the lines and
 * prices they looked at — a retry re-sends the identical order, so it can never
 * order twice. An order whose answer never arrives is "awaiting confirmation",
 * never "failed": it may already be at the store.
 */
export function CheckoutScreen({
  bootstrap,
  getConnectivity = readConnectivity,
  lines,
  onBack,
  onRemove,
  onSetPacks,
  onViewOrders,
  placeOrder = placeStoreOrder,
}: CheckoutScreenProps) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const staff = bootstrap.role === 'staff';
  const [chosenLocationId, setChosenLocationId] = useState<string | null>(null);
  const [approval, setApproval] = useState<Approval | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [placing, setPlacing] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [editFailed, setEditFailed] = useState(false);
  const placingOrder = useRef(false);
  const context = useQuery({
    queryKey: mobileProductQueryKey(scope, 'ordering-context'),
    queryFn: ({ signal }) => loadOrderingContext({ signal }),
    enabled: !staff,
  });

  const edit = async (change: () => Promise<unknown>): Promise<void> => {
    setEditFailed(false);
    try {
      await change();
    } catch {
      setEditFailed(true);
    }
  };

  // The order exists at the store, or may: its lines leave the cart so nobody
  // orders them a second time, and every read that shows orders refreshes.
  const settle = async (settled: readonly RestockCartLine[]): Promise<void> => {
    try {
      await onRemove(settled.map((line) => line.itemId));
    } catch {
      // The outcome on screen already says not to order these again.
    }
    await Promise.all(
      mobileInvalidationPlan(scope, 'order').map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    );
  };

  // A store comparison still open under checkout must stop offering these
  // items. It is marked in place: refetching it would pay for live store
  // prices again, and could not yet see an order whose answer never arrived.
  const markOnTheWay = (ordered: readonly RestockCartLine[]): void => {
    for (const line of ordered) {
      queryClient.setQueryData<MobileStoreComparison>(
        mobileProductQueryKey(scope, 'item-offers', line.itemId),
        (comparison) => (comparison === undefined ? comparison : { ...comparison, onTheWay: true }),
      );
    }
  };

  const approve = async (): Promise<void> => {
    if (staff || !context.data?.open || approval === null || placingOrder.current) return;
    placingOrder.current = true;
    setPlacing(true);
    setRefusal(null);
    try {
      // A fetch that fails cannot tell "never sent" from "lost on the way
      // back", so a phone the device reports offline refuses here, before
      // anything leaves it.
      if ((await connectivityStatus(getConnectivity)) === 'offline') {
        setRefusal(OFFLINE_REFUSAL);
        return;
      }
      let copy: OrderOutcomeCopy;
      let tone: Outcome['tone'];
      try {
        const order = await placeOrder(approval.input);
        // The store didn't complete it: nothing was bought, so the order stays
        // open to change, like any other refusal.
        if (order.status === 'failed' || order.status === 'cancelled') {
          setRefusal(describePlacedOrder(order, approval.storeLabel).message);
          return;
        }
        copy = describePlacedOrder(order, approval.storeLabel);
        tone = order.status === 'placed' ? 'success' : 'empty';
      } catch (error) {
        const failure = classifyOrderFailure(error);
        if (failure.kind === 'refused') {
          setRefusal(failure.message);
          return;
        }
        copy = describePendingOrder(approval.storeLabel);
        tone = 'empty';
      }
      setApproval(null);
      setOutcome({ ...copy, lines: approval.lines, maxCents: approval.maxCents, tone });
      markOnTheWay(approval.lines);
      await settle(approval.lines);
    } finally {
      placingOrder.current = false;
      setPlacing(false);
    }
  };

  let body: ReactNode;
  if (outcome !== null) {
    const settledIds = new Set(outcome.lines.map((line) => line.itemId));
    body = (
      <OutcomePanel
        onContinue={
          lines.some((line) => !settledIds.has(line.itemId)) ? () => setOutcome(null) : null
        }
        onViewOrders={onViewOrders}
        outcome={outcome}
      />
    );
  } else if (staff) {
    body = (
      <StatePanel
        description="Only owners and managers can place orders."
        title="Ordering is for owners and managers"
      />
    );
  } else if (context.data === undefined) {
    body = context.isPending ? (
      <StatePanel description="Getting your stores and buildings." title="Loading checkout" />
    ) : isRestockUnavailable(context.error) ? (
      <StatePanel
        description="Price comparison and ordering aren't switched on for your workspace yet."
        title="Restock is coming soon"
      />
    ) : (
      <StatePanel
        actionLabel="Try again"
        description={problemMessage(context.error) ?? 'ProcureMate could not load checkout.'}
        onAction={() => void context.refetch()}
        title="Checkout couldn't load"
        tone="error"
      />
    );
  } else if (approval !== null && context.data.open) {
    body = (
      <ApprovalStep
        approval={approval}
        onApprove={approve}
        onEdit={() => {
          setApproval(null);
          setRefusal(null);
        }}
        placing={placing}
        refusal={refusal}
        testMode={context.data.testMode}
      />
    );
  } else if (lines.length === 0) {
    body = (
      <StatePanel
        description="Choose a store on an item's Compare stores to add it here."
        title="Your order is empty"
      />
    );
  } else {
    const ordering = context.data;
    const deliverable = deliveryBuildings(ordering);
    const building =
      deliverable.find((candidate) => candidate.locationId === chosenLocationId) ??
      deliverable[0] ??
      null;
    body = (
      <>
        {editFailed ? (
          <StatePanel
            announce
            description="Your order was not changed. Try again."
            title="Couldn't update your order"
            tone="error"
          />
        ) : null}
        {!ordering.open ? (
          <StatePanel
            description="Your cart is saved. Use the store links below to buy directly."
            title="Ordering isn't set up yet"
          />
        ) : (
          <DeliverTo
            buildings={deliverable}
            chosen={building}
            needingAddress={ordering.buildings.filter((candidate) => candidate.address === null)}
            onChoose={setChosenLocationId}
          />
        )}
        {groupCartByStore(lines).map((group) => (
          <StoreOrder
            orderingEnabled={ordering.open}
            connected={ordering.stores.some((store) => store.retailer === group.retailer)}
            group={group}
            key={group.retailer}
            onRemove={(itemId) => edit(() => onRemove([itemId]))}
            onReview={
              !ordering.open || building === null
                ? null
                : () => {
                    setRefusal(null);
                    setApproval({
                      building,
                      input: buildPlaceOrderInput(building.locationId, group.lines),
                      lines: group.lines,
                      storeLabel: group.retailerLabel,
                      ...cartTotals(group.lines),
                    });
                  }
            }
            onSetPacks={(itemId, packs) => edit(() => onSetPacks(itemId, packs))}
          />
        ))}
      </>
    );
  }

  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.lg, padding: 20 }}
        showsVerticalScrollIndicator={false}
      >
        <ScreenHeader backLabel="Back" onBack={onBack} title="Your order" />
        {body}
      </ScrollView>
    </AppScreen>
  );
}

function DeliverTo({
  buildings,
  chosen,
  needingAddress,
  onChoose,
}: Readonly<{
  buildings: readonly DeliveryBuilding[];
  chosen: DeliveryBuilding | null;
  /** Buildings a store cannot deliver to yet: named, so none silently goes missing. */
  needingAddress: readonly Readonly<{ locationId: string; name: string }>[];
  onChoose: (locationId: string) => void;
}>) {
  const theme = useAppTheme();
  return (
    <View style={{ gap: theme.spacing.sm }}>
      <Text
        accessibilityRole="header"
        style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
      >
        Deliver to
      </Text>
      {buildings.length === 0 && needingAddress.length === 0 ? (
        <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
          Add a delivery address for a building in ProcureMate on the web before ordering.
        </Text>
      ) : null}
      {buildings.map((building) => {
        const selected = building.locationId === chosen?.locationId;
        return (
          <Button
            accessibilityLabel={`Deliver to ${building.name}`}
            key={building.locationId}
            label={building.name}
            onPress={() => onChoose(building.locationId)}
            selected={selected}
            variant={selected ? 'primary' : 'secondary'}
          />
        );
      })}
      {chosen === null ? null : (
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {chosen.address}
        </Text>
      )}
      {needingAddress.map((building) => (
        <Text
          key={building.locationId}
          style={[theme.typography.body, { color: theme.colors.textMuted }]}
        >
          {`${building.name} needs a delivery address — add it in ProcureMate on the web.`}
        </Text>
      ))}
    </View>
  );
}

function StoreOrder({
  orderingEnabled,
  connected,
  group,
  onRemove,
  onReview,
  onSetPacks,
}: Readonly<{
  orderingEnabled: boolean;
  connected: boolean;
  group: CartStoreGroup;
  onRemove: (itemId: string) => Promise<void>;
  /** Null while no building can take a delivery. */
  onReview: (() => void) | null;
  onSetPacks: (itemId: string, packs: number) => Promise<void>;
}>) {
  const theme = useAppTheme();
  const { totalCents } = cartTotals(group.lines);
  return (
    <Card>
      <View style={{ gap: theme.spacing.md }} testID={`checkout-store-${group.retailer}`}>
        <Text
          accessibilityRole="header"
          style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
        >
          {group.retailerLabel}
        </Text>
        {group.lines.map((line) => (
          <OrderLine
            key={line.itemId}
            line={line}
            onRemove={onRemove}
            onSetPacks={onSetPacks}
            showStoreLink={!orderingEnabled}
          />
        ))}
        {orderingEnabled ? (
          <Text style={[theme.typography.body, { color: theme.colors.text }]}>
            {`Payment: Your ${group.retailerLabel} account`}
          </Text>
        ) : null}
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {`Total before tax: ${formatMoney(totalCents / 100)}`}
        </Text>
        {orderingEnabled ? (
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {"Tax isn't included. You'll approve a maximum next."}
          </Text>
        ) : null}
        {!orderingEnabled ? null : !connected ? (
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            {`Connect your ${group.retailerLabel} account in ProcureMate on the web before ordering.`}
          </Text>
        ) : onReview === null ? null : (
          <Button label="Review purchase approval" onPress={onReview} />
        )}
      </View>
    </Card>
  );
}

function OrderLine({
  line,
  onRemove,
  onSetPacks,
  showStoreLink,
}: Readonly<{
  line: RestockCartLine;
  showStoreLink: boolean;
  onRemove: (itemId: string) => Promise<void>;
  onSetPacks: (itemId: string, packs: number) => Promise<void>;
}>) {
  const theme = useAppTheme();
  const [openFailed, setOpenFailed] = useState(false);
  const openStore = async (): Promise<void> => {
    setOpenFailed(false);
    try {
      await openVerifiedVendorOffer(line.productUrl);
    } catch {
      setOpenFailed(true);
    }
  };
  return (
    <View style={[styles.line, { borderBottomColor: theme.colors.border, gap: theme.spacing.sm }]}>
      <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
        {line.productName}
      </Text>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        {packPrice(line)}
      </Text>
      {showStoreLink ? (
        <Button
          label={`View ${line.productName} at ${line.retailerLabel}`}
          onPress={() => void openStore()}
          variant="quiet"
        />
      ) : null}
      {openFailed ? (
        <Text
          accessibilityRole="alert"
          style={[theme.typography.caption, { color: theme.colors.textMuted }]}
        >
          The store page could not open. Try the store link again.
        </Text>
      ) : null}
      <View style={[styles.stepper, { gap: theme.spacing.sm }]}>
        <Button
          accessibilityLabel={`Fewer packs of ${line.productName}`}
          disabled={line.packs <= 1}
          label="−"
          onPress={() => onSetPacks(line.itemId, line.packs - 1)}
          variant="secondary"
        />
        <Text
          accessibilityLabel={`${line.packs} ${packNoun(line.packs, line.packSize)}`}
          style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
        >
          {line.packs}
        </Text>
        <Button
          accessibilityLabel={`More packs of ${line.productName}`}
          disabled={line.packs >= MAX_PACKS}
          label="+"
          onPress={() => onSetPacks(line.itemId, line.packs + 1)}
          variant="secondary"
        />
        <Text style={[theme.typography.bodyStrong, styles.lineTotal, { color: theme.colors.text }]}>
          {formatMoney((line.packPriceCents * line.packs) / 100)}
        </Text>
      </View>
      <Button
        accessibilityLabel={`Remove ${line.productName}`}
        label="Remove"
        onPress={() => onRemove(line.itemId)}
        variant="quiet"
      />
    </View>
  );
}

function ApprovalStep({
  approval,
  onApprove,
  onEdit,
  placing,
  refusal,
  testMode,
}: Readonly<{
  approval: Approval;
  onApprove: () => Promise<void>;
  onEdit: () => void;
  placing: boolean;
  refusal: string | null;
  testMode: boolean;
}>) {
  const theme = useAppTheme();
  return (
    <Card>
      <View style={{ gap: theme.spacing.md }}>
        <Text
          accessibilityRole="header"
          style={[theme.typography.title, { color: theme.colors.text }]}
        >
          Approve this purchase?
        </Text>
        {testMode ? (
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.lowText }]}>
            {"Test mode — this order goes to the store's sandbox, not a real purchase."}
          </Text>
        ) : null}
        <OrderedLines lines={approval.lines} />
        <Text style={[theme.typography.body, { color: theme.colors.text }]}>
          {`Payment: Your ${approval.storeLabel} account`}
        </Text>
        <Text style={[theme.typography.body, { color: theme.colors.text }]}>
          {`Deliver to: ${approval.building.name}, ${approval.building.address}`}
        </Text>
        <Text style={[theme.typography.body, { color: theme.colors.text }]}>
          {`Total before tax: ${formatMoney(approval.totalCents / 100)}`}
        </Text>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {`Maximum you're approving: ${formatMoney(approval.maxCents / 100)}`}
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {`This is your total plus ${TOLERANCE_PERCENT}% to cover tax and small price changes. If the store's total comes to more, the order won't be placed. If we can't confirm the result, it stays visible in Orders.`}
        </Text>
        {refusal === null ? null : (
          <StatePanel announce description={refusal} title="Order not placed" tone="error" />
        )}
        <Button
          label="Approve purchase"
          loading={placing}
          loadingLabel="Placing order"
          onPress={onApprove}
        />
        <Button disabled={placing} label="Go back and edit" onPress={onEdit} variant="quiet" />
      </View>
    </Card>
  );
}

function OutcomePanel({
  onContinue,
  onViewOrders,
  outcome,
}: Readonly<{
  onContinue: (() => void) | null;
  onViewOrders: () => void;
  outcome: Outcome;
}>) {
  const theme = useAppTheme();
  return (
    <View style={{ gap: theme.spacing.lg }}>
      <StatePanel
        actionLabel="View orders"
        announce
        description={outcome.message}
        onAction={onViewOrders}
        title={outcome.title}
        tone={outcome.tone}
      />
      <OrderedLines lines={outcome.lines} />
      <Text style={[theme.typography.body, { color: theme.colors.text }]}>
        {`Maximum approved: ${formatMoney(outcome.maxCents / 100)}`}
      </Text>
      {onContinue === null ? null : (
        <Button label="Back to your order" onPress={onContinue} variant="secondary" />
      )}
    </View>
  );
}

function OrderedLines({ lines }: Readonly<{ lines: readonly RestockCartLine[] }>) {
  const theme = useAppTheme();
  return (
    <View style={{ gap: theme.spacing.xs }}>
      {lines.map((line) => (
        <Text key={line.itemId} style={[theme.typography.body, { color: theme.colors.text }]}>
          {line.packSize > 1
            ? `${line.packs} × ${line.productName}, pack of ${line.packSize}`
            : `${line.packs} × ${line.productName}`}
        </Text>
      ))}
    </View>
  );
}

function deliveryBuildings(context: MobileOrderingContext): DeliveryBuilding[] {
  return context.buildings.flatMap((building) =>
    building.address === null
      ? []
      : [{ locationId: building.locationId, name: building.name, address: building.address }],
  );
}

function packPrice(line: RestockCartLine): string {
  const price = formatMoney(line.packPriceCents / 100);
  return line.packSize > 1 ? `${price} per pack of ${line.packSize}` : `${price} each`;
}

async function connectivityStatus(
  read: () => Promise<Connectivity>,
): Promise<Connectivity['status']> {
  try {
    return (await read()).status;
  } catch {
    return 'unknown';
  }
}

function isRestockUnavailable(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'forbidden' && error.code === 'restock_unavailable';
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

const styles = StyleSheet.create({
  line: { borderBottomWidth: StyleSheet.hairlineWidth, paddingBottom: 12 },
  lineTotal: { flex: 1, textAlign: 'right' },
  stepper: { alignItems: 'center', flexDirection: 'row' },
});
