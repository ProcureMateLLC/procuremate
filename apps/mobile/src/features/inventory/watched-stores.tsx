import type {
  MobileWatchedStore,
  MobileWatchedStores,
  MobileWatchReceipt,
} from '@procuremate/shared-types';
import { useState } from 'react';
import { StyleSheet, Switch, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { StatusPill } from '../../components/ui/status-pill';
import { isApiProblem } from '../../lib/api/envelope';
import { useAppTheme } from '../../theme/use-app-theme';
import { formatMoney } from '../buy/presentation';

/**
 * "Where to buy" on the item detail (PM-540): the product's store prices from
 * every room that stocks it — what one pack costs delivered, as the web and
 * Compare stores headline it — each with how fresh it is, and — for owners and
 * managers — which stores the weekly sweep re-prices. The same list and save
 * rule as the web item page's WhereToBuy. Nothing here is live: every price
 * says when it was found, and a failed check never reads as fresh.
 */
export function WatchedStores({
  onSave,
  unit,
  view,
}: Readonly<{
  /** Replaces the WHOLE watched set; resolves with what the server now watches. */
  onSave: (vendorIds: string[]) => Promise<MobileWatchReceipt>;
  unit: string | null;
  view: MobileWatchedStores;
}>) {
  const theme = useAppTheme();
  const [saved, setSaved] = useState<readonly string[]>(() => watchedIds(view));
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(watchedIds(view)));
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Readonly<{ kind: 'saved' | 'error'; text: string }> | null>(
    null,
  );

  const changed = chosen.size !== saved.length || saved.some((id) => !chosen.has(id));
  const anyWatched = view.hiddenWatchedVendorIds.length > 0 || view.stores.some((s) => s.watching);

  const toggle = (vendorId: string, watch: boolean) => {
    setStatus(null);
    setChosen((previous) => {
      const next = new Set(previous);
      if (watch) next.add(vendorId);
      else next.delete(vendorId);
      return next;
    });
  };

  async function save() {
    // The whole set: the chosen stores shown here plus those watched for the
    // product without a price to show, which would otherwise be switched off.
    // The same body on a retry, so a replayed save cannot flip a watch.
    const shown = view.stores.map((s) => s.vendorId).filter((id) => chosen.has(id));
    const vendorIds = [...shown, ...view.hiddenWatchedVendorIds];
    setSaving(true);
    setStatus(null);
    try {
      const receipt = await onSave(vendorIds);
      // Show what the server now watches, not what was asked for.
      const watched = new Set(receipt.watchedVendorIds);
      const nowWatched = view.stores.map((s) => s.vendorId).filter((id) => watched.has(id));
      setSaved(nowWatched);
      setChosen(new Set(nowWatched));
      setStatus({ kind: 'saved', text: 'Watched stores saved.' });
    } catch (error) {
      setStatus({ kind: 'error', text: saveFailureMessage(error) });
    } finally {
      setSaving(false);
    }
  }

  return (
    <View style={styles.section}>
      <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
        WHERE TO BUY
      </Text>
      {view.stores.length === 0 ? (
        <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
          No store prices yet.
        </Text>
      ) : (
        <>
          {view.stores.map((store) => (
            <StoreRow
              canWatch={view.canWatch}
              checked={chosen.has(store.vendorId)}
              disabled={saving}
              key={store.vendorId}
              onToggle={(watch) => toggle(store.vendorId, watch)}
              store={store}
              unit={unit}
            />
          ))}
          {view.canWatch || anyWatched ? (
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {view.scheduleLine}
            </Text>
          ) : null}
          {view.canWatch ? (
            <>
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                {view.costLine}
              </Text>
              <Button
                disabled={!changed}
                label="Save watched stores"
                loading={saving}
                onPress={() => void save()}
                variant="secondary"
              />
            </>
          ) : null}
          {status === null ? null : status.kind === 'saved' ? (
            <Text
              accessibilityLiveRegion="polite"
              style={[theme.typography.body, { color: theme.colors.text }]}
            >
              {status.text}
            </Text>
          ) : (
            <Text
              accessibilityRole="alert"
              style={[theme.typography.body, { color: theme.colors.criticalText }]}
            >
              {status.text}
            </Text>
          )}
        </>
      )}
    </View>
  );
}

function StoreRow({
  canWatch,
  checked,
  disabled,
  onToggle,
  store,
  unit,
}: Readonly<{
  canWatch: boolean;
  checked: boolean;
  disabled: boolean;
  onToggle: (watch: boolean) => void;
  store: MobileWatchedStore;
  unit: string | null;
}>) {
  const theme = useAppTheme();
  const perPack = store.packSize > 1 ? ` per pack of ${store.packSize}` : ' each';
  const delivery = store.shipping > 0 ? ` + ${formatMoney(store.shipping)} delivery` : '';
  return (
    <View
      style={[
        styles.row,
        {
          borderColor: theme.colors.border,
          borderRadius: theme.radii.md,
          padding: theme.spacing.md,
        },
      ]}
    >
      <View style={styles.rowCopy}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {store.vendorName}
        </Text>
        <Text style={[theme.typography.body, { color: theme.colors.text }]}>
          {`${formatMoney(store.packTotal)}${perPack}`}
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {`${formatMoney(store.unitPrice)} per ${unit ?? 'unit'}${delivery}`}
        </Text>
        {store.freshness.failed ? (
          <>
            <StatusPill kind="low" label={store.freshness.label} />
            {store.freshness.detail === null ? null : (
              <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
                {store.freshness.detail}
              </Text>
            )}
          </>
        ) : (
          <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {store.freshness.label}
          </Text>
        )}
        {!canWatch && store.watching ? <StatusPill kind="neutral" label="Watching" /> : null}
      </View>
      {canWatch ? (
        <Switch
          accessibilityLabel={`Watch ${store.vendorName}`}
          disabled={disabled}
          onValueChange={onToggle}
          trackColor={{ true: theme.colors.aqua, false: theme.colors.border }}
          value={checked}
        />
      ) : null}
    </View>
  );
}

function watchedIds(view: MobileWatchedStores): string[] {
  return view.stores.filter((store) => store.watching).map((store) => store.vendorId);
}

// A refusal the server worded (no permission, a locked workspace, a store that
// is gone) says why. Anything else — offline, a timeout, a lost answer — is
// safe to retry as is, because the save is the whole set, never a toggle.
function saveFailureMessage(error: unknown): string {
  if (isApiProblem(error) && 'status' in error && error.status >= 400 && error.status < 500) {
    return error.message;
  }
  return "Couldn't save watched stores. Try again.";
}

const styles = StyleSheet.create({
  row: {
    alignItems: 'center',
    borderWidth: 1,
    flexDirection: 'row',
    gap: 12,
  },
  rowCopy: {
    flex: 1,
    gap: 4,
  },
  section: {
    gap: 8,
  },
});
