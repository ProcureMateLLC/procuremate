import type { MobileActions, MobileBuyFilter } from '@procuremate/shared-types';
import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';

import { useAppTheme } from '../../theme/use-app-theme';

type BuyTabsProps = Readonly<{
  actions: MobileActions;
  onChange: (tab: MobileBuyFilter) => void;
  selected: MobileBuyFilter | null;
  onExplore: () => void;
}>;

const tabs = [
  { id: 'buy', label: 'Needs restock' },
  { id: 'move', label: 'Move' },
  { id: 'orders', label: 'Past orders' },
] as const;

export function BuyTabs({ actions, onChange, selected, onExplore }: BuyTabsProps) {
  const theme = useAppTheme();
  const counts = {
    buy: actions.buys.length,
    move: actions.moves.length,
    orders: actions.orders.length,
  };

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={{ gap: 8 }}
      accessibilityLabel="Buy action filters"
      accessibilityRole="tablist"
      style={[
        styles.tabs,
        {
          backgroundColor: theme.colors.surface,
          borderRadius: theme.radii.md,
          padding: theme.spacing.xs,
        },
      ]}
    >
      <Pressable
        accessibilityRole="tab"
        accessibilityLabel="Explore all supplies"
        accessibilityState={{ selected: selected === null }}
        onPress={onExplore}
        style={[
          styles.tab,
          {
            borderWidth: 1,
            borderColor: selected === null ? theme.colors.navy : theme.colors.border,
            borderRadius: theme.radii.pill,
            backgroundColor: selected === null ? theme.colors.navy : theme.colors.surface,
            paddingHorizontal: theme.spacing.md,
          },
        ]}
      >
        <Text
          style={[
            theme.typography.caption,
            { color: selected === null ? theme.colors.onNavy : theme.colors.text },
          ]}
        >
          For you
        </Text>
      </Pressable>
      {tabs.map((tab) => {
        const active = selected === tab.id;
        return (
          <Pressable
            accessibilityLabel={`${tab.label} ${counts[tab.id]}`}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            key={tab.id}
            onPress={() => onChange(tab.id)}
            style={({ pressed }) => [
              styles.tab,
              {
                backgroundColor: active ? theme.colors.navy : theme.colors.surface,
                borderRadius: theme.radii.pill,
                borderWidth: 1,
                borderColor: active ? theme.colors.navy : theme.colors.border,
                minHeight: theme.sizing.minimumTouchTarget,
                opacity: pressed ? 0.78 : 1,
                paddingHorizontal: theme.spacing.sm,
              },
            ]}
          >
            <Text
              style={[
                theme.typography.caption,
                { color: active ? theme.colors.onNavy : theme.colors.text },
              ]}
            >
              {tab.id === 'move' ? 'Moves' : tab.id === 'orders' ? 'Orders' : tab.label}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  tab: {
    alignItems: 'center',
    minHeight: 44,
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingVertical: 8,
    gap: 4,
    justifyContent: 'center',
  },
  tabs: {
    flexDirection: 'row',
    gap: 4,
  },
});
