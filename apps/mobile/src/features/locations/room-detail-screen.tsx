import type {
  MobileInventoryItem,
  MobileLocationsResponse,
  MobileRoom,
} from '@procuremate/shared-types';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { useState } from 'react';

import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { StatePanel } from '../../components/ui/state-panel';
import { StatusPill } from '../../components/ui/status-pill';
import { isApiProblem } from '../../lib/api/envelope';
import { createRoomItems, loadInventory } from '../../lib/api/inventory';
import { loadLocations } from '../../lib/api/locations';
import { loadRecountPlan } from '../../lib/api/recount';
import { parseRouteUuid } from '../../lib/navigation/route-id';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { AddItemsPanel } from '../inventory/add-items-panel';
import { RoomQrSheet } from './room-qr-sheet';
import {
  dedupeInventoryItems,
  formatInventoryQuantity,
  inventoryStatusPresentation,
} from '../inventory/presentation';
import { reservedRoomLabel, roomAttentionPresentation, roomSignalLabel } from './presentation';

type RoomDetailScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  onBack: () => void;
  /** Opens the recount on this one room. */
  onCountRoom?: (roomId: string, mode?: 'review' | 'edit') => void;
  onItemPress?: (itemId: string) => void;
  roomId: string;
}>;

type FoundRoom = Readonly<{ buildingName: string; room: MobileRoom }>;

export function RoomDetailScreen({
  bootstrap,
  onBack,
  onCountRoom,
  onItemPress,
  roomId,
}: RoomDetailScreenProps) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const [qrOpen, setQrOpen] = useState(false);
  const validRoomId = parseRouteUuid(roomId);
  const locationQuery = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'locations',
    ),
    queryFn: ({ signal }) => loadLocations({ signal }),
    enabled: validRoomId !== null,
  });
  const foundRoom =
    locationQuery.data === undefined || validRoomId === null
      ? undefined
      : findRoom(locationQuery.data, validRoomId);
  const roomInventoryQuery = useInfiniteQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'inventory',
      { room: roomId },
    ),
    queryFn: ({ pageParam, signal }) => {
      if (validRoomId === null) {
        throw { kind: 'incompatible', status: 0, message: 'Invalid room ID' };
      }
      return loadInventory({ room: validRoomId, cursor: pageParam }, { signal });
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: validRoomId !== null && foundRoom !== undefined,
  });
  // How fresh this room's last count is (spec C2), read from the same plan
  // the recount walks so the two never disagree. Context, not a gate: it
  // colours nothing. Reserved rooms are not in the plan and show no line.
  const recountQuery = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'recount',
    ),
    queryFn: ({ signal }) => loadRecountPlan({ signal }),
    staleTime: 30_000,
    enabled: validRoomId !== null && bootstrap.capabilities.atomic_scan_commit,
  });
  const planRoom = recountQuery.data?.rooms.find((room) => room.id === validRoomId);
  const retryLocations = () => {
    void locationQuery.refetch();
  };
  const retryInventory = () => {
    void roomInventoryQuery.refetch();
  };
  const loadMore = async (): Promise<void> => {
    await roomInventoryQuery.fetchNextPage();
  };

  if (validRoomId === null) return <InvalidRoomScreen onBack={onBack} />;
  if (locationQuery.data === undefined) {
    if (locationQuery.isPending) return <RoomLoadingScreen onBack={onBack} />;
    return (
      <LocationsFailureScreen
        error={locationQuery.error}
        onBack={onBack}
        onRetry={retryLocations}
      />
    );
  }
  if (foundRoom === undefined) {
    if (locationQuery.isFetching) return <RoomLoadingScreen onBack={onBack} />;
    if (locationQuery.isError) {
      return (
        <LocationsFailureScreen
          error={locationQuery.error}
          onBack={onBack}
          onRetry={retryLocations}
        />
      );
    }
    return <MissingRoomScreen onBack={onBack} />;
  }

  const canManageQr = bootstrap.role !== 'staff' && foundRoom.room.reservedKind === null;
  const attention = roomAttentionPresentation(foundRoom.room);
  const reservedLabel = reservedRoomLabel(foundRoom.room.reservedKind);
  const signal = roomSignalLabel(foundRoom.room.cameraLive);
  const roomStale = locationQuery.isError;
  const canCount =
    bootstrap.capabilities.atomic_scan_commit &&
    foundRoom.room.reservedKind === null &&
    onCountRoom !== undefined;
  const pages = roomInventoryQuery.data?.pages;
  const hasInventoryData = pages !== undefined;
  const items = hasInventoryData ? dedupeInventoryItems(pages.flatMap((page) => page.items)) : [];
  const total = pages?.[0]?.total ?? items.length;
  const hasRetainedInventoryError =
    hasInventoryData && roomInventoryQuery.isError && !roomInventoryQuery.isFetchNextPageError;

  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScreenHeader
        title={foundRoom.room.name}
        onBack={onBack}
        backLabel="Back to rooms"
        action={
          canManageQr ? (
            <Button
              label="QR"
              accessibilityLabel="Room QR code"
              onPress={() => setQrOpen(true)}
              variant="quiet"
            />
          ) : undefined
        }
      />
      <FlatList
        contentContainerStyle={{ padding: theme.spacing.xl }}
        data={items}
        keyExtractor={(item) => item.id}
        ListEmptyComponent={
          <RoomInventoryEmptyState
            error={roomInventoryQuery.error}
            hasInventoryData={hasInventoryData}
            hasRetainedInventoryError={hasRetainedInventoryError}
            isPending={roomInventoryQuery.isPending}
            onRetry={retryInventory}
          />
        }
        ListFooterComponent={
          <RoomInventoryFooter
            error={roomInventoryQuery.error}
            hasInventoryData={hasInventoryData}
            hasNextPage={roomInventoryQuery.hasNextPage}
            hasRetainedInventoryError={hasRetainedInventoryError}
            isFetchNextPageError={roomInventoryQuery.isFetchNextPageError}
            isFetchingNextPage={roomInventoryQuery.isFetchingNextPage}
            onLoadMore={loadMore}
            onRetry={retryInventory}
          />
        }
        ListHeaderComponent={
          <View style={[styles.listHeader, { marginBottom: theme.spacing.xl }]}>
            <View style={styles.heading}>
              <View style={styles.badges}>
                <StatusPill kind={attention.kind} label={attention.label} />
                {reservedLabel === null ? null : (
                  <StatusPill kind="neutral" label={reservedLabel} />
                )}
              </View>
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                {foundRoom.buildingName}
              </Text>
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                {signal}
              </Text>
              {planRoom === undefined ? null : (
                <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                  {planRoom.freshness.sublabel === null
                    ? planRoom.freshness.label
                    : `${planRoom.freshness.label} · ${planRoom.freshness.sublabel}`}
                </Text>
              )}
            </View>

            {canCount ? (
              <View style={{ gap: theme.spacing.sm }}>
                <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                  Is this room still accurate?
                </Text>
                <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                  Review the current counts, or correct what is on the shelf.
                </Text>
                <View style={{ flexDirection: 'row', gap: theme.spacing.sm }}>
                  <View style={{ flex: 1 }}>
                    <Button
                      label="Review room accuracy"
                      onPress={() => onCountRoom(validRoomId, 'review')}
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Button
                      label="Edit counts"
                      onPress={() => onCountRoom(validRoomId, 'edit')}
                      variant="secondary"
                    />
                  </View>
                </View>
              </View>
            ) : null}

            {roomStale ? (
              <StatePanel
                actionLabel="Try again"
                description={
                  problemMessage(locationQuery.error) ??
                  'Showing the last room information available.'
                }
                onAction={retryLocations}
                title={
                  isOffline(locationQuery.error)
                    ? "You're offline"
                    : 'Room details may be out of date'
                }
                tone={isOffline(locationQuery.error) ? 'offline' : 'empty'}
              />
            ) : null}

            <View style={styles.inventoryHeading}>
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                INVENTORY
              </Text>
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                {`${total} tracked ${total === 1 ? 'item' : 'items'}`}
              </Text>
            </View>

            {/*
              The room-scoped add entry — reserved rooms (Unassigned, Receiving)
              are staging areas the product nudges people to empty, so stock is
              never typed INTO them from here.
            */}
            {bootstrap.capabilities.onboarding_capture && foundRoom.room.reservedKind === null ? (
              <AddItemsPanel
                bootstrap={bootstrap}
                roomName={foundRoom.room.name}
                submit={async (lines, requestKey) => {
                  // The key comes from the form, which holds it stable across
                  // retries and rotates it only on success — minting here
                  // would hand every retry a fresh key and double-count a
                  // batch whose response was lost.
                  await createRoomItems({
                    roomId: validRoomId,
                    lines,
                    requestKey,
                  });
                  await Promise.all(
                    mobileInvalidationPlan(
                      {
                        userId: bootstrap.user.id,
                        organizationId: bootstrap.organization.id,
                      },
                      'inventory',
                    ).map((queryKey) => queryClient.invalidateQueries({ queryKey })),
                  );
                }}
              />
            ) : null}
          </View>
        }
        renderItem={({ item }) => <RoomInventoryItemRow item={item} onPress={onItemPress} />}
        showsVerticalScrollIndicator={false}
        testID="room-inventory-list"
      />
      {qrOpen && canManageQr ? (
        <RoomQrSheet bootstrap={bootstrap} roomId={validRoomId} onClose={() => setQrOpen(false)} />
      ) : null}
    </AppScreen>
  );
}

function RoomInventoryEmptyState({
  error,
  hasInventoryData,
  hasRetainedInventoryError,
  isPending,
  onRetry,
}: Readonly<{
  error: unknown;
  hasInventoryData: boolean;
  hasRetainedInventoryError: boolean;
  isPending: boolean;
  onRetry: () => void;
}>) {
  if (!hasInventoryData) {
    if (isPending) return <RoomInventoryLoading />;
    return <InventoryFailurePanel error={error} onRetry={onRetry} />;
  }
  if (hasRetainedInventoryError) return null;
  return (
    <StatePanel
      description="Inventory will appear here when it is tracked in this room."
      title="Nothing tracked in this room"
    />
  );
}

function RoomInventoryFooter({
  error,
  hasInventoryData,
  hasNextPage,
  hasRetainedInventoryError,
  isFetchNextPageError,
  isFetchingNextPage,
  onLoadMore,
  onRetry,
}: Readonly<{
  error: unknown;
  hasInventoryData: boolean;
  hasNextPage: boolean;
  hasRetainedInventoryError: boolean;
  isFetchNextPageError: boolean;
  isFetchingNextPage: boolean;
  onLoadMore: () => Promise<void>;
  onRetry: () => void;
}>) {
  if (!hasInventoryData) return null;
  if (hasRetainedInventoryError) {
    return (
      <View style={styles.listFooter}>
        <StatePanel
          actionLabel="Try again"
          description={problemMessage(error) ?? 'Showing the last inventory information available.'}
          onAction={onRetry}
          title={isOffline(error) ? "You're offline" : 'Room inventory may be out of date'}
          tone={isOffline(error) ? 'offline' : 'empty'}
        />
      </View>
    );
  }
  if (isFetchNextPageError) {
    return (
      <View style={styles.listFooter}>
        <StatePanel
          actionLabel="Try again"
          description={problemMessage(error) ?? 'More inventory items could not load.'}
          onAction={onLoadMore}
          title="Could not load more items"
          tone="error"
        />
      </View>
    );
  }
  if (!hasNextPage) return null;
  return (
    <View style={styles.listFooter}>
      <Button
        label="Load more"
        loading={isFetchingNextPage}
        loadingLabel="Loading more"
        onPress={onLoadMore}
        variant="secondary"
      />
    </View>
  );
}

function findRoom(locations: MobileLocationsResponse, roomId: string): FoundRoom | undefined {
  for (const building of locations.buildings) {
    const room = building.rooms.find((candidate) => candidate.id === roomId);
    if (room !== undefined) return { buildingName: building.name, room };
  }
  return undefined;
}

function RoomInventoryItemRow({
  item,
  onPress,
}: Readonly<{ item: MobileInventoryItem; onPress?: (itemId: string) => void }>) {
  const theme = useAppTheme();
  const status = inventoryStatusPresentation(item);
  const quantity = `${formatInventoryQuantity(item.quantityOnHand, item.unit)} on hand${item.par === null ? '' : ` · target level ${formatInventoryQuantity(item.par, item.unit)}`}`;

  const body = (
    <>
      <View style={styles.itemCopy}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {item.displayName}
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {quantity}
        </Text>
      </View>
      <View style={styles.itemBadges}>
        <StatusPill kind={status.kind} label={status.label} />
      </View>
    </>
  );

  // Tappable when the route provides a destination: a row showing a Buy or
  // Move verdict must reach the item detail where those actions live, not
  // strand the person one tap short of it (they had to back out to Track and
  // search for the item again).
  if (onPress !== undefined) {
    return (
      <Pressable
        accessibilityHint="Opens this item's current inventory details"
        accessibilityLabel={`${item.displayName}, ${quantity}, ${status.label}`}
        accessibilityRole="button"
        onPress={() => onPress(item.id)}
        style={({ pressed }) => [
          styles.inventoryRow,
          {
            borderBottomColor: theme.colors.border,
            minHeight: theme.sizing.minimumTouchTarget,
            opacity: pressed ? 0.82 : 1,
            paddingVertical: theme.spacing.lg,
          },
        ]}
      >
        {body}
      </Pressable>
    );
  }

  return (
    <View
      accessibilityLabel={`${item.displayName}, ${quantity}, ${status.label}`}
      accessibilityRole="summary"
      style={[
        styles.inventoryRow,
        { borderBottomColor: theme.colors.border, paddingVertical: theme.spacing.lg },
      ]}
    >
      {body}
    </View>
  );
}

function InvalidRoomScreen({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <Button label="Back to rooms" onPress={onBack} variant="quiet" />
        <StatePanel
          description="This room link is invalid. Return to Rooms and choose a room again."
          title="Invalid room link"
          tone="error"
        />
      </View>
    </AppScreen>
  );
}

function MissingRoomScreen({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <Button label="Back to rooms" onPress={onBack} variant="quiet" />
        <StatePanel
          description="This room is no longer available. Return to Rooms and choose another room."
          title="Room not found"
          tone="error"
        />
      </View>
    </AppScreen>
  );
}

function RoomLoadingScreen({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.loading, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back to rooms" onPress={onBack} variant="quiet" />
        <View
          accessibilityLabel="Loading room details"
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

function RoomInventoryLoading() {
  const theme = useAppTheme();
  return (
    <View
      accessibilityLabel="Loading room inventory"
      accessibilityRole="progressbar"
      style={[styles.loading, { gap: theme.spacing.md }]}
    >
      {[0, 1].map((index) => (
        <View
          key={index}
          style={[
            styles.skeleton,
            { backgroundColor: theme.colors.surfaceMuted, borderRadius: theme.radii.lg },
          ]}
        />
      ))}
    </View>
  );
}

function LocationsFailureScreen({
  error,
  onBack,
  onRetry,
}: Readonly<{ error: unknown; onBack: () => void; onRetry: () => void }>) {
  const theme = useAppTheme();
  const offline = isOffline(error);
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <Button label="Back to rooms" onPress={onBack} variant="quiet" />
        <StatePanel
          actionLabel="Try again"
          description={
            offline
              ? 'Connect to the internet to load the latest room information.'
              : (problemMessage(error) ?? 'ProcureMate could not load this room.')
          }
          onAction={onRetry}
          title={offline ? "You're offline" : 'Room could not load'}
          tone={offline ? 'offline' : 'error'}
        />
      </View>
    </AppScreen>
  );
}

function InventoryFailurePanel({
  error,
  onRetry,
}: Readonly<{ error: unknown; onRetry: () => void }>) {
  const offline = isOffline(error);
  return (
    <StatePanel
      actionLabel="Try again"
      description={
        offline
          ? 'Connect to the internet to load the latest room inventory.'
          : (problemMessage(error) ?? 'ProcureMate could not load this room inventory.')
      }
      onAction={onRetry}
      title={offline ? "You're offline" : 'Room inventory could not load'}
      tone={offline ? 'offline' : 'error'}
    />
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
  inventoryHeading: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  inventoryRow: {
    alignItems: 'center',
    borderBottomWidth: 1,
    flexDirection: 'row',
    gap: 12,
  },
  itemBadges: {
    alignItems: 'flex-end',
    gap: 6,
  },
  itemCopy: {
    flex: 1,
    gap: 3,
  },
  loading: {
    flex: 1,
  },
  listFooter: {
    marginTop: 12,
  },
  listHeader: {
    gap: 24,
  },
  skeleton: {
    height: 88,
  },
});
