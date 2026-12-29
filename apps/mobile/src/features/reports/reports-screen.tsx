import type { MobileReportKey } from '@procuremate/shared-types';
import { useQuery } from '@tanstack/react-query';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { loadReports } from '../../lib/api/reports';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { ReportCard } from './report-card';

type ReportsScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  onBack: () => void;
  onReportPress: (reportKey: MobileReportKey) => void;
}>;

export function ReportsScreen({ bootstrap, onBack, onReportPress }: ReportsScreenProps) {
  const theme = useAppTheme();
  const reportsQuery = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'reports',
    ),
    queryFn: ({ signal }) => loadReports({ signal }),
  });
  const retry = () => {
    void reportsQuery.refetch();
  };

  if (reportsQuery.data === undefined) {
    if (reportsQuery.isPending) return <ReportsLoadingScreen onBack={onBack} />;
    return <ReportsFailureScreen error={reportsQuery.error} onBack={onBack} onRetry={retry} />;
  }

  const { cards, summary, truncated } = reportsQuery.data;
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.lg, padding: theme.spacing.xl }}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.heading}>
          <ScreenHeader title="Reports" onBack={onBack} />
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            Usage, savings, spend, and suppliers.
          </Text>
        </View>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {bootstrap.organization.name}
        </Text>
        <Text style={[theme.typography.body, { color: theme.colors.text }]}>{summary}</Text>
        {reportsQuery.isError ? (
          <StatePanel
            actionLabel="Try again"
            description={
              problemMessage(reportsQuery.error) ?? 'Showing the last reports available.'
            }
            onAction={retry}
            title={isOffline(reportsQuery.error) ? "You're offline" : 'Reports may be out of date'}
            tone={isOffline(reportsQuery.error) ? 'offline' : 'empty'}
          />
        ) : null}
        {truncated ? (
          <StatePanel
            description="One or more source streams exceeded the reporting read limit. The figures shown are a bounded summary."
            title="Showing a bounded summary"
          />
        ) : null}
        {cards.length === 0 && !reportsQuery.isError ? (
          <StatePanel
            description="Reports will appear after ProcureMate has activity to summarize."
            title="No reports yet"
          />
        ) : (
          <View style={{ gap: theme.spacing.md }}>
            {cards.map((card) => (
              <ReportCard card={card} key={card.key} onPress={() => onReportPress(card.key)} />
            ))}
          </View>
        )}
      </ScrollView>
    </AppScreen>
  );
}

function ReportsLoadingScreen({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.loading, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <View
          accessibilityLabel="Loading reports"
          accessibilityRole="progressbar"
          style={{ gap: theme.spacing.lg }}
        >
          <Text
            accessibilityRole="header"
            style={[theme.typography.title, { color: theme.colors.text }]}
          >
            Reports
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

function ReportsFailureScreen({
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
              ? 'Connect to the internet to load current reports.'
              : (problemMessage(error) ?? 'ProcureMate could not load reports.')
          }
          onAction={onRetry}
          title={offline ? "You're offline" : 'Reports could not load'}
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
  heading: { gap: 4 },
  loading: { flex: 1 },
  skeleton: { height: 148 },
});
