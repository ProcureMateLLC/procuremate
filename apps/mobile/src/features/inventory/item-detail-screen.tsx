import { buildRestockArgusPrompt } from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { ItemBuying } from './item-buying';
import { StockLimitForm } from './stock-limit-form';
import { ScreenHeader } from '../../components/ui/screen-header';
import { ScreenModal } from '../../components/ui/screen-modal';
import { AppScreen } from '../../components/ui/app-screen';
import { ProductImage } from '../../components/ui/product-image';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import { StatusPill } from '../../components/ui/status-pill';
import { loadItemBuying, saveWatchedStores } from '../../lib/api/buying';
import { isApiProblem } from '../../lib/api/envelope';
import { loadItemDetail, removeItem, restoreItem, undoChange } from '../../lib/api/inventory';
import { commitScanCount } from '../../lib/api/scan';
import { parseRouteUuid } from '../../lib/navigation/route-id';
import {
  mobileInvalidationPlan,
  type MobileInvalidationAction,
} from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import {
  formatInventoryQuantity,
  inventoryStatusPresentation,
  itemVerdictPresentation,
} from './presentation';

type ItemDetailScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  itemId: string;
  /** Opens Argus with this text as an editable draft; the person taps Send. */
  onAskArgus: (query: string) => void;
  onBack: () => void;
  onBuyPress: () => void;
  onComparePress: () => void;
  onCorrectCount?: typeof commitScanCount;
  onMovePress: () => void;
  onRemove?: typeof removeItem;
  onRestore?: typeof restoreItem;
  onTimelinePress: () => void;
  onUndo?: typeof undoChange;
}>;

export function ItemDetailScreen({
  bootstrap,
  itemId,
  onAskArgus,
  onBack,
  onBuyPress,
  onComparePress,
  onCorrectCount = commitScanCount,
  onMovePress,
  onRemove = removeItem,
  onRestore = restoreItem,
  onTimelinePress,
  onUndo = undoChange,
}: ItemDetailScreenProps) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const validItemId = parseRouteUuid(itemId);
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const itemQuery = useQuery({
    queryKey: mobileProductQueryKey(scope, 'inventory-item', itemId),
    queryFn: ({ signal }) => {
      if (validItemId === null) {
        throw { kind: 'incompatible', status: 0, message: 'Invalid route ID' };
      }
      return loadItemDetail(validItemId, { signal });
    },
    enabled: validItemId !== null,
  });
  // Prices, reorder date and store choices (PM-539/540). Restock-gated on the
  // server: a workspace without it answers `restock_unavailable`, and the
  // detail keeps its best verified offer instead.
  const buyingQuery = useQuery({
    queryKey: mobileProductQueryKey(scope, 'item-buying', itemId),
    queryFn: ({ signal }) => loadItemBuying(itemId, { signal }),
    enabled: validItemId !== null,
  });
  // The room this item sits in, remembered from the last load: the removed
  // state has to name it without asking the server again.
  const [removed, setRemoved] = useState<{ roomName: string } | null>(null);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // Each "Set a target" on the reorder card remounts the item's one
  // stock-limit form already open, rather than showing a second target form.
  const [targetFormRequests, setTargetFormRequests] = useState(0);
  const invalidate = (action: Extract<MobileInvalidationAction, 'inventory' | 'watch'>) =>
    Promise.all(
      mobileInvalidationPlan(scope, action).map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    );
  const retry = () => {
    void itemQuery.refetch();
  };

  if (validItemId === null) return <InvalidItemScreen onBack={onBack} />;
  if (itemQuery.data === undefined) {
    if (itemQuery.isPending) return <ItemDetailLoadingScreen onBack={onBack} />;
    return <ItemDetailFailureScreen error={itemQuery.error} onBack={onBack} onRetry={retry} />;
  }

  const { bestOffer, item, recentActivity } = itemQuery.data;
  const status = inventoryStatusPresentation(item);
  const verdict = itemVerdictPresentation(item.verdict);
  const location = [item.room?.name, item.building?.name].filter(Boolean).join(' · ');
  const canEdit = bootstrap.capabilities.item_edit;
  const canCorrect = bootstrap.capabilities.atomic_scan_commit && item.room !== null;
  const canSetTarget = canEdit && bootstrap.role !== 'staff';
  // Argus finds the best way to make a purchase for the people who can place
  // one — only once the buying read has answered, which proves Restock is on
  // (the web shows its button only with Restock enabled, too).
  const askArgus =
    item.verdict === 'restock' && bootstrap.role !== 'staff'
      ? () =>
          onAskArgus(
            buildRestockArgusPrompt({
              name: item.displayName,
              building: item.building?.name ?? null,
            }),
          )
      : null;
  const saveWatched = async (vendorIds: string[]) => {
    const receipt = await saveWatchedStores({ itemId: item.id, vendorIds });
    void invalidate('watch');
    return receipt;
  };

  // Rendered from the item as it was last loaded — the detail read filters
  // removed rows, so refetching here would 404 the person who just removed it.
  // The caches are refreshed on the way out instead: after a restore, or Back.
  if (removed !== null) {
    return (
      <AppScreen edges={['top', 'left', 'right']}>
        <View style={[styles.centered, { padding: theme.spacing.xl }]}>
          <Button
            label="Back to inventory"
            onPress={() => {
              void invalidate('inventory');
              onBack();
            }}
            variant="quiet"
          />
          <StatePanel
            actionLabel="Restore"
            description={`${item.displayName} was removed from ${removed.roomName}. Restore it if that was a mistake.`}
            onAction={() => {
              void onRestore({ itemId: item.id })
                .then(async () => {
                  setRemoved(null);
                  setNotice(null);
                  await invalidate('inventory');
                })
                .catch(() => setNotice('Could not restore this item. Try again.'));
            }}
            title="Item removed"
            tone="success"
          />
          {notice === null ? null : (
            <Text
              accessibilityRole="alert"
              style={[theme.typography.body, { color: theme.colors.critical }]}
            >
              {notice}
            </Text>
          )}
        </View>
      </AppScreen>
    );
  }

  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScreenHeader title={item.displayName} onBack={onBack} backLabel="Back to inventory" />
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.xl, padding: theme.spacing.xl }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View
          style={{
            alignItems: 'center',
            backgroundColor: theme.colors.surfaceMuted,
            borderRadius: 16,
            padding: 12,
          }}
        >
          <ProductImage
            name={item.displayName}
            sourceUrl={bestOffer?.sourceUrl ?? null}
            size={150}
          />
        </View>
        <View style={styles.heading}>
          <View style={styles.badges}>
            <StatusPill kind={status.kind} label={status.label} />
          </View>
          <Text
            accessibilityRole="header"
            style={[theme.typography.title, { color: theme.colors.text }]}
          >
            {item.displayName}
          </Text>
          {location === '' ? null : (
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {location}
            </Text>
          )}
          {[item.brand, item.category].filter(Boolean).length === 0 ? null : (
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {[item.brand, item.category].filter(Boolean).join(' · ')}
            </Text>
          )}
        </View>

        <View testID="item-stock-summary" style={{ gap: 8, backgroundColor: theme.colors.canvas }}>
          <Text
            style={[theme.typography.display, { color: theme.colors.text }]}
          >{`${formatInventoryQuantity(item.quantityOnHand, item.unit)} on hand`}</Text>
          {item.par !== null && item.par > 0 ? (
            <View
              accessibilityRole="progressbar"
              accessibilityLabel="Stock compared with minimum"
              accessibilityValue={{
                min: 0,
                max: item.par,
                now: Math.min(item.quantityOnHand, item.par),
                text: `${item.quantityOnHand} of ${item.par}`,
              }}
              style={{
                height: 8,
                borderRadius: 4,
                backgroundColor: theme.colors.surfaceMuted,
                overflow: 'hidden',
              }}
            >
              <View
                style={{
                  height: '100%',
                  width: `${Math.max(0, Math.min(100, (item.quantityOnHand / item.par) * 100))}%`,
                  backgroundColor: theme.colors.aqua,
                }}
              />
            </View>
          ) : null}
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {item.par === null || item.par <= 0
              ? 'Minimum not set'
              : `Minimum ${formatInventoryQuantity(item.par, item.unit)}`}
          </Text>
        </View>

        {canSetTarget ? (
          <StockLimitForm
            initiallyOpen={targetFormRequests > 0}
            itemId={item.id}
            key={targetFormRequests}
            par={item.par}
            unit={item.unit}
            item={item}
            onSaved={() => invalidate('inventory')}
          />
        ) : null}

        {canCorrect && item.room !== null ? (
          <CorrectCount
            itemId={item.id}
            itemName={item.displayName}
            onCorrectCount={onCorrectCount}
            onSaved={() => invalidate('inventory')}
            quantityOnHand={item.quantityOnHand}
            roomId={item.room.id}
          />
        ) : null}

        <View style={styles.section}>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            CURRENT STATUS
          </Text>
          {item.pendingReviewCount > 0 ? (
            <StatusPill
              kind="review"
              label={`${item.pendingReviewCount} pending review${item.pendingReviewCount === 1 ? '' : 's'}`}
            />
          ) : null}
          {item.conflictOpenId === null ? null : (
            <StatusPill kind="critical" label="Open conflict" />
          )}
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            {verdict.label === 'Move'
              ? 'Use available stock in this building before buying more.'
              : verdict.label === 'Buy'
                ? 'This item needs a purchase to reach its room target level.'
                : item.par === null || item.par <= 0
                  ? 'Set a stock limit to know when this room needs more.'
                  : 'This room has enough stock for its target.'}
          </Text>
        </View>

        {notice === null ? null : (
          <Text
            accessibilityRole="alert"
            style={[theme.typography.body, { color: theme.colors.critical }]}
          >
            {notice}
          </Text>
        )}

        <View style={styles.actions}>
          {item.verdict === 'restock' ? (
            <Button label="Review purchase action" onPress={onBuyPress} />
          ) : null}
          {item.verdict === 'move' ? (
            <Button label="Review internal move" onPress={onMovePress} />
          ) : null}
          <Button label="View item timeline" onPress={onTimelinePress} variant="secondary" />
          {!canEdit ? null : confirmingRemove ? (
            <Card>
              <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                {`Remove ${item.displayName} from ${item.room?.name ?? 'this room'}?`}
              </Text>
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                Its history stays, and you can restore it right after.
              </Text>
              <Button
                label={`Remove ${item.displayName}`}
                onPress={() => {
                  void onRemove({ itemId: item.id })
                    .then(() => {
                      setConfirmingRemove(false);
                      setNotice(null);
                      setRemoved({ roomName: item.room?.name ?? 'this room' });
                    })
                    .catch(() => setNotice('Could not remove this item. Try again.'));
                }}
                variant="primary"
              />
              <Button
                label="Keep it"
                onPress={() => {
                  setConfirmingRemove(false);
                  setNotice(null);
                }}
                variant="quiet"
              />
            </Card>
          ) : (
            <Button
              label="Remove from this room"
              onPress={() => setConfirmingRemove(true)}
              variant="quiet"
            />
          )}
        </View>

        {buyingQuery.data === undefined ? (
          <>
            <View style={styles.section}>
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                BEST VERIFIED OFFER
              </Text>
              {bestOffer === null ? (
                <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                  No verified offer yet
                </Text>
              ) : (
                <View style={styles.offer}>
                  <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                    {bestOffer.vendorName}
                  </Text>
                  <Text style={[theme.typography.body, { color: theme.colors.text }]}>
                    {`${formatPrice(bestOffer.unitPrice)} per ${item.unit ?? 'unit'}`}
                  </Text>
                  {bestOffer.sourceUrl === null ? null : (
                    <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                      Verified source available
                    </Text>
                  )}
                </View>
              )}
            </View>
            {/* Restock switched off is "coming soon", not a failure. */}
            {buyingQuery.isError && !isRestockUnavailable(buyingQuery.error) ? (
              <StatePanel
                actionLabel="Try again"
                description={
                  isOffline(buyingQuery.error)
                    ? 'Connect to the internet to see prices and when to reorder.'
                    : "ProcureMate couldn't load prices and the reorder date."
                }
                onAction={() => {
                  void buyingQuery.refetch();
                }}
                title="Buying details couldn't load"
                tone={isOffline(buyingQuery.error) ? 'offline' : 'error'}
              />
            ) : null}
          </>
        ) : (
          <ItemBuying
            buying={buyingQuery.data}
            onAskArgus={askArgus}
            onComparePress={onComparePress}
            onSaveWatched={saveWatched}
            onSetTarget={
              canSetTarget ? () => setTargetFormRequests((requests) => requests + 1) : null
            }
            unit={item.unit}
          />
        )}

        <View style={styles.section}>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            RECENT ACTIVITY
          </Text>
          {recentActivity.length === 0 ? (
            <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
              No recent activity yet
            </Text>
          ) : (
            recentActivity.map((activity) => (
              <View
                key={activity.id}
                style={[
                  styles.activity,
                  {
                    borderColor: theme.colors.border,
                    borderRadius: theme.radii.md,
                    padding: theme.spacing.md,
                  },
                ]}
              >
                <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                  {activity.label}
                </Text>
                <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                  {activity.detail}
                </Text>
                {canEdit && activity.undoable ? (
                  <Button
                    label="Undo this change"
                    onPress={() => {
                      void onUndo({ changeId: activity.id })
                        .then(async () => {
                          setNotice(null);
                          await invalidate('inventory');
                        })
                        .catch(() => setNotice('Could not undo that change. Try again.'));
                    }}
                    variant="quiet"
                  />
                ) : null}
              </View>
            ))
          )}
        </View>
      </ScrollView>
    </AppScreen>
  );
}

/**
 * Types what is actually on the shelf, through the same scan-commit seam the
 * camera flow uses — a typed count always wins over a detected one.
 *
 * A replay key belongs to one exact item/room/count payload. Retrying that
 * payload after a lost response replays its receipt; changing the count starts
 * a new command so an old receipt cannot stand in for the person's new intent.
 */
function CorrectCount({
  itemId,
  itemName,
  onCorrectCount,
  onSaved,
  quantityOnHand,
  roomId,
}: Readonly<{
  itemId: string;
  itemName: string;
  onCorrectCount: typeof commitScanCount;
  onSaved: () => Promise<unknown>;
  quantityOnHand: number;
  roomId: string;
}>) {
  const theme = useAppTheme();
  const [draft, setDraft] = useState(String(quantityOnHand));
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [state, setState] = useState<'idle' | 'saved' | 'failed'>('idle');
  const attempt = useRef<{ key: string; signature: string } | null>(null);
  const inFlight = useRef(false);
  const parsed = Number(draft);
  const valid = draft.trim() !== '' && Number.isInteger(parsed) && parsed >= 0;
  const unchanged = valid && parsed === quantityOnHand;

  async function save() {
    if (!valid || inFlight.current) return;
    const signature = JSON.stringify([roomId, itemId, parsed]);
    if (attempt.current?.signature !== signature) {
      attempt.current = { key: mintCountKey(), signature };
    }
    inFlight.current = true;
    setSaving(true);
    setState('idle');
    try {
      await onCorrectCount({
        idempotencyKey: attempt.current.key,
        roomId,
        lines: [{ inventory_item_id: itemId, counted_quantity: parsed }],
      });
      attempt.current = null;
      setState('saved');
      await onSaved();
    } catch {
      setState('failed');
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  if (!open)
    return (
      <Button
        label="Correct count"
        variant="secondary"
        onPress={() => {
          setDraft(String(quantityOnHand));
          setOpen(true);
        }}
      />
    );

  return (
    <ScreenModal
      visible
      onRequestClose={() => {
        if (!saving) setOpen(false);
      }}
      animationType="slide"
    >
      <AppScreen>
        <ScreenHeader
          title="Correct count"
          onBack={saving ? undefined : () => setOpen(false)}
          backLabel="Back to item"
        />
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ gap: theme.spacing.lg, padding: theme.spacing.xl }}
        >
          <Text style={[theme.typography.title, { color: theme.colors.text }]}>{itemName}</Text>
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
            Correct the count
          </Text>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            Type what is actually on the shelf. This always wins.
          </Text>
          <Input
            accessibilityLabel={`Count on hand for ${itemName}`}
            editable={!saving}
            error={draft.trim() === '' || valid ? undefined : 'Enter a whole number, 0 or more.'}
            keyboardType="number-pad"
            label="Count on hand"
            onChangeText={(text) => {
              setDraft(text);
              setState('idle');
            }}
            value={draft}
          />
          {state === 'failed' ? (
            <Text
              accessibilityRole="alert"
              style={[theme.typography.body, { color: theme.colors.critical }]}
            >
              Could not save that count. Try again.
            </Text>
          ) : null}
          {state === 'saved' ? (
            <Text style={[theme.typography.body, { color: theme.colors.healthy }]}>
              Count saved
            </Text>
          ) : null}
          <Button
            disabled={!valid || unchanged}
            label="Save count"
            loading={saving}
            loadingLabel="Saving count"
            onPress={() => void save()}
            variant="secondary"
          />
          <Button label="Done" variant="quiet" disabled={saving} onPress={() => setOpen(false)} />
        </ScrollView>
      </AppScreen>
    </ScreenModal>
  );
}

function mintCountKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `item-count-${globalThis.crypto.randomUUID()}`;
  }
  return `item-count-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function InvalidItemScreen({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <Button label="Back to inventory" onPress={onBack} variant="quiet" />
        <StatePanel
          description="This item link is invalid. Return to Inventory and choose an item again."
          title="Invalid item link"
          tone="error"
        />
      </View>
    </AppScreen>
  );
}

function ItemDetailLoadingScreen({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.loading, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back to inventory" onPress={onBack} variant="quiet" />
        <View
          accessibilityLabel="Loading item details"
          accessibilityRole="progressbar"
          style={{ gap: theme.spacing.lg }}
        >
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

function ItemDetailFailureScreen({
  error,
  onBack,
  onRetry,
}: Readonly<{ error: unknown; onBack: () => void; onRetry: () => void }>) {
  const theme = useAppTheme();
  const offline = isOffline(error);
  const missing = isNotFound(error);
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <Button label="Back to inventory" onPress={onBack} variant="quiet" />
        <StatePanel
          actionLabel={missing ? undefined : 'Try again'}
          description={
            missing
              ? 'This item may have been removed or is no longer available to you.'
              : offline
                ? 'Connect to the internet to load this item.'
                : (problemMessage(error) ?? 'ProcureMate could not load this item.')
          }
          onAction={missing ? undefined : onRetry}
          title={missing ? 'Item not found' : offline ? "You're offline" : 'Item could not load'}
          tone={offline ? 'offline' : 'error'}
        />
      </View>
    </AppScreen>
  );
}

function formatPrice(price: number): string {
  return `$${price.toFixed(2)}`;
}

function isOffline(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'offline';
}

function isNotFound(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'not_found';
}

function isRestockUnavailable(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'forbidden' && error.code === 'restock_unavailable';
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

const styles = StyleSheet.create({
  actions: {
    gap: 8,
  },
  activity: {
    borderWidth: 1,
    gap: 4,
  },
  badges: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  centered: {
    flex: 1,
    justifyContent: 'center',
  },
  heading: {
    gap: 6,
  },
  loading: {
    flex: 1,
  },
  offer: {
    gap: 4,
  },
  section: {
    gap: 8,
  },
  skeleton: {
    height: 92,
  },
});
