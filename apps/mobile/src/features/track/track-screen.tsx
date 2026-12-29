import type { MobileTrackFilter } from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigation, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ScreenHeader } from '../../components/ui/screen-header';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import type { MobileInventoryQuery } from '../../lib/api/inventory';
import { loadLocations } from '../../lib/api/locations';
import { encodeRouteUuid } from '../../lib/navigation/route-id';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { InventoryScreen } from '../inventory/inventory-screen';
import { RoomsScreen } from '../locations/rooms-screen';
import { updateTrackParams, type TrackParams } from './track-params';

type TrackScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  /**
   * Opens the web review queue through the signed hand-off. Absent when the
   * session is offline or the web_handoff capability is off — the banner then
   * explains without offering a button that cannot work.
   */
  onOpenReviewHandoff?: () => Promise<void>;
  params: TrackParams;
}>;

// `needs_review` is deliberately absent: it is an arrival, not a view.
// Notifications and Today cards carry that filter, so it stays a valid
// TrackParams value — with `review_decision` on it forwards to the phone's own
// Review screen; off, it lands on the inventory list narrowed to items holding
// changes with the web hand-off beside it. Never a dead end either way.
const tabs: readonly Readonly<{ label: string; value: MobileTrackFilter }>[] = [
  { label: 'Inventory', value: 'inventory' },
  { label: 'Rooms', value: 'rooms' },
];

export function TrackScreen({ bootstrap, onOpenReviewHandoff, params }: TrackScreenProps) {
  const router = useRouter();
  const theme = useAppTheme();
  const [handoffProblem, setHandoffProblem] = useState<string | null>(null);
  const locationsQuery = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'locations',
    ),
    queryFn: ({ signal }) => loadLocations({ signal }),
    staleTime: 30_000,
  });
  const inventoryFilters = toInventoryFilters(params);
  // A needs-review summons (push tap, Today card, deep link) goes straight to
  // the native Review screen when the phone may decide: nothing to tap
  // through. The server keeps sending the Track destination, so an older
  // build without this branch still lands on the list below.
  if (bootstrap.capabilities.review_decision && params.tab === 'needs_review') {
    return <ReviewForward bootstrap={bootstrap} />;
  }

  const content = (() => {
    switch (params.tab) {
      case 'inventory':
      case 'needs_review':
        if (locationsQuery.data === undefined) {
          return (
            <LocationsDependencyState
              error={locationsQuery.error}
              loading={locationsQuery.isPending}
              onRetry={() => {
                void locationsQuery.refetch();
              }}
            />
          );
        }
        return (
          <InventoryScreen
            embedded
            bootstrap={bootstrap}
            filters={inventoryFilters}
            locations={locationsQuery.data}
            onFiltersChange={(filters) =>
              updateTrackParams(router, { tab: 'inventory', ...filters })
            }
            onItemPress={(itemId) => router.push(`/track/item/${encodeRouteUuid(itemId)}`)}
          />
        );
      case 'rooms':
        return (
          <RoomsScreen
            embedded
            bootstrap={bootstrap}
            onCountRooms={() => router.push({ pathname: '/track/recount' })}
            onRoomPress={(roomId) => router.push(`/track/room/${encodeRouteUuid(roomId)}`)}
          />
        );
    }
  })();

  return (
    <View style={[styles.screen, { backgroundColor: theme.colors.canvas }]}>
      <SafeAreaView edges={['top', 'left', 'right']}>
        <View
          style={{
            gap: theme.spacing.md,
            paddingHorizontal: 20,
            paddingTop: 12,
            paddingBottom: 12,
          }}
        >
          <ScreenHeader
            title="Track"
            onBack={() => router.push('/home')}
            backLabel="Back to Home"
          />
          {/*
            Only reached while `review_decision` is off (on, the arrival was
            forwarded above). The summons must still come with a way to
            answer, and this signed hand-off to the web review queue is the
            bridge. Without it this list was a see-but-can't-decide dead end.
          */}
          {params.tab === 'needs_review' ? (
            <StatePanel
              actionLabel={onOpenReviewHandoff === undefined ? undefined : 'Review on the web'}
              description={
                handoffProblem ??
                (onOpenReviewHandoff === undefined
                  ? 'These items are holding camera changes. Deciding them happens on the web — reconnect to open it from here.'
                  : 'These items are holding camera changes. Deciding them happens on the web.')
              }
              onAction={
                onOpenReviewHandoff === undefined
                  ? undefined
                  : () => {
                      setHandoffProblem(null);
                      void onOpenReviewHandoff().catch((error: unknown) => {
                        setHandoffProblem(
                          error instanceof Error && error.message.trim() !== ''
                            ? error.message
                            : 'Secure web access could not open. Try again.',
                        );
                      });
                    }
              }
              title="Needs review"
              tone={handoffProblem === null ? 'empty' : 'error'}
            />
          ) : null}
          <View
            accessibilityLabel="Track views"
            accessibilityRole="tablist"
            style={[
              styles.tabs,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
                borderRadius: theme.radii.pill,
                padding: theme.spacing.xs,
              },
            ]}
          >
            {tabs.map((tab) => {
              const selected = params.tab === tab.value;
              return (
                <Pressable
                  accessibilityLabel={tab.label}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  key={tab.value}
                  onPress={() => updateTrackParams(router, { tab: tab.value })}
                  style={({ pressed }) => [
                    styles.tab,
                    {
                      backgroundColor: selected ? theme.colors.navy : theme.colors.surface,
                      borderWidth: 1,
                      borderColor: selected ? theme.colors.navy : theme.colors.border,
                      borderRadius: theme.radii.pill,
                      minHeight: theme.sizing.minimumTouchTarget,
                      opacity: pressed ? 0.78 : 1,
                      paddingHorizontal: theme.spacing.sm,
                      paddingVertical: theme.spacing.sm,
                    },
                  ]}
                >
                  <Text
                    style={[
                      theme.typography.caption,
                      { color: selected ? theme.colors.onNavy : theme.colors.text },
                    ]}
                  >
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </SafeAreaView>
      <View style={styles.content}>{content}</View>
    </View>
  );
}

// The Track stack's route name for `app/(tabs)/track/review/index.tsx`.
const REVIEW_ROUTE_NAME = 'review/index';

/**
 * Hands a needs-review arrival to the Review screen, leaving the Track stack
 * holding exactly one of them. The first forward replaces this route, so the
 * stack becomes [review] with no `index` underneath. A later summons that
 * lands while another tab is focused pushes a fresh `index` on top of that
 * Review screen; replacing it again would stack a second Review screen and
 * "Back to Track" would land on the first one. So when a Review screen is
 * already on the stack, dismiss back to it instead.
 *
 * Either way the review family is refreshed first. A Review screen already on
 * the stack was mounted before this summons and its queue does not refetch on
 * focus; and a replaced one remounted within the query client's stale window
 * would render the cached page. Revealed as-is, neither would show the record
 * the person was just called about.
 *
 * Takes the bootstrap rather than a ready-made scope: the product-query audit
 * only trusts a scope it can see built from `bootstrap` in this file, so the
 * identity is spelled out where the plan is called.
 */
function ReviewForward({ bootstrap }: Readonly<{ bootstrap: ReadyMobileBootstrap }>) {
  const navigation = useNavigation();
  const queryClient = useQueryClient();
  const router = useRouter();
  const theme = useAppTheme();
  const forwarded = useRef(false);
  useEffect(() => {
    if (forwarded.current) return;
    forwarded.current = true;
    void Promise.all(
      mobileInvalidationPlan(
        { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
        'review',
      ).map((queryKey) => queryClient.invalidateQueries({ queryKey })),
    );
    const routes = navigation.getState()?.routes ?? [];
    if (routes.some((route) => route.name === REVIEW_ROUTE_NAME)) {
      router.dismissTo('/track/review');
    } else {
      router.replace('/track/review');
    }
  }, [bootstrap, navigation, queryClient, router]);
  return <View style={[styles.screen, { backgroundColor: theme.colors.canvas }]} />;
}

function toInventoryFilters(params: TrackParams): MobileInventoryQuery {
  // Arriving on `needs_review` (a notification or deep link) narrows the list to
  // items holding changes rather than carrying the tab's other filters over.
  if (params.tab === 'needs_review') return { review: 'needs_review' };
  if (params.tab !== 'inventory') return {};
  return {
    ...(params.q === undefined ? {} : { q: params.q }),
    ...(params.building === undefined ? {} : { building: params.building }),
    ...(params.room === undefined ? {} : { room: params.room }),
    ...(params.status === undefined ? {} : { status: params.status }),
    ...(params.verdict === undefined ? {} : { verdict: params.verdict }),
    ...(params.review === undefined ? {} : { review: params.review }),
  };
}

function LocationsDependencyState({
  error,
  loading,
  onRetry,
}: Readonly<{ error: unknown; loading: boolean; onRetry: () => void }>) {
  const theme = useAppTheme();
  const offline = isApiProblem(error) && error.kind === 'offline';
  return (
    <View style={[styles.dependencyState, { padding: theme.spacing.xl }]}>
      {loading ? (
        <View accessibilityLabel="Loading Track locations" accessibilityRole="progressbar">
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>Loading…</Text>
        </View>
      ) : (
        <StatePanel
          actionLabel="Try again"
          description={
            offline
              ? 'Reconnect to load room filters, then try again.'
              : error instanceof Error
                ? error.message
                : 'Room filters could not load.'
          }
          onAction={onRetry}
          title={offline ? "You're offline" : 'Track could not load'}
          tone={offline ? 'offline' : 'error'}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  content: {
    flex: 1,
  },
  dependencyState: {
    flex: 1,
    justifyContent: 'center',
  },
  screen: {
    flex: 1,
  },
  tab: {
    alignItems: 'center',
    paddingHorizontal: 18,
    justifyContent: 'center',
  },
  tabs: {
    gap: 8,
    flexDirection: 'row',
  },
});
