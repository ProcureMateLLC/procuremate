import type { MobileRetailerOrder } from '@procuremate/shared-types';
import { useQuery } from '@tanstack/react-query';
import { Text, View } from 'react-native';

import { StatePanel } from '../../components/ui/state-panel';
import { StatusPill } from '../../components/ui/status-pill';
import { isApiProblem } from '../../lib/api/envelope';
import { loadRetailerOrders } from '../../lib/api/ordering';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { formatMoney, packNoun } from './presentation';

/**
 * Orders sent to a store that the store has not confirmed yet (PM-537). An
 * order whose answer never arrived may still go through, so it stays in sight
 * here — never hidden, never called failed — and nobody orders it twice. Once
 * the store confirms, it moves to the Orders list below. One the store never
 * confirms turns "Not confirmed" and asks the person to check with the store
 * before ordering again.
 */
export function RetailerOrders({ bootstrap }: Readonly<{ bootstrap: ReadyMobileBootstrap }>) {
  const theme = useAppTheme();
  const query = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'retailer-orders',
    ),
    queryFn: ({ signal }) => loadRetailerOrders({ signal }),
  });

  if (query.data === undefined) {
    // Restock switched off is not a failure; Buy itself says "coming soon".
    if (!query.isError || isRestockUnavailable(query.error)) return null;
    return (
      <StatePanel
        actionLabel="Try again"
        description="Check again before ordering anything a second time."
        onAction={() => void query.refetch()}
        title="Orders in progress couldn't load"
        tone="error"
      />
    );
  }
  if (query.data.orders.length === 0) return null;

  return (
    <View style={{ gap: theme.spacing.md }}>
      <Text
        accessibilityRole="header"
        style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
      >
        In progress
      </Text>
      {query.data.orders.map((order) => (
        <RetailerOrderRow key={order.id} order={order} />
      ))}
    </View>
  );
}

function RetailerOrderRow({ order }: Readonly<{ order: MobileRetailerOrder }>) {
  const theme = useAppTheme();
  const awaiting = order.state === 'awaiting_confirmation';
  return (
    <View
      style={{
        borderBottomColor: theme.colors.border,
        borderBottomWidth: 1,
        gap: theme.spacing.sm,
        paddingBottom: theme.spacing.lg,
      }}
    >
      <StatusPill
        kind={awaiting ? 'review' : 'critical'}
        label={awaiting ? 'Awaiting confirmation' : 'Not confirmed'}
      />
      <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
        {[
          ...order.lines.map(describeLine),
          `requested ${formatRequestDate(order.requestedAt)}`,
        ].join(' · ')}
      </Text>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        {`${order.storeLabel} · maximum approved ${formatMoney(order.maxPriceCents / 100)}`}
      </Text>
      <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
        {awaiting
          ? 'No delivery date confirmed yet'
          : `${order.storeLabel} didn't confirm this order. Check with ${order.storeLabel} before ordering again.`}
      </Text>
    </View>
  );
}

function describeLine(line: MobileRetailerOrder['lines'][number]): string {
  const count = `${line.packs} ${packNoun(line.packs, line.packSize)}`;
  return `${line.productName}, ${line.packSize > 1 ? `${count} of ${line.packSize}` : count}`;
}

function formatRequestDate(value: string): string {
  return new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'short' }).format(
    new Date(value),
  );
}

function isRestockUnavailable(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'forbidden' && error.code === 'restock_unavailable';
}
