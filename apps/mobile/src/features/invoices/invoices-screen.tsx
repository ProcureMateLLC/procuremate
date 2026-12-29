import type { MobileInvoiceSummary } from '@procuremate/shared-types';
import { useQuery } from '@tanstack/react-query';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { StatePanel } from '../../components/ui/state-panel';
import { StatusPill } from '../../components/ui/status-pill';
import { isApiProblem } from '../../lib/api/envelope';
import { loadInvoices } from '../../lib/api/invoices';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { InvoiceIntakeCard } from './invoice-intake-card';
import {
  formatInvoiceAmount,
  formatInvoiceDate,
  invoiceLifecyclePresentation,
} from './presentation';

export function InvoicesScreen({
  bootstrap,
  onBack,
  onInvoicePress,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  onBack: () => void;
  onInvoicePress: (invoiceId: string) => void;
}>) {
  const theme = useAppTheme();
  const query = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'invoices',
    ),
    queryFn: ({ signal }) => loadInvoices({ signal }),
  });
  const retry = () => void query.refetch();

  if (query.data === undefined) {
    if (query.isPending) return <Loading onBack={onBack} />;
    if (!isOffline(query.error)) {
      return <Failure error={query.error} onBack={onBack} onRetry={retry} />;
    }
  }

  const { items, truncated } = query.data ?? { items: [], truncated: false };
  const needsReview = items.filter(
    (item) => item.ocrStatus === 'complete' && item.reviewStatus === 'pending',
  ).length;
  const outstanding = items
    .filter((item) => !item.paid)
    .reduce((sum, item) => sum + (item.totalAmount ?? 0), 0);

  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScrollView
        contentContainerStyle={{ gap: 24, padding: 24 }}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.heading}>
          <Button label="Back" onPress={onBack} variant="quiet" />
          <Text
            accessibilityRole="header"
            style={[theme.typography.title, { color: theme.colors.text }]}
          >
            Invoices
          </Text>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            See what was captured and what needs a decision next.
          </Text>
        </View>

        {query.isError ? (
          <StatePanel
            actionLabel="Try again"
            description={
              problemMessage(query.error) ?? 'Showing the last invoice update available.'
            }
            onAction={retry}
            title={isOffline(query.error) ? "You're offline" : 'Invoices may be out of date'}
            tone={isOffline(query.error) ? 'offline' : 'empty'}
          />
        ) : null}

        {/*
          The valve the client reads: with invoice filing switched off the
          capture card disappears instead of photographing invoices into the
          server's 403.
        */}
        {bootstrap.capabilities.invoice_approval ? (
          <InvoiceIntakeCard
            onOpenInvoice={onInvoicePress}
            scope={{
              organizationId: bootstrap.organization.id,
              userId: bootstrap.user.id,
            }}
          />
        ) : (
          <StatePanel
            description="Reading and filing invoices is switched off for this workspace right now."
            title="Invoice capture is off"
          />
        )}

        {items.length === 0 ? (
          <StatePanel
            description="Invoices created in ProcureMate will appear here."
            title="No invoices yet"
          />
        ) : (
          <>
            <InvoiceSummaryHero needsReview={needsReview} outstanding={outstanding} />
            {truncated ? (
              <StatePanel
                description="Older invoices are not shown on the phone."
                title="Showing the 100 most recent invoices"
              />
            ) : null}
            <View style={styles.list}>
              {items.map((invoice) => (
                <InvoiceCard invoice={invoice} key={invoice.id} onPress={onInvoicePress} />
              ))}
            </View>
          </>
        )}
      </ScrollView>
    </AppScreen>
  );
}

function InvoiceSummaryHero({
  needsReview,
  outstanding,
}: Readonly<{ needsReview: number; outstanding: number }>) {
  const theme = useAppTheme();
  return (
    <View
      style={[
        styles.hero,
        {
          backgroundColor: theme.colors.navy,
          borderRadius: theme.radii.lg,
          padding: theme.spacing.xl,
        },
      ]}
    >
      <View style={styles.heroMetric}>
        <Text style={[theme.typography.display, { color: theme.colors.aqua }]}>{needsReview}</Text>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.onNavy }]}>
          needs review
        </Text>
      </View>
      <View style={[styles.heroRule, { backgroundColor: theme.colors.aqua }]} />
      <View style={styles.heroMetric}>
        <Text style={[theme.typography.title, { color: theme.colors.onNavy }]}>
          {formatInvoiceAmount(outstanding)}
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.onNavy }]}>
          outstanding total
        </Text>
      </View>
      <Text style={[theme.typography.caption, { color: theme.colors.aqua }]}>
        Recorded amounts only
      </Text>
    </View>
  );
}

function InvoiceCard({
  invoice,
  onPress,
}: Readonly<{ invoice: MobileInvoiceSummary; onPress: (invoiceId: string) => void }>) {
  const theme = useAppTheme();
  const lifecycle = invoiceLifecyclePresentation(invoice);
  const amount = formatInvoiceAmount(invoice.totalAmount);
  const payment = invoice.paid ? 'Paid' : 'Unpaid';
  return (
    <Card
      accessibilityLabel={`${invoice.vendorName}. ${amount}. ${lifecycle.label}. ${payment}.`}
      onPress={() => onPress(invoice.id)}
    >
      <View style={styles.cardBody}>
        <View style={styles.cardTop}>
          <View style={styles.cardTitle}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {invoice.vendorName}
            </Text>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {invoice.kind === 'receipt' ? 'Receipt' : 'Invoice'} ·{' '}
              {formatInvoiceDate(invoice.invoiceDate)}
            </Text>
          </View>
          <StatusPill kind={lifecycle.kind} label={lifecycle.label} />
        </View>
        <View style={styles.cardBottom}>
          <Text style={[theme.typography.title, { color: theme.colors.text }]}>{amount}</Text>
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {payment} · {invoice.lineCount} {invoice.lineCount === 1 ? 'line' : 'lines'}
          </Text>
        </View>
      </View>
    </Card>
  );
}

function Loading({ onBack }: Readonly<{ onBack: () => void }>) {
  const theme = useAppTheme();
  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <View style={[styles.loading, { gap: theme.spacing.lg, padding: theme.spacing.xl }]}>
        <Button label="Back" onPress={onBack} variant="quiet" />
        <View
          accessibilityLabel="Loading invoices"
          accessibilityRole="progressbar"
          style={{ gap: theme.spacing.lg }}
        >
          <Text style={[theme.typography.title, { color: theme.colors.text }]}>Invoices</Text>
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

function Failure({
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
              ? 'Connect to the internet to load current invoice records.'
              : (problemMessage(error) ?? 'ProcureMate could not load invoices.')
          }
          onAction={onRetry}
          title={offline ? "You're offline" : 'Invoices could not load'}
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
  cardBody: { gap: 16 },
  cardBottom: {
    alignItems: 'flex-end',
    flexDirection: 'row',
    gap: 12,
    justifyContent: 'space-between',
  },
  cardTitle: { flex: 1, gap: 2 },
  cardTop: { alignItems: 'flex-start', flexDirection: 'row', gap: 12 },
  centered: { flex: 1, justifyContent: 'center' },
  heading: { gap: 4 },
  hero: { gap: 14 },
  heroMetric: { alignItems: 'baseline', flexDirection: 'row', gap: 8 },
  heroRule: { height: 2, opacity: 0.35 },
  list: { gap: 12 },
  loading: { flex: 1 },
  skeleton: { height: 120 },
});
