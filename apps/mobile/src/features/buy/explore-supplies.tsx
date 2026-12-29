import { useInfiniteQuery } from '@tanstack/react-query';
import type { MobileActions } from '@procuremate/shared-types';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { ProductImage } from '../../components/ui/product-image';
import { StatusPill } from '../../components/ui/status-pill';
import { StatePanel } from '../../components/ui/state-panel';
import { loadInventory } from '../../lib/api/inventory';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import {
  dedupeInventoryItems,
  formatInventoryQuantity,
  inventoryStatusPresentation,
} from '../inventory/presentation';
import { formatMoney } from './presentation';
import { ShoppingSections } from './shopping-sections';
import { StoreSearch } from './store-search';

// The product-search route answers only from three characters, and each search
// is paid for, so shorter words never offer one.
const MIN_STORE_SEARCH_LENGTH = 3;

export function ExploreSupplies({
  bootstrap,
  onItemPress,
  actions,
  search,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  onItemPress: (itemId: string) => void;
  actions: MobileActions;
  search: string;
}>) {
  const theme = useAppTheme();
  const [gridWidth, setGridWidth] = useState(0);
  const words = search.trim();
  const filters = { ...(words ? { q: words } : {}), limit: 30 };
  const query = useInfiniteQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'inventory',
      filters,
    ),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      loadInventory({ ...filters, ...(pageParam ? { cursor: pageParam } : {}) }, { signal }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = dedupeInventoryItems(query.data?.pages.flatMap((page) => page.items) ?? []);
  const cardWidth = gridWidth > 0 ? (gridWidth - theme.spacing.md) / 2 : '47%';
  return (
    <View style={{ gap: theme.spacing.md }}>
      {words === '' ? <ShoppingSections bootstrap={bootstrap} onItemPress={onItemPress} /> : null}
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        Supplies for {bootstrap.organization.name}
      </Text>
      {query.isPending ? (
        <StatePanel
          title="Loading supplies"
          description="Finding your workspace's tracked items."
        />
      ) : null}
      {query.isError ? (
        <StatePanel
          title="Supplies could not refresh"
          description="Try again to load current stock and item details."
          actionLabel="Try again"
          onAction={() => void query.refetch()}
          tone="error"
        />
      ) : null}
      {!query.isPending && !query.isError && items.length === 0 ? (
        <StatePanel
          title="No supplies found"
          description="Try another search, or add supplies from Track."
        />
      ) : null}
      <View
        testID="explore-product-grid"
        onLayout={({ nativeEvent }) => setGridWidth(nativeEvent.layout.width)}
        style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing.md }}
      >
        {items.map((item) => {
          const buy = actions.buys.find(
            (entry) =>
              entry.inventoryItemId === item.id ||
              (item.canonicalItemId !== null && entry.canonicalItemId === item.canonicalItemId),
          );
          const status = inventoryStatusPresentation(item);
          return (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              accessibilityLabel={`${item.displayName}, ${status.label}, ${item.room?.name ?? 'No room'}`}
              onPress={() => onItemPress(item.id)}
              style={({ pressed }) => ({
                width: cardWidth,
                borderWidth: 1,
                borderColor:
                  status.kind === 'critical' || status.kind === 'low'
                    ? theme.colors.low
                    : theme.colors.border,
                borderRadius: theme.radii.lg,
                padding: theme.spacing.md,
                gap: theme.spacing.sm,
                backgroundColor: theme.colors.surface,
                opacity: pressed ? 0.8 : 1,
              })}
            >
              <View
                style={{
                  alignItems: 'center',
                  paddingVertical: theme.spacing.md,
                  backgroundColor: theme.colors.surfaceMuted,
                  borderRadius: theme.radii.md,
                }}
              >
                <ProductImage
                  name={item.displayName}
                  sourceUrl={buy?.offer?.sourceUrl ?? null}
                  size={88}
                />
              </View>
              <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                {item.displayName}
              </Text>
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                {formatInventoryQuantity(item.quantityOnHand, item.unit)} on hand ·{' '}
                {item.room?.name ?? 'No room'}
              </Text>
              {buy?.offer ? (
                <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                  {formatMoney(buy.offer.unitPrice)} each
                </Text>
              ) : null}
              <StatusPill kind={status.kind} label={status.label} />
            </Pressable>
          );
        })}
      </View>
      {query.hasNextPage ? (
        <Button
          disabled={query.isFetchingNextPage}
          label={query.isFetchingNextPage ? 'Loading...' : 'More supplies'}
          variant="secondary"
          onPress={() => void query.fetchNextPage()}
        />
      ) : null}
      {words.length >= MIN_STORE_SEARCH_LENGTH && bootstrap.role !== 'staff' ? (
        <StoreSearch query={words} />
      ) : null}
    </View>
  );
}
