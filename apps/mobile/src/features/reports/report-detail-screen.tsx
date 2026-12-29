import type { MobileReportKey } from '@procuremate/shared-types';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ScreenHeader } from '../../components/ui/screen-header';
import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { loadReports, mobileReportKeySchema } from '../../lib/api/reports';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { SeriesChart } from './report-card';

type ReportDetailScreenProps = Readonly<{
  bootstrap: ReadyMobileBootstrap;
  onBack: () => void;
  reportKey: string | string[] | undefined;
}>;

export function ReportDetailScreen({ bootstrap, onBack, reportKey }: ReportDetailScreenProps) {
  const parsed = mobileReportKeySchema.safeParse(reportKey);
  if (!parsed.success) return <UnavailableReport onBack={onBack} />;
  return <ValidReportDetail bootstrap={bootstrap} onBack={onBack} reportKey={parsed.data} />;
}

function ValidReportDetail({
  bootstrap,
  onBack,
  reportKey,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  onBack: () => void;
  reportKey: MobileReportKey;
}>) {
  const theme = useAppTheme();
  const [tab, setTab] = useState<'summary' | 'changes'>('summary');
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
    if (reportsQuery.isPending) return <DetailLoadingScreen onBack={onBack} />;
    return <DetailFailureScreen error={reportsQuery.error} onBack={onBack} onRetry={retry} />;
  }

  const card = reportsQuery.data.cards.find((candidate) => candidate.key === reportKey);
  if (card === undefined) {
    return (
      <AppScreen edges={['top', 'left', 'right']}>
        <View style={[styles.centered, { padding: theme.spacing.xl }]}>
          <Button label="Back" onPress={onBack} variant="quiet" />
          <StatePanel
            description="Return to Reports and choose one of the available summaries."
            title="Report unavailable"
          />
        </View>
      </AppScreen>
    );
  }

  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.xl, padding: theme.spacing.xl }}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.heading}>
          <ScreenHeader title={card.title} onBack={onBack} />
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            Report detail
          </Text>
        </View>
        <Text style={[theme.typography.display, { color: theme.colors.text }]}>
          Your stock, in perspective.
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {bootstrap.organization.name}
        </Text>
        {reportsQuery.isError ? (
          <StatePanel
            actionLabel="Try again"
            description={problemMessage(reportsQuery.error) ?? 'Showing the last report available.'}
            onAction={retry}
            title={isOffline(reportsQuery.error) ? "You're offline" : 'Report may be out of date'}
            tone={isOffline(reportsQuery.error) ? 'offline' : 'empty'}
          />
        ) : null}
        {reportsQuery.data.truncated ? (
          <StatePanel
            description="This report summarizes a bounded source range."
            title="Showing a bounded summary"
          />
        ) : null}
        <View
          style={[
            styles.hero,
            {
              backgroundColor: theme.colors.aquaSoft,
              borderRadius: theme.radii.lg,
              padding: theme.spacing.xl,
            },
          ]}
        >
          <View style={styles.metricLine}>
            <Text style={[theme.typography.display, { color: theme.colors.text }]}>
              {card.metric}
            </Text>
            {card.unit === null ? null : (
              <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
                {card.unit}
              </Text>
            )}
          </View>
          <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
            {`Trend: ${titleCase(card.trend)}`}
          </Text>
          {card.deltaLabel === null ? null : (
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {card.deltaLabel}
            </Text>
          )}
        </View>
        <View accessibilityRole="tablist" style={{ flexDirection: 'row', gap: theme.spacing.sm }}>
          {(['summary', 'changes'] as const).map((value) => (
            <Pressable
              key={value}
              accessibilityRole="tab"
              accessibilityState={{ selected: tab === value }}
              onPress={() => setTab(value)}
              style={{
                flex: 1,
                minHeight: 44,
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: theme.radii.pill,
                backgroundColor: tab === value ? theme.colors.aquaSoft : theme.colors.surfaceMuted,
              }}
            >
              <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
                {value === 'summary' ? 'Summary' : 'Changes'}
              </Text>
            </Pressable>
          ))}
        </View>
        {tab === 'changes' ? <SeriesChart card={card} /> : null}
        {tab === 'summary' ? (
          <View
            style={[
              styles.takeaway,
              {
                backgroundColor: theme.colors.aquaSoft,
                borderRadius: theme.radii.lg,
                padding: theme.spacing.lg,
              },
            ]}
          >
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              What this means
            </Text>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {card.takeaway}
            </Text>
          </View>
        ) : null}
      </ScrollView>
    </AppScreen>
  );
}

function UnavailableReport({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <StatePanel
          description="This report link is invalid. Return to Reports and choose a report again."
          title="Report unavailable"
        />
      </View>
    </AppScreen>
  );
}

function DetailLoadingScreen({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.centered, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <View
          accessibilityLabel="Loading report"
          accessibilityRole="progressbar"
          style={{ gap: theme.spacing.lg }}
        >
          <Text
            accessibilityRole="header"
            style={[theme.typography.title, { color: theme.colors.text }]}
          >
            Loading report
          </Text>
        </View>
      </View>
    </AppScreen>
  );
}

function DetailFailureScreen({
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
              ? 'Connect to the internet to load this report.'
              : (problemMessage(error) ?? 'ProcureMate could not load this report.')
          }
          onAction={onRetry}
          title={offline ? "You're offline" : 'Report could not load'}
          tone={offline ? 'offline' : 'error'}
        />
      </View>
    </AppScreen>
  );
}

function titleCase(value: string): string {
  return `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`;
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
  hero: { gap: 8 },
  metricLine: { alignItems: 'baseline', flexDirection: 'row', gap: 8 },
  takeaway: { gap: 7 },
});
