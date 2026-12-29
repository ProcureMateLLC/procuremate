import type { MobileBuyAgainLine, MobileDealGroup } from '@procuremate/shared-types';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { MenuRow } from '../../components/ui/menu-row';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { loadShopping } from '../../lib/api/shopping';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { formatMoney } from './presentation';

// Enough to recognise the usual orders at a glance; the rest are one tap away.
const BUY_AGAIN_PREVIEW = 4;

/**
 * The Buy landing's suggestions (PM-541): what the workspace bought before, and
 * good prices on supplies it uses. Every reason and date is worded on the
 * server, the same words the web Buy page shows. A row opens the item, where
 * Compare stores and the reorder date live.
 */
export function ShoppingSections({
  bootstrap,
  onItemPress,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  onItemPress: (itemId: string) => void;
}>) {
  const theme = useAppTheme();
  const query = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'shopping',
    ),
    queryFn: ({ signal }) => loadShopping({ signal }),
  });

  if (query.data === undefined) {
    // Restock switched off is not a failure; Buy itself says "coming soon".
    if (!query.isError || isRestockUnavailable(query.error)) return null;
    return (
      <StatePanel
        actionLabel="Try again"
        description="Your supplies below are unaffected."
        onAction={() => void query.refetch()}
        title="Buy again and deals couldn't load"
        tone="error"
      />
    );
  }

  const { buyAgain, deals } = query.data;
  if (buyAgain.length === 0 && deals.length === 0) return null;
  return (
    <View style={{ gap: theme.spacing.lg }}>
      {buyAgain.length > 0 ? <BuyAgain lines={buyAgain} onItemPress={onItemPress} /> : null}
      {deals.map((group) => (
        <DealGroup group={group} key={group.title} onItemPress={onItemPress} />
      ))}
    </View>
  );
}

function BuyAgain({
  lines,
  onItemPress,
}: Readonly<{ lines: readonly MobileBuyAgainLine[]; onItemPress: (itemId: string) => void }>) {
  const theme = useAppTheme();
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? lines : lines.slice(0, BUY_AGAIN_PREVIEW);
  return (
    <View>
      <SectionHeading caption="Your previous purchases" title="Buy again" />
      {shown.map((line) => (
        <MenuRow
          detail={[
            line.reason,
            `${formatMoney(line.unitPrice)} each last time${line.vendorName === null ? '' : ` from ${line.vendorName}`}`,
          ].join(' · ')}
          key={line.inventoryItemId}
          onPress={() => onItemPress(line.inventoryItemId)}
          title={line.productName}
        />
      ))}
      {shown.length < lines.length ? (
        <View style={{ paddingTop: theme.spacing.sm }}>
          <Button
            label={`Show all (${lines.length})`}
            onPress={() => setShowAll(true)}
            variant="quiet"
          />
        </View>
      ) : null}
    </View>
  );
}

function DealGroup({
  group,
  onItemPress,
}: Readonly<{ group: MobileDealGroup; onItemPress: (itemId: string) => void }>) {
  return (
    <View>
      <SectionHeading caption={group.blurb} title={group.title} />
      {group.items.map((item) => (
        <MenuRow
          detail={[
            item.reason,
            item.currentPrice === null ? null : `${formatMoney(item.currentPrice)} each`,
            item.priceDateLabel,
          ]
            .filter((part): part is string => part !== null)
            .join(' · ')}
          key={item.inventoryItemId}
          onPress={() => onItemPress(item.inventoryItemId)}
          title={item.productName}
        />
      ))}
    </View>
  );
}

function SectionHeading({ caption, title }: Readonly<{ caption: string; title: string }>) {
  const theme = useAppTheme();
  return (
    <View style={{ gap: theme.spacing.xs }}>
      <Text
        accessibilityRole="header"
        style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
      >
        {title}
      </Text>
      {caption === '' ? null : (
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>{caption}</Text>
      )}
    </View>
  );
}

function isRestockUnavailable(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'forbidden' && error.code === 'restock_unavailable';
}
