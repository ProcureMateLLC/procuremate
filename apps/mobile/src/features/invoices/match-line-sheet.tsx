import type { MobileLocationsResponse } from '@procuremate/shared-types';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Input } from '../../components/ui/input';
import { createRoomItems, loadInventory } from '../../lib/api/inventory';
import { loadLocations } from '../../lib/api/locations';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { capturableRooms } from '../scan/presentation';
import { RoomPicker } from '../scan/room-picker';
import type { LineMapping } from './line-mapping';

/** Enough choices to recognise the product, few enough to read on a phone. */
const SEARCH_LIMIT = 8;
/** A short pause after the last keystroke, so typing a name is one search. */
const SEARCH_DEBOUNCE_MS = 250;
const noLocations: MobileLocationsResponse = { buildings: [] };

export type MatchSheetMode = 'search' | 'add';

/**
 * Points one invoice line at a product, inline under the line it belongs to —
 * never a modal, so the description stays on screen while the person decides.
 *
 * Both routes end in the same place: an `existing` mapping the approve body can
 * carry. Searching finds a product that is already stocked; adding creates one
 * in a room the person picks, through the same room-scoped create seam the scan
 * flow uses.
 */
export function MatchLineSheet({
  bootstrap,
  description,
  mode,
  onCancel,
  onMapped,
  onProductAdded,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  description: string;
  mode: MatchSheetMode;
  onCancel: () => void;
  onMapped: (mapping: LineMapping) => void;
  onProductAdded: () => Promise<unknown>;
}>) {
  const theme = useAppTheme();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const [term, setTerm] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // One replay key per opened sheet: a retry whose response was lost must not
  // create the product twice, and a completed add starts a fresh key.
  const addKey = useRef(mintLineKey());
  // The search key follows the settled text, not every keystroke: a five-letter
  // name is one request, not five.
  const typed = useDebouncedValue(term.trim(), SEARCH_DEBOUNCE_MS);

  const search = useQuery({
    queryKey: mobileProductQueryKey(scope, 'inventory', 'invoice-line-search', typed),
    queryFn: ({ signal }) => loadInventory({ q: typed, limit: SEARCH_LIMIT }, { signal }),
    enabled: mode === 'search' && typed.length > 0,
  });
  const locations = useQuery({
    queryKey: mobileProductQueryKey(scope, 'locations'),
    queryFn: ({ signal }) => loadLocations({ signal }),
    enabled: mode === 'add',
  });

  const results = (search.data?.items ?? []).slice(0, SEARCH_LIMIT);
  const rooms = capturableRooms(locations.data ?? noLocations);

  /**
   * Names the product in a room WITHOUT stocking it — `quantity: 0` creates the
   * row and applies no change. The invoiced quantity is stocked exactly once,
   * by the approve that follows, which carries the invoice as the proof and its
   * unit price. Sending the real quantity here would count the delivery twice:
   * once as a create delta, once again through `stockDelivery`.
   *
   * The name stays the raw description off the invoice, so the matcher resolves
   * the same line by itself next time. (Onboarding and Track are unaffected —
   * `TypedItemsForm` filters `quantity > 0` before it reaches this seam.)
   */
  async function addToRoom(roomId: string) {
    if (adding) return;
    setAdding(true);
    setNotice(null);
    try {
      const receipt = await createRoomItems({
        roomId,
        lines: [{ display_name: description, quantity: 0 }],
        requestKey: addKey.current,
      });
      const created = receipt.item_ids[0];
      if (created === undefined) {
        setNotice('Could not add that product. Try again.');
        return;
      }
      try {
        await onProductAdded();
      } catch {
        // The row exists; a stale cache is not a failed add, and it must not
        // reach the catch below and re-arm this sheet to create a second row.
      }
      // The key is spent only once the whole success path is through.
      addKey.current = mintLineKey();
      onMapped({ kind: 'existing', inventoryItemId: created, productName: description });
    } catch {
      setNotice('Could not add that product. Try again.');
    } finally {
      setAdding(false);
    }
  }

  return (
    <Card>
      <View style={styles.sheet}>
        {mode === 'search' ? (
          <View style={styles.sheet}>
            <Input
              accessibilityLabel="Search products"
              hint={`Find the product ${description} should count towards.`}
              label="Search products"
              onChangeText={setTerm}
              value={term}
            />
            {search.isError ? (
              <Text
                accessibilityRole="alert"
                style={[theme.typography.body, { color: theme.colors.critical }]}
              >
                Could not search products. Try again.
              </Text>
            ) : null}
            {results.map((item) => {
              // Search is org-wide, so two rooms can hold the same product name.
              // The room is part of the VISIBLE label because picking a row is
              // what decides where the invoiced stock lands.
              const label = `${item.displayName} · ${item.room?.name ?? 'No room'}`;
              return (
                <Button
                  key={item.id}
                  label={label}
                  onPress={() =>
                    onMapped({ kind: 'existing', inventoryItemId: item.id, productName: label })
                  }
                  variant="quiet"
                />
              );
            })}
            {typed.length > 0 && search.isSuccess && results.length === 0 ? (
              <Text style={[theme.typography.body, { color: theme.colors.textMuted }]}>
                No product matches that name yet. Add it as a new product instead.
              </Text>
            ) : null}
          </View>
        ) : (
          <View style={styles.sheet}>
            <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
              {`Which room does ${description} belong in?`}
            </Text>
            <RoomPicker
              error={locations.isError}
              onRetry={() => void locations.refetch()}
              onSelect={(roomId) => void addToRoom(roomId)}
              purpose="add"
              rooms={rooms}
              selectedId={null}
            />
          </View>
        )}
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
    </Card>
  );
}

/** The value once it has stopped changing for `delayMs`. */
function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}

function mintLineKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `invoice-line-${globalThis.crypto.randomUUID()}`;
  }
  return `invoice-line-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

const styles = StyleSheet.create({
  sheet: { gap: 8 },
});
