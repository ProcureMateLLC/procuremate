import type { MobileNotificationAction, MobileNotificationsPage } from '@procuremate/shared-types';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { loadNotifications, markNotificationsRead } from '../../lib/api/notifications';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { markNotificationPageRead } from './notification-cache';
import { NotificationFoldRow, NotificationRow } from './notification-row';

export function NotificationsScreen({
  bootstrap,
  mutationsEnabled,
  onAction,
  onBack,
  webHandoffAvailable,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  mutationsEnabled: boolean;
  onAction: (action: MobileNotificationAction) => void | Promise<void>;
  onBack: () => void;
  webHandoffAvailable: boolean;
}>) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const [actionFailure, setActionFailure] = useState<{
    action: MobileNotificationAction;
    message: string;
  } | null>(null);
  const [pendingActionKeys, setPendingActionKeys] = useState<ReadonlySet<string>>(() => new Set());
  const pendingActionKeysRef = useRef(new Set<string>());
  const lastAutomaticBatch = useRef<string | null>(null);
  const query = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'notifications',
    ),
    queryFn: ({ signal }) => loadNotifications({ signal }),
    refetchOnWindowFocus: 'always',
  });
  const readMutation = useMutation({
    mutationFn: (ids: string[]) => markNotificationsRead(ids),
    onMutate: async (ids) => {
      await queryClient.cancelQueries({
        queryKey: mobileProductQueryKey(
          { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
          'notifications',
        ),
      });
      const previous = queryClient.getQueryData<MobileNotificationsPage>(
        mobileProductQueryKey(
          { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
          'notifications',
        ),
      );
      queryClient.setQueryData<MobileNotificationsPage>(
        mobileProductQueryKey(
          { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
          'notifications',
        ),
        (page) =>
          page === undefined ? page : markNotificationPageRead(page, ids, new Date().toISOString()),
      );
      return { previous };
    },
    onError: (_error, _ids, context) => {
      if (context?.previous !== undefined) {
        queryClient.setQueryData(
          mobileProductQueryKey(
            { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
            'notifications',
          ),
          context.previous,
        );
      }
    },
  });
  const loadMoreMutation = useMutation({
    mutationFn: (cursor: NonNullable<MobileNotificationsPage['nextCursor']>) =>
      loadNotifications({ cursor }),
    onSuccess: (nextPage) => {
      queryClient.setQueryData<MobileNotificationsPage>(
        mobileProductQueryKey(
          { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
          'notifications',
        ),
        (current) => (current === undefined ? nextPage : mergeNotificationPages(current, nextPage)),
      );
    },
  });
  const unreadIds = useMemo(() => query.data?.unreadIds ?? [], [query.data]);
  const unreadBatch = useMemo(() => unreadIds.slice(0, 200), [unreadIds]);
  const unreadSignature = unreadBatch.join(',');

  useEffect(() => {
    if (
      !mutationsEnabled ||
      unreadBatch.length === 0 ||
      readMutation.isPending ||
      lastAutomaticBatch.current === unreadSignature
    ) {
      return;
    }
    lastAutomaticBatch.current = unreadSignature;
    readMutation.mutate(unreadBatch);
  }, [mutationsEnabled, readMutation, unreadBatch, unreadSignature]);

  const retry = () => void query.refetch();
  const retryRead = () => {
    if (mutationsEnabled && unreadBatch.length > 0) readMutation.mutate(unreadBatch);
  };
  const openAction = (action: MobileNotificationAction) => {
    if (action.kind === 'web_handoff' && !webHandoffAvailable) return;
    const key = notificationActionKey(action);
    if (pendingActionKeysRef.current.has(key)) return;
    setActionFailure(null);
    pendingActionKeysRef.current.add(key);
    setPendingActionKeys(new Set(pendingActionKeysRef.current));
    void Promise.resolve()
      .then(() => onAction(action))
      .catch((error: unknown) => {
        setActionFailure({
          action,
          message: problemMessage(error) ?? 'ProcureMate could not open this notification.',
        });
      })
      .finally(() => {
        pendingActionKeysRef.current.delete(key);
        setPendingActionKeys(new Set(pendingActionKeysRef.current));
      });
  };
  const loadOlder = () => {
    if (query.data?.nextCursor !== null && query.data?.nextCursor !== undefined) {
      loadMoreMutation.mutate(query.data.nextCursor);
    }
  };

  if (query.data === undefined) {
    if (query.isPending) return <NotificationsLoading onBack={onBack} />;
    return <NotificationsFailure error={query.error} onBack={onBack} onRetry={retry} />;
  }

  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScreenHeader
        title="Notifications"
        onBack={onBack}
        action={<Button label="Refresh" onPress={retry} variant="quiet" />}
      />
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.lg, paddingHorizontal: 22, paddingBottom: 24 }}
        refreshControl={
          <RefreshControl
            refreshing={query.isFetching && !readMutation.isPending}
            onRefresh={retry}
            tintColor={theme.colors.text}
          />
        }
        showsVerticalScrollIndicator={false}
      >
        <View style={[styles.summary, { backgroundColor: theme.colors.aquaSoft }]}>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {query.data.unread === 0
              ? "You're caught up · newest first"
              : `${query.data.unread} unread · newest first`}
          </Text>
          <Text
            accessibilityRole="header"
            style={[theme.typography.title, { color: theme.colors.text }]}
          >
            Your workspace{'\n'}is moving.
          </Text>
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            Here’s what needs a look today.
          </Text>
        </View>
        {query.isFetching && !readMutation.isPending ? (
          <Text
            accessibilityLiveRegion="polite"
            style={[theme.typography.caption, { color: theme.colors.textMuted }]}
          >
            Refreshing notifications…
          </Text>
        ) : null}

        {query.isError ? (
          <StatePanel
            actionLabel="Try again"
            announce
            description={
              problemMessage(query.error) ?? 'Showing the latest notifications available.'
            }
            onAction={retry}
            title={isOffline(query.error) ? "You're offline" : 'Notifications may be out of date'}
            tone={isOffline(query.error) ? 'offline' : 'empty'}
          />
        ) : null}

        {mutationsEnabled && readMutation.isPending ? (
          <Text
            accessibilityLiveRegion="polite"
            style={[theme.typography.caption, { color: theme.colors.textMuted }]}
          >
            Marking notifications read…
          </Text>
        ) : null}

        {mutationsEnabled && readMutation.isError ? (
          <StatePanel
            actionLabel="Try again"
            announce
            description={
              problemMessage(readMutation.error) ??
              'Your unread markers were restored. Try again when you are connected.'
            }
            onAction={retryRead}
            title="Notifications stayed unread"
            tone="error"
          />
        ) : null}

        {actionFailure === null ? null : (
          <StatePanel
            actionLabel="Try again"
            announce
            description={actionFailure.message}
            onAction={() => openAction(actionFailure.action)}
            title="Notification could not open"
            tone="error"
          />
        )}

        {query.data.rows.length === 0 ? (
          <StatePanel
            description="New requests and operational alerts will appear here when they need you."
            title="You're all caught up"
            tone="success"
          />
        ) : (
          <View style={{ gap: theme.spacing.md }}>
            {query.data.rows.map((row, index) =>
              row.type === 'item' ? (
                <NotificationRow
                  busy={pendingActionKeys.has(notificationActionKey(row.item.action))}
                  disabledReason={webActionDisabledReason(row.item.action, webHandoffAvailable)}
                  item={row.item}
                  key={row.item.id}
                  onPress={openAction}
                />
              ) : (
                <NotificationFoldRow
                  action={row.action}
                  busy={pendingActionKeys.has(notificationActionKey(row.action))}
                  count={row.count}
                  disabledReason={webActionDisabledReason(row.action, webHandoffAvailable)}
                  key={`fold:${row.collapseKey}:${index}`}
                  onPress={openAction}
                />
              ),
            )}
            {query.data.nextCursor === null || loadMoreMutation.isError ? null : (
              <Button
                disabled={readMutation.isPending}
                label="Load older notifications"
                loading={loadMoreMutation.isPending}
                onPress={loadOlder}
                variant="secondary"
              />
            )}
            {loadMoreMutation.isError ? (
              <StatePanel
                actionLabel="Try again"
                announce
                description={
                  problemMessage(loadMoreMutation.error) ??
                  'Older notifications could not be loaded.'
                }
                onAction={loadOlder}
                title="Older notifications are still available"
                tone="error"
              />
            ) : null}
          </View>
        )}
      </ScrollView>
    </AppScreen>
  );
}

function mergeNotificationPages(
  current: MobileNotificationsPage,
  next: MobileNotificationsPage,
): MobileNotificationsPage {
  const existingItems = new Set(
    current.rows.flatMap((row) => (row.type === 'item' ? [row.item.id] : [])),
  );
  return {
    rows: [
      ...current.rows,
      ...next.rows.filter((row) => row.type === 'more' || !existingItems.has(row.item.id)),
    ],
    unread: next.unread,
    unreadIds: [...new Set([...current.unreadIds, ...next.unreadIds])],
    nextCursor: next.nextCursor,
  };
}

function notificationActionKey(action: MobileNotificationAction): string {
  return JSON.stringify(action);
}

function webActionDisabledReason(
  action: MobileNotificationAction,
  webHandoffAvailable: boolean,
): string | undefined {
  return action.kind === 'web_handoff' && !webHandoffAvailable
    ? 'Camera action needs an online manager session'
    : undefined;
}

function NotificationsLoading({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.loading, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <View
          accessibilityLabel="Loading notifications"
          accessibilityRole="progressbar"
          style={{ gap: theme.spacing.lg }}
        >
          <Text
            accessibilityRole="header"
            style={[theme.typography.title, { color: theme.colors.text }]}
          >
            Notifications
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

function NotificationsFailure({
  error,
  onBack,
  onRetry,
}: Readonly<{ error: unknown; onBack: () => void; onRetry: () => void }>) {
  const theme = useAppTheme();
  const offline = isOffline(error);
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <StatePanel
          actionLabel="Try again"
          announce
          description={
            offline
              ? 'Connect to load your private notification history.'
              : (problemMessage(error) ?? 'ProcureMate could not load notifications.')
          }
          onAction={onRetry}
          title={offline ? 'Notifications need a connection' : 'Notifications could not load'}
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
  centered: { flex: 1, justifyContent: 'center' },
  summary: { borderRadius: 18, gap: 8, padding: 20 },
  loading: { flex: 1 },
  skeleton: { height: 110 },
});
