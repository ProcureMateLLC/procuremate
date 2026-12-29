import {
  MOBILE_API_VERSION,
  type MobileDestination,
  type MobileToday,
} from '@procuremate/shared-types';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Keyboard, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Button } from '../../components/ui/button';

import { ProcureMateMark } from '../../components/brand/procuremate-mark';
import { Icon, type IconName } from '../../components/ui/icon';
import { AppScreen } from '../../components/ui/app-screen';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem, throwIfAborted } from '../../lib/api/envelope';
import { loadNotifications, loadNotificationSummary } from '../../lib/api/notifications';
import { loadToday as loadTodayFromApi, mobileTodaySchema } from '../../lib/api/today';
import type { mobileSnapshotStore } from '../../lib/offline/runtime-snapshots';
import { toRouterHref } from '../../lib/navigation/destination';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { ActionCard } from './action-card';
import { HealthyState } from './healthy-state';

type HomeStatus = 'ready' | 'loading' | 'error' | 'offline' | 'stale' | 'timeout';
type LiveHomeLoadOptions = Readonly<{ signal: AbortSignal }>;

type HomeScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  errorMessage?: string;
  onRefresh?: () => void;
  status?: HomeStatus;
  today?: MobileToday;
  unreadCount?: number;
  verifiedAt?: number;
}>;

type LiveHomeScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  loadToday?: (options: LiveHomeLoadOptions) => Promise<MobileToday>;
  snapshots?: HomeSnapshots | null;
}>;

type HomeSnapshotData = Readonly<{
  savedAt: number;
  today: MobileToday;
}>;

type HomeQueryData = HomeSnapshotData &
  Readonly<{ source: 'live' | 'offline_snapshot' | 'timeout_snapshot' }>;

export type HomeSnapshots = Readonly<{
  read: (scope: { userId: string; organizationId: string }) => Promise<HomeSnapshotData | null>;
  save: (scope: { userId: string; organizationId: string }, today: MobileToday) => Promise<number>;
}>;

const HOME_REFETCH_INTERVAL_MS = 30_000;
const HOME_TOOLS: readonly {
  label: string;
  icon: IconName;
  route: '/requests' | '/receiving' | '/timeline' | '/reports' | '/cameras';
}[] = [
  { label: 'Requests', icon: 'requests', route: '/requests' },
  { label: 'Receiving', icon: 'receiving', route: '/receiving' },
  { label: 'Activity', icon: 'timeline', route: '/timeline' },
  { label: 'Reports', icon: 'reports', route: '/reports' },
  { label: 'Cameras', icon: 'cameras', route: '/cameras' },
];

export function LiveHomeScreen({
  bootstrap,
  loadToday = (options) => loadTodayFromApi(options),
  snapshots = null,
}: LiveHomeScreenProps) {
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const query = useQuery({
    queryKey: mobileProductQueryKey(scope, 'today'),
    queryFn: async ({ signal }): Promise<HomeQueryData> => {
      try {
        const today = await loadToday({ signal });
        throwIfAborted(signal);
        const savedAt = (await snapshots?.save(scope, today).catch(() => undefined)) ?? Date.now();
        throwIfAborted(signal);
        return { savedAt, source: 'live', today };
      } catch (error) {
        throwIfAborted(signal);
        if (isOfflineOrTimeout(error)) {
          const cached = await snapshots?.read(scope);
          throwIfAborted(signal);
          if (cached !== null && cached !== undefined) {
            return {
              ...cached,
              source: isTimeout(error) ? 'timeout_snapshot' : 'offline_snapshot',
            };
          }
        }
        throw error;
      }
    },
    refetchInterval: getHomeRefetchInterval,
  });
  const notificationsQuery = useQuery({
    enabled: query.data !== undefined,
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'notifications',
    ),
    queryFn: ({ signal }) => loadNotifications({ signal }),
    refetchOnWindowFocus: 'always',
  });
  const refresh = () => {
    void Promise.all([query.refetch(), notificationsQuery.refetch()]);
  };

  if (query.data === undefined) {
    if (query.isPending) {
      return (
        <HomeScreen
          bootstrap={bootstrap}
          status="loading"
          unreadCount={notificationsQuery.data?.unread}
        />
      );
    }
    return (
      <HomeScreen
        bootstrap={bootstrap}
        errorMessage={problemMessage(query.error)}
        onRefresh={refresh}
        status={isOffline(query.error) ? 'offline' : isTimeout(query.error) ? 'timeout' : 'error'}
        unreadCount={notificationsQuery.data?.unread}
      />
    );
  }

  const data = normalizeHomeQueryData(query.data);
  let status: HomeStatus =
    data.source === 'offline_snapshot'
      ? 'offline'
      : data.source === 'timeout_snapshot'
        ? 'timeout'
        : 'ready';
  if (query.error !== null) {
    status = isOffline(query.error) ? 'offline' : isTimeout(query.error) ? 'timeout' : 'stale';
  }

  return (
    <HomeScreen
      bootstrap={bootstrap}
      errorMessage={problemMessage(query.error)}
      onRefresh={refresh}
      status={status}
      today={data.today}
      unreadCount={notificationsQuery.data?.unread}
      verifiedAt={data.savedAt}
    />
  );
}

export function HomeScreen({
  bootstrap,
  errorMessage,
  onRefresh,
  status = 'ready',
  today,
  unreadCount,
  verifiedAt,
}: HomeScreenProps) {
  const router = useRouter();
  const theme = useAppTheme();
  const notifications = loadNotificationSummary(bootstrap);
  const [toolsWidth, setToolsWidth] = useState(0);
  const authoritativeUnread = unreadCount ?? notifications.unreadCount;
  const navigate = (destination: MobileDestination) => router.push(toRouterHref(destination));

  if (status === 'loading') {
    return <HomeLoadingScreen organizationName={bootstrap.organization.name} />;
  }

  if (today === undefined) {
    const offline = status === 'offline';
    const timeout = status === 'timeout';
    return (
      <AppScreen edges={['top', 'left', 'right']}>
        <View style={[styles.centered, { padding: theme.spacing.xl }]}>
          <StatePanel
            actionLabel="Try again"
            description={
              offline
                ? 'Connect to the internet to load your current operational work.'
                : timeout
                  ? 'Try again. The latest Home request took too long.'
                  : (errorMessage ?? 'ProcureMate could not load your current operational work.')
            }
            onAction={onRefresh}
            title={
              offline
                ? "You're offline"
                : timeout
                  ? 'Home request timed out'
                  : 'Home could not load'
            }
            tone={offline ? 'offline' : timeout ? 'empty' : 'error'}
          />
        </View>
      </AppScreen>
    );
  }

  const showFreshnessBanner = status === 'offline' || status === 'stale' || status === 'timeout';
  const updatedAt = formatHomeUpdatedAt(verifiedAt ?? today.generatedAt);

  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScrollView
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ gap: theme.spacing.xl, padding: 20 }}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.topRow}>
          <View style={{ flex: 1, alignItems: 'flex-start' }}>
            <ProcureMateMark
              kind="wordmark"
              size={27}
              variant={theme.colorScheme === 'dark' ? 'white' : 'navy'}
            />
          </View>
          <Pressable
            accessibilityLabel={notificationLabel(authoritativeUnread)}
            accessibilityRole="button"
            onPress={() => navigate({ screen: 'notifications' })}
            style={[
              styles.notification,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
                borderRadius: theme.radii.pill,
                minHeight: theme.sizing.minimumTouchTarget,
                minWidth: theme.sizing.minimumTouchTarget,
              },
            ]}
          >
            <Icon name="bell" color={theme.colors.text} />
            {authoritativeUnread > 0 ? (
              <View style={[styles.notificationBadge, { backgroundColor: theme.colors.critical }]}>
                <Text style={[styles.notificationCount, { color: theme.colors.onCritical }]}>
                  {authoritativeUnread > 9 ? '9+' : authoritativeUnread}
                </Text>
              </View>
            ) : null}
          </Pressable>
        </View>

        <View style={{ gap: 18 }}>
          <View
            accessibilityLabel={`Workspace, ${bootstrap.organization.name}`}
            style={{
              alignSelf: 'flex-start',
              backgroundColor: theme.colors.surfaceMuted,
              paddingHorizontal: 14,
              paddingVertical: 9,
              borderRadius: 10,
            }}
          >
            <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
              {bootstrap.organization.name}
            </Text>
          </View>
          <Text
            accessibilityRole="header"
            style={[theme.typography.display, { color: theme.colors.text }]}
          >
            How can I help?
          </Text>
          <ArgusHomeEntry />
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <View style={{ flex: 1 }}>
              <Button
                label="What's low?"
                variant="secondary"
                onPress={() => router.push({ pathname: '/argus', params: { prompt: 'whats-low' } })}
              />
            </View>
            <View style={{ flex: 1 }}>
              <Button
                label="What changed?"
                variant="secondary"
                onPress={() => router.push('/timeline')}
              />
            </View>
          </View>
        </View>

        {showFreshnessBanner ? (
          <StatePanel
            actionLabel="Try again"
            description={
              status === 'offline'
                ? `Showing the last verified Home update. Last updated ${updatedAt}.`
                : status === 'timeout'
                  ? `Showing the last verified Home update after the request timed out. Last updated ${updatedAt}.`
                  : `${asSentence(errorMessage ?? 'Refresh is unavailable.')} Last updated ${updatedAt}.`
            }
            onAction={onRefresh}
            title={
              status === 'offline'
                ? "You're offline"
                : status === 'timeout'
                  ? 'Home request timed out'
                  : 'Home may be out of date'
            }
            tone={status === 'offline' ? 'offline' : 'empty'}
          />
        ) : null}

        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              Needs attention
            </Text>
            {!showFreshnessBanner && onRefresh !== undefined ? (
              <Pressable
                accessibilityLabel="Refresh Home"
                accessibilityRole="button"
                onPress={onRefresh}
                style={({ pressed }) => [
                  styles.refresh,
                  {
                    minHeight: theme.sizing.minimumTouchTarget,
                    opacity: pressed ? 0.74 : 1,
                  },
                ]}
              >
                <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
                  Refresh
                </Text>
              </Pressable>
            ) : null}
          </View>
          {today.cards.length > 0 ? (
            <View style={styles.list}>
              {today.cards.map((card) => (
                <ActionCard card={card} key={card.id} onPress={() => navigate(card.destination)} />
              ))}
            </View>
          ) : (
            <HealthyState />
          )}
        </View>

        <Button label="Scan items" onPress={() => router.push('/scan')} />
        <View style={styles.section}>
          <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
            Workspace tools
          </Text>
          <View
            onLayout={({ nativeEvent }) => setToolsWidth(nativeEvent.layout.width)}
            style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing.md }}
          >
            {HOME_TOOLS.map((tool) => (
              <Pressable
                key={tool.route}
                accessibilityRole="button"
                accessibilityLabel={tool.label}
                onPress={() => router.push(tool.route)}
                style={({ pressed }) => ({
                  width: toolsWidth > 0 ? (toolsWidth - theme.spacing.md * 2) / 3 : '30%',
                  minHeight: 76,
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: theme.spacing.sm,
                  gap: theme.spacing.sm,
                  borderRadius: theme.radii.lg,
                  backgroundColor: theme.colors.surface,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  opacity: pressed ? 0.75 : 1,
                })}
              >
                <Icon name={tool.icon} color={theme.colors.text} />
                <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
                  {tool.label}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      </ScrollView>
    </AppScreen>
  );
}

function ArgusHomeEntry() {
  const theme = useAppTheme();
  const router = useRouter();
  const [query, setQuery] = useState('');
  const open = (action?: 'history' | 'new') => {
    Keyboard.dismiss();
    router.push({
      pathname: '/argus',
      params: action ? { action } : query.trim() ? { query: query.trim() } : {},
    });
  };
  const control = {
    width: 44,
    minHeight: 44,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
  };
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        borderWidth: 1,
        borderColor: theme.colors.aqua,
        borderRadius: 18,
        padding: 5,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Ask Argus"
        onPress={() => open()}
        style={{ ...control, width: 32 }}
      >
        <ProcureMateMark size={24} variant="aqua" />
      </Pressable>
      <TextInput
        accessibilityLabel="Ask Argus or search"
        placeholder="Ask Argus or search…"
        placeholderTextColor={theme.colors.textMuted}
        value={query}
        onChangeText={setQuery}
        onSubmitEditing={() => open()}
        returnKeyType="search"
        maxLength={2000}
        style={[
          theme.typography.caption,
          { flex: 1, minWidth: 0, minHeight: 44, color: theme.colors.text },
        ]}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Past chats"
        onPress={() => open('history')}
        style={control}
      >
        <Icon name="timeline" size={20} color={theme.colors.textMuted} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="New chat"
        onPress={() => open('new')}
        style={control}
      >
        <Text style={[theme.typography.title, { color: theme.colors.text }]}>+</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Send to Argus"
        onPress={() => open()}
        style={{ ...control, backgroundColor: theme.colors.aqua, borderRadius: 14 }}
      >
        <Text style={[theme.typography.title, { color: theme.colors.navy }]}>↑</Text>
      </Pressable>
    </View>
  );
}

function HomeLoadingScreen({ organizationName }: Readonly<{ organizationName: string }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View
        accessibilityLabel="Loading today's work"
        accessibilityRole="progressbar"
        style={[styles.loading, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}
      >
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {organizationName}
        </Text>
        {[0, 1, 2].map((index) => (
          <View
            key={index}
            style={[
              styles.skeleton,
              {
                backgroundColor: theme.colors.surfaceMuted,
                borderRadius: theme.radii.lg,
              },
            ]}
          />
        ))}
      </View>
    </AppScreen>
  );
}

function notificationLabel(count: number): string {
  if (count === 0) return 'Notifications, none unread';
  return `Notifications, ${count} unread`;
}

function isOffline(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'offline';
}

function isTimeout(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'timeout';
}

function isOfflineOrTimeout(error: unknown): boolean {
  return isApiProblem(error) && (error.kind === 'offline' || error.kind === 'timeout');
}

function normalizeHomeQueryData(data: HomeQueryData | MobileToday): HomeQueryData {
  if ('source' in data) return data;
  const generatedAt = Date.parse(data.generatedAt);
  return {
    savedAt: Number.isNaN(generatedAt) ? Date.now() : generatedAt,
    source: 'live',
    today: data,
  };
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

function asSentence(message: string): string {
  return /[.!?]$/.test(message) ? message : `${message}.`;
}

export function getHomeRefetchInterval(query: Readonly<{ state: { error: unknown } }>) {
  return isOffline(query.state.error) ? false : HOME_REFETCH_INTERVAL_MS;
}

export function formatHomeUpdatedAt(generatedAt: string | number, timeZone?: string): string {
  const date = new Date(generatedAt);
  if (Number.isNaN(date.getTime())) return 'time unavailable';

  const parts = new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    month: 'short',
    timeZone,
    timeZoneName: 'short',
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '';
  const zone = value('timeZoneName').replace('GMT', 'UTC');

  return `${value('month')} ${value('day')} at ${value('hour')}:${value('minute')} ${value('dayPeriod')} ${zone}`.trim();
}

export function createHomeSnapshots(
  store: typeof mobileSnapshotStore,
  staleAfterMs = HOME_REFETCH_INTERVAL_MS,
): HomeSnapshots {
  return {
    read: async (scope) => {
      const snapshot = await store.read({
        contractVersion: MOBILE_API_VERSION,
        endpoint: 'today',
        schema: mobileTodaySchema,
        scope,
        staleAfterMs,
      });
      return snapshot === null ? null : { savedAt: snapshot.savedAt, today: snapshot.data };
    },
    save: async (scope, today) => {
      const saved = await store.save({
        contractVersion: MOBILE_API_VERSION,
        data: today,
        endpoint: 'today',
        scope,
      });
      return saved.savedAt;
    },
  };
}

const styles = StyleSheet.create({
  centered: {
    flex: 1,
    justifyContent: 'center',
  },
  list: {
    gap: 10,
  },
  loading: {
    flex: 1,
  },
  notification: {
    alignItems: 'center',
    borderWidth: 1,
    justifyContent: 'center',
    position: 'relative',
  },
  notificationBadge: {
    alignItems: 'center',
    borderRadius: 9,
    height: 18,
    justifyContent: 'center',
    position: 'absolute',
    right: -3,
    top: -3,
    minWidth: 18,
  },
  notificationCount: {
    fontSize: 10,
    fontWeight: '700',
    lineHeight: 12,
  },
  refresh: {
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  section: {
    gap: 12,
  },
  sectionHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  skeleton: {
    height: 96,
  },
  topRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 12,
    justifyContent: 'space-between',
  },
});
