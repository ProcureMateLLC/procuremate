import type {
  MobileItemBuying,
  MobileReorderBy,
  MobileWatchReceipt,
} from '@procuremate/shared-types';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { MenuRow } from '../../components/ui/menu-row';
import { useAppTheme } from '../../theme/use-app-theme';
import { formatMoney } from '../buy/presentation';
import { WatchedStores } from './watched-stores';

/**
 * The buying half of the item detail (PM-539, PM-540, PM-542): the latest
 * price, whether now is a good time to buy, when to reorder and why, where to
 * buy, and the way into Compare stores and Argus. Every sentence comes worded
 * from the server's own describers — the web item page shows the same ones —
 * so the phone only lays them out.
 */
export function ItemBuying({
  buying,
  onAskArgus,
  onComparePress,
  onSaveWatched,
  onSetTarget,
  unit,
}: Readonly<{
  buying: MobileItemBuying;
  /** Null hides the button: staff, or no purchase to make. */
  onAskArgus: (() => void) | null;
  onComparePress: () => void;
  onSaveWatched: (vendorIds: string[]) => Promise<MobileWatchReceipt>;
  /** Opens the item's own stock-limit form; null when this viewer cannot set one. */
  onSetTarget: (() => void) | null;
  unit: string | null;
}>) {
  const theme = useAppTheme();
  const { price, reorderBy, stores, timing } = buying;
  // "Check prices" on the reorder card already opens Compare stores.
  const cardOpensCompare = reorderBy?.nextAction?.kind === 'check_prices';

  return (
    <>
      <View style={styles.section}>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>PRICE</Text>
        {price === null ? (
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            Not enough price history yet.
          </Text>
        ) : (
          <View style={styles.lines}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {`Latest price ${formatMoney(price.current)} per ${unit ?? 'unit'}`}
            </Text>
            {price.priceDateLabel === null ? null : (
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                {price.priceDateLabel}
              </Text>
            )}
            {price.vsUsualLabel === null ? null : (
              <Text style={[theme.typography.body, { color: theme.colors.text }]}>
                {price.vsUsualLabel}
              </Text>
            )}
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {`Based on ${price.sampleSize} recorded prices`}
            </Text>
          </View>
        )}
        {timing === null ? null : (
          <View style={styles.lines}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {timing.headline}
            </Text>
            <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
              {timing.detail}
            </Text>
          </View>
        )}
      </View>

      {reorderBy === null ? null : (
        <ReorderByCard
          onComparePress={onComparePress}
          onSetTarget={onSetTarget}
          reorderBy={reorderBy}
        />
      )}

      {cardOpensCompare ? null : (
        <Button label="Compare stores" onPress={onComparePress} variant="secondary" />
      )}

      <WatchedStores onSave={onSaveWatched} unit={unit} view={stores} />

      {onAskArgus === null ? null : (
        <Button label="Ask Argus about this" onPress={onAskArgus} variant="secondary" />
      )}
    </>
  );
}

function ReorderByCard({
  onComparePress,
  onSetTarget,
  reorderBy,
}: Readonly<{
  onComparePress: () => void;
  onSetTarget: (() => void) | null;
  reorderBy: MobileReorderBy;
}>) {
  const theme = useAppTheme();
  const [open, setOpen] = useState(false);
  // A dated plan has a one-line summary; without a date the detail says why.
  const dated = reorderBy.summary !== null;
  const { nextAction } = reorderBy;

  return (
    <Card>
      <View style={styles.section}>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          REORDER DATE
        </Text>
        <Text
          accessibilityRole="header"
          style={[theme.typography.title, { color: theme.colors.text }]}
        >
          {reorderBy.headline}
        </Text>
        <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
          {reorderBy.summary ?? reorderBy.detail}
        </Text>
        <MenuRow
          expanded={open}
          onPress={() => setOpen((current) => !current)}
          title={dated ? 'Why this date?' : 'Why no date yet?'}
        />
        {open ? (
          <View style={styles.section}>
            {dated ? (
              <Text style={[theme.typography.body, { color: theme.colors.text }]}>
                {reorderBy.detail}
              </Text>
            ) : null}
            {reorderBy.rows.map((row) => (
              <View key={row.label} style={styles.lines}>
                <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                  {row.label}
                </Text>
                <Text style={[theme.typography.body, { color: theme.colors.text }]}>
                  {row.value}
                </Text>
              </View>
            ))}
            {reorderBy.footnote === null ? null : (
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                {reorderBy.footnote}
              </Text>
            )}
          </View>
        ) : null}
        {nextAction === null ? null : nextAction.kind === 'check_prices' ? (
          <Button label={nextAction.label} onPress={onComparePress} variant="secondary" />
        ) : onSetTarget === null ? (
          <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
            Ask an owner or manager to set a target.
          </Text>
        ) : (
          <Button label={nextAction.label} onPress={onSetTarget} variant="secondary" />
        )}
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  lines: {
    gap: 4,
  },
  section: {
    gap: 8,
  },
});
