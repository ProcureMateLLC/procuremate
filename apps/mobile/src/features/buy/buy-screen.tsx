import type {
  MobileActions,
  MobileBuyAction,
  MobileBuyFilter,
  MobileMoveAction,
  MobileOrder,
} from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { Input } from '../../components/ui/input';
import { AppScreen } from '../../components/ui/app-screen';
import { ProductImage } from '../../components/ui/product-image';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { StatePanel } from '../../components/ui/state-panel';
import {
  approveRecommendation,
  dismissRecommendation,
  markRecommendationPurchased,
} from '../../lib/api/action-commands';
import { loadActions } from '../../lib/api/actions';
import { isApiProblem } from '../../lib/api/envelope';
import { transferInventory } from '../../lib/api/transfer';
import { openVerifiedVendorOffer } from '../../lib/device/browser';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { moveConfirmationIntent, TransferConfirmation } from '../transfer/transfer-confirmation';
import { ExploreSupplies } from './explore-supplies';
import { BuyCard } from './buy-card';
import { BuyTabs } from './buy-tabs';
import { MoveCard } from './move-card';
import { OrderCard } from './order-card';
import { RetailerOrders } from './retailer-orders';

type BuyScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  /** Lines on the order being put together; the header opens it while it holds any. */
  cartCount?: number;
  initialTab?: MobileBuyFilter | null;
  mutationsEnabled: boolean;
  onItemPress: (itemId: string) => void;
  onExplore?: () => void;
  onApproveRecommendation?: typeof approveRecommendation;
  onCartPress?: () => void;
  onDismissRecommendation?: typeof dismissRecommendation;
  onMarkRecommendationPurchased?: typeof markRecommendationPurchased;
  onOpenOffer?: (url: string) => Promise<void>;
  onTabChange?: (tab: MobileBuyFilter) => void;
  onTransfer?: typeof transferInventory;
}>;

type OfferFailure = Readonly<{ message: string; url: string }>;
type RecommendationIntent = Readonly<{
  action: 'approve' | 'dismiss' | 'mark-purchased';
  productName: string;
  recommendationId: string;
  requestKey: string;
  sourceUrl?: string | null;
}>;
type MoveIntent = Readonly<{ move: MobileMoveAction; requestKey: string }>;
type ActionNotice = Readonly<{ message: string; tone: 'error' | 'success'; title: string }>;

export function BuyScreen({
  bootstrap,
  cartCount = 0,
  initialTab = null,
  mutationsEnabled,
  onItemPress,
  onExplore,
  onApproveRecommendation = approveRecommendation,
  onCartPress,
  onDismissRecommendation = dismissRecommendation,
  onMarkRecommendationPurchased = markRecommendationPurchased,
  onOpenOffer = openVerifiedVendorOffer,
  onTabChange,
  onTransfer = transferInventory,
}: BuyScreenProps) {
  const theme = useAppTheme();
  const router = useRouter();
  const queryClient = useQueryClient();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const [search, setSearch] = useState('');
  const [exploring, setExploring] = useState(initialTab === null);
  const [selectedTab, setSelectedTab] = useState<MobileBuyFilter | null>(null);
  const [offerFailure, setOfferFailure] = useState<OfferFailure | null>(null);
  const [intent, setIntent] = useState<RecommendationIntent | null>(null);
  const [moveIntent, setMoveIntent] = useState<MoveIntent | null>(null);
  const [moveProblem, setMoveProblem] = useState<string | null>(null);
  const [movePending, setMovePending] = useState(false);
  const [actionProblem, setActionProblem] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<ActionNotice | null>(null);
  const [actionPending, setActionPending] = useState(false);
  const actionInFlight = useRef(false);
  const moveInFlight = useRef(false);
  const actionsQuery = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'actions',
    ),
    queryFn: ({ signal }) => loadActions({ signal }),
  });
  const mutationsAvailable = mutationsEnabled && !isOffline(actionsQuery.error);
  const canTransfer = mutationsAvailable && bootstrap.capabilities.internal_transfer;
  const canTransferRef = useRef(canTransfer);

  useLayoutEffect(() => {
    canTransferRef.current = canTransfer;
  }, [canTransfer]);

  useEffect(() => {
    if (!canTransfer && !moveInFlight.current) {
      setMoveIntent(null);
      setMoveProblem(null);
    }
  }, [canTransfer]);

  const retry = () => {
    void actionsQuery.refetch();
  };
  const changeTab = (tab: MobileBuyFilter) => {
    if (actionInFlight.current || moveInFlight.current) return;
    setExploring(false);
    setSelectedTab(tab);
    setIntent(null);
    setMoveIntent(null);
    onTabChange?.(tab);
  };
  const openOffer = async (url: string): Promise<void> => {
    setOfferFailure(null);
    try {
      await onOpenOffer(url);
    } catch (error) {
      setOfferFailure({ message: problemMessage(error) ?? 'The vendor page could not open.', url });
    }
  };
  const beginDecision = (buy: MobileBuyAction, action: 'approve' | 'dismiss') => {
    if (!mutationsAvailable || buy.recommendationId === null) return;
    setMoveIntent(null);
    setActionProblem(null);
    setActionNotice(null);
    setIntent({
      action,
      productName: buy.productName,
      recommendationId: buy.recommendationId,
      requestKey: createActionKey(action),
      sourceUrl: buy.offer?.sourceUrl ?? null,
    });
  };
  const beginPurchase = (order: MobileOrder) => {
    if (!mutationsAvailable) return;
    setMoveIntent(null);
    setActionProblem(null);
    setActionNotice(null);
    setIntent({
      action: 'mark-purchased',
      productName: order.productName,
      recommendationId: order.id,
      requestKey: createActionKey('mark-purchased'),
    });
  };
  const beginMove = (move: MobileMoveAction) => {
    if (!canTransferRef.current) return;
    setIntent(null);
    setActionNotice(null);
    setMoveProblem(null);
    setMoveIntent({ move, requestKey: createTransferKey() });
  };
  const invalidateRecommendation = async () => {
    await Promise.all(
      mobileInvalidationPlan(scope, 'recommendation').map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    );
  };
  const invalidateTransfer = async () => {
    await Promise.all(
      mobileInvalidationPlan(scope, 'transfer').map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    );
  };
  const confirmAction = async () => {
    if (!mutationsAvailable || intent === null || actionInFlight.current) return;
    actionInFlight.current = true;
    setActionPending(true);
    setActionProblem(null);
    try {
      if (intent.action === 'approve') {
        await onApproveRecommendation(intent.recommendationId, intent.requestKey);
      } else if (intent.action === 'dismiss') {
        await onDismissRecommendation(intent.recommendationId, intent.requestKey);
      } else {
        await onMarkRecommendationPurchased(intent.recommendationId, intent.requestKey);
      }
      const success = successNotice(intent);
      setIntent(null);
      setActionNotice(success);
      await invalidateRecommendation();
    } catch (error) {
      const message = problemMessage(error) ?? 'The recommendation could not be updated.';
      if (isRetryableActionProblem(error)) {
        setActionProblem(message);
      } else {
        setIntent(null);
        setActionNotice({
          message,
          title:
            intent.action === 'mark-purchased'
              ? 'Purchase was not recorded'
              : 'Recommendation was not changed',
          tone: 'error',
        });
        await invalidateRecommendation();
      }
    } finally {
      actionInFlight.current = false;
      setActionPending(false);
    }
  };
  const confirmMove = async () => {
    if (!canTransferRef.current || moveIntent === null || moveInFlight.current) return;
    moveInFlight.current = true;
    setMovePending(true);
    setMoveProblem(null);
    const { move, requestKey } = moveIntent;
    try {
      await onTransfer(
        { fromItemId: move.fromItemId, quantity: move.quantity, toRoomId: move.toRoomId },
        requestKey,
      );
      setMoveIntent(null);
      setActionNotice({
        message: `${move.quantity} ${move.productName} moved from ${move.fromRoomName} to ${move.toRoomName}.`,
        title: 'Stock moved',
        tone: 'success',
      });
      await invalidateTransfer();
    } catch (error) {
      const message = problemMessage(error) ?? 'The stock could not be moved.';
      if (isRetryableActionProblem(error)) {
        setMoveProblem(message);
      } else {
        setMoveIntent(null);
        setActionNotice({ message, title: 'Stock was not moved', tone: 'error' });
        await invalidateTransfer();
      }
    } finally {
      moveInFlight.current = false;
      setMovePending(false);
    }
  };

  if (actionsQuery.data === undefined) {
    if (actionsQuery.isPending) return <BuyLoadingScreen />;
    // A feature that isn't switched on yet must not look like one that is
    // broken — the same distinction the web /buy page draws with the same gate.
    if (isRestockUnavailable(actionsQuery.error)) return <BuyComingSoonScreen />;
    return <BuyFailureScreen error={actionsQuery.error} onRetry={retry} />;
  }

  const actions = actionsQuery.data;
  const activeTab = selectedTab ?? initialTab ?? (actions.moves.length > 0 ? 'move' : 'buy');
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.lg, padding: 20 }}
        showsVerticalScrollIndicator={false}
      >
        <ScreenHeader
          title={
            exploring
              ? 'Explore'
              : activeTab === 'move'
                ? 'Move stock'
                : activeTab === 'orders'
                  ? 'Orders'
                  : 'Needs restock'
          }
          onBack={() => router.push('/home')}
          backLabel="Back to Home"
          action={
            cartCount > 0 && onCartPress !== undefined ? (
              <Button label={`Cart ${cartCount}`} onPress={onCartPress} variant="quiet" />
            ) : null
          }
        />
        <Input
          label="Search supplies"
          accessibilityLabel="Find supplies"
          value={search}
          onChangeText={setSearch}
          placeholder="Search supplies"
          autoCorrect={false}
        />
        <BuyTabs
          actions={actions}
          onChange={changeTab}
          selected={exploring ? null : activeTab}
          onExplore={() => {
            if (actionInFlight.current || moveInFlight.current) return;
            setExploring(true);
            onExplore?.();
            setIntent(null);
            setMoveIntent(null);
          }}
        />
        {actionNotice === null ? null : (
          <View
            accessibilityLabel={`${actionNotice.title}. ${actionNotice.message}`}
            accessibilityLiveRegion="polite"
            accessibilityRole="alert"
            accessible
          >
            <StatePanel
              description={actionNotice.message}
              title={actionNotice.title}
              tone={actionNotice.tone}
            />
          </View>
        )}

        {!mutationsAvailable ? (
          <StatePanel
            actionLabel={actionsQuery.isError ? 'Try again' : undefined}
            description="Showing saved restock actions. Reconnect before approving, dismissing, recording a purchase, or moving stock."
            onAction={actionsQuery.isError ? retry : undefined}
            title="Connect to continue"
            tone="offline"
          />
        ) : actionsQuery.isError ? (
          <StatePanel
            actionLabel="Try again"
            description={problemMessage(actionsQuery.error) ?? 'Showing the last actions loaded.'}
            onAction={retry}
            title="Buy may be out of date"
            tone="empty"
          />
        ) : null}

        {offerFailure === null ? null : (
          <StatePanel
            actionLabel="Try again"
            description={offerFailure.message}
            onAction={() => {
              void openOffer(offerFailure.url);
            }}
            title="Vendor offer could not open"
            tone="error"
          />
        )}

        {exploring ? (
          <ExploreSupplies
            bootstrap={bootstrap}
            onItemPress={onItemPress}
            actions={actions}
            search={search}
          />
        ) : mutationsAvailable && intent !== null ? (
          <ActionConfirmation
            intent={intent}
            onCancel={() => {
              if (!actionInFlight.current) {
                setActionProblem(null);
                setIntent(null);
              }
            }}
            onConfirm={confirmAction}
            pending={actionPending}
            problem={actionProblem}
          />
        ) : canTransfer && moveIntent !== null ? (
          <TransferConfirmation
            intent={moveConfirmationIntent(moveIntent.move)}
            onCancel={() => {
              if (!moveInFlight.current) {
                setMoveProblem(null);
                setMoveIntent(null);
              }
            }}
            onConfirm={confirmMove}
            pending={movePending}
            problem={moveProblem}
          />
        ) : (
          <>
            {activeTab === 'orders' ? <RetailerOrders bootstrap={bootstrap} /> : null}
            <ActionList
              actions={{
                ...actions,
                buys: actions.buys.filter((item) =>
                  item.productName.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
                ),
                moves: actions.moves.filter((item) =>
                  item.productName.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
                ),
                orders: actions.orders.filter((item) =>
                  item.productName.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
                ),
              }}
              canTransfer={canTransfer}
              mutationsEnabled={mutationsAvailable}
              onApprove={(buy) => beginDecision(buy, 'approve')}
              onDismiss={(buy) => beginDecision(buy, 'dismiss')}
              onMarkPurchased={beginPurchase}
              onItemPress={onItemPress}
              onMove={beginMove}
              onOpenOffer={openOffer}
              tab={activeTab}
              search={search.trim()}
            />
          </>
        )}
      </ScrollView>
    </AppScreen>
  );
}

function ActionList({
  actions,
  canTransfer,
  mutationsEnabled,
  onApprove,
  onDismiss,
  onMarkPurchased,
  onItemPress,
  onMove,
  onOpenOffer,
  tab,
  search,
}: Readonly<{
  actions: MobileActions;
  canTransfer: boolean;
  mutationsEnabled: boolean;
  onApprove: (buy: MobileBuyAction) => void;
  onDismiss: (buy: MobileBuyAction) => void;
  onMarkPurchased: (order: MobileOrder) => void;
  onItemPress: (itemId: string) => void;
  onMove: (move: MobileMoveAction) => void;
  onOpenOffer: (url: string) => Promise<void>;
  tab: MobileBuyFilter;
  search: string;
}>) {
  const theme = useAppTheme();
  const matches = tab === 'buy' ? actions.buys : tab === 'move' ? actions.moves : actions.orders;
  if (search !== '' && matches.length === 0) {
    return (
      <StatePanel
        title="No matching supplies"
        description="Try another search or clear it to see all actions."
      />
    );
  }
  if (tab === 'buy') {
    if (actions.buys.length === 0) {
      return (
        <StatePanel
          description="Your buildings are at their target level or their shortages can be covered by internal stock."
          title="No purchases needed"
          tone="success"
        />
      );
    }
    return (
      <View style={{ gap: theme.spacing.md }}>
        {actions.buys.map((buy) => (
          <BuyCard
            buy={buy}
            key={buy.id}
            mutationsEnabled={mutationsEnabled}
            onApprove={onApprove}
            onDismiss={onDismiss}
            onItemPress={onItemPress}
            onOpenOffer={onOpenOffer}
          />
        ))}
      </View>
    );
  }

  if (tab === 'move') {
    if (actions.moves.length === 0) {
      return (
        <StatePanel
          description="No room shortage can be fixed with stock elsewhere in the same building."
          title="No internal moves needed"
          tone="success"
        />
      );
    }
    return (
      <View style={{ gap: theme.spacing.md }}>
        {actions.moves.map((move) => (
          <MoveCard canMove={canTransfer} key={move.id} move={move} onMove={() => onMove(move)} />
        ))}
      </View>
    );
  }

  if (actions.orders.length === 0) {
    return (
      <StatePanel
        description="Orders will appear after a recommendation enters the purchase lifecycle."
        title="No past orders yet"
      />
    );
  }
  return (
    <View style={{ gap: theme.spacing.md }}>
      {actions.orders.map((order) => (
        <OrderCard
          key={order.id}
          mutationsEnabled={mutationsEnabled}
          onMarkPurchased={onMarkPurchased}
          order={order}
        />
      ))}
    </View>
  );
}

function ActionConfirmation({
  intent,
  onCancel,
  onConfirm,
  pending,
  problem,
}: Readonly<{
  intent: RecommendationIntent;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
  pending: boolean;
  problem: string | null;
}>) {
  const theme = useAppTheme();
  const copy = confirmationCopy(intent);
  return (
    <Card>
      <View accessibilityViewIsModal style={{ gap: theme.spacing.lg }}>
        <ProductImage name={intent.productName} sourceUrl={intent.sourceUrl ?? null} size={120} />
        <View style={{ gap: theme.spacing.sm }}>
          <Text
            accessibilityRole="header"
            style={[theme.typography.title, { color: theme.colors.text }]}
          >
            {copy.title}
          </Text>
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            {copy.description}
          </Text>
        </View>
        {problem === null ? null : (
          <Text
            accessibilityLiveRegion="polite"
            accessibilityRole="alert"
            style={[theme.typography.body, { color: theme.colors.critical }]}
          >
            {problem}
          </Text>
        )}
        <View style={styles.confirmationActions}>
          <View style={styles.confirmationAction}>
            <Button disabled={pending} label="Cancel" onPress={onCancel} variant="quiet" />
          </View>
          <View style={styles.confirmationActionWide}>
            <Button
              label={copy.confirmLabel}
              loading={pending}
              loadingLabel={copy.pendingLabel}
              onPress={onConfirm}
              variant={intent.action === 'dismiss' ? 'danger' : 'primary'}
            />
          </View>
        </View>
      </View>
    </Card>
  );
}

function confirmationCopy(intent: RecommendationIntent) {
  if (intent.action === 'approve') {
    return {
      confirmLabel: 'Approve recommendation',
      description: `Accept the recommendation for ${intent.productName}. This does not place an order or charge a payment method.`,
      pendingLabel: 'Approving recommendation',
      title: 'Approve this recommendation?',
    };
  }
  if (intent.action === 'mark-purchased') {
    return {
      confirmLabel: 'Mark purchased',
      description: `This records a purchase you already made for ${intent.productName} and makes it ready for receipt tracking. It does not place an order or charge a payment method.`,
      pendingLabel: 'Marking purchased',
      title: 'Mark this purchase?',
    };
  }
  return {
    confirmLabel: 'Dismiss recommendation',
    description: `Remove ${intent.productName} from the active purchase recommendations.`,
    pendingLabel: 'Dismissing recommendation',
    title: 'Dismiss this recommendation?',
  };
}

function successNotice(intent: RecommendationIntent): ActionNotice {
  if (intent.action === 'approve') {
    return {
      message: `${intent.productName} is now in the purchase lifecycle. No retailer order was placed.`,
      title: 'Recommendation approved',
      tone: 'success',
    };
  }
  if (intent.action === 'mark-purchased') {
    return {
      message: `${intent.productName} is ready for receipt tracking. No retailer order was placed.`,
      title: 'Purchase recorded',
      tone: 'success',
    };
  }
  return {
    message: `${intent.productName} was removed from active recommendations.`,
    title: 'Recommendation dismissed',
    tone: 'success',
  };
}

function isRetryableActionProblem(error: unknown): boolean {
  return (
    isApiProblem(error) && ['offline', 'timeout', 'rate_limited', 'server'].includes(error.kind)
  );
}

function createActionKey(action: RecommendationIntent['action']): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `recommendation-${action}-${globalThis.crypto.randomUUID()}`;
  }
  return `recommendation-${action}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function createTransferKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `transfer-${globalThis.crypto.randomUUID()}`;
  }
  return `transfer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function BuyLoadingScreen() {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View
        accessibilityLabel="Loading Buy actions"
        accessibilityRole="progressbar"
        style={[styles.loading, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}
      >
        <Text
          accessibilityRole="header"
          style={[theme.typography.title, { color: theme.colors.text }]}
        >
          Restock
        </Text>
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
    </AppScreen>
  );
}

function BuyFailureScreen({ error, onRetry }: Readonly<{ error: unknown; onRetry: () => void }>) {
  const theme = useAppTheme();
  const offline = isOffline(error);
  const timeout = isTimeout(error);
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <StatePanel
          actionLabel="Try again"
          description={
            offline
              ? 'Connect to the internet to load current Buy actions.'
              : timeout
                ? 'The latest Buy request took too long. Try again.'
                : (problemMessage(error) ?? 'ProcureMate could not load Buy actions.')
          }
          onAction={onRetry}
          title={
            offline ? "You're offline" : timeout ? 'Buy request timed out' : 'Buy could not load'
          }
          tone={offline ? 'offline' : timeout ? 'empty' : 'error'}
        />
      </View>
    </AppScreen>
  );
}

function BuyComingSoonScreen() {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <StatePanel
          description="Price comparison and ordering aren't switched on for your workspace yet. In the meantime, Track shows everything that's low and which room to move it from."
          title="Restock is coming soon"
          tone="empty"
        />
      </View>
    </AppScreen>
  );
}

function isRestockUnavailable(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'forbidden' && error.code === 'restock_unavailable';
}

function isOffline(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'offline';
}

function isTimeout(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'timeout';
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

const styles = StyleSheet.create({
  centered: { flex: 1, justifyContent: 'center' },
  confirmationAction: { flex: 1 },
  confirmationActions: { flexDirection: 'row', gap: 8 },
  confirmationActionWide: { flex: 2 },
  loading: { flex: 1 },
  skeleton: { height: 148 },
});
