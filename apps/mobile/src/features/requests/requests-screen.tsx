import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { loadRequests } from '../../lib/api/requests';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { mobileInvalidationPlan } from '../../lib/query/invalidation';
import { useAppTheme } from '../../theme/use-app-theme';
import { filterRequests, type RequestListStatus } from './presentation';
import { RequestRow } from './request-row';
import { RequestComposePanel } from './request-compose-panel';

type RequestsScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  filters: { query: string; status: RequestListStatus };
  mutationsEnabled: boolean;
  onBack: () => void;
  onFiltersChange: (filters: { query: string; status: RequestListStatus }) => void;
  onRequestPress: (requestId: string) => void;
}>;

export function RequestsScreen({
  bootstrap,
  filters,
  mutationsEnabled,
  onBack,
  onFiltersChange,
  onRequestPress,
}: RequestsScreenProps) {
  const theme = useAppTheme();
  const queryClient = useQueryClient();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const requestsQuery = useQuery({
    queryKey: mobileProductQueryKey(scope, 'requests'),
    queryFn: ({ signal }) => loadRequests({ signal }),
  });
  const mutationsAvailable = mutationsEnabled && !isOffline(requestsQuery.error);
  const retry = () => {
    void requestsQuery.refetch();
  };

  if (requestsQuery.data === undefined) {
    if (requestsQuery.isPending) return <RequestsLoadingScreen onBack={onBack} />;
    return <RequestsFailureScreen error={requestsQuery.error} onBack={onBack} onRetry={retry} />;
  }

  const visible = filterRequests(requestsQuery.data.items, filters.query, filters.status);
  const filtered = filters.query.trim().length > 0 || filters.status !== 'all';

  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.lg, padding: theme.spacing.xl }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.heading}>
          <ScreenHeader title="Requests" onBack={onBack} />
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {requestsQuery.data.waiting === 0
              ? 'No open requests · recent completed history'
              : `${requestsQuery.data.waiting} open ${requestsQuery.data.waiting === 1 ? 'request' : 'requests'} · recent completed history`}
          </Text>
        </View>

        {bootstrap.capabilities.request_actions && mutationsAvailable ? (
          <RequestComposePanel
            compose={requestsQuery.data.compose}
            onCreated={async () => {
              await Promise.all(
                mobileInvalidationPlan(scope, 'request').map((queryKey) =>
                  queryClient.invalidateQueries({ queryKey }),
                ),
              );
            }}
          />
        ) : null}

        <Input
          accessibilityLabel="Search visible requests"
          autoCapitalize="none"
          autoCorrect={false}
          label="Search visible requests"
          onChangeText={(query) => onFiltersChange({ ...filters, query })}
          placeholder="Product, room, or requester"
          value={filters.query}
        />
        <View accessibilityRole="tablist" style={styles.filters}>
          {(['all', 'open', 'complete'] as const).map((status) => (
            <Pressable
              accessibilityRole="tab"
              accessibilityState={{ selected: filters.status === status }}
              key={status}
              onPress={() => onFiltersChange({ ...filters, status })}
              style={({ pressed }) => [
                styles.filter,
                {
                  backgroundColor:
                    filters.status === status ? theme.colors.navy : theme.colors.surface,
                  borderColor: filters.status === status ? theme.colors.navy : theme.colors.border,
                  borderRadius: theme.radii.pill,
                  minHeight: theme.sizing.minimumTouchTarget,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text
                style={[
                  theme.typography.caption,
                  { color: filters.status === status ? theme.colors.onNavy : theme.colors.text },
                ]}
              >
                {status === 'all' ? 'All visible' : status === 'open' ? 'Open' : 'Recent complete'}
              </Text>
            </Pressable>
          ))}
        </View>

        {!mutationsAvailable ? (
          <StatePanel
            actionLabel={requestsQuery.isError ? 'Try again' : undefined}
            description="Showing saved requests. Reconnect before creating a new request."
            onAction={requestsQuery.isError ? retry : undefined}
            title="Connect to continue"
            tone="offline"
          />
        ) : requestsQuery.isError ? (
          <StatePanel
            actionLabel="Try again"
            description={
              problemMessage(requestsQuery.error) ?? 'Showing the last requests available.'
            }
            onAction={retry}
            title="Requests may be out of date"
            tone="empty"
          />
        ) : null}

        {visible.length === 0 ? (
          <StatePanel
            description={
              filtered
                ? 'Try a different search or status to find a request.'
                : 'New stock requests will appear here when someone needs an item.'
            }
            title={filtered ? 'No requests match' : 'No requests yet'}
          />
        ) : (
          <View style={{ gap: theme.spacing.md }}>
            {visible.map((request) => (
              <RequestRow key={request.id} onPress={onRequestPress} request={request} />
            ))}
          </View>
        )}
      </ScrollView>
    </AppScreen>
  );
}

function RequestsLoadingScreen({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.loading, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <View
          accessibilityLabel="Loading requests"
          accessibilityRole="progressbar"
          style={{ gap: theme.spacing.lg }}
        >
          <Text
            accessibilityRole="header"
            style={[theme.typography.title, { color: theme.colors.text }]}
          >
            Requests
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

function RequestsFailureScreen({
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
              ? 'Connect to the internet to load current requests.'
              : (problemMessage(error) ?? 'ProcureMate could not load requests.')
          }
          onAction={onRetry}
          title={offline ? "You're offline" : 'Requests could not load'}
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
  filter: { alignItems: 'center', borderWidth: 1, justifyContent: 'center', paddingHorizontal: 16 },
  filters: { flexDirection: 'row', gap: 8 },
  heading: { gap: 4 },
  loading: { flex: 1 },
  skeleton: { height: 132 },
});
