import type {
  MobileTimelineDirection,
  MobileTimelineEvent,
  MobileTimelinePage,
  MobileTimelineSource,
} from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { SectionList, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { ScreenModal } from '../../components/ui/screen-modal';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { loadTimeline, type MobileTimelineQuery } from '../../lib/api/timeline';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { TimelineEventRow } from './timeline-event-row';
import { TimelineEventDetails } from './timeline-event-details';
import { groupTimelineDates } from './presentation';

type TimelineScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  onBack: () => void;
  onItemPress?: (id: string) => void;
  onRoomPress?: (id: string) => void;
}>;

const periodOptions = [
  { label: '7 days', value: 7 },
  { label: '30 days', value: 30 },
  { label: '90 days', value: 90 },
] as const;
const directionOptions: readonly Readonly<{ label: string; value: MobileTimelineDirection }>[] = [
  { label: 'All activity', value: 'all' },
  { label: 'Stock in', value: 'in' },
  { label: 'Stock out', value: 'out' },
  { label: 'Moves', value: 'moves' },
];
const sourceOptions: readonly Readonly<{ label: string; value: MobileTimelineSource }>[] = [
  { label: 'All sources', value: 'all' },
  { label: 'Cameras', value: 'camera' },
  { label: 'Manual', value: 'manual' },
  { label: 'Deliveries', value: 'deliveries' },
];

export function TimelineScreen({
  bootstrap,
  onBack,
  onItemPress,
  onRoomPress,
}: TimelineScreenProps) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<{ event: MobileTimelineEvent; scope: string } | null>(
    null,
  );
  const scope = `${bootstrap.user.id}:${bootstrap.organization.id}`;
  const [filters, setFilters] = useState<MobileTimelineQuery>({
    days: 30,
    direction: 'all',
    source: 'all',
  });
  const timelineQuery = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'timeline',
      filters,
    ),
    queryFn: ({ signal }) => loadTimeline(filters, { signal }),
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2] === bootstrap.user.id &&
      previousQuery.queryKey[3] === bootstrap.organization.id
        ? previous
        : undefined,
  });
  const cachedPages = queryClient.getQueriesData<MobileTimelinePage>({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'timeline',
    ),
  });
  const discoveredOptions = cachedPages.reduce(
    (current, [, page]) => mergeTimelineOptions(current, discoverTimelineOptions(page)),
    discoverTimelineOptions(timelineQuery.data),
  );
  const retry = () => {
    void timelineQuery.refetch();
  };

  if (timelineQuery.data === undefined) {
    if (timelineQuery.isPending) return <TimelineLoadingScreen onBack={onBack} />;
    return <TimelineFailureScreen error={timelineQuery.error} onBack={onBack} onRetry={retry} />;
  }

  const { events } = timelineQuery.data;
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScreenHeader title="Activity" onBack={onBack} />
      <SectionList
        contentContainerStyle={{ padding: theme.spacing.xl }}
        sections={groupTimelineDates(events)}
        stickySectionHeadersEnabled={false}
        keyboardShouldPersistTaps="handled"
        keyExtractor={(event) => event.id}
        ListEmptyComponent={
          timelineQuery.isError || timelineQuery.isPlaceholderData ? null : (
            <StatePanel
              description="Try a wider period or clear a filter to see more activity."
              title="No activity in this view"
            />
          )
        }
        ListHeaderComponent={
          <TimelineHeader
            filters={filters}
            onFiltersChange={setFilters}
            onRetry={retry}
            page={timelineQuery.data}
            peopleOptions={discoveredOptions.people}
            queryError={timelineQuery.error}
            roomOptions={discoveredOptions.rooms}
            stale={timelineQuery.isError}
            updating={timelineQuery.isPlaceholderData}
          />
        }
        renderSectionHeader={({ section }) => (
          <Text
            accessibilityRole="header"
            style={[theme.typography.bodyStrong, styles.dateHeading, { color: theme.colors.text }]}
          >
            {section.title}
          </Text>
        )}
        renderItem={({ item }) => (
          <TimelineEventRow event={item} onPress={() => setSelected({ event: item, scope })} />
        )}
        showsVerticalScrollIndicator={false}
        testID="timeline-list"
      />
      {selected?.scope === scope ? (
        <TimelineEventDetails
          event={selected.event}
          bootstrap={bootstrap}
          stale={timelineQuery.isError || timelineQuery.isPlaceholderData}
          onClose={() => setSelected(null)}
          onItemPress={onItemPress}
          onRoomPress={onRoomPress}
        />
      ) : null}
    </AppScreen>
  );
}

function TimelineHeader({
  filters,
  onFiltersChange,
  onRetry,
  page,
  peopleOptions,
  queryError,
  roomOptions,
  stale,
  updating,
}: Readonly<{
  filters: MobileTimelineQuery;
  onFiltersChange: (filters: MobileTimelineQuery) => void;
  onRetry: () => void;
  page: MobileTimelinePage;
  peopleOptions: readonly string[];
  queryError: unknown;
  roomOptions: readonly string[];
  stale: boolean;
  updating: boolean;
}>) {
  const theme = useAppTheme();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const updateItem = (value: string) =>
    onFiltersChange(setOptionalFilter(filters, 'item', value.trim() || undefined));

  return (
    <View style={{ gap: theme.spacing.lg, marginBottom: theme.spacing.xl }}>
      <View style={styles.heading}>
        <Text
          accessibilityRole="header"
          style={[theme.typography.title, { color: theme.colors.text }]}
        >
          Activity
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          What changed in your workspace.
        </Text>
      </View>
      <Input
        accessibilityLabel="Find an item"
        autoCapitalize="none"
        autoCorrect={false}
        label="Find an item"
        onChangeText={updateItem}
        placeholder="Search activity by item"
        value={filters.item ?? ''}
      />
      <View style={styles.filterSummary}>
        <FilterChip
          label={`${filters.days ?? 30} days`}
          onPress={() => setFiltersOpen(true)}
          selected={false}
        />
        <FilterChip
          label={filters.location ?? 'All rooms'}
          onPress={() => setFiltersOpen(true)}
          selected={false}
        />
        <FilterChip label="Filters" onPress={() => setFiltersOpen(true)} selected={false} />
      </View>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        {[
          filters.direction !== 'all' ? filters.direction : null,
          filters.source !== 'all' ? filters.source : null,
          filters.person,
          filters.item,
        ]
          .filter(Boolean)
          .join(' · ')}
      </Text>
      <ScreenModal
        visible={filtersOpen}
        animationType={theme.reducedMotion ? 'none' : 'slide'}
        presentationStyle="pageSheet"
        onRequestClose={() => setFiltersOpen(false)}
      >
        <AppScreen>
          <ScreenHeader
            title="Filter activity"
            onBack={() => setFiltersOpen(false)}
            backLabel="Close filters"
          />
          <ScrollView
            contentContainerStyle={{ padding: theme.spacing.xl, gap: theme.spacing.xl }}
            keyboardShouldPersistTaps="handled"
          >
            <FilterStrip
              label="Period"
              onSelect={(days) => onFiltersChange({ ...filters, days })}
              options={periodOptions}
              selected={filters.days}
            />
            <FilterStrip
              label="Direction"
              onSelect={(direction) => onFiltersChange({ ...filters, direction })}
              options={directionOptions}
              selected={filters.direction}
            />
            <FilterStrip
              label="Source"
              onSelect={(source) => onFiltersChange({ ...filters, source })}
              options={sourceOptions}
              selected={filters.source}
            />
            <FilterStrip
              label="Room"
              onSelect={(location) =>
                onFiltersChange(setOptionalFilter(filters, 'location', location || undefined))
              }
              options={[
                { label: 'All rooms', value: '' },
                ...roomOptions.map((room) => ({ label: room, value: room })),
              ]}
              selected={filters.location ?? ''}
            />
            <FilterStrip
              label="Person"
              onSelect={(person) =>
                onFiltersChange(setOptionalFilter(filters, 'person', person || undefined))
              }
              options={[
                { label: 'All people', value: '' },
                ...peopleOptions.map((person) => ({ label: person, value: person })),
              ]}
              selected={filters.person ?? ''}
            />
            <Button label="Show activity" onPress={() => setFiltersOpen(false)} />
            <Button
              label="Clear filters"
              variant="quiet"
              onPress={() => onFiltersChange({ days: 30, direction: 'all', source: 'all' })}
            />
          </ScrollView>
        </AppScreen>
      </ScreenModal>
      {updating ? (
        <StatePanel
          description="Showing the previous results until the selected filters finish loading."
          title="Updating activity"
        />
      ) : null}
      {stale ? (
        <StatePanel
          actionLabel="Try again"
          description={problemMessage(queryError) ?? 'Showing the last activity available.'}
          onAction={onRetry}
          title={isOffline(queryError) ? "You're offline" : 'Activity may be out of date'}
          tone={isOffline(queryError) ? 'offline' : 'empty'}
        />
      ) : null}
      {page.truncated ? (
        <StatePanel
          description="Use the filters to narrow the view. Older matching events are not included."
          title="Showing the most recent activity"
        />
      ) : null}
    </View>
  );
}

function FilterStrip<Value extends string | number>({
  label,
  onSelect,
  options,
  selected,
}: Readonly<{
  label: string;
  onSelect: (value: Value) => void;
  options: readonly Readonly<{ label: string; value: Value }>[];
  selected: Value | undefined;
}>) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false}>
      <View style={styles.filters}>
        {options.map((option) => (
          <FilterChip
            key={`${label}-${String(option.value)}`}
            label={`${label}, ${option.label}`}
            onPress={() => onSelect(option.value)}
            selected={selected === option.value}
          />
        ))}
      </View>
    </ScrollView>
  );
}

function FilterChip({
  label,
  onPress,
  selected,
}: Readonly<{ label: string; onPress: () => void; selected: boolean }>) {
  const theme = useAppTheme();
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.chip,
        {
          backgroundColor: selected ? theme.colors.navy : theme.colors.surfaceMuted,
          borderColor: selected ? theme.colors.navy : theme.colors.border,
          opacity: pressed ? 0.78 : 1,
        },
      ]}
    >
      <Text
        style={[
          theme.typography.caption,
          { color: selected ? theme.colors.aqua : theme.colors.text },
        ]}
      >
        {label.replace(', ', ': ')}
      </Text>
    </Pressable>
  );
}

function TimelineLoadingScreen({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.loading, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <View
          accessibilityLabel="Loading activity"
          accessibilityRole="progressbar"
          style={{ gap: theme.spacing.lg }}
        >
          <Text
            accessibilityRole="header"
            style={[theme.typography.title, { color: theme.colors.text }]}
          >
            Activity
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
      </View>
    </AppScreen>
  );
}

function TimelineFailureScreen({
  error,
  onBack,
  onRetry,
}: Readonly<{ error: unknown; onBack: () => void; onRetry: () => void }>) {
  const theme = useAppTheme();
  const offline = isOffline(error);
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <StatePanel
          actionLabel="Try again"
          description={
            offline
              ? 'Connect to the internet to load recent activity.'
              : (problemMessage(error) ?? 'ProcureMate could not load activity.')
          }
          onAction={onRetry}
          title={offline ? "You're offline" : 'Activity could not load'}
          tone={offline ? 'offline' : 'error'}
        />
      </View>
    </AppScreen>
  );
}

function discoverTimelineOptions(page: MobileTimelinePage | undefined): Readonly<{
  people: string[];
  rooms: string[];
}> {
  if (page === undefined) return { people: [], rooms: [] };
  const rooms = page.events.flatMap((event) => [event.room, event.fromRoom, event.toRoom]);
  const people = page.events.map((event) => event.who);
  return {
    people: uniqueNonEmpty([...page.availablePeople, ...people]),
    rooms: uniqueNonEmpty([...page.availableRooms, ...rooms]),
  };
}

function uniqueNonEmpty(values: readonly (string | null)[]): string[] {
  return [
    ...new Set(values.filter((value): value is string => value !== null && value.length > 0)),
  ];
}

function mergeTimelineOptions(
  current: Readonly<{ people: readonly string[]; rooms: readonly string[] }>,
  discovered: Readonly<{ people: readonly string[]; rooms: readonly string[] }>,
): Readonly<{ people: string[]; rooms: string[] }> {
  return {
    people: uniqueNonEmpty([...current.people, ...discovered.people]),
    rooms: uniqueNonEmpty([...current.rooms, ...discovered.rooms]),
  };
}

function setOptionalFilter<Key extends keyof MobileTimelineQuery>(
  filters: MobileTimelineQuery,
  key: Key,
  value: MobileTimelineQuery[Key] | undefined,
): MobileTimelineQuery {
  const next = { ...filters };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}

function isOffline(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'offline';
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

const styles = StyleSheet.create({
  dateHeading: { paddingBottom: 20, paddingTop: 8 },
  centered: { flex: 1, justifyContent: 'center' },
  chip: {
    alignItems: 'center',
    borderRadius: 999,
    borderWidth: 1,
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: 14,
  },
  filters: { flexDirection: 'row', gap: 8, paddingRight: 24 },
  filterSummary: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  heading: { gap: 4 },
  loading: { flex: 1 },
  skeleton: { height: 82 },
});
