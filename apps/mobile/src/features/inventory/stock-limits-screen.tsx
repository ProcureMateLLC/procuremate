import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { MobileInventoryItem } from '@procuremate/shared-types';
import { FlatList, Text, View } from 'react-native';
import { AppScreen } from '../../components/ui/app-screen';
import { ScreenHeader } from '../../components/ui/screen-header';
import { MenuRow } from '../../components/ui/menu-row';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import { loadInventory } from '../../lib/api/inventory';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { StockLimitForm } from './stock-limit-form';
import { dedupeInventoryItems } from './presentation';

export function StockLimitsScreen({
  bootstrap,
  onBack,
}: Readonly<{ bootstrap: ReadyMobileBootstrap; onBack: () => void }>) {
  const theme = useAppTheme();
  const client = useQueryClient();
  const [term, setTerm] = useState('');
  const [selected, setSelected] = useState<MobileInventoryItem | null>(null);
  const canEdit = bootstrap.role !== 'staff' && bootstrap.capabilities.item_edit;
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const query = useInfiniteQuery({
    queryKey: mobileProductQueryKey(scope, 'inventory', 'stock-limits', term),
    queryFn: ({ pageParam, signal }) =>
      loadInventory({ q: term.trim() || undefined, cursor: pageParam }, { signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const refresh = () =>
    Promise.all(
      mobileInvalidationPlan(scope, 'inventory').map((queryKey) =>
        client.invalidateQueries({ queryKey }),
      ),
    );
  return (
    <AppScreen>
      <ScreenHeader title="Stock limits" onBack={onBack} backLabel="Back to workspace settings" />
      <FlatList
        data={dedupeInventoryItems(query.data?.pages.flatMap((page) => page.items) ?? [])}
        keyExtractor={(item) => item.id}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: theme.spacing.xl, gap: theme.spacing.lg }}
        ListHeaderComponent={
          <View style={{ gap: theme.spacing.lg }}>
            <Input label="Find an item" value={term} onChangeText={setTerm} />
            {query.isError ? (
              <StatePanel
                title="Stock limits could not load"
                description="Reconnect and try again."
                actionLabel="Try again"
                onAction={() => void query.refetch()}
                tone="error"
              />
            ) : null}
          </View>
        }
        renderItem={({ item }) =>
          canEdit ? (
            <MenuRow
              title={item.displayName}
              detail={[
                item.room?.name,
                item.building?.name,
                item.par && item.par > 0
                  ? `Minimum ${item.par} ${item.unit ?? ''}`
                  : 'Set stock limit',
              ]
                .filter(Boolean)
                .join(' · ')}
              onPress={() => setSelected(item)}
            />
          ) : (
            <View style={{ gap: 4 }}>
              <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                {item.displayName}
              </Text>
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                {item.par && item.par > 0
                  ? `Minimum ${item.par} ${item.unit ?? ''}`
                  : 'Ask a manager to set the stock limit.'}
              </Text>
            </View>
          )
        }
        ListEmptyComponent={
          query.isPending ? (
            <Text accessibilityRole="progressbar">Loading stock limits…</Text>
          ) : (
            <StatePanel
              title="No matching items"
              description="Try another name, or add items from Track."
            />
          )
        }
        onEndReached={() => {
          if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage();
        }}
      />
      {selected && canEdit ? (
        <StockLimitForm
          key={selected.id}
          itemId={selected.id}
          par={selected.par}
          unit={selected.unit}
          item={selected}
          initiallyOpen
          onClose={() => setSelected(null)}
          onSaved={refresh}
        />
      ) : null}
    </AppScreen>
  );
}
