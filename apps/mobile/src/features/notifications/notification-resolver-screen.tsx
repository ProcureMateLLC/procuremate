import type { MobileNotificationAction, MobileNotificationsPage } from '@procuremate/shared-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { loadNotificationDetail, markNotificationsRead } from '../../lib/api/notifications';
import { parseRouteUuid } from '../../lib/navigation/route-id';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { markNotificationPageRead } from './notification-cache';

export function NotificationResolverScreen({
  bootstrap,
  mutationsEnabled,
  notificationId,
  onBack,
  onResolve,
  webHandoffAvailable,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  mutationsEnabled: boolean;
  notificationId: string | string[] | undefined;
  onBack: () => void;
  onResolve: (action: MobileNotificationAction) => void | Promise<void>;
  webHandoffAvailable: boolean;
}>) {
  const parsed = parseRouteUuid(notificationId);
  if (parsed === null) return <Unavailable onBack={onBack} />;
  return (
    <ValidResolver
      bootstrap={bootstrap}
      key={parsed}
      mutationsEnabled={mutationsEnabled}
      notificationId={parsed}
      onBack={onBack}
      onResolve={onResolve}
      webHandoffAvailable={webHandoffAvailable}
    />
  );
}

function ValidResolver({
  bootstrap,
  mutationsEnabled,
  notificationId,
  onBack,
  onResolve,
  webHandoffAvailable,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  mutationsEnabled: boolean;
  notificationId: string;
  onBack: () => void;
  onResolve: (action: MobileNotificationAction) => void | Promise<void>;
  webHandoffAvailable: boolean;
}>) {
  const handled = useRef(false);
  const markedRead = useRef(false);
  const queryClient = useQueryClient();
  const [resolveError, setResolveError] = useState<unknown>(null);
  const query = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'notification',
      notificationId,
    ),
    queryFn: ({ signal }) => loadNotificationDetail(notificationId, { signal }),
  });

  useEffect(() => {
    if (query.data === undefined) return;
    if (mutationsEnabled && query.data.item.readAt === null && !markedRead.current) {
      markedRead.current = true;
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
          page === undefined
            ? page
            : markNotificationPageRead(page, [query.data.item.id], new Date().toISOString()),
      );
      void markNotificationsRead([query.data.item.id]).then(
        () => {
          void queryClient.invalidateQueries({
            queryKey: mobileProductQueryKey(
              { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
              'notifications',
            ),
          });
        },
        () => {
          markedRead.current = false;
          if (previous !== undefined) {
            queryClient.setQueryData(
              mobileProductQueryKey(
                { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
                'notifications',
              ),
              previous,
            );
          }
        },
      );
    }
    if (handled.current) return;
    if (query.data.item.action.kind === 'web_handoff' && !webHandoffAvailable) return;
    handled.current = true;
    void Promise.resolve()
      .then(() => onResolve(query.data.item.action))
      .catch((error: unknown) => {
        handled.current = false;
        setResolveError(error);
      });
  }, [bootstrap, mutationsEnabled, onResolve, query.data, queryClient, webHandoffAvailable]);

  const retryResolve = () => {
    if (query.data === undefined) return;
    setResolveError(null);
    handled.current = true;
    void Promise.resolve()
      .then(() => onResolve(query.data.item.action))
      .catch((error: unknown) => {
        handled.current = false;
        setResolveError(error);
      });
  };

  if (query.data === undefined && !query.isPending) {
    return <Unavailable error={query.error} onBack={onBack} onRetry={() => void query.refetch()} />;
  }

  if (query.data?.item.action.kind === 'web_handoff' && !webHandoffAvailable) {
    return (
      <Unavailable
        description="Open this notification from an online manager session."
        onBack={onBack}
        title="Camera action unavailable"
      />
    );
  }

  if (resolveError !== null) {
    return (
      <Unavailable
        error={resolveError}
        onBack={onBack}
        onRetry={retryResolve}
        title="Notification could not open"
      />
    );
  }

  return <Opening onBack={onBack} />;
}

function Opening({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { gap: theme.spacing.md, padding: theme.spacing.xl }]}>
        <Button label="Back to notifications" onPress={onBack} variant="quiet" />
        <View
          accessibilityLabel="Opening notification"
          accessibilityRole="progressbar"
          style={{ gap: theme.spacing.md }}
        >
          <Text
            accessibilityRole="header"
            style={[theme.typography.title, { color: theme.colors.text }]}
          >
            Opening notification…
          </Text>
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            Finding the exact next action.
          </Text>
        </View>
      </View>
    </AppScreen>
  );
}

function Unavailable({
  description,
  error,
  onBack,
  onRetry,
  title = 'Notification unavailable',
}: Readonly<{
  description?: string;
  error?: unknown;
  onBack: () => void;
  onRetry?: () => void;
  title?: string;
}>) {
  const theme = useAppTheme();
  const notFound = isApiProblem(error) && error.kind === 'not_found';
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back to notifications" onPress={onBack} variant="quiet" />
        <StatePanel
          actionLabel={onRetry === undefined || notFound ? undefined : 'Try again'}
          announce={error !== undefined}
          description={
            description ??
            (notFound || error === undefined
              ? 'It may have expired or is not visible in this workspace.'
              : (problemMessage(error) ?? 'ProcureMate could not open this notification.'))
          }
          onAction={onRetry === undefined || notFound ? undefined : onRetry}
          title={title}
          tone={notFound ? 'empty' : 'error'}
        />
      </View>
    </AppScreen>
  );
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

const styles = StyleSheet.create({
  centered: { flex: 1, justifyContent: 'center' },
});
