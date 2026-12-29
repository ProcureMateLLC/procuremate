import type {
  MobileItemStatus,
  MobileItemVerdict,
  MobileLocationsResponse,
} from '@procuremate/shared-types';
import { useState, type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { Input } from '../../components/ui/input';
import type { MobileInventoryQuery } from '../../lib/api/inventory';
import { useAppTheme } from '../../theme/use-app-theme';

type InventoryFilterBarProps = Readonly<{
  filters: MobileInventoryQuery;
  locations: MobileLocationsResponse;
  onFiltersChange: (filters: MobileInventoryQuery) => void;
}>;

const statusOptions: readonly Readonly<{ label: string; value: MobileItemStatus | undefined }>[] = [
  { label: 'All statuses', value: undefined },
  { label: 'Critical', value: 'running_low' },
  { label: 'Low', value: 'getting_low' },
  { label: 'Good', value: 'plenty' },
  { label: 'Overstocked', value: 'overstocked' },
  { label: 'Needs help', value: 'help_me' },
];

const verdictOptions: readonly Readonly<{ label: string; value: MobileItemVerdict | undefined }>[] =
  [
    { label: 'All recommendations', value: undefined },
    { label: 'Buy', value: 'restock' },
    { label: 'Move', value: 'move' },
    { label: 'OK', value: 'ok' },
  ];

const reviewOptions = [
  { label: 'All review states', value: undefined },
  { label: 'Needs review', value: 'needs_review' },
  { label: 'Open conflict', value: 'conflict' },
] as const;

export function InventoryFilterBar({
  filters,
  locations,
  onFiltersChange,
}: InventoryFilterBarProps) {
  const theme = useAppTheme();
  const activeFilterCount = [
    filters.status,
    filters.verdict,
    filters.review,
    filters.building,
    filters.room,
  ].filter(Boolean).length;
  const [showFilters, setShowFilters] = useState(activeFilterCount > 0);
  const selectedBuilding = locations.buildings.find((building) => building.id === filters.building);
  const rooms =
    selectedBuilding === undefined
      ? locations.buildings.flatMap((building) => building.rooms)
      : selectedBuilding.rooms;

  const updateQuery = (value: string) => {
    const next = { ...filters };
    const query = value.trim();
    if (query === '') {
      delete next.q;
    } else {
      next.q = value;
    }
    onFiltersChange(next);
  };

  const updateBuilding = (buildingId: string | undefined) => {
    const next = { ...filters };
    if (buildingId === undefined) {
      delete next.building;
      onFiltersChange(next);
      return;
    }

    next.building = buildingId;
    const building = locations.buildings.find((candidate) => candidate.id === buildingId);
    const roomStillFits = building?.rooms.some((room) => room.id === filters.room) ?? false;
    if (filters.room !== undefined && !roomStillFits) delete next.room;
    onFiltersChange(next);
  };

  return (
    <View style={styles.container}>
      <Input
        autoCapitalize="none"
        autoCorrect={false}
        label="Search inventory"
        maxLength={200}
        onChangeText={updateQuery}
        placeholder="Search tracked items"
        value={filters.q ?? ''}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="More filters"
        accessibilityState={{ expanded: showFilters }}
        onPress={() => setShowFilters((value) => !value)}
        style={styles.filterToggle}
      >
        <Text style={[theme.typography.caption, { color: theme.colors.review }]}>
          {showFilters ? 'Hide filters' : 'More filters'}
          {activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
        </Text>
      </Pressable>
      {showFilters ? (
        <View
          style={[
            styles.expanded,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
          ]}
        >
          <ScrollView
            contentContainerStyle={styles.filters}
            horizontal
            keyboardShouldPersistTaps="handled"
            showsHorizontalScrollIndicator={false}
          >
            {statusOptions.map((option) => (
              <FilterOption
                key={option.label}
                label={`Status, ${option.label}`}
                onPress={() => onFiltersChange(setOptionalFilter(filters, 'status', option.value))}
                selected={filters.status === option.value}
              />
            ))}
          </ScrollView>
          <FilterGroup label="Recommended action">
            {verdictOptions.map((option) => (
              <FilterOption
                key={option.label}
                label={`Recommendation, ${option.label}`}
                onPress={() => onFiltersChange(setOptionalFilter(filters, 'verdict', option.value))}
                selected={filters.verdict === option.value}
              />
            ))}
          </FilterGroup>
          <FilterGroup label="Review status">
            {reviewOptions.map((option) => (
              <FilterOption
                key={option.label}
                label={`Review, ${option.label}`}
                onPress={() => onFiltersChange(setOptionalFilter(filters, 'review', option.value))}
                selected={filters.review === option.value}
              />
            ))}
          </FilterGroup>
          <FilterGroup label="Building">
            <FilterOption
              label="Building, All buildings"
              onPress={() => updateBuilding(undefined)}
              selected={filters.building === undefined}
            />
            {locations.buildings.flatMap((building) =>
              building.id === null
                ? []
                : [
                    <FilterOption
                      key={building.id}
                      label={`Building, ${building.name}`}
                      onPress={() => updateBuilding(building.id ?? undefined)}
                      selected={filters.building === building.id}
                    />,
                  ],
            )}
          </FilterGroup>
          <FilterGroup label="Room">
            <FilterOption
              label="Room, All rooms"
              onPress={() => onFiltersChange(setOptionalFilter(filters, 'room', undefined))}
              selected={filters.room === undefined}
            />
            {rooms.map((room) => (
              <FilterOption
                key={room.id}
                label={`Room, ${room.name}`}
                onPress={() => onFiltersChange(setOptionalFilter(filters, 'room', room.id))}
                selected={filters.room === room.id}
              />
            ))}
          </FilterGroup>
        </View>
      ) : null}
    </View>
  );
}

function FilterGroup({ label, children }: Readonly<{ label: string; children: ReactNode }>) {
  const theme = useAppTheme();
  return (
    <View style={{ gap: theme.spacing.sm }}>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>{label}</Text>
      <ScrollView
        horizontal
        keyboardShouldPersistTaps="handled"
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.filters}
      >
        {children}
      </ScrollView>
    </View>
  );
}

function FilterOption({
  label,
  onPress,
  selected,
}: Readonly<{
  label: string;
  onPress: () => void;
  selected: boolean;
}>) {
  const theme = useAppTheme();
  const displayLabel = label.slice(label.indexOf(', ') + 2);

  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.option,
        {
          backgroundColor: selected ? theme.colors.aquaSoft : theme.colors.surface,
          borderColor: selected ? theme.colors.review : theme.colors.border,
          opacity: pressed ? 0.78 : 1,
        },
      ]}
    >
      <Text
        numberOfLines={1}
        style={[
          theme.typography.caption,
          {
            color: selected && theme.colorScheme === 'dark' ? theme.colors.aqua : theme.colors.text,
          },
        ]}
      >
        {displayLabel}
      </Text>
    </Pressable>
  );
}

function setOptionalFilter<Key extends keyof MobileInventoryQuery>(
  filters: MobileInventoryQuery,
  key: Key,
  value: MobileInventoryQuery[Key] | undefined,
): MobileInventoryQuery {
  const next = { ...filters };
  if (value === undefined) {
    delete next[key];
  } else {
    next[key] = value;
  }
  return next;
}

const styles = StyleSheet.create({
  expanded: { borderWidth: 1, borderRadius: 12, padding: 12, gap: 16 },
  filterToggle: {
    minHeight: 44,
    justifyContent: 'center',
    alignSelf: 'flex-start',
    paddingHorizontal: 4,
  },
  container: {
    gap: 10,
  },
  filters: {
    gap: 8,
    paddingRight: 24,
  },
  option: {
    alignItems: 'center',
    borderRadius: 999,
    borderWidth: 1,
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: 14,
  },
});
