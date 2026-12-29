import type { MobileToday } from '@procuremate/shared-types';
import { useQuery } from '@tanstack/react-query';
import { usePathname } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Icon } from '../ui/icon';

import { loadToday } from '../../lib/api/today';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useSessionBootstrap } from '../../providers/session-bootstrap-provider';
import { useAppTheme } from '../../theme/use-app-theme';

export const MOBILE_TABS = [
  { label: 'Home', name: 'home' },
  { label: 'Track', name: 'track' },
  { label: 'Scan', name: 'scan' },
  { label: 'Buy', name: 'buy' },
  { label: 'More', name: 'more' },
] as const;

type MobileTab = (typeof MOBILE_TABS)[number];

export type TabBarProps = Readonly<{
  insets: Readonly<{ bottom: number; left: number; right: number; top: number }>;
  navigation: Readonly<{
    emit: (
      event: Readonly<{ canPreventDefault: true; target: string; type: 'tabPress' }>,
    ) => Readonly<{ defaultPrevented: boolean }>;
    navigate: (name: string, params: object | undefined) => void;
  }>;
  state: Readonly<{
    index: number;
    routes: readonly Readonly<{ key: string; name: string; params?: object }>[];
  }>;
}>;

function shouldShowMainTabBar(pathname: string): boolean {
  const segments = pathname.split('/').filter(Boolean);
  const focusedItemOrRoom =
    segments[0] === 'track' &&
    (segments[1] === 'item' || segments[1] === 'room') &&
    segments.length === 3;
  const focusedReview =
    segments[0] === 'track' && segments[1] === 'review' && segments.length === 4;
  return !focusedItemOrRoom && !focusedReview;
}

export function TabBar(props: TabBarProps) {
  const pathname = usePathname();
  return shouldShowMainTabBar(pathname) ? <VisibleTabBar {...props} /> : null;
}

function VisibleTabBar({ insets, navigation, state }: TabBarProps) {
  const theme = useAppTheme();

  return (
    <View
      accessibilityLabel="Main navigation"
      accessibilityRole="tablist"
      style={[
        styles.bar,
        {
          backgroundColor: theme.colors.surface,
          borderTopColor: theme.colors.border,
          paddingBottom: Math.max(insets.bottom, theme.spacing.sm),
          paddingLeft: Math.max(insets.left, theme.spacing.sm),
          paddingRight: Math.max(insets.right, theme.spacing.sm),
        },
      ]}
    >
      {state.routes.map((route, index) => {
        const tab = MOBILE_TABS.find((candidate) => candidate.name === route.name);
        if (tab === undefined) return null;

        const selected = state.index === index;
        const onPress = () => {
          const event = navigation.emit({
            canPreventDefault: true,
            target: route.key,
            type: 'tabPress',
          });

          if (!selected && !event.defaultPrevented) {
            navigation.navigate(route.name, route.params);
          }
        };

        return tab.name === 'track' ? (
          <TrackTabButton key={route.key} onPress={onPress} selected={selected} tab={tab} />
        ) : (
          <TabButton
            badgeCount={0}
            key={route.key}
            onPress={onPress}
            selected={selected}
            tab={tab}
          />
        );
      })}
    </View>
  );
}

type TabButtonProps = Readonly<{
  badgeCount: number;
  onPress: () => void;
  selected: boolean;
  tab: MobileTab;
}>;

/**
 * The Track tab carries how many camera changes are waiting — the Android
 * nudge, since push stays iOS-only. The count comes from the same Today query
 * Home keeps warm (same key, same cache), so opening the app already knows.
 * Nothing is asked of the server until the session is ready; until then the
 * tab is a plain tab, which also keeps this component renderable without a
 * query client.
 */
function TrackTabButton(props: Omit<TabButtonProps, 'badgeCount'>) {
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  if (!ready || state.bootstrap.organization === null) {
    return <TabButton badgeCount={0} {...props} />;
  }
  return <LiveTrackTabButton bootstrap={state.bootstrap} {...props} />;
}

function LiveTrackTabButton({
  bootstrap,
  ...props
}: Omit<TabButtonProps, 'badgeCount'> & Readonly<{ bootstrap: ReadyMobileBootstrap }>) {
  const query = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'today',
    ),
    queryFn: ({ signal }) => loadToday({ signal }),
    select: reviewCountFromToday,
    staleTime: 30_000,
  });
  return <TabButton badgeCount={query.data ?? 0} {...props} />;
}

// Home stores its Today fetch wrapped with the snapshot it saved
// (`{ savedAt, source, today }`); this observer stores the bare payload.
// Whichever filled the cache first, the count reads the same.
type TodayCacheEntry = MobileToday | Readonly<{ today: MobileToday }>;

function reviewCountFromToday(data: TodayCacheEntry): number {
  const today = 'today' in data ? data.today : data;
  return today.cards.find((card) => card.kind === 'review')?.count ?? 0;
}

export function trackTabLabel(label: string, badgeCount: number): string {
  if (badgeCount <= 0) return label;
  return `${label}, ${badgeCount} to review`;
}

function TabButton({ badgeCount, onPress, selected, tab }: TabButtonProps) {
  const theme = useAppTheme();

  return (
    <Pressable
      accessibilityLabel={trackTabLabel(tab.label, badgeCount)}
      accessibilityRole="tab"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [styles.tab, { minHeight: 56, opacity: pressed ? 0.76 : 1 }]}
    >
      <View style={styles.icon}>
        <Icon
          color={
            selected
              ? theme.colorScheme === 'dark'
                ? theme.colors.aqua
                : theme.colors.review
              : theme.colors.textMuted
          }
          name={tab.name}
        />
        <TrackBadge count={badgeCount} />
      </View>
      <Text
        style={[
          styles.label,
          theme.typography.caption,
          { color: selected ? theme.colors.text : theme.colors.textMuted },
        ]}
      >
        {tab.label}
      </Text>
      <View
        style={[
          styles.selectedLine,
          { backgroundColor: selected ? theme.colors.aqua : 'transparent' },
        ]}
      />
    </Pressable>
  );
}

// The count pill on the tab icon. The tab's own label already says
// "Track, N to review", so this is the glanceable form of the same fact.
function TrackBadge({ count }: Readonly<{ count: number }>) {
  const theme = useAppTheme();
  if (count <= 0) return null;
  return (
    <View
      style={[
        styles.badge,
        {
          backgroundColor: theme.colors.critical,
          borderColor: theme.colors.surface,
          borderRadius: theme.radii.pill,
        },
      ]}
    >
      <Text
        numberOfLines={1}
        style={[theme.typography.caption, styles.badgeText, { color: theme.colors.onCritical }]}
      >
        {count > 99 ? '99+' : String(count)}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    alignItems: 'center',
    borderWidth: 2,
    justifyContent: 'center',
    minWidth: 20,
    paddingHorizontal: 4,
    position: 'absolute',
    right: -2,
    top: -4,
  },
  badgeText: {
    fontSize: 11,
    lineHeight: 14,
  },
  bar: {
    alignItems: 'center',
    borderTopWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-around',
    paddingHorizontal: 8,
    paddingTop: 8,
  },
  icon: {
    alignItems: 'center',
    borderRadius: 14,
    height: 32,
    justifyContent: 'center',
    width: 52,
  },
  selectedLine: { width: 25, height: 3, borderRadius: 4, marginTop: 4 },
  label: {
    marginTop: 2,
  },
  tab: {
    alignItems: 'center',
    flex: 1,
    justifyContent: 'center',
  },
});
