import type { MobileStoreOffer } from '@procuremate/shared-types';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { AppScreen } from '../../components/ui/app-screen';
import { Button } from '../../components/ui/button';
import { ScreenHeader } from '../../components/ui/screen-header';
import { StatePanel } from '../../components/ui/state-panel';
import { StatusPill } from '../../components/ui/status-pill';
import { loadItemOffers } from '../../lib/api/buying';
import { isApiProblem } from '../../lib/api/envelope';
import { openVerifiedVendorOffer } from '../../lib/device/browser';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { useAppTheme } from '../../theme/use-app-theme';
import { formatMoney } from './presentation';
import { cartLineFromOffer, type RestockCartLineInput } from './restock-cart';
import { StoreSearch } from './store-search';

// A comparison may ask a store for its live price, and every such answer is a
// metered call. Ten minutes is fresh enough to choose a store; opening the
// screen again within that time, or returning to the app, asks nobody.
const OFFERS_STALE_MS = 10 * 60 * 1000;

type OpenFailure = Readonly<{ message: string; url: string }>;

/**
 * Compare stores for one item (PM-538): each store's delivered price per pack,
 * whether it arrives before the item runs out, and — for a store the order rail
 * can use — "Use {store}", which puts that exact offer on the order. An item
 * that already has an order on the way offers no store, as on the web's Buy
 * board: ordering it again would buy the same shortfall twice. Every sentence
 * is worded on the server, as the web's Compare stores words it.
 */
export function CompareStoresScreen({
  bootstrap,
  itemId,
  onBack,
  onOpenOffer = openVerifiedVendorOffer,
  onUse,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
  itemId: string;
  onBack: () => void;
  onOpenOffer?: (url: string) => Promise<void>;
  /** Puts the chosen offer on the order; rejects when it could not be kept. */
  onUse: (line: RestockCartLineInput) => Promise<void>;
}>) {
  const theme = useAppTheme();
  const [useFailure, setUseFailure] = useState<string | null>(null);
  const [openFailure, setOpenFailure] = useState<OpenFailure | null>(null);
  const query = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'item-offers',
      itemId,
    ),
    queryFn: ({ signal }) => loadItemOffers(itemId, { signal }),
    staleTime: OFFERS_STALE_MS,
    refetchOnWindowFocus: false,
    // A failed comparison is retried only when the person asks: an automatic
    // retry would pay for the same store prices again.
    retry: false,
  });
  const canUseStore = bootstrap.role !== 'staff';

  const use = async (line: RestockCartLineInput): Promise<void> => {
    setUseFailure(null);
    try {
      await onUse(line);
    } catch {
      setUseFailure(line.vendorId);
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

  let content: ReactNode;
  if (query.data === undefined) {
    content = query.isPending ? (
      <StatePanel description="This can take up to half a minute." title="Loading store prices" />
    ) : isRestockUnavailable(query.error) ? (
      <StatePanel
        description="Price comparison and ordering aren't switched on for your workspace yet."
        title="Restock is coming soon"
      />
    ) : (
      <StatePanel
        actionLabel="Try again"
        description={problemMessage(query.error) ?? 'ProcureMate could not load store prices.'}
        onAction={() => void query.refetch()}
        title="Store prices couldn't load"
        tone="error"
      />
    );
  } else {
    const { notes, offers, onTheWay, productName } = query.data;
    const canOrder = canUseStore && !onTheWay;
    const needsStoreSearch =
      offers.length === 0 || offers.some((offer) => offer.productUrl === null);
    content = (
      <>
        <Text
          accessibilityRole="header"
          style={[theme.typography.title, { color: theme.colors.text }]}
        >
          {productName}
        </Text>
        {onTheWay ? (
          <Text style={[theme.typography.body, { color: theme.colors.text }]}>
            This item is already on the way.
          </Text>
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
        {offers.length === 0 ? (
          <StatePanel
            description={
              canUseStore
                ? 'Search other stores to find this product.'
                : 'Ask an owner or manager to search other stores.'
            }
            title="No store prices yet"
          />
        ) : (
          offers.map((offer) => (
            <OfferRow
              key={offer.vendorId}
              line={canOrder ? cartLineFromOffer({ itemId, productName, offer }) : null}
              offer={offer}
              onOpen={openOffer}
              onUse={use}
              useFailed={useFailure === offer.vendorId}
            />
          ))
        )}
        {needsStoreSearch && canUseStore ? (
          <StoreSearch
            onOpenOffer={onOpenOffer}
            query={productName}
            resultsCaption="Other listings for this product. Open one at its store to buy it."
          />
        ) : needsStoreSearch && offers.length > 0 ? (
          <Text style={[theme.typography.body, { color: theme.colors.text }]}>
            Ask an owner or manager to search other stores.
          </Text>
        ) : null}
        {notes.map((note) => (
          <Text key={note} style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
            {note}
          </Text>
        ))}
      </>
    );
  }

  return (
    <AppScreen edges={['top', 'left', 'right']}>
      <ScrollView
        contentContainerStyle={{ gap: theme.spacing.lg, padding: 20 }}
        showsVerticalScrollIndicator={false}
      >
        <ScreenHeader backLabel="Back to item" onBack={onBack} title="Compare stores" />
        {content}
      </ScrollView>
    </AppScreen>
  );
}

function OfferRow({
  line,
  offer,
  onOpen,
  onUse,
  useFailed,
}: Readonly<{
  /** The order line for this offer, or null when this viewer cannot order it here. */
  line: RestockCartLineInput | null;
  offer: MobileStoreOffer;
  onOpen: (url: string) => Promise<void>;
  onUse: (line: RestockCartLineInput) => Promise<void>;
  useFailed: boolean;
}>) {
  const theme = useAppTheme();
  const price = formatMoney(offer.packPriceCents / 100);
  const productUrl = offer.productUrl;
  return (
    <View
      style={[styles.row, { borderBottomColor: theme.colors.border, gap: theme.spacing.sm }]}
      testID={`store-offer-${offer.vendorId}`}
    >
      <Text style={[theme.typography.bodyStrong, { color: theme.colors.text }]}>
        {offer.vendorName}
      </Text>
      {offer.best || offer.tooLate || offer.available === false ? (
        <View style={[styles.pills, { gap: theme.spacing.xs }]}>
          {offer.best ? <StatusPill kind="healthy" label="Best total price" /> : null}
          {offer.tooLate ? <StatusPill kind="low" label="Too late" /> : null}
          {offer.available === false ? (
            <StatusPill kind="neutral" label="Not available now" />
          ) : null}
        </View>
      ) : null}
      {offer.meta === null ? null : (
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          {offer.meta}
        </Text>
      )}
      <Text style={[theme.typography.body, { color: theme.colors.text }]}>
        {offer.packSize > 1 ? `${price} per pack of ${offer.packSize}` : `${price} each`}
      </Text>
      {line === null ? null : (
        <Button label={`Use ${offer.vendorName}`} onPress={() => onUse(line)} />
      )}
      {useFailed ? (
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole="alert"
          style={[theme.typography.body, { color: theme.colors.criticalText }]}
        >
          {"Couldn't add this to your order. Try again."}
        </Text>
      ) : null}
      {productUrl === null ? (
        <Text style={[theme.typography.caption, { color: theme.colors.textMuted }]}>
          No product link is saved for this quote.
        </Text>
      ) : (
        <Button
          label={
            offer.orderable ? `View ${offer.vendorName} product` : `Buy at ${offer.vendorName}`
          }
          onPress={() => onOpen(productUrl)}
          variant="quiet"
        />
      )}
    </View>
  );
}

function isRestockUnavailable(error: unknown): boolean {
  return isApiProblem(error) && error.kind === 'forbidden' && error.code === 'restock_unavailable';
}

function problemMessage(error: unknown): string | undefined {
  if (isApiProblem(error)) return error.message;
  return error instanceof Error ? error.message : undefined;
}

const styles = StyleSheet.create({
  pills: { flexDirection: 'row', flexWrap: 'wrap' },
  row: { borderBottomWidth: StyleSheet.hairlineWidth, paddingBottom: 16 },
});
