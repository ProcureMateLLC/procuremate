import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { RestockShop } from '../restock-shop';
import type { ShopCardVM } from '@/lib/buy/shop-card-vm';
import type { BuyAgainLine } from '@/lib/buy/buy-again';
import type { StoreRow } from '@/lib/buy/compare-stores-model';
import type { DiscoverySnapshot } from '@/lib/buy/segmented-feed';
import type { RestockHealth } from '@/lib/buy/restock-health';

const healthy: RestockHealth = {
  productCount: 1,
  measuredCount: 1,
  countChecks: [],
  missingTargets: [],
  limitedHistoryCount: 0,
  plansUnavailable: false,
  fullyStocked: true,
  moveCount: 0,
};

const toastShow = vi.fn();
vi.mock('next/navigation', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
    useSearchParams: () =>
      new URLSearchParams(
        useSyncExternalStore(
          (notify) => {
            window.addEventListener('popstate', notify);
            return () => window.removeEventListener('popstate', notify);
          },
          () => window.location.search,
        ),
      ),
    usePathname: () => '/buy',
  };
});
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), show: toastShow }),
}));

afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  window.history.replaceState(null, '', '/buy');
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = window.history[method].bind(window.history);
    vi.spyOn(window.history, method).mockImplementation((...args) => {
      original(...args);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
  }
  globalThis.fetch = vi.fn() as never;
  window.localStorage.clear();
  toastShow.mockReset();
});

const vm: ShopCardVM = {
  key: 'k',
  itemId: 'i',
  displayName: 'Nitrile Gloves',
  category: 'ppe',
  urgency: 'high',
  savings: null,
  productUrl: null,
  belowPar: 0,
  recId: null,
  recVendorId: null,
  verdict: null,
  why: null,
  onHand: 5,
  par: 10,
  hasVendors: true,
  storeCount: 3,
  priceMin: 2,
  bestStore: 'ShopA',
  bestVendorId: 'v1',
  bestNeedsVerification: false,
  bestIsLowest: true,
  packSize: 1,
  packPrice: 2,
  reorderBy: null,
};

/** One saved-price row, as the vendor-offers route answers it. */
const storeRow = (over: Partial<StoreRow>): StoreRow => ({
  vendorId: 'v1',
  vendorName: 'Current store',
  packSize: 1,
  packPrice: 2,
  perUnit: 2,
  arrivalDays: null,
  available: null,
  source: 'stored',
  tooLate: false,
  orderable: false,
  needsVerification: false,
  retailer: null,
  productUrl: null,
  isBest: true,
  meta: 'Price from 3 days ago',
  ...over,
});

/** The route's answer: `{ rows, notes }` inside the envelope. */
const comparisonResponse = (rows: StoreRow[]) =>
  ({
    ok: true,
    json: () =>
      Promise.resolve({
        ok: true,
        data: { comparison: { rows, notes: [] }, analysis: null, canRefresh: false, refresh: null },
      }),
  }) as Response;

function renderShop(
  cards: ShopCardVM[] = [vm],
  options: {
    activeFilter?: 'all' | 'reorder';
    autoAddKey?: string;
    openOrderItemIds?: string[];
    buyAgain?: BuyAgainLine[];
    canDecide?: boolean;
    hasInventory?: boolean;
    canSearchStores?: boolean;
    health?: RestockHealth;
    discovery?: DiscoverySnapshot;
    query?: string;
  } = {},
) {
  window.history.replaceState(
    null,
    '',
    '/buy?' +
      new URLSearchParams({
        filter: options.activeFilter ?? (options.buyAgain ? 'again' : 'all'),
        q: options.query ?? '',
      }).toString(),
  );
  return render(
    <RestockShop
      cards={cards}
      cardFacets={{
        critical: cards.filter((c) => c.onHand === 0 && c.belowPar > 0).map((c) => c.key),
        reorder: cards.filter((c) => c.belowPar > 0).map((c) => c.key),
      }}
      hasInventory={options.hasInventory}
      health={options.health}
      discovery={options.discovery}
      filterCounts={{ all: cards.length, critical: 0, reorder: 0, again: 0, deals: 0 }}
      organizationId="org-1"
      shipToOptions={[]}
      connectedRetailers={[]}
      openOrderItemIds={options.openOrderItemIds ?? []}
      orderingEnabled={false}
      testMode={false}
      canDecide={options.canDecide ?? true}
      autoAddKey={options.autoAddKey}
      buyAgain={{ team: options.buyAgain ?? [], buyer: [] }}
      deals={{ groups: [], count: 0 }}
      canSearchStores={options.canSearchStores ?? false}
    />,
  );
}

const cartDialog = () => screen.queryByRole('dialog', { name: /your order/i });

describe('RestockShop cart feedback', () => {
  it('reconfirms current packs when buying again instead of treating the previous quantity as a pack', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      comparisonResponse([
        storeRow({
          packSize: 10,
          packPrice: 20,
          perUnit: 2,
          productUrl: 'https://current.example/item',
        }),
      ]),
    );
    renderShop([{ ...vm, belowPar: 12 }], {
      buyAgain: [
        {
          sourceOrderId: 'old',
          productId: '11111111-1111-4111-8111-111111111111',
          unit: 'each',
          lastPurchase: { currency: 'USD', exponent: 2, amountMinor: '4000' },
          intervalDays: null,
          pinned: false,
          hidden: false,
          scope: 'team',
          evidenceIds: [],
          need: 0,
          qualification: 'Usual purchase; check current need',
          rankingVersion: 'repeat-purchases-v1',
          inventoryItemId: vm.itemId,
          displayName: vm.displayName,
          vendorName: 'Previous store',
          vendorWebsite: null,
          sourceUrl: null,
          unitPrice: 1,
          quantity: '100',
          lastOrderedAt: '2026-04-02',
          timesOrdered: 1,
        },
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Buy again' }));
    const dialog = await screen.findByRole('dialog', { name: /compare stores/i });
    fireEvent.click(await within(dialog).findByRole('button', { name: /Add to cart.*2 packs/i }));
    const cart = screen.getByRole('dialog', { name: /your order/i });
    expect(within(cart).getAllByText('$40.00')).toHaveLength(2);
    expect(within(cart).getByText(/Current store/)).toBeInTheDocument();
  });

  it('gives staff a readable board without purchasing or bulk-add controls', () => {
    renderShop([vm], { canDecide: false });
    expect(screen.queryByRole('button', { name: /Add cheapest|Add all/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Compare .* stores/ })).toBeInTheDocument();
  });

  it('bulk-adds only short items that are not already on the way', () => {
    renderShop(
      [
        {
          ...vm,
          key: 'short',
          itemId: 'short',
          displayName: 'Short item',
          belowPar: 12,
          packSize: 10,
          packPrice: 20,
        },
        { ...vm, key: 'ordered', itemId: 'ordered', displayName: 'Ordered item', belowPar: 5 },
        { ...vm, key: 'healthy', itemId: 'healthy', displayName: 'Healthy item', belowPar: 0 },
      ],
      { openOrderItemIds: ['ordered'] },
    );
    fireEvent.click(screen.getByRole('button', { name: /Add all .*best price/i }));
    const dialog = screen.getByRole('dialog', { name: /your order/i });
    expect(within(dialog).getByText('Short item')).toBeInTheDocument();
    expect(within(dialog).queryByText('Ordered item')).toBeNull();
    expect(within(dialog).queryByText('Healthy item')).toBeNull();
    expect(within(dialog).getAllByText('$40.00')).toHaveLength(2);
  });

  it('keeps the selected store, URL and pack price together through comparison', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      comparisonResponse([
        storeRow({
          vendorId: 'v2',
          vendorName: 'Other store',
          packSize: 12,
          packPrice: 36,
          perUnit: 3,
          productUrl: 'https://other.example/product',
        }),
      ]),
    );
    renderShop([{ ...vm, productUrl: 'https://original.example/product', belowPar: 20 }]);
    fireEvent.click(screen.getByRole('button', { name: /^Compare/ }));
    const compare = await screen.findByRole('dialog', { name: /compare stores/i });
    fireEvent.click(await within(compare).findByRole('button', { name: /Add to cart/i }));
    const dialog = screen.getByRole('dialog', { name: /your order/i });
    expect(within(dialog).getByText(/Other store/)).toBeInTheDocument();
    const saved = JSON.stringify(window.localStorage);
    expect(saved).toContain('https://other.example/product');
    expect(saved).toContain('packPrice');
    expect(within(dialog).getAllByText('$72.00').length).toBeGreaterThan(0);
  });

  it('opens the cart when an item is added, so the add is visibly acknowledged', () => {
    renderShop();
    expect(cartDialog()).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Add .* to order/i }));

    // Without this the only feedback was a small badge in the corner, which
    // read as "nothing happened" and invited a second click on the same item.
    const dialog = cartDialog();
    // Narrow rather than assert with `!`: whether `dialog!` counts as
    // "necessary" depends on @testing-library's types resolving, and
    // no-unnecessary-type-assertion is an error here (recommended-type-checked).
    // Keeping `!` out of tests means lint correctness never rides on a
    // dependency's types resolving; vercel.json's installCommand fixes the
    // install that made them vanish.
    if (!dialog) throw new Error('expected the cart dialog to open');
    // The added line is in the cart, not just the grid behind it.
    expect(within(dialog).getByText('Nitrile Gloves')).toBeInTheDocument();
  });

  it('does not open the cart on a plain render', () => {
    renderShop();
    expect(cartDialog()).toBeNull();
  });

  it('leaves the cart shut when the item cannot be added', () => {
    // No vendor means no price to add against, so quickAdd bails — and must not
    // pop an empty cart at the user as if something happened.
    renderShop([{ ...vm, hasVendors: false, bestVendorId: null }]);
    expect(screen.queryByRole('button', { name: /Add .* to order/i })).toBeNull();
    expect(cartDialog()).toBeNull();
  });

  it('adds a trusted Inventory deep-link to the cart and opens it', async () => {
    renderShop([vm], { autoAddKey: vm.key });

    // findBy: the deep-link auto-add applies a microtask after mount (the
    // effect defers its state updates — react-hooks/set-state-in-effect).
    const dialog = await screen.findByRole('dialog', { name: /your order/i });
    expect(within(dialog).getByText('Nitrile Gloves')).toBeInTheDocument();
  });

  it('opens the store-finding path when a deep-linked item has no seller', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(comparisonResponse([]));
    renderShop([{ ...vm, hasVendors: false, bestVendorId: null }], { autoAddKey: vm.key });

    const dialog = await screen.findByRole('dialog', {
      name: /compare stores for nitrile gloves/i,
    });
    expect(dialog).toBeInTheDocument();
    expect(await within(dialog).findByText(/No seller linked yet/i)).toBeInTheDocument();
  });

  it('routes an already-ordered deep-link to its delivery instead of duplicating it', async () => {
    renderShop([vm], { autoAddKey: vm.key, openOrderItemIds: [vm.itemId] });

    expect(await screen.findByRole('status')).toHaveTextContent(/already on the way/i);
    expect(screen.getByRole('link', { name: /view delivery/i })).toHaveAttribute(
      'href',
      '/buy?tab=receiving',
    );
    expect(cartDialog()).toBeNull();
  });
});

describe('RestockShop store search', () => {
  it('does not certify stock from an empty grid without count evidence', () => {
    renderShop([], { activeFilter: 'reorder' });
    expect(screen.queryByText('You’re fully stocked')).toBeNull();
    expect(screen.getByText('Check stock before planning')).toBeInTheDocument();
  });
  it('shows optional past purchases on the stocked-up default without enabling staff purchases', () => {
    renderShop([], {
      health: healthy,
      activeFilter: 'reorder',
      canDecide: false,
      buyAgain: [
        {
          sourceOrderId: 'previous-order',
          productId: '11111111-1111-4111-8111-111111111111',
          unit: 'each',
          lastPurchase: { currency: 'USD', exponent: 2, amountMinor: '4000' },
          intervalDays: null,
          pinned: false,
          hidden: false,
          scope: 'team',
          evidenceIds: [],
          need: 0,
          qualification: 'Usual purchase; check current need',
          rankingVersion: 'repeat-purchases-v1',
          inventoryItemId: 'gloves',
          displayName: 'Nitrile Gloves',
          vendorName: 'Previous store',
          vendorWebsite: null,
          sourceUrl: null,
          unitPrice: 2,
          quantity: '10',
          lastOrderedAt: '2026-04-02',
          timesOrdered: 1,
        },
      ],
    });
    expect(screen.getByText('You’re fully stocked')).toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: 'Buy again' })).getByText('Nitrile Gloves'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Browse all items' })).toHaveAttribute(
      'href',
      '?filter=all',
    );
    expect(screen.queryByRole('button', { name: 'Buy again' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Browse deals' })).toBeNull();
  });

  it('keeps shopping useful without inventing purchase history or deals', () => {
    renderShop([], { activeFilter: 'reorder', canSearchStores: true, health: healthy });
    expect(screen.getByText('You’re fully stocked')).toBeInTheDocument();
    expect(screen.getByText(/Search above to find products at stores/)).toBeInTheDocument();
    expect(screen.getByRole('searchbox')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Browse all items' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Buy again' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Browse deals' })).toBeNull();
  });

  it('welcomes an empty workspace with search and a cart, without claiming it is fully stocked', () => {
    renderShop([], { hasInventory: false, canSearchStores: true });
    expect(screen.getByText('What do you need?')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Re-scan prices/ })).toBeNull();
    expect(screen.queryByText('You’re fully stocked')).toBeNull();
    expect(screen.getByRole('searchbox')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /cart/i })).toBeInTheDocument();
  });

  // The listing's own price for one purchase: rebuilding it from the unit price
  // rounded to the cent turned a $44.50 box of 1000 into $40.00.
  it('adds a store listing at the price the store shows', async () => {
    vi.mocked(globalThis.fetch).mockImplementation((url) =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: () =>
          Promise.resolve(
            url === '/api/buy/product-search'
              ? {
                  ok: true,
                  data: {
                    offers: [
                      {
                        retailer: 'amazon',
                        retailerLabel: 'Amazon',
                        packPrice: 44.5,
                        unitPrice: 0.04,
                        packSize: 1000,
                        shipping: 0,
                        productUrl: 'https://www.amazon.com/dp/B000000001',
                      },
                    ],
                  },
                }
              : {
                  ok: true,
                  data: {
                    id: 'new-item-1',
                    display_name: 'Acme exam gloves',
                    vendorId: 'v-amz',
                    vendorName: 'Amazon',
                  },
                },
          ),
      } as Response),
    );
    window.history.replaceState(null, '', '/buy?filter=all&q=exam+gloves');
    render(
      <RestockShop
        cards={[]}
        cardFacets={{ critical: [], reorder: [] }}
        filterCounts={{ all: 0, critical: 0, reorder: 0, again: 0, deals: 0 }}
        organizationId="org-1"
        shipToOptions={[]}
        connectedRetailers={[]}
        openOrderItemIds={[]}
        orderingEnabled={false}
        testMode={false}
        canDecide
        buyAgain={{ team: [], buyer: [] }}
        deals={{ groups: [], count: 0 }}
        canSearchStores
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Search stores for “exam gloves”' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add to cart' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm product and add' }));

    const cart = await screen.findByRole('dialog', { name: /your order/i });
    expect(within(cart).getAllByText('$44.50').length).toBeGreaterThan(0);
    expect(within(cart).queryByText('$40.00')).toBeNull();
  });
});

describe('RestockShop — no dead ends on the way to an order', () => {
  const renderOrdering = (cards: ShopCardVM[], query = '', canSearchStores = true) => {
    window.history.replaceState(
      null,
      '',
      '/buy?' + new URLSearchParams({ filter: 'all', q: query }).toString(),
    );
    return render(
      <RestockShop
        cards={cards}
        cardFacets={{
          critical: cards.filter((c) => c.onHand === 0 && c.belowPar > 0).map((c) => c.key),
          reorder: cards.filter((c) => c.belowPar > 0).map((c) => c.key),
        }}
        filterCounts={{ all: cards.length, critical: 0, reorder: 0, again: 0, deals: 0 }}
        organizationId="org-1"
        shipToOptions={[]}
        connectedRetailers={['amazon']}
        openOrderItemIds={[]}
        orderingEnabled
        testMode={false}
        canDecide
        buyAgain={{ team: [], buyer: [] }}
        deals={{ groups: [], count: 0 }}
        canSearchStores={canSearchStores}
      />,
    );
  };

  it('puts a card whose every seller must be verified in the cart to buy at the store', async () => {
    renderOrdering([
      {
        ...vm,
        belowPar: 2,
        bestNeedsVerification: true,
        productUrl: 'https://www.amazon.com/dp/B07JGBW826',
      },
    ]);
    expect(screen.getByText(/seller has to be verified/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Add .* to order/i }));

    const dialog = await screen.findByRole('dialog', { name: /your order/i });
    // Never sent to the rail to be refused: it waits under "Buy at the store".
    expect(within(dialog).getByText(/Buy at the store · 1/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /Place Amazon order/i })).toBeNull();
  });

  it.each([false, true])(
    'prices the confirmed tracked item without duplicating an existing cart identity=%s',
    async (existingCart) => {
      if (existingCart)
        localStorage.setItem(
          'pm:restock-cart:v2:org-1',
          JSON.stringify({
            'new:i': {
              key: 'new:i',
              itemId: 'i',
              name: 'Nitrile Gloves',
              category: 'ppe',
              vendorId: 'v-amz',
              vendorName: 'Amazon',
              packSize: 100,
              packPrice: 12,
              unitPrice: 0.12,
              qty: 3,
              productUrl: 'https://www.amazon.com/dp/B000000001',
              recId: null,
            },
          }),
        );
      const calls: string[] = [];
      vi.mocked(globalThis.fetch).mockImplementation((url) => {
        calls.push(url instanceof Request ? url.url : url.toString());
        const body =
          url === '/api/buy/product-search'
            ? {
                ok: true,
                data: {
                  offers: [
                    {
                      retailer: 'amazon',
                      retailerLabel: 'Amazon',
                      title: 'Nitrile gloves, 100 count',
                      packPrice: 12,
                      unitPrice: 0.12,
                      packSize: 100,
                      shipping: 0,
                      productUrl: 'https://www.amazon.com/dp/B000000001',
                    },
                  ],
                },
              }
            : {
                ok: true,
                data: {
                  id: 'i',
                  display_name: 'Nitrile Gloves',
                  vendorId: 'v-amz',
                  vendorName: 'Amazon',
                },
              };
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: () => Promise.resolve(body),
        } as Response);
      });
      renderOrdering(
        [{ ...vm, hasVendors: false, bestVendorId: null, belowPar: 150 }],
        'nitrile gloves',
      );

      fireEvent.click(screen.getByRole('button', { name: 'Search stores' }));
      expect(await screen.findByText('Prices for Nitrile Gloves')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Add to cart' }));
      fireEvent.click(screen.getByRole('checkbox'));
      fireEvent.click(screen.getByRole('button', { name: 'Confirm product and add' }));

      const cart = await screen.findByRole('dialog', { name: /your order/i });
      expect(within(cart).getByText('Nitrile Gloves')).toBeInTheDocument();
      // The shortfall in the listing's packs: 150 units in packs of 100.
      expect(
        within(cart).getByText(
          existingCart ? /3 packs × 100 = 300 units total/ : /2 packs × 100 = 200 units total/,
        ),
      ).toBeInTheDocument();
      expect(
        Object.keys(
          JSON.parse(localStorage.getItem('pm:restock-cart:v2:org-1') ?? '{}') as Record<
            string,
            unknown
          >,
        ),
      ).toHaveLength(1);
      expect(calls).toEqual(['/api/buy/product-search', '/api/inventory']);
    },
  );

  it('offers the store search when "Research prices" is over its quota, and runs it for that card', async () => {
    vi.mocked(globalThis.fetch).mockImplementation((url) =>
      Promise.resolve(
        (url === '/api/inventory/i/find-prices'
          ? {
              ok: false,
              status: 503,
              json: () =>
                Promise.resolve({
                  ok: false,
                  error: { message: 'Live store search is unavailable.', code: 'upstream_quota' },
                }),
            }
          : {
              ok: true,
              status: 200,
              headers: new Headers(),
              json: () => Promise.resolve({ ok: true, data: { offers: [] } }),
            }) as Response,
      ),
    );
    renderOrdering([{ ...vm, hasVendors: false, bestVendorId: null, belowPar: 2 }]);

    fireEvent.click(screen.getByRole('button', { name: 'Research prices' }));
    await vi.waitFor(() => expect(toastShow).toHaveBeenCalledOnce());
    const toast = toastShow.mock.calls[0]![0] as { action: { label: string; onClick: () => void } };
    expect(toast.action.label).toBe('Search stores');

    act(() => toast.action.onClick());
    expect(await screen.findByText(/No buyable match for “Nitrile Gloves”/)).toBeInTheDocument();
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledWith(
      '/api/buy/product-search',
      expect.objectContaining({ body: JSON.stringify({ q: 'Nitrile Gloves' }) }),
    );
  });
});

describe('RestockShop — verifying a seller from the card', () => {
  it('offers Mark seller verified on a buy-at-store card and clears only that seller’s flag', async () => {
    const seller = '33333333-3333-4333-8333-333333333333';
    vi.mocked(globalThis.fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ ok: true }),
    } as Response);
    renderShop([{ ...vm, belowPar: 2, bestNeedsVerification: true, bestVendorId: seller }]);

    fireEvent.click(screen.getByRole('button', { name: 'Mark seller verified' }));

    await vi.waitFor(() =>
      expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledWith(`/api/vendors/${seller}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ verify_before_ordering: false }),
      }),
    );
  });

  it('offers no verify tap for a seller with no vendor row to verify', () => {
    renderShop([{ ...vm, belowPar: 2, bestNeedsVerification: true, bestVendorId: 'v:canon' }]);
    expect(screen.queryByRole('button', { name: 'Mark seller verified' })).toBeNull();
  });
});

describe('RestockShop — store search from the Buy again feed', () => {
  it('runs the search a card asked for even while the Buy again feed is showing', async () => {
    vi.mocked(globalThis.fetch).mockImplementation((url) => {
      const href = url instanceof Request ? url.url : url.toString();
      const response =
        href === '/api/inventory/i/find-prices'
          ? {
              ok: false,
              status: 503,
              json: () =>
                Promise.resolve({
                  ok: false,
                  error: { message: 'Live store search is unavailable.', code: 'upstream_quota' },
                }),
            }
          : href === '/api/buy/product-search'
            ? {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: () => Promise.resolve({ ok: true, data: { offers: [] } }),
              }
            : comparisonResponse([]);
      return Promise.resolve(response as Response);
    });
    renderShop([{ ...vm, hasVendors: false, bestVendorId: null, belowPar: 2 }], {
      canSearchStores: true,
      buyAgain: [
        {
          sourceOrderId: 'old',
          productId: '11111111-1111-4111-8111-111111111111',
          unit: 'each',
          lastPurchase: { currency: 'USD', exponent: 2, amountMinor: '4000' },
          intervalDays: null,
          pinned: false,
          hidden: false,
          scope: 'team',
          evidenceIds: [],
          need: 0,
          qualification: 'Usual purchase; check current need',
          rankingVersion: 'repeat-purchases-v1',
          inventoryItemId: vm.itemId,
          displayName: vm.displayName,
          vendorName: 'Previous store',
          vendorWebsite: null,
          sourceUrl: null,
          unitPrice: 1,
          quantity: '10',
          lastOrderedAt: '2026-04-02',
          timesOrdered: 1,
        },
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Buy again' }));
    const dialog = await screen.findByRole('dialog', { name: /compare stores/i });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Research prices' }));
    await vi.waitFor(() => expect(toastShow).toHaveBeenCalledOnce());
    const toast = toastShow.mock.calls[0]![0] as { action: { onClick: () => void } };

    act(() => toast.action.onClick());

    expect(await screen.findByText(/No buyable match for “Nitrile Gloves”/)).toBeInTheDocument();
  });
});

const discoveryFixture = (): DiscoverySnapshot => ({
  organizationId: 'org-1',
  snapshotId: 'fixture-snapshot',
  checkedAt: new Date().toISOString(),
  rankingVersion: 'segmented-discovery-v1',
  unavailable: [],
  sections: [
    {
      id: 'related',
      version: 'fixture-v1',
      expiresAt: new Date(Date.now() + 300000).toISOString(),
      items: [
        {
          productId: '11111111-1111-4111-8111-111111111112',
          displayName: 'Compatible glove dispenser',
          category: 'ppe',
          inventoryItemId: 'dispenser',
          label: 'Curated complement',
          explanation: 'Approved complement; not a glove replacement.',
          evidenceHref: null,
          confirmedPurchaseId: null,
        },
      ],
    },
  ],
});
describe('RestockShop discovery uses the existing catalogue and cart', () => {
  it('places optional discovery after current needs and never searches on render', () => {
    renderShop([vm], { discovery: discoveryFixture(), canSearchStores: true });
    const usual = screen.getByText('Nitrile Gloves'),
      heading = screen.getByRole('heading', { name: 'Related products' });
    expect(usual.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it('keeps an existing cart line and adds only a user-selected known pack through the existing endpoint', async () => {
    const calls: string[] = [];
    vi.mocked(globalThis.fetch).mockImplementation((url) => {
      calls.push(url instanceof Request ? url.url : url.toString());
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: () =>
          Promise.resolve({
            ok: true,
            data:
              url === '/api/buy/product-search'
                ? {
                    searchedRetailers: 1,
                    offers: [
                      {
                        retailer: 'amazon',
                        retailerLabel: 'Amazon',
                        title: 'Compatible glove dispenser 2 count',
                        packPrice: 24,
                        unitPrice: 12,
                        packSize: 2,
                        shipping: 0,
                        productUrl: 'https://www.amazon.com/dp/B000000002',
                      },
                    ],
                  }
                : {
                    id: 'dispenser',
                    display_name: 'Compatible glove dispenser',
                    vendorId: 'v-amz',
                    vendorName: 'Amazon',
                  },
          }),
      } as Response);
    });
    renderShop([{ ...vm, belowPar: 2 }], { discovery: discoveryFixture(), canSearchStores: true });
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 units of Nitrile Gloves to order' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(
      screen.getByRole('button', { name: 'Search stores for Compatible glove dispenser' }),
    );
    expect(await screen.findByText('Prices for Compatible glove dispenser')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Add to cart' }));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm product and add' }));
    const cart = await screen.findByRole('dialog', { name: /your order/i });
    expect(within(cart).getByText('Nitrile Gloves')).toBeVisible();
    expect(within(cart).getByText('Compatible glove dispenser')).toBeVisible();
    expect(within(cart).getByText(/1 pack × 2 = 2 units total/)).toBeVisible();
    expect(calls).toEqual(['/api/buy/product-search', '/api/inventory']);
    const saved = JSON.parse(localStorage.getItem('pm:restock-cart:v2:org-1') ?? '{}') as Record<
      string,
      { qty: number; packSize: number }
    >;
    expect(saved.k?.qty).toBe(2);
    expect(saved['new:dispenser']?.qty).toBe(1);
    expect(saved['new:dispenser']?.packSize).toBe(2);
  });
});

describe('Restock view navigation over an authorized snapshot', () => {
  it('retains a confirmed restore across buyer scope changes while refresh is pending', async () => {
    const productId = '11111111-1111-4111-8111-111111111111';
    vi.mocked(globalThis.fetch).mockResolvedValue(
      Response.json({ ok: true, data: { productId, preference: 'normal' } }),
    );
    renderShop([], {
      buyAgain: [
        {
          sourceOrderId: 'old',
          productId,
          unit: 'each',
          lastPurchase: { currency: 'USD', exponent: 2, amountMinor: '2400' },
          intervalDays: null,
          pinned: false,
          hidden: true,
          scope: 'team',
          evidenceIds: [],
          need: 0,
          qualification: 'Usual purchase; check current need',
          rankingVersion: 'repeat-purchases-v1',
          inventoryItemId: vm.itemId,
          displayName: 'Restored team purchase',
          vendorName: 'Acme',
          vendorWebsite: null,
          sourceUrl: null,
          unitPrice: 1,
          quantity: '24',
          lastOrderedAt: '2026-10-31T00:00:00Z',
          timesOrdered: 1,
        },
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Manage hidden' }));
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    // The protected save is confirmed, but no refreshed server props have arrived.
    await screen.findByText('No hidden purchases');
    fireEvent.click(screen.getByRole('button', { name: 'Show purchases' }));
    expect(screen.getByText('Restored team purchase')).toBeVisible();
    fireEvent.change(screen.getByLabelText('Purchase history scope'), {
      target: { value: 'buyer' },
    });
    expect(window.location.search).toContain('repeat=mine');
    expect(screen.queryByText('Restored team purchase')).toBeNull();
    fireEvent.change(screen.getByLabelText('Purchase history scope'), {
      target: { value: 'team' },
    });
    expect(window.location.search).toContain('repeat=team');
    expect(screen.getByText('Restored team purchase')).toBeVisible();
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('changes the URL, filter and search without waiting for a new server render', () => {
    renderShop([
      { ...vm, key: 'empty', displayName: 'Empty gloves', onHand: 0, belowPar: 10 },
      { ...vm, key: 'healthy', displayName: 'Healthy gloves', onHand: 10, belowPar: 0 },
    ]);
    expect(screen.getByRole('heading', { name: 'Healthy gloves' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show items' }));
    fireEvent.click(screen.getByRole('option', { name: /Out of stock/ }));
    expect(window.location.search).toContain('filter=critical');
    expect(screen.getByRole('heading', { name: 'Empty gloves' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Healthy gloves' })).toBeNull();
    // Model the browser's popstate restoration, using the same original snapshot.
    act(() => window.history.replaceState(null, '', '/buy?filter=all&q=Healthy'));
    expect(screen.getByRole('heading', { name: 'Healthy gloves' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Empty gloves' })).toBeNull();
    expect(screen.getByRole('searchbox', { name: 'Search items' })).toHaveValue('Healthy');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
