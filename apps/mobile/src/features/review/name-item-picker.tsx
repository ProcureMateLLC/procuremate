import { router } from 'expo-router';
import { toRouterHref } from '../../lib/navigation/destination';
import type { MobileReviewDirection } from '@procuremate/shared-types';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { loadInventory, type MobileInventoryQuery } from '../../lib/api/inventory';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';

/** Enough choices to recognise the product, few enough to read on a phone. */
const SEARCH_LIMIT = 8;
/** A short pause after the last keystroke, so typing a name is one search. */
const SEARCH_DEBOUNCE_MS = 250;

/**
 * Names the item the camera could not: a search over the products stocked in
 * the capture-time room (org-wide when the record has no room), plus a
 * Taken / Added toggle only when the record itself did not say which way the
 * stock went. Inline under the change, never a modal, so the question stays
 * on screen while the person answers it.
 */
export function NameItemPicker({
  bootstrap,
  itemName,
  needsDirection,
  onCancel,
  onPick,
  roomId,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  itemName: string;
  needsDirection: boolean;
  onCancel: () => void;
  onPick: (
    inventoryItemId: string,
    direction: MobileReviewDirection | null,
    name?: string,
  ) => void | Promise<void>;
  roomId: string | null;
}>) {
  const theme = useAppTheme();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const [term, setTerm] = useState('');
  const [direction, setDirection] = useState<MobileReviewDirection | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const typed = useDebouncedValue(term.trim(), SEARCH_DEBOUNCE_MS);
  const searchQuery: MobileInventoryQuery = {
    ...(roomId === null ? {} : { room: roomId }),
    ...(typed === '' ? {} : { q: typed }),
    limit: SEARCH_LIMIT,
  };

  const search = useQuery({
    queryKey: mobileProductQueryKey(scope, 'inventory', 'review-name-item', roomId ?? '', typed),
    queryFn: ({ signal }) => loadInventory(searchQuery, { signal }),
  });
  const results = (search.data?.items ?? []).slice(0, SEARCH_LIMIT);
  const offline = isOffline(search.error);

  function pick(inventoryItemId: string, name: string) {
    if (needsDirection && direction === null) {
      setNotice('Choose Taken or Added first.');
      return;
    }
    setNotice(null);
    return onPick(inventoryItemId, direction, name);
  }

  return (
    <View style={styles.picker}>
      {needsDirection ? (
        <View style={styles.direction}>
          <Text style={[theme.typography.caption, { color: theme.colors.text }]}>
            Did it leave or arrive? (required)
          </Text>
          <View style={styles.toggle}>
            <Button
              accessibilityHint={`${itemName} left the shelf`}
              label="Taken"
              onPress={() => {
                setDirection('remove');
                setNotice(null);
              }}
              variant={direction === 'remove' ? 'primary' : 'secondary'}
            />
            <Button
              accessibilityHint={`${itemName} arrived on the shelf`}
              label="Added"
              onPress={() => {
                setDirection('add');
                setNotice(null);
              }}
              variant={direction === 'add' ? 'primary' : 'secondary'}
            />
          </View>
        </View>
      ) : null}
      <Input
        accessibilityLabel="Search products"
        hint="Pick the product the camera saw."
        label="Search products"
        onChangeText={setTerm}
        value={term}
      />
      {search.isPending ? (
        <Text
          accessibilityRole="progressbar"
          style={[theme.typography.body, { color: theme.colors.textMuted }]}
        >
          Looking up products
        </Text>
      ) : null}
      {search.isError ? (
        <StatePanel
          actionLabel="Try again"
          description={
            offline
              ? 'Connect to the internet to search products.'
              : 'Products could not be searched right now.'
          }
          onAction={() => void search.refetch()}
          title={offline ? "You're offline" : 'Search is unavailable'}
          tone={offline ? 'offline' : 'error'}
        />
      ) : null}
      {results.map((product) => {
        // The room is part of the label on purpose: the same product can sit
        // in several rooms, and picking a row decides whose count changes.
        const label = `${product.displayName} · ${product.room?.name ?? 'No room'}`;
        return (
          <Button
            key={product.id}
            label={label}
            onPress={() => pick(product.id, product.displayName)}
            variant="quiet"
          />
        );
      })}
      {search.isSuccess && results.length === 0 ? (
        <StatePanel description={noMatchDescription(roomId, typed)} title="No matching product" />
      ) : null}
      {search.isSuccess && results.length === 0 && roomId !== null ? (
        <Button
          label="Open room to add item"
          onPress={() => router.push(toRouterHref({ screen: 'room', roomId }))}
          variant="secondary"
        />
      ) : null}
      {notice === null ? null : (
        <Text
          accessibilityRole="alert"
          style={[theme.typography.body, { color: theme.colors.critical }]}
        >
          {notice}
        </Text>
      )}
      <Button label="Cancel" onPress={onCancel} variant="quiet" />
    </View>
  );
}

/**
 * With a room, the search stays inside the capture-time room on purpose — the
 * RPC refuses an item from anywhere else — so the way forward is to stock the
 * room, not to search wider. Without one (the camera has no room yet) the
 * search already covers every room, and the copy must not promise a room
 * that is not there.
 */
function noMatchDescription(roomId: string | null, typed: string): string {
  if (roomId === null) {
    return typed === ''
      ? 'Nothing is stocked yet. Add items from Track first.'
      : 'Nothing matches that name. This camera has no room yet, so the search covers every room.';
  }
  return typed === ''
    ? 'Nothing is stocked in this room yet. Add the item to the room first, then come back to name it.'
    : 'No product by that name in this room. Check the spelling, or add it to the room first.';
}

function isOffline(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'offline';
}

/** The value once it has stopped changing for `delayMs`; no timer at all while it already matches. */
function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (value === settled) return undefined;
    const timer = setTimeout(() => setSettled(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs, settled]);
  return settled;
}

const styles = StyleSheet.create({
  direction: { gap: 8 },
  picker: { gap: 8 },
  toggle: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
});
