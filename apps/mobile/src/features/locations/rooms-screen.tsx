import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';

import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { loadLocations } from '../../lib/api/locations';
import { loadRecountPlan } from '../../lib/api/recount';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { BuildingSection } from './building-section';

type RoomsScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  embedded?: boolean;
  /** Opens the recount walk over every room the plan suggests. */
  onCountRooms: () => void;
  onRoomPress: (roomId: string) => void;
}>;

export function RoomsScreen({
  bootstrap,
  embedded = false,
  onCountRooms,
  onRoomPress,
}: RoomsScreenProps) {
  const theme = useAppTheme();
  const [buildingId, setBuildingId] = useState<string | null>(null);
  const locationQuery = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'locations',
    ),
    queryFn: ({ signal }) => loadLocations({ signal }),
    staleTime: 30_000,
  });
  // The recount nudge (spec C2): shown only while the server suggests rooms,
  // so the healthy state stays calm. Saving a count needs atomic_scan_commit,
  // so a flag-off build never asks. A failed plan read simply hides it.
  const recountQuery = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'recount',
    ),
    queryFn: ({ signal }) => loadRecountPlan({ signal }),
    staleTime: 30_000,
    enabled: bootstrap.capabilities.atomic_scan_commit,
  });
  const suggestedRooms = recountQuery.data?.rooms.filter((room) => room.suggested).length ?? 0;
  const retry = () => {
    void locationQuery.refetch();
  };

  if (locationQuery.data === undefined) {
    if (locationQuery.isPending) return <RoomsLoadingScreen embedded={embedded} />;
    return <RoomsFailureScreen embedded={embedded} error={locationQuery.error} onRetry={retry} />;
  }

  const { buildings } = locationQuery.data;
  const totalRooms = buildings.reduce((count, building) => count + building.rooms.length, 0);
  const stale = locationQuery.isError;

  return (
    <AppScreen edges={embedded ? ['left', 'right'] : ['top', 'left', 'right']}>
      <FlatList
        contentContainerStyle={{ padding: 20, paddingTop: theme.spacing.md }}
        data={
          buildingId === null
            ? buildings
            : buildings.filter((building) => building.id === buildingId)
        }
        ItemSeparatorComponent={RoomsListSeparator}
        keyExtractor={(building, index) => building.id ?? `${building.name}-${index}`}
        ListEmptyComponent={
          stale ? null : (
            <StatePanel
              description="Rooms will appear here once a building has a room to track."
              title="No rooms yet"
            />
          )
        }
        ListHeaderComponent={
          <View style={[styles.listHeader, { marginBottom: theme.spacing.xl }]}>
            <View style={styles.heading}>
              {!embedded ? (
                <Text
                  accessibilityRole="header"
                  style={[theme.typography.title, { color: theme.colors.text }]}
                >
                  Rooms
                </Text>
              ) : null}
              <Text
                style={[theme.typography.caption, { color: theme.colors.textMuted }]}
              >{`${buildings.length} ${buildings.length === 1 ? 'building' : 'buildings'} · ${totalRooms} ${totalRooms === 1 ? 'room' : 'rooms'}`}</Text>
              <Text style={[theme.typography.caption, { color: theme.colors.text }]}>Building</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {[
                  { id: null, name: 'All buildings' },
                  ...buildings.filter((building) => building.id !== null),
                ].map((building) => (
                  <Pressable
                    key={building.id ?? 'all'}
                    accessibilityRole="button"
                    accessibilityLabel={`Building, ${building.name}`}
                    accessibilityState={{ selected: buildingId === building.id }}
                    onPress={() => setBuildingId(building.id)}
                    style={{
                      minHeight: 44,
                      justifyContent: 'center',
                      paddingHorizontal: 14,
                      borderRadius: theme.radii.pill,
                      backgroundColor:
                        buildingId === building.id ? theme.colors.aqua : theme.colors.surfaceMuted,
                    }}
                  >
                    <Text
                      style={[
                        theme.typography.caption,
                        {
                          color: buildingId === building.id ? theme.colors.navy : theme.colors.text,
                        },
                      ]}
                    >
                      {building.name}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
            {stale ? (
              <StatePanel
                actionLabel="Try again"
                description={
                  problemMessage(locationQuery.error) ??
                  'Showing the last room information available.'
                }
                onAction={retry}
                title={
                  isOffline(locationQuery.error) ? "You're offline" : 'Rooms may be out of date'
                }
                tone={isOffline(locationQuery.error) ? 'offline' : 'empty'}
              />
            ) : null}
            {suggestedRooms > 0 ? (
              <RecountNudge count={suggestedRooms} onCountRooms={onCountRooms} />
            ) : null}
          </View>
        }
        renderItem={({ item }) => <BuildingSection building={item} onRoomPress={onRoomPress} />}
        showsVerticalScrollIndicator={false}
        testID="rooms-list"
      />
    </AppScreen>
  );
}

function RecountNudge({
  count,
  onCountRooms,
}: Readonly<{ count: number; onCountRooms: () => void }>) {
  const theme = useAppTheme();
  return (
    <Card>
      <View style={styles.nudge}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {count === 1 ? '1 room needs a count' : `${count} rooms need a count`}
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          Confirm what is on the shelves before it drifts.
        </Text>
      </View>
      <Button label="Count rooms" onPress={onCountRooms} variant="secondary" />
    </Card>
  );
}

function RoomsListSeparator() {
  const theme = useAppTheme();
  return <View style={{ height: theme.spacing.md }} />;
}

function RoomsLoadingScreen({ embedded }: Readonly<{ embedded: boolean }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={embedded ? ['left', 'right'] : ['top', 'left', 'right']}>
      <View
        accessibilityLabel="Loading rooms"
        accessibilityRole="progressbar"
        style={[styles.loading, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}
      >
        <Text
          accessibilityRole="header"
          style={[theme.typography.title, { color: theme.colors.text }]}
        >
          Rooms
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

function RoomsFailureScreen({
  error,
  onRetry,
  embedded,
}: Readonly<{ embedded: boolean; error: unknown; onRetry: () => void }>) {
  const theme = useAppTheme();
  const offline = isOffline(error);

  return (
    <AppScreen edges={embedded ? ['left', 'right'] : ['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <StatePanel
          actionLabel="Try again"
          description={
            offline
              ? 'Connect to the internet to load the latest room information.'
              : (problemMessage(error) ?? 'ProcureMate could not load your rooms.')
          }
          onAction={onRetry}
          title={offline ? "You're offline" : 'Rooms could not load'}
          tone={offline ? 'offline' : 'error'}
        />
      </View>
    </AppScreen>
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
  centered: {
    flex: 1,
    justifyContent: 'center',
  },
  heading: {
    gap: 4,
  },
  listHeader: {
    gap: 24,
  },
  loading: {
    flex: 1,
  },
  nudge: {
    gap: 4,
    marginBottom: 12,
  },
  skeleton: {
    height: 112,
  },
});
