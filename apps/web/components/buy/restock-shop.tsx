'use client';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { recIdForLine, type ShopCardVM } from '@/lib/buy/shop-card-vm';
import type { ReactNode } from 'react';
import { RestockAssistant } from './restock-assistant';
import { detectRetailer } from '@/lib/ordering/retailer';
import { packsForUnits } from '@/lib/buy/pack';
import { useCart } from './restock-cart';
import { verifiableVendorIds, verifySellers } from './verify-sellers';
import { useToast } from '@/components/ui/toast';
import type { CartLine } from '@/lib/buy/checkout-model';
import { RestockShopCard } from './restock-shop-card';
import { NoSearchMatches, NoUrgencyMatches } from './empty-states';
import { RestockFilter, type FilterCounts, type ShopFilter } from './restock-filter';
import { CompareStoresModal } from './compare-stores-modal';
import { RestockCartDrawer, type ShipToChoice } from './restock-cart-drawer';
import { ItemSearchBar } from './item-search-bar';
import { FindSavingsButton } from './find-savings-button';
import { BuyAgainList } from './buy-again-list';
import { DealsBoard } from './deals-board';
import { CatalogueSearch } from './catalogue-search';
import { isFeedFilter, SHOP_FILTERS } from '@/lib/buy/shop-filter';
import { updateRestockQuery, navigateRestockView } from '@/lib/buy/restock-query';
import type { BuyAgainLine } from '@/lib/buy/buy-again';
import type { DealsBoard as DealsBoardModel, DealItem } from '@/lib/buy/deals';
import type { RestockHealth } from '@/lib/buy/restock-health';
import { RestockHealthStrip } from './restock-health-strip';
import { SegmentedFeed } from './segmented-feed';
import type { DiscoveryItem, DiscoverySnapshot } from '@/lib/buy/segmented-feed';

/**
 * Everything checkout needs, derived once from the card VM: the offer the card
 * quotes. That is a seller the ordering rail accepts whenever one exists; when
 * every seller must be verified first, the line is bought at the store rather
 * than sent to be refused (`buyAtStore`).
 */
function orderFields(
  vm: ShopCardVM,
): Pick<
  CartLine,
  | 'itemId'
  | 'productUrl'
  | 'imageUrl'
  | 'recId'
  | 'packPrice'
  | 'packSize'
  | 'unitPrice'
  | 'buyAtStore'
> {
  return {
    itemId: vm.itemId,
    productUrl: vm.productUrl,
    imageUrl: vm.imageUrl ?? null,
    recId: recIdForLine(vm, vm.bestVendorId ?? ''),
    packPrice: vm.packPrice,
    packSize: vm.packSize,
    unitPrice: vm.priceMin,
    buyAtStore: vm.bestNeedsVerification,
  };
}

/**
 * Packs to put in the cart. The FIRST add covers the whole shortfall, because
 * adding one 21-count bottle against a 40-capsule gap leaves the user still
 * short with no hint that they are — the board is supposed to end at a decision,
 * not another arithmetic problem. Later clicks step by a single pack so the
 * button stays predictable.
 */
function nextQty(vm: ShopCardVM, existing: number): number {
  return existing > 0 ? existing + 1 : packsForUnits(vm.belowPar, vm.packSize);
}

export function RestockShop({
  cards: allCards,
  cardFacets,
  hasInventory = true,
  health,
  heading,
  tabs,
  purchasingSummary,
  filterCounts,
  organizationId,
  shipToOptions,
  connectedRetailers,
  openOrderItemIds,
  orderingEnabled,
  testMode,
  canDecide,
  autoAddKey,
  buyAgain: buyAgainScopes,
  deals,
  canSearchStores,
  discovery,
}: {
  cards: ShopCardVM[];
  hasInventory?: boolean;
  health?: RestockHealth;
  /** Server-derived membership, using the shared reorder engine predicate. */
  cardFacets: { critical: string[]; reorder: string[] };
  heading?: ReactNode;
  tabs?: ReactNode;
  purchasingSummary?: ReactNode;
  filterCounts: FilterCounts;
  organizationId: string;
  shipToOptions: ShipToChoice[];
  connectedRetailers: string[];
  openOrderItemIds: string[];
  orderingEnabled: boolean;
  testMode: boolean;
  /** Owner/manager only — staff lost `recommendation.act` in 20260728012910. */
  canDecide: boolean;
  /** Trusted product key from Inventory's engine-derived "Add to cart" CTA. */
  autoAddKey?: string;
  /** Products ordered before — the "Buy again" feed. */
  buyAgain: { team: BuyAgainLine[]; buyer: BuyAgainLine[] };
  /** Price movement worth browsing — deliberately excludes anything urgent. */
  deals: DealsBoardModel;
  /** Searching other stores spends AI credit, so it is manager-only. */
  canSearchStores: boolean;
  /** Requires actual P23 identity/compatibility and P24/P25 serving consumers.
   * Absent producer means no discovery section, never synthetic popularity. */
  discovery?: DiscoverySnapshot | null;
}) {
  const router = useRouter();
  const search = useSearchParams();
  const query = search.get('q') ?? '';
  const filter = search.get('filter');
  const activeFilter: ShopFilter = SHOP_FILTERS.includes(filter as ShopFilter)
    ? (filter as ShopFilter)
    : search.get('cart') || query || !hasInventory
      ? 'all'
      : 'reorder';
  const buyAgain = search.get('repeat') === 'mine' ? buyAgainScopes.buyer : buyAgainScopes.team;
  const cards = allCards.filter(
    (card) =>
      (isFeedFilter(activeFilter) ||
        activeFilter === 'all' ||
        cardFacets[activeFilter].includes(card.key)) &&
      card.displayName.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const browseHref = (filter: ShopFilter) => {
    const next = new URLSearchParams(search.toString());
    next.set('filter', filter);
    next.delete('q');
    return `?${next}`;
  };
  const toast = useToast();
  const cart = useCart(organizationId);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [cartOpen, setCartOpen] = useState(false);
  const cartButtonRef = useRef<HTMLButtonElement>(null);
  const [autoAddNotice, setAutoAddNotice] = useState(false);
  // The card an open store search is pricing, marked so it is clear where results go.
  const [searchTargetId, setSearchTargetId] = useState<string | null>(null);
  // A store search a card asked for ("Search other stores" on a card, or after Research prices
  // was refused). Tied to the search text it started under, so typing a new
  // search goes back to searching for that.
  const [cardStoreSearch, setCardStoreSearch] = useState<{ key: string; query: string } | null>(
    null,
  );
  const [discoverySearch, setDiscoverySearch] = useState<{
    item: DiscoveryItem;
    snapshotId: string;
    query: string;
    organizationId: string;
  } | null>(null);
  const discoverySection =
    discovery?.organizationId === organizationId &&
    discovery.snapshotId === discoverySearch?.snapshotId
      ? discovery.sections.find((section) =>
          section.items.some((item) => item.productId === discoverySearch?.item.productId),
        )
      : undefined;
  useEffect(() => {
    if (!discoverySearch) return;
    const timer = setTimeout(
      () => setDiscoverySearch(null),
      discoverySection ? Math.max(0, Date.parse(discoverySection.expiresAt) - Date.now()) : 0,
    );
    return () => clearTimeout(timer);
  }, [discoverySearch, discoverySection]);
  const selectedDiscovery =
    discoverySection &&
    discoverySearch?.query === query &&
    discoverySearch.organizationId === organizationId
      ? discoverySearch.item
      : null;
  const openCard = openKey ? (allCards.find((c) => c.key === openKey) ?? null) : null;

  const connectedSet = useMemo(() => new Set(connectedRetailers), [connectedRetailers]);
  const openOrderSet = useMemo(() => new Set(openOrderItemIds), [openOrderItemIds]);

  // A card is purchasable IN-PLATFORM only when ordering is on, its product URL
  // resolves to a supported retailer, and that retailer is connected (PM-290:
  // a scraped offer must never look purchasable).
  const isIntegrated = (vm: ShopCardVM): boolean => {
    if (!orderingEnabled || !vm.productUrl || vm.bestNeedsVerification) return false;
    const resolved = detectRetailer(vm.productUrl);
    return resolved !== null && connectedSet.has(resolved.retailer);
  };

  const quickAdd = useCallback(
    (vm: ShopCardVM, quantity?: number) => {
      if (!canDecide || !vm.hasVendors || !vm.bestVendorId) return;
      if (openOrderSet.has(vm.itemId)) return; // already on the way — don't double-order
      cart.add(
        {
          key: vm.key,
          name: vm.displayName,
          category: vm.category,
          vendorId: vm.bestVendorId,
          vendorName: vm.bestStore ?? 'Best store',
          ...orderFields(vm),
        },
        quantity ?? nextQty(vm, cart.cart[vm.key]?.qty ?? 0),
      );
      // Open the cart on add. Without this the only feedback was a small badge
      // in the corner, so an add read as "nothing happened" and invited a second
      // click on the same item.
      setCartOpen(true);
    },
    [cart, openOrderSet, canDecide, setCartOpen],
  );

  const autoAddedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!autoAddKey || autoAddedRef.current === autoAddKey) return;
    const card = allCards.find((candidate) => candidate.key === autoAddKey);
    if (!card) return;
    autoAddedRef.current = autoAddKey;
    // The claim above is synchronous (double-run guard); the resulting state
    // updates are deferred one microtask so the effect body schedules none
    // synchronously (react-hooks/set-state-in-effect).
    queueMicrotask(() => {
      setAutoAddNotice(false);
      if (openOrderSet.has(card.itemId)) {
        setAutoAddNotice(true);
      } else if (card.hasVendors && card.bestVendorId) {
        quickAdd(card);
      } else {
        // The Inventory CTA must not silently fail when research has not found a
        // seller yet. The comparison surface has the safe "Research prices" action.
        setOpenKey(card.key);
      }
    });
  }, [autoAddKey, allCards, openOrderSet, quickAdd]);

  const addable = cards.filter(
    (vm) =>
      vm.belowPar > 0 &&
      vm.hasVendors &&
      vm.bestVendorId &&
      !cart.cart[vm.key] &&
      !openOrderSet.has(vm.itemId),
  );
  const addAll = () => {
    if (!canDecide) return;
    for (const vm of addable) {
      if (vm.bestVendorId) {
        cart.add(
          {
            key: vm.key,
            name: vm.displayName,
            category: vm.category,
            vendorId: vm.bestVendorId,
            vendorName: vm.bestStore ?? 'Best store',
            ...orderFields(vm),
          },
          packsForUnits(vm.belowPar, vm.packSize),
        );
      }
    }
    setCartOpen(true);
  };

  /**
   * "Mark seller verified" on a card whose sellers are all flagged: clears the
   * flag on the seller it quotes, then refreshes so the card quotes it as an
   * order in ProcureMate. A line already waiting to be bought at the store for
   * that seller becomes orderable too.
   */
  const verifyCardSeller = async (vm: ShopCardVM): Promise<void> => {
    if (!vm.bestVendorId) return;
    const result = await verifySellers([vm.bestVendorId]);
    if (!result.ok) {
      toast.error(result.message);
      return;
    }
    const line = cart.cart[vm.key];
    if (line?.buyAtStore && line.vendorId === vm.bestVendorId) {
      const { qty, ...rest } = line;
      cart.add({ ...rest, buyAtStore: false }, qty);
    }
    toast.success(`${vm.bestStore ?? 'Seller'} verified. You can order it here now.`);
    router.refresh();
  };

  // What "Search other stores" searches for, and which tracked item it buys for.
  // A card's own button names its item; the search box always looks for a new
  // product and never guesses one of the cards it happens to match.
  const storeSearchCard =
    cardStoreSearch?.query === query
      ? (cards.find((c) => c.key === cardStoreSearch.key) ?? null)
      : null;
  const catalogueQuery = selectedDiscovery?.displayName ?? storeSearchCard?.displayName ?? query;
  const catalogueTarget = selectedDiscovery
    ? (cards.find((c) => c.itemId === selectedDiscovery.inventoryItemId) ?? null)
    : storeSearchCard;
  const searchOtherStoresFor = canSearchStores
    ? (vm: ShopCardVM) => {
        setOpenKey(null);
        setDiscoverySearch(null);
        setCardStoreSearch({ key: vm.key, query });
      }
    : undefined;

  const buyAgainFeed = (
    <BuyAgainList
      // Confirmed preferences apply across both views of this authorized snapshot.
      key={organizationId}
      lines={buyAgain.filter((line) =>
        line.displayName.toLowerCase().includes(query.toLowerCase()),
      )}
      canPurchase={canDecide}
      buyerScope={search.get('repeat') === 'mine' ? 'buyer' : 'team'}
      onScopeChange={(scope) => {
        updateRestockQuery('repeat', scope === 'buyer' ? 'mine' : 'team', 'replace');
      }}
      inCart={(itemId) => cart.lines.find((line) => line.itemId === itemId)?.qty ?? 0}
      onAdd={(line) => {
        if (!canDecide) return;
        // Previous order quantities are stock units, not the retailer's
        // current pack size. Reconfirm the current offer before adding.
        const current = allCards.find((card) => card.itemId === line.inventoryItemId);
        if (current) setOpenKey(current.key);
        else router.push(`/inventory/${line.inventoryItemId}`);
      }}
    />
  );

  return (
    <div className="restock-shop">
      <div className="restock-heading-row">
        {heading}
        <div className="restock-actionbar">
          {canSearchStores && hasInventory ? <FindSavingsButton label="↻ Re-scan prices" /> : null}
          <button
            type="button"
            ref={cartButtonRef}
            className="restock-cart-btn"
            onClick={() => setCartOpen(true)}
            aria-label="Open cart"
          >
            <CartGlyph />
            Cart
            {cart.units > 0 ? <span className="restock-cart-badge">{cart.units}</span> : null}
          </button>
        </div>
      </div>
      {tabs}
      {purchasingSummary}
      {health ? (
        <RestockHealthStrip
          health={health}
          canDecide={canDecide}
          evidenceHref={browseHref('all')}
        />
      ) : null}
      <RestockAssistant lines={cart.lines} />

      {autoAddNotice ? (
        <div className="restock-auto-add-notice" role="status">
          This item is already on the way. <Link href="/buy?tab=receiving">View delivery</Link>
        </div>
      ) : null}

      <div className="restock-toolbar">
        <ItemSearchBar />
        <RestockFilter
          counts={{ ...filterCounts, again: buyAgain.filter((line) => !line.hidden).length }}
          active={activeFilter}
        />
        {canDecide && !isFeedFilter(activeFilter) ? (
          <button
            type="button"
            className="restock-bulk-add"
            onClick={addAll}
            disabled={addable.length === 0}
          >
            Add all{addable.length > 0 ? ` ${addable.length}` : ''} at best price
          </button>
        ) : null}
      </div>

      {activeFilter === 'again' ? (
        buyAgainFeed
      ) : activeFilter === 'deals' ? (
        <DealsBoard
          board={{
            ...deals,
            groups: deals.groups
              .map((group) => ({
                ...group,
                items: group.items.filter((item) =>
                  item.displayName.toLowerCase().includes(query.toLowerCase()),
                ),
              }))
              .filter((group) => group.items.length > 0),
          }}
          canPurchase={canDecide}
          onOrder={(key) => {
            const card = cards.find((c) => c.key === key);
            return !!card && openOrderSet.has(card.itemId);
          }}
          inCart={(productKey) => cart.cart[productKey]?.qty ?? 0}
          onAdd={(item: DealItem) => {
            const vm = cards.find((c) => c.key === item.productKey);
            // A tracked product goes through the normal quick-add so pack maths
            // and the shortfall rule stay in one place. A not-stocked suggestion
            // has no card, so it routes through search where it can be priced.
            if (vm) quickAdd(vm);
          }}
        />
      ) : cards.length === 0 ? (
        query ? (
          <NoSearchMatches query={query} href={browseHref('all')} />
        ) : !hasInventory ? (
          <div className="restock-empty">
            <div className="restock-empty-title">What do you need?</div>
            <div className="restock-empty-sub">
              {canSearchStores
                ? 'Search above to find products at stores and add them to your cart.'
                : 'An owner or manager can search stores and order supplies for your workspace.'}
            </div>
          </div>
        ) : activeFilter !== 'all' &&
          !(activeFilter === 'reorder' && filterCounts.reorder === 0) ? (
          <NoUrgencyMatches urgency={activeFilter} href={browseHref('all')} />
        ) : (
          <>
            <div className="restock-empty">
              <div className="restock-empty-title">
                {health?.fullyStocked ? 'You’re fully stocked' : 'Check stock before planning'}
              </div>
              <p className="restock-empty-sub">
                {health?.fullyStocked
                  ? 'Recorded counts meet every room’s target.'
                  : 'This view does not establish that every room has enough stock.'}{' '}
                You can still shop for anything else you need.
                {canSearchStores ? ' Search above to find products at stores.' : ''}
              </p>
              <Link
                onClick={navigateRestockView}
                href={browseHref('all')}
                className="pm-btn"
                scroll={false}
              >
                Browse all items
              </Link>{' '}
              {deals.count > 0 ? (
                <Link
                  onClick={navigateRestockView}
                  href={browseHref('deals')}
                  className="pm-btn is-ghost"
                  scroll={false}
                >
                  Browse deals
                </Link>
              ) : null}
            </div>
            {buyAgain.length > 0 ? (
              <section aria-label="Buy again">
                <h2 className="restock-empty-title">Buy again</h2>
                <p className="restock-empty-sub">Ordered before, if you need more.</p>
                {buyAgainFeed}
              </section>
            ) : null}
          </>
        )
      ) : (
        <div className="restock-grid">
          {cards.map((vm) => (
            <RestockShopCard
              key={vm.key}
              vm={vm}
              cartQty={cart.cart[vm.key]?.qty ?? 0}
              integrated={isIntegrated(vm)}
              onOrder={openOrderSet.has(vm.itemId)}
              onCompare={() => setOpenKey(vm.key)}
              onQuickAdd={(qty) => quickAdd(vm, qty)}
              onOpenCart={() => setCartOpen(true)}
              onSearchOtherStores={searchOtherStoresFor && (() => searchOtherStoresFor(vm))}
              onVerifySeller={
                canDecide && verifiableVendorIds([vm.bestVendorId]).length > 0
                  ? () => verifyCardSeller(vm)
                  : undefined
              }
              canDecide={canDecide}
              isSearchTarget={vm.itemId === searchTargetId}
            />
          ))}
        </div>
      )}

      {discovery &&
      (activeFilter === 'all' || activeFilter === 'reorder' || activeFilter === 'again') ? (
        <SegmentedFeed
          key={organizationId}
          snapshot={discovery}
          organizationId={organizationId}
          query={query}
          excludedProductIds={[
            ...cards.map((card) => card.key),
            ...buyAgain.filter((line) => !line.hidden).map((line) => line.productId),
          ]}
          hiddenProductIds={buyAgain.filter((line) => line.hidden).map((line) => line.productId)}
          canSearchStores={canSearchStores}
          onRefresh={() => router.refresh()}
          onSearch={(item) => {
            if (!canSearchStores) return;
            if (
              item.inventoryItemId &&
              cart.lines.some((line) => line.itemId === item.inventoryItemId)
            ) {
              setCartOpen(true);
              return;
            }
            setOpenKey(null);
            setCardStoreSearch(null);
            setDiscoverySearch({ item, query, organizationId, snapshotId: discovery.snapshotId });
          }}
        />
      ) : null}

      {/* The escape hatch from "we only sell what you already stock", and the
          way to price a tracked item when web research can't. Only when a
          search is active (or a card asked) and only for managers, because
          reaching the retailers is metered AI spend (PM-408 gap 1). */}
      {/* A search a card asked for runs on any tab: it can start from the Buy
          again feed's Compare stores, where the search box's own search
          doesn't apply. */}
      {catalogueQuery &&
      canSearchStores &&
      (selectedDiscovery !== null || storeSearchCard !== null || !isFeedFilter(activeFilter)) ? (
        <CatalogueSearch
          // Not keyed on the inferred target: adding a listing makes a card the
          // search box now names, and remounting would drop the paid results.
          key={`${catalogueQuery}|${selectedDiscovery?.productId ?? storeSearchCard?.key ?? ''}|${selectedDiscovery ? 'discovery' : storeSearchCard ? 'card' : ''}`}
          query={catalogueQuery}
          target={
            catalogueTarget ??
            (selectedDiscovery?.inventoryItemId
              ? {
                  itemId: selectedDiscovery.inventoryItemId,
                  displayName: selectedDiscovery.displayName,
                }
              : null)
          }
          autoStart={selectedDiscovery !== null || storeSearchCard !== null}
          onBuyingForChange={setSearchTargetId}
          hasMatches={cards.length > 0}
          requireKnownPack={selectedDiscovery !== null}
          onAdded={({ inventoryItemId, displayName, offer, vendorId, vendorName }) => {
            const tracked = catalogueTarget?.itemId === inventoryItemId ? catalogueTarget : null;
            setCardStoreSearch(null);
            setDiscoverySearch(null);
            if (selectedDiscovery && cart.lines.some((line) => line.itemId === inventoryItemId)) {
              setCartOpen(true);
              return;
            }
            // The listing is now the item's price; the card should show it.
            router.refresh();
            // Like quick-add: never stage a second order for what is on the way.
            if (openOrderSet.has(inventoryItemId)) {
              setAutoAddNotice(true);
              return;
            }
            const packSize = offer.packSize;
            if (packSize === null || !Number.isInteger(packSize) || packSize < 1) return;
            // Refresh can give a newly selected product its ordinary board key.
            // Keep the staged cart identity and intended units through that change.
            const existing = cart.lines.find((line) => line.itemId === inventoryItemId);
            cart.add(
              {
                // A tracked item's line is its card's line, so the card shows it.
                key: existing?.key ?? (tracked ? tracked.key : `new:${inventoryItemId}`),
                name: displayName,
                category: tracked?.category ?? null,
                vendorId,
                vendorName,
                itemId: inventoryItemId,
                productUrl: offer.productUrl,
                imageUrl: offer.imageUrl,
                recId: tracked ? recIdForLine(tracked, vendorId) : null,
                // The listing's own price: the unit price is rounded to the cent.
                packPrice: offer.packPrice,
                packSize,
                unitPrice: offer.unitPrice,
              },
              existing
                ? packsForUnits(existing.qty * existing.packSize, packSize)
                : tracked
                  ? packsForUnits(tracked.belowPar, packSize)
                  : 1,
            );
            setCartOpen(true);
          }}
        />
      ) : null}

      {openCard ? (
        <CompareStoresModal
          vm={openCard}
          initialQty={cart.cart[openCard.key]?.qty ?? 0}
          initialVendorId={cart.cart[openCard.key]?.vendorId}
          canAdd={canDecide && !openOrderSet.has(openCard.itemId)}
          canSearchStores={canSearchStores}
          onSearchOtherStores={searchOtherStoresFor && (() => searchOtherStoresFor(openCard))}
          onClose={() => setOpenKey(null)}
          onAdd={(line, qty) => {
            if (!canDecide || openOrderSet.has(openCard.itemId)) return;
            cart.add(
              { ...line, itemId: openCard.itemId, recId: recIdForLine(openCard, line.vendorId) },
              qty,
            );
            // The modal closes itself on add; hand the user straight to the
            // cart rather than dropping them back on the grid with no feedback.
            setCartOpen(true);
          }}
        />
      ) : null}

      {cartOpen ? (
        <RestockCartDrawer
          cart={cart}
          shipToOptions={shipToOptions}
          connectedRetailers={connectedRetailers}
          orderingEnabled={orderingEnabled}
          testMode={testMode}
          canPurchase={canDecide}
          onReturnFocus={() => cartButtonRef.current?.focus()}
          onClose={() => setCartOpen(false)}
          imageForItem={(itemId) => cards.find((c) => c.itemId === itemId)?.imageUrl ?? null}
        />
      ) : null}
    </div>
  );
}

function CartGlyph() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="9" cy="20" r="1.4" />
      <circle cx="18" cy="20" r="1.4" />
      <path d="M2 3h3l2.4 12.4a2 2 0 0 0 2 1.6h8.2a2 2 0 0 0 2-1.6L22 7H6" />
    </svg>
  );
}
