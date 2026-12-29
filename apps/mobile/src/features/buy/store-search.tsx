import type { MobileStoreSearchOffer } from '@procuremate/shared-types';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/ui/button';
import { ProductImage } from '../../components/ui/product-image';
import { StatePanel } from '../../components/ui/state-panel';
import { isApiProblem } from '../../lib/api/envelope';
import { searchOtherStores } from '../../lib/api/shopping';
import { openVerifiedVendorOffer } from '../../lib/device/browser';
import { useAppTheme } from '../../theme/use-app-theme';
import { formatMoney } from './presentation';

type OpenFailure = Readonly<{ message: string; url: string }>;

/**
 * "Search other stores" (PM-541): the stores ProcureMate can order from,
 * searched for a product the workspace does not stock yet (the Buy landing) or
 * for other listings of an item it tracks (Compare stores). Each search spends
 * AI credit, so it runs only when the button is pressed — never as someone
 * types — and each result opens at its store. Owners and managers only; the
 * caller hides it for staff, and the server refuses them too.
 */
export function StoreSearch({
  onOpenOffer = openVerifiedVendorOffer,
  query,
  resultsCaption = "You don't track these yet. Open one at its store to buy it.",
}: Readonly<{
  onOpenOffer?: (url: string) => Promise<void>;
  query: string;
  /** The line above the results: what they are to the person searching. */
  resultsCaption?: string;
}>) {
  const theme = useAppTheme();
  const search = useMutation({
    retry: false,
    mutationFn: async (words: string) => {
      let partial = false;
      const result = await searchOtherStores(words, {
        onPartial: (value) => {
          partial = value;
        },
      });
      return { ...result, partial };
    },
  });
  const [openFailure, setOpenFailure] = useState<OpenFailure | null>(null);

  // Awaited so the button stays busy until the answer arrives: a second tap
  // must never pay for the same search twice.
  const runSearch = async (): Promise<void> => {
    setOpenFailure(null);
    try {
      await search.mutateAsync(query);
    } catch {
      // Shown below from the mutation's own error.
    }
  };
  const openOffer = async (url: string): Promise<void> => {
    setOpenFailure(null);
    try {
      await onOpenOffer(url);
    } catch (error) {
      setOpenFailure({ message: problemMessage(error) ?? 'The store page could not open.', url });
    }
  };

  return (
    <View style={{ gap: theme.spacing.md }}>
      <View style={{ gap: theme.spacing.xs }}>
        <Button
          label={`Search other stores for "${query}"`}
          loading={search.isPending}
          loadingLabel="Searching other stores"
          onPress={runSearch}
          variant="secondary"
        />
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          Searching other stores uses AI credit.
        </Text>
      </View>
      {search.isError ? (
        <StatePanel
          announce
          description={problemMessage(search.error) ?? 'The stores could not be searched just now.'}
          title="Search didn't finish"
          tone="error"
        />
      ) : null}
      {openFailure === null ? null : (
        <StatePanel
          actionLabel="Try again"
          description={openFailure.message}
          onAction={() => void openOffer(openFailure.url)}
          title="Store page could not open"
          tone="error"
        />
      )}
      {search.data?.partial ? (
        <StatePanel
          announce
          title="Search partly completed"
          description={`Some stores couldn't be searched. Results from ${search.data.searchedRetailers} ${search.data.searchedRetailers === 1 ? 'store' : 'stores'}. Try searching again.`}
        />
      ) : null}
      {search.data === undefined ? null : search.data.offers.length === 0 ? (
        <StatePanel
          description={
            search.data.partial
              ? 'No matching products in the available results.'
              : 'No matching products at the stores we searched.'
          }
          title={`Results for "${search.data.query}"`}
        />
      ) : (
        <View style={{ gap: theme.spacing.md }}>
          <View style={{ gap: theme.spacing.xs }}>
            <Text
              accessibilityRole="header"
              style={[theme.typography.bodyStrong, { color: theme.colors.text }]}
            >
              {`Results for "${search.data.query}"`}
            </Text>
            <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
              {resultsCaption}
            </Text>
          </View>
          {search.data.offers.map((offer) => (
            <SearchResult key={offer.productUrl} offer={offer} onOpen={openOffer} />
          ))}
        </View>
      )}
    </View>
  );
}

function SearchResult({
  offer,
  onOpen,
}: Readonly<{ offer: MobileStoreSearchOffer; onOpen: (url: string) => Promise<void> }>) {
  const theme = useAppTheme();
  const packed = offer.packSize !== null && offer.packSize > 1;
  // The store's own price for one purchase, as listed — never rebuilt from the
  // rounded per-unit price, which can be dollars off on a large pack.
  const price = formatMoney(offer.packPrice);
  return (
    <View
      style={[
        styles.result,
        { borderBottomColor: theme.colors.border, paddingBottom: theme.spacing.md },
      ]}
    >
      <ProductImage name={offer.title} sourceUrl={offer.imageUrl ?? offer.productUrl} size={64} />
      <View style={[styles.copy, { gap: theme.spacing.xs }]}>
        <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
          {offer.title}
        </Text>
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {[offer.brand, offer.retailerLabel, packed ? `pack of ${offer.packSize}` : null]
            .filter((part): part is string => part !== null)
            .join(' · ')}
        </Text>
        <Text style={[theme.typography.body, { color: theme.colors.text }]}>
          {offer.packSize === null
            ? `${price} per listing · pack size unknown`
            : packed
              ? `${price} per pack`
              : `${price} each`}
        </Text>
        <Button
          label={`View at ${offer.retailerLabel}`}
          onPress={() => onOpen(offer.productUrl)}
          variant="quiet"
        />
      </View>
    </View>
  );
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

const styles = StyleSheet.create({
  copy: { flex: 1 },
  result: { borderBottomWidth: StyleSheet.hairlineWidth, flexDirection: 'row', gap: 12 },
});
