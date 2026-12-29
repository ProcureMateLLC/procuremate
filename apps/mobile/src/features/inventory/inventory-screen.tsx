import type { MobileLocationsResponse } from '@procuremate/shared-types';
import { useRouter } from 'expo-router';
import { useInfiniteQuery } from '@tanstack/react-query';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { loadInventory, type MobileInventoryQuery } from '../../lib/api/inventory';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { InventoryFilterBar } from './inventory-filter-bar';
import { dedupeInventoryItems } from './presentation';
import { InventoryRow } from './inventory-row';

type InventoryScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  embedded?: boolean;
  filters: MobileInventoryQuery;
  locations: MobileLocationsResponse;
  onFiltersChange: (filters: MobileInventoryQuery) => void;
  onItemPress: (itemId: string) => void;
}>;

export function InventoryScreen({
  bootstrap,
  embedded = false,
  filters,
  locations,
  onFiltersChange,
  onItemPress,
}: InventoryScreenProps) {
  const theme = useAppTheme();
  const router = useRouter();
  const inventoryQuery = useInfiniteQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'inventory',
      filters,
    ),
    queryFn: ({ pageParam, signal }) =>
      loadInventory({ ...filters, cursor: pageParam }, { signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const items = dedupeInventoryItems(
    inventoryQuery.data?.pages.flatMap((page) => page.items) ?? [],
  );
  const missingLimits = items.filter((item) => item.par === null || item.par <= 0);
  const total = inventoryQuery.data?.pages[0]?.total ?? items.length;
  const retry = () => {
    void inventoryQuery.refetch();
  };
  const loadMore = async (): Promise<void> => {
    await inventoryQuery.fetchNextPage();
  };

  return (
    <AppScreen edges={embedded ? ['left', 'right'] : ['top', 'left', 'right']}>
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.lg, padding: 20, paddingTop: theme.spacing.md }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {!embedded ? (
          <View style={styles.heading}>
            <Text
              accessibilityRole="header"
              style={[theme.typography.title, { color: theme.colors.text }]}
            >
              Inventory
            </Text>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {inventoryQuery.data === undefined
                ? 'Search and filter your stock'
                : `${total} tracked ${total === 1 ? 'item' : 'items'}`}
            </Text>
          </View>
        ) : null}
        <InventoryFilterBar
          filters={filters}
          locations={locations}
          onFiltersChange={onFiltersChange}
        />
        {missingLimits.length > 0 &&
        bootstrap.role !== 'staff' &&
        bootstrap.capabilities.item_edit ? (
          <StatePanel
            title={`${missingLimits.length}${inventoryQuery.hasNextPage ? '+' : ''} ${missingLimits.length === 1 ? 'item needs' : 'items need'} stock limits`}
            description="Set a minimum so we know when to warn you."
            actionLabel="Review stock limits"
            onAction={() => router.push('/stock-limits')}
          />
        ) : null}
        {inventoryQuery.isError && !inventoryQuery.isFetchNextPageError ? (
          <StatePanel
            actionLabel="Try again"
            description={`${problemMessage(inventoryQuery.error) ?? 'Inventory may be out of date.'}`}
            onAction={retry}
            title={
              isOffline(inventoryQuery.error)
                ? "You're offline"
                : inventoryQuery.data === undefined
                  ? 'Inventory could not load'
                  : 'Inventory may be out of date'
            }
            tone={isOffline(inventoryQuery.error) ? 'offline' : 'empty'}
          />
        ) : null}
        {inventoryQuery.data === undefined ? (
          inventoryQuery.isPending ? (
            <InventoryLoadingState />
          ) : null
        ) : items.length === 0 ? (
          <EmptyInventoryState filters={filters} />
        ) : (
          <View style={[styles.list, { borderTopColor: theme.colors.border }]}>
            {items.map((item) => (
              <InventoryRow item={item} key={item.id} onPress={onItemPress} />
            ))}
          </View>
        )}
        {inventoryQuery.hasNextPage ? (
          <Button
            label="Load more"
            loading={inventoryQuery.isFetchingNextPage}
            loadingLabel="Loading more"
            onPress={loadMore}
            variant="secondary"
          />
        ) : null}
        {inventoryQuery.isFetchNextPageError ? (
          <StatePanel
            actionLabel="Try again"
            description={
              problemMessage(inventoryQuery.error) ?? 'More inventory items could not load.'
            }
            onAction={loadMore}
            title="Could not load more items"
            tone="error"
          />
        ) : null}
        <Button label="View cameras" variant="secondary" onPress={() => router.push('/cameras')} />
      </ScrollView>
    </AppScreen>
  );
}

function InventoryLoadingState() {
  const theme = useAppTheme();
  return (
    <View
      accessibilityLabel="Loading inventory"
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
  );
}

function EmptyInventoryState({ filters }: Readonly<{ filters: MobileInventoryQuery }>) {
  const filtered = hasFilters(filters);
  return (
    <StatePanel
      description={
        filtered
          ? 'Try a different search or filter to find a tracked item.'
          : 'Tracked inventory will appear here once it is available.'
      }
      title={filtered ? 'No items match these filters' : 'No inventory items yet'}
    />
  );
}

function hasFilters(filters: MobileInventoryQuery): boolean {
  return [
    filters.q,
    filters.room,
    filters.building,
    filters.status,
    filters.verdict,
    filters.review,
  ].some((value) => value !== undefined && value !== '');
}

function isOffline(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'offline';
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

const styles = StyleSheet.create({
  heading: {
    gap: 4,
  },
  list: {
    borderTopWidth: 1,
  },
  skeleton: {
    height: 88,
  },
});
